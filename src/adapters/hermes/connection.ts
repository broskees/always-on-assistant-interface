// The direct adapter for Hermes Agent, over the Runs API of its API server. Each
// host thread gets its own Hermes session, and each turn is one run.
//
// A run is started with an idempotency key made from the message id, so asking
// again after a lost answer returns the run that exists. Hermes keeps a key for
// a day after the run ends. So once the run has a name the adapter only reads
// it, and an older request that never got one is reported as `uncertain`.
//
// The run's status is the truth; its event stream only adds live text and tells
// when to look.

import { aaiError } from "../../aai-error.ts";
import type { ConnectionInfo } from "../../generated/connection.ts";
import type { InputOption, InputResponse } from "../../generated/request.ts";
import { InputResponseSchema } from "../../generated/request.ts";
import type { OutboundMessage, StopReceipt } from "../../generated/turn.ts";
import { sha256Hex } from "../../hash.ts";
import { Journal, isFinal, parseMessage } from "../../journal.ts";
import type { JournalTx, RequestRecord, TurnRecord } from "../../journal.ts";
import { systemClock } from "../../runtime.ts";
import type { AssistantConnection, Clock, Store } from "../../runtime.ts";
import { HermesApi, HermesError, record } from "./api.ts";
import type { Json } from "./api.ts";

export interface HermesOptions {
  connectionId: string;
  store: Store;
  /** The API server's address. Use `https:` for anything but this machine. A profile's address ends in `/p/<profile>`. */
  url: string;
  /** `API_SERVER_KEY` of that Hermes. It gives full access to the agent and its tools. */
  key: string;
  clock?: Clock;
  pollMs?: number;
  requestTimeoutMs?: number;
  /** How often to check that Hermes is still there. Default 30 seconds. */
  probeMs?: number;
  maxBackoffMs?: number;
}

type Native = NonNullable<TurnRecord["native"]>;
type Status = { state: "connecting" | "connected" } | { state: "disconnected"; reason: string };

/** Safely below the day for which Hermes remembers a key. */
const KEY_LIFETIME_MS = 23 * 3_600_000;
const STOP_CHECKS = 25;
const APPROVALS: { [choice: string]: string } = { once: "Allow once", session: "Allow for this conversation", always: "Always allow", deny: "Deny" };

/** Opens a connection, or reopens one that the store already knows, and starts connecting in the background. */
export async function openHermes(options: HermesOptions): Promise<AssistantConnection> {
  const connection = new HermesConnection(options);
  await connection.start();
  return connection;
}

class HermesConnection implements AssistantConnection {
  readonly #options: HermesOptions;
  readonly #journal: Journal;
  readonly #api: HermesApi;
  readonly #clock: Clock;
  readonly #closing = new AbortController();
  /** Turns that are being followed now. */
  readonly #following = new Map<string, { done: Promise<void>; stream: AbortController }>();
  readonly #submitting = new Map<string, Promise<void>>();
  /** Uncertain turns already looked at since the last (re)connect. */
  readonly #checked = new Set<string>();
  #status: Status = { state: "connecting" };
  #failures = 0;
  #probe: ReturnType<typeof setTimeout> | undefined;

  constructor(options: HermesOptions) {
    this.#options = options;
    this.#clock = options.clock ?? systemClock;
    this.#journal = new Journal({
      store: options.store,
      connectionId: options.connectionId,
      clock: this.#clock,
      ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
    });
    this.#api = new HermesApi({ url: options.url, key: options.key, requestTimeoutMs: options.requestTimeoutMs ?? 15_000, signal: this.#closing.signal });
  }

  async start(): Promise<void> {
    const revoked = await this.#journal.write(async (tx) => tx.meta.revoked === true);
    if (revoked) this.#closing.abort();
    else void this.#connect();
  }

  async describe(): Promise<ConnectionInfo> {
    const meta = await this.#journal.write(async (tx) => tx.meta);
    const status = this.#status;
    const reachability = meta.revoked === true ? "revoked" : status.state === "connected" ? "reachable" : status.state === "connecting" ? "unknown" : "unreachable";
    return {
      protocolVersion: "0.1",
      connectionId: this.#options.connectionId,
      adapter: "hermes",
      reachability,
      ...(status.state === "disconnected" && meta.revoked !== true ? { reason: status.reason } : {}),
      pickup: {
        mode: "direct",
        available: reachability === "reachable",
        ...(meta.lastPickupAt === undefined ? {} : { lastPickupAt: new Date(meta.lastPickupAt).toISOString() }),
      },
      // Sessions are separate conversations, but one agent shares its memory and files between them.
      conversations: { threadRouting: "dynamic_session_keys", callerAuth: "none", contextIsolation: "shared_provider_state" },
      execution: { maxActiveTurns: 1, stop: "provider", followUps: false, partialText: true, inputRequests: true },
      hostTools: { available: false, scoping: "none" },
    };
  }

  async send(input: OutboundMessage) {
    const message = parseMessage(input);
    const sessionKey = `aai-${await this.#hash("thread", message.threadId)}`;
    const { receipt } = await this.#journal.write(async (tx) => {
      tx.requireOpen();
      const recorded = await tx.record(message, { followUps: false });
      if (!recorded.receipt.duplicate) {
        recorded.turn.native = { sessionKey, runId: "", submitted: false };
        await tx.save(recorded.turn);
      }
      return recorded;
    });
    this.#advance();
    return receipt;
  }

  async respond(input: InputResponse) {
    const { requestId, responseKey, answer } = InputResponseSchema.parse(input);
    const { duplicate, turnId } = await this.#journal.write(async (tx) => {
      tx.requireOpen();
      const known = await tx.request(requestId);
      if (known === undefined) throw aaiError("request_not_found", `There is no request "${requestId}".`);
      const { request, response, withdrawn } = known;
      if (response !== undefined) {
        if (response.responseKey === responseKey && JSON.stringify(response.answer) === JSON.stringify(answer)) return { duplicate: true, turnId: request.turnId };
        throw aaiError("request_resolved", "This question was already answered.");
      }
      if (withdrawn === true) throw aaiError("request_resolved", "Hermes no longer waits for this answer.");
      if ("optionId" in answer) {
        if (request.options?.some(({ optionId }) => optionId === answer.optionId) !== true) throw aaiError("validation", `"${answer.optionId}" is not one of the options.`);
      } else if (isApproval(known)) throw aaiError("validation", "Choose one of the options.");
      const turn = await tx.requireTurn(request.turnId);
      await tx.saveRequest({ ...known, response: { responseKey, answer } });
      await tx.emit(turn, { type: "request.resolved", requestId, outcome: "answered" });
      if (!(await waits(tx, turn))) await tx.setState(turn, "working");
      return { duplicate: false, turnId: turn.turnId };
    });
    // Stored, so if this fails the next look at the run delivers it.
    void this.#check(turnId).catch((error: unknown) => this.#lost(error));
    return { requestId, duplicate };
  }

  events(after?: string, signal?: AbortSignal) {
    return this.#journal.events(after, signal);
  }

  async cancel(turnId: string): Promise<StopReceipt> {
    // A request in flight could start the run right after a stop that found nothing.
    await this.#submitting.get(turnId);
    const native = await this.#journal.write(async (tx) => {
      const turn = await tx.requireTurn(turnId);
      if (isFinal(turn.state)) return "already_finished" as const;
      if (turn.native?.submitted === true) {
        turn.native.stopping = true;
        await tx.save(turn);
        return turn.native;
      }
      await tx.setState(turn, "cancelled");
      return "withdrawn" as const;
    });
    if (typeof native === "string") {
      this.#advance();
      return { turnId, result: native };
    }

    const unconfirmed = () => aaiError("unreachable", "Hermes did not confirm the stop. The assistant may still be working.", true);
    if (native.runId === "") throw unconfirmed();
    try {
      await this.#api.call("POST", `/v1/runs/${native.runId}/stop`, {}).catch((error: unknown) => {
        // Refusals such as "already gone" show in the run's status too.
        if (!(error instanceof HermesError) || error.status >= 500 || error.status === 401) throw error;
      });
      // Hermes stops at the next safe point, and only then calls the run cancelled.
      for (let check = 0; check < STOP_CHECKS && !(await this.#check(turnId)); check++) await this.#sleep(200);
    } catch (error) {
      if (this.#closing.signal.aborted) throw aaiError("connection_closed", "This connection object was closed.");
      if (error instanceof HermesError) throw aaiError("provider_error", `Hermes could not stop the turn: ${error.message}`);
      throw unconfirmed();
    }
    const { state } = await this.#journal.write((tx) => tx.requireTurn(turnId));
    this.#advance();
    return { turnId, result: state === "cancelled" ? "provider_stopped" : isFinal(state) ? "already_finished" : "stop_requested" };
  }

  async disconnect(): Promise<void> {
    const open = await this.#journal.write(async (tx) => {
      tx.meta.revoked = true;
      const turns = await tx.openTurns();
      for (const turn of turns) await tx.setState(turn, "cancelled");
      return turns.map(({ turnId }) => turnId);
    });
    for (const { stream } of this.#following.values()) stream.abort();
    // Best effort: the relationship is over whether or not Hermes answers.
    await Promise.allSettled(
      open.map(async (turnId) => {
        await this.#submitting.get(turnId);
        const { native } = await this.#journal.write((tx) => tx.requireTurn(turnId));
        if (native !== undefined && native.runId !== "") await this.#api.call("POST", `/v1/runs/${native.runId}/stop`, {});
      }),
    );
    clearTimeout(this.#probe);
    this.#closing.abort();
  }

  async close(): Promise<void> {
    clearTimeout(this.#probe);
    this.#closing.abort();
    await Promise.allSettled([...this.#following.values()].map(({ done }) => done));
    this.#journal.close();
  }

  // --- is Hermes there -------------------------------------------------------

  async #connect(): Promise<void> {
    clearTimeout(this.#probe);
    try {
      const features = record((await this.#api.call("GET", "/v1/capabilities")).features);
      const idempotency = record(features.runs_idempotency);
      if (features.run_submission !== true || features.run_stop !== true || idempotency.durable !== true) {
        this.#lost(undefined, "This Hermes cannot promise to run a repeated request only once. Update Hermes, and check that its home folder is writable.");
        return;
      }
    } catch (error) {
      this.#lost(error);
      return;
    }
    if (this.#closing.signal.aborted) return;
    this.#probe = setTimeout(() => void this.#connect(), this.#options.probeMs ?? 30_000);
    if (this.#status.state === "connected") return;
    this.#status = { state: "connected" };
    this.#failures = 0;
    this.#checked.clear();
    this.#advance();
  }

  #lost(error: unknown, reason?: string): void {
    if (this.#closing.signal.aborted) return;
    const refused = error instanceof HermesError ? (error.status === 401 || error.status === 403 ? "Hermes refused the key." : `Hermes: ${error.message}`) : "Hermes cannot be reached.";
    this.#status = { state: "disconnected", reason: reason ?? refused };
    clearTimeout(this.#probe);
    this.#probe = setTimeout(() => void this.#connect(), Math.min(this.#options.maxBackoffMs ?? 30_000, 500 * 2 ** Math.min(this.#failures++, 10)));
  }

  // --- turns -------------------------------------------------------------------

  /** Follows the oldest open turn of every thread, and looks once at uncertain ones. */
  #advance(): void {
    void this.#advanceAll().catch((error: unknown) => this.#lost(error, "The connection's store failed."));
  }

  async #advanceAll(): Promise<void> {
    if (this.#status.state !== "connected" || this.#closing.signal.aborted) return;
    const turns = await this.#journal.write((tx) => tx.openTurns());
    const busy = new Set<string>();
    for (const { turnId, threadId, state, native } of turns) {
      if (state === "uncertain") {
        if (native?.runId === "" || this.#checked.has(turnId)) continue;
        this.#checked.add(turnId);
      } else {
        if (busy.has(threadId)) continue;
        busy.add(threadId);
      }
      if (this.#following.has(turnId)) continue;
      const stream = new AbortController();
      const done = this.#follow(turnId, stream.signal).then(
        () => (this.#following.delete(turnId), this.#advance()),
        (error: unknown) => (this.#following.delete(turnId), this.#lost(error)),
      );
      this.#following.set(turnId, { done, stream });
    }
  }

  /** Returns when the turn needs no more attention. Throws when Hermes is gone. */
  async #follow(turnId: string, signal: AbortSignal): Promise<void> {
    const submitted = this.#submit(turnId);
    this.#submitting.set(turnId, submitted.then(() => undefined, () => undefined));
    let waitMs: number | undefined;
    try {
      waitMs = await submitted;
    } finally {
      this.#submitting.delete(turnId);
    }
    // Hermes has no room now. `advance` comes back here.
    if (waitMs !== undefined) return this.#sleep(waitMs);
    while (!(await this.#check(turnId))) {
      await this.#listen(turnId, signal);
      // The stream can end a moment before the status says so.
      if (await this.#check(turnId)) return;
      await this.#sleep(1000);
    }
  }

  /** Starts the run unless it has a name. Returns how long to wait when Hermes cannot take it now. */
  async #submit(turnId: string): Promise<number | undefined> {
    const before = await this.#journal.write(async (tx) => {
      const turn = await tx.requireTurn(turnId);
      const { native, state } = turn;
      if (native === undefined || native.runId !== "" || isFinal(state) || state === "uncertain") return undefined;
      const sentBefore = native.submitted;
      if (sentBefore && tx.now - (native.submittedAt ?? 0) > KEY_LIFETIME_MS) {
        await tx.setState(turn, "uncertain", { code: "outcome_unknown", message: "Hermes may have received this message long ago, and it is too late to ask." });
        return undefined;
      }
      // Stored first: after a crash, `submitted` means "may have started".
      turn.native = { ...native, submitted: true, submittedAt: native.submittedAt ?? tx.now };
      await tx.save(turn);
      return { sentBefore, text: turn.messages[0]!.text, messageId: turn.messages[0]!.messageId, sessionKey: native.sessionKey };
    });
    if (before === undefined) return undefined;
    const { sentBefore, text, messageId, sessionKey } = before;

    let runId: unknown;
    try {
      const headers = { "idempotency-key": `aai-${await this.#hash("message", messageId)}`, "x-hermes-session-key": sessionKey };
      ({ run_id: runId } = await this.#api.call("POST", "/v1/runs", { input: text, session_id: sessionKey }, headers));
    } catch (error) {
      if (!(error instanceof HermesError)) throw error;
      const { status, code, retryAfterMs, message } = error;
      const later = status === 429 || status === 503;
      const locked = status === 401 || status === 403;
      if ((later && code !== "admission_queued") || locked) {
        // Hermes did not take it, so the turn can still be withdrawn.
        if (!sentBefore) await this.#update(turnId, (native) => ({ sessionKey: native.sessionKey, runId: "", submitted: false }));
      }
      if (locked) throw error;
      if (status >= 429) return retryAfterMs ?? 1000;
      await this.#journal.write(async (tx) => {
        const turn = await tx.requireTurn(turnId);
        if (!isFinal(turn.state)) await tx.setState(turn, sentBefore ? "uncertain" : "failed", { code: "provider_error", message: `Hermes: ${message}` });
      });
      return undefined;
    }
    // Not the Runs API. Asking again is safe.
    if (typeof runId !== "string" || runId === "") return 1000;
    await this.#journal.write(async (tx) => {
      const turn = await tx.requireTurn(turnId);
      turn.native = { ...turn.native!, runId };
      tx.meta.lastPickupAt = tx.now;
      if (turn.state === "queued") await tx.setState(turn, "accepted");
      else await tx.save(turn);
    });
    return undefined;
  }

  /** Brings the turn up to date with its run. True when there is nothing more to wait for. */
  async #check(turnId: string): Promise<boolean> {
    const { native, state } = await this.#journal.write((tx) => tx.requireTurn(turnId));
    if (isFinal(state) || native === undefined || native.runId === "") return true;
    const path = `/v1/runs/${encodeURIComponent(native.runId)}`;
    let run: Json;
    try {
      run = await this.#api.call("GET", path);
    } catch (error) {
      if (!(error instanceof HermesError) || error.status !== 404) throw error;
      run = { status: "forgotten" };
    }
    const { settled, answers } = await this.#journal.write((tx) => this.#apply(tx, turnId, run));
    if (settled) this.#following.get(turnId)?.stream.abort();

    // After a crash Hermes holds the session until someone accepts that the run
    // is lost. This does not run it again; it lets the next turn start.
    if (run.status === "unknown") {
      await this.#api.call("POST", `${path}/resolve-unknown`, { admission_id: run.admission_id, execution_generation: run.execution_generation }).catch(unlessRefused);
    }
    for (const { requestKey, answer, generation, kind } of answers) {
      const body = { request_id: requestKey, execution_generation: generation, [kind === "approval" ? "choice" : "answer"]: answer };
      // A refusal means that the question is over: it timed out, or was answered in Hermes.
      await this.#api.call("POST", `${path}/${kind}`, body).catch(unlessRefused);
      await this.#journal.write(async (tx) => {
        const known = (await tx.requests(turnId)).find((candidate) => candidate.requestKey === `${kind}:${requestKey}`);
        if (known !== undefined) await tx.saveRequest({ ...known, delivered: true });
      });
    }
    return settled;
  }

  async #apply(tx: JournalTx, turnId: string, run: Json): Promise<{ settled: boolean; answers: Answer[] }> {
    const over = { settled: true, answers: [] };
    const turn = await tx.requireTurn(turnId);
    if (isFinal(turn.state)) return over;
    const output = typeof run.output === "string" && run.output !== "" ? run.output : undefined;
    const uncertain = async (message: string) => {
      await tx.setState(turn, "uncertain", { code: "outcome_unknown", message });
      return over;
    };
    switch (run.status) {
      case "completed":
        await tx.end(turn, "completed", output ?? "");
        return over;
      case "failed":
        // Also a run that used up its budget: it has a usable but incomplete answer.
        await tx.end(turn, "failed", output, { code: "provider_error", message: typeof run.error === "string" ? `Hermes: ${run.error}` : "Hermes did not finish the request." });
        return over;
      case "cancelled":
      case "interrupted":
        // Hermes says "cancelled" for a stop, but also for a run cut off by its
        // own restart. Without a stop from here, it may have acted first.
        if (turn.native?.stopping !== true && run.execution_generation !== null) return uncertain("Hermes ended this run before it was finished.");
        await tx.setState(turn, "cancelled");
        return over;
      case "unknown":
        return uncertain("Hermes stopped during this run, and does not know how far it came.");
      case "forgotten":
        return uncertain("Hermes no longer knows this run.");
      case "queued":
        return { settled: false, answers: [] };
      default:
        break;
    }
    const pending = (Array.isArray(run.pending_controls) ? run.pending_controls : []).map(record);
    const answers: Answer[] = [];
    const known = await tx.requests(turnId);
    for (const control of pending) {
      const requestKey = `${String(control.kind)}:${String(control.prompt_id)}`;
      const earlier = known.find((candidate) => candidate.requestKey === requestKey);
      if (earlier === undefined) {
        const request = { requestId: `request_${crypto.randomUUID()}`, turnId, threadId: turn.threadId, ...questionOf(control) };
        await tx.saveRequest({ request, requestKey });
        await tx.emit(turn, { type: "request.opened", request });
      } else if (earlier.response !== undefined && earlier.delivered !== true) {
        const { answer } = earlier.response;
        const kind = isApproval(earlier) ? "approval" : "clarify";
        const text = "text" in answer ? answer.text : kind === "approval" ? answer.optionId : earlier.request.options!.find(({ optionId }) => optionId === answer.optionId)!.label;
        answers.push({ requestKey: String(control.prompt_id), answer: text, generation: control.execution_generation, kind });
      }
    }
    for (const earlier of known) {
      if (earlier.response !== undefined || earlier.withdrawn === true) continue;
      if (pending.some((control) => earlier.requestKey === `${String(control.kind)}:${String(control.prompt_id)}`)) continue;
      await tx.saveRequest({ ...earlier, withdrawn: true });
      await tx.emit(turn, { type: "request.resolved", requestId: earlier.request.requestId, outcome: "withdrawn" });
    }
    await tx.setState(turn, (await waits(tx, turn)) ? "waiting_input" : "working");
    return { settled: false, answers };
  }

  /** Publishes live text until the stream ends, for whatever reason. */
  async #listen(turnId: string, signal: AbortSignal): Promise<void> {
    const { native, threadId } = await this.#journal.write((tx) => tx.requireTurn(turnId));
    const ended = new AbortController();
    void this.#watch(turnId, ended.signal);
    let text = "";
    try {
      for await (const event of this.#api.events(native!.runId, signal)) {
        const name = String(event.event);
        if (name === "message.delta") {
          if (text === "") await this.#check(turnId);
          text += typeof event.delta === "string" ? event.delta : "";
          if (!signal.aborted && text !== "") this.#journal.partial({ turnId, threadId }, text);
          // What the assistant says before it uses a tool is not part of the answer.
        } else if (name === "tool.started") text = "";
        else if (/^(approval|clarify)\./.test(name)) await this.#check(turnId);
      }
    } catch {
      // Too old, or the connection broke. The status, read next, decides.
    } finally {
      ended.abort();
    }
  }

  /** Looks at the run now and then: Hermes sends no event when a run starts, and one can be missed. */
  async #watch(turnId: string, ended: AbortSignal): Promise<void> {
    for (let look = 0; ; look++) {
      await this.#sleep(look < 5 ? 1000 : 15_000, ended);
      if (ended.aborted || this.#closing.signal.aborted) return;
      if (await this.#check(turnId).catch(() => false)) return;
    }
  }

  async #update(turnId: string, change: (native: Native) => Native): Promise<void> {
    await this.#journal.write(async (tx) => {
      const turn = await tx.requireTurn(turnId);
      turn.native = change(turn.native!);
      await tx.save(turn);
    });
  }

  /** Ends early, without an error, when the connection closes or `until` is aborted. */
  #sleep(ms: number, until?: AbortSignal): Promise<void> {
    const signal = until === undefined ? this.#closing.signal : AbortSignal.any([this.#closing.signal, until]);
    return new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done);
    });
  }

  /** Host ids can hold characters or details that do not belong at Hermes. */
  async #hash(kind: string, id: string): Promise<string> {
    return (await sha256Hex(new TextEncoder().encode(JSON.stringify([this.#options.connectionId, kind, id])))).slice(0, 32);
  }
}

interface Answer {
  requestKey: string;
  answer: string;
  generation: unknown;
  kind: "approval" | "clarify";
}

const isApproval = (known: RequestRecord): boolean => known.requestKey.startsWith("approval:");

const waits = async (tx: JournalTx, turn: TurnRecord): Promise<boolean> => (await tx.requests(turn.turnId)).some(({ response, withdrawn }) => response === undefined && withdrawn !== true);

function questionOf(control: Json): { question: string; options?: InputOption[] } {
  const choices = (Array.isArray(control.choices) ? control.choices : []).filter((choice): choice is string => typeof choice === "string" && choice !== "");
  const lines = (control.kind === "approval" ? [control.description, control.command] : [control.question]).filter((line) => typeof line === "string" && line !== "");
  const options = control.kind === "approval" ? choices.map((choice) => ({ optionId: choice, label: APPROVALS[choice] ?? choice })) : choices.map((label, index) => ({ optionId: String(index + 1), label }));
  return { question: lines.join("\n") || "Hermes asks for a decision.", ...(options.length === 0 ? {} : { options }) };
}

/** Lets a refusal pass, and throws when no answer came or it may be different later. */
function unlessRefused(error: unknown): void {
  if (!(error instanceof HermesError) || error.status >= 429 || error.status === 401) throw error;
}
