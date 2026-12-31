// The inbox: for assistants that run at a provider and call the host. The host
// stores a message, wakes the assistant if it can, and the assistant claims
// the turn, works, and finishes it.
//
// A turn is claimed once, ever. When a claim goes quiet past its lease the
// turn becomes `uncertain`; it is never handed to another caller, because the
// first one may still be acting through its own tools.

import { aaiError, toErrorData } from "../aai-error.ts";
import type { ConnectionInfo } from "../generated/connection.ts";
import type { InputAnswer, InputOption } from "../generated/request.ts";
import { InputOptionSchema, InputResponseSchema } from "../generated/request.ts";
import type { HostTool, HostToolResult, ToolScope } from "../generated/tools.ts";
import type { OutboundMessage } from "../generated/turn.ts";
import { Journal, isFinal, parseMessage } from "../journal.ts";
import type { JournalTx, RequestRecord, TurnRecord } from "../journal.ts";
import { systemClock } from "../runtime.ts";
import type { AssistantConnection, Clock, HostTools, Notifier, Store } from "../runtime.ts";

/** Who is calling, as proven by the host's own authentication. */
export interface AssistantCaller {
  /** The route this credential belongs to. Required when routing is `manual_route_binding`. */
  routeId?: string;
}

export interface InboxOptions {
  connectionId: string;
  store: Store;
  /** Reported by `describe()`. Defaults to `inbox`. */
  adapter?: string;
  /**
   * `single_bound` (default): the first thread is the only one, because the host
   * cannot tell the provider's conversations apart. `manual_route_binding`:
   * each conversation has its own credential, and `bindThread` ties threads to them.
   */
  threadRouting?: "single_bound" | "manual_route_binding";
  /** Leave out when a person must start pickup. */
  notifier?: Notifier;
  tools?: HostTools;
  /** How long a claim may stay quiet. Every call with the claim renews it. Default 10 minutes. */
  leaseMs?: number;
  clock?: Clock;
  pollMs?: number;
}

export interface TurnContext {
  claimId: string;
  turnId: string;
  threadId: string;
  /** Every message of the turn, oldest first. Later ones correct earlier ones. */
  messages: { messageId: string; text: string; replyTo?: string }[];
  /** Answered questions. */
  answers: { requestId: string; question: string; answer: InputAnswer }[];
  /** When the claim lapses without another call. */
  expiresAt: string;
}

export type ClaimResult =
  | ({ status: "claimed" | "resumed" } & TurnContext)
  | { status: "empty" }
  | { status: "busy"; reason: string };

export type FinishResult =
  | { status: "finished"; duplicate: boolean; remaining: number }
  | { status: "unread_messages"; messages: TurnContext["messages"] };

/** What the assistant can do. A transport such as MCP exposes these. */
export interface InboxPort {
  readonly hasTools: boolean;
  /** `requestKey` makes a retry return the same claim after a lost response. */
  claimNext(caller: AssistantCaller, input?: { requestKey?: string }): Promise<ClaimResult>;
  getContext(caller: AssistantCaller, input: { claimId: string }): Promise<TurnContext>;
  reportProgress(caller: AssistantCaller, input: { claimId: string; text: string }): Promise<{ unreadMessages: number }>;
  requestInput(
    caller: AssistantCaller,
    input: { claimId: string; requestKey: string; question: string; options?: InputOption[] },
  ): Promise<{ requestId: string; status: "waiting" | "answered"; answer?: InputAnswer }>;
  finish(caller: AssistantCaller, input: { claimId: string; text: string; outcome?: "completed" | "failed" }): Promise<FinishResult>;
  searchTools(caller: AssistantCaller, input: { claimId: string; query?: string }): Promise<{ name: string; description: string }[]>;
  getToolSchema(caller: AssistantCaller, input: { claimId: string; name: string }): Promise<HostTool>;
  /** `callKey` names one intended action. Repeating it returns the first result and never runs the tool twice. */
  callTool(
    caller: AssistantCaller,
    input: { claimId: string; callKey: string; name: string; args?: { [key: string]: unknown } },
  ): Promise<HostToolResult>;
}

export interface InboxConnection extends AssistantConnection {
  readonly port: InboxPort;
  /** Sends a thread's turns to one route. Only with `manual_route_binding`. */
  bindThread(threadId: string, routeId: string): Promise<void>;
  /** Wakes the assistant again for work whose last wake did not get through. */
  notifyPending(): Promise<void>;
  /** Whether the assistant could claim something now, on one route if it has routes. */
  hasWork(routeId?: string): Promise<boolean>;
}

interface ToolCallRecord {
  name: string;
  args: string;
  result?: HostToolResult;
}

/** Opens a connection, or reopens one that the store already knows. */
export async function openInbox(options: InboxOptions): Promise<InboxConnection> {
  const inbox = new Inbox(options);
  await inbox.notifyPending();
  return inbox;
}

const DEFAULT_LEASE_MS = 10 * 60_000;
const HOLDS_SLOT = new Set(["accepted", "working", "waiting_input"]);

class Inbox implements InboxConnection, InboxPort {
  readonly port: InboxPort = this;
  readonly #options: InboxOptions;
  readonly #journal: Journal;
  readonly #leaseMs: number;
  readonly #routed: boolean;
  readonly #background = new Set<Promise<void>>();

  constructor(options: InboxOptions) {
    this.#options = options;
    this.#leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.#routed = options.threadRouting === "manual_route_binding";
    this.#journal = new Journal({
      store: options.store,
      connectionId: options.connectionId,
      clock: options.clock ?? systemClock,
      ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
    });
  }

  get hasTools(): boolean {
    return this.#options.tools !== undefined;
  }

  // --- host side -----------------------------------------------------------

  async describe(): Promise<ConnectionInfo> {
    const { notifier } = this.#options;
    const meta = await this.#journal.write(async (tx) => tx.meta);
    const available = notifier === undefined ? true : ((await notifier.available?.()) ?? true);
    return {
      protocolVersion: "0.1",
      connectionId: this.#options.connectionId,
      adapter: this.#options.adapter ?? "inbox",
      reachability: meta.revoked === true ? "revoked" : "unknown",
      pickup: {
        mode: notifier === undefined ? "manual" : "notified",
        ...(notifier === undefined ? {} : { strategy: notifier.strategy }),
        available,
        ...(meta.lastPickupAt === undefined ? {} : { lastPickupAt: new Date(meta.lastPickupAt).toISOString() }),
      },
      conversations: {
        threadRouting: this.#routed ? "manual_route_binding" : "single_bound",
        callerAuth: this.#routed ? "per_route_verified" : "account_wide",
        contextIsolation: "unknown",
      },
      execution: { maxActiveTurns: 1, stop: "host_access_only", followUps: true, partialText: false, inputRequests: true },
      hostTools: { available: this.hasTools, scoping: !this.hasTools ? "none" : this.#routed ? "route" : "connection" },
    };
  }

  async bindThread(threadId: string, routeId: string): Promise<void> {
    if (!this.#routed) throw aaiError("separate_threads_unsupported", "This connection has one conversation, so threads cannot be bound to routes.");
    await this.#journal.write(async (tx) => {
      tx.requireOpen();
      const bound = await tx.get(routeKey(threadId));
      if (bound !== undefined && bound !== routeId && (await tx.openTurns()).some((turn) => turn.threadId === threadId)) {
        throw aaiError("validation", "This thread has unfinished turns on another route. Finish or cancel them first.");
      }
      await tx.put(routeKey(threadId), routeId);
    });
  }

  async send(input: OutboundMessage) {
    const message = parseMessage(input);
    const { receipt } = await this.#journal.write(async (tx) => {
      tx.requireOpen();
      if (this.#routed) {
        if ((await tx.get(routeKey(message.threadId))) === undefined) {
          throw aaiError("thread_binding_required", "Connect this thread to one of the assistant's conversations first.");
        }
      } else {
        tx.meta.boundThread ??= message.threadId;
        if (tx.meta.boundThread !== message.threadId) {
          throw aaiError("separate_threads_unsupported", "This assistant has one conversation, and another thread already uses it.");
        }
      }
      return tx.record(message, { followUps: true });
    });
    this.#notifyInBackground();
    return receipt;
  }

  async respond(input: Parameters<AssistantConnection["respond"]>[0]) {
    const { requestId, responseKey, answer } = InputResponseSchema.parse(input);
    const duplicate = await this.#journal.write(async (tx) => {
      tx.requireOpen();
      const record = await tx.request(requestId);
      if (record === undefined) throw aaiError("request_not_found", `There is no request "${requestId}".`);
      if (record.response !== undefined) {
        if (record.response.responseKey === responseKey && sameJson(record.response.answer, answer)) return true;
        throw aaiError("request_resolved", "This question was already answered.");
      }
      if (record.withdrawn === true) throw aaiError("request_resolved", "The turn ended before this question was answered.");
      const { options } = record.request;
      if ("optionId" in answer && options?.some((option) => option.optionId === answer.optionId) !== true) {
        throw aaiError("validation", `"${String(answer.optionId)}" is not one of the options.`);
      }
      const turn = await tx.requireTurn(record.request.turnId);
      await tx.saveRequest({ ...record, response: { responseKey, answer } });
      await tx.emit(turn, { type: "request.resolved", requestId, outcome: "answered" });
      // Back in the queue, still under its claim: the assistant has to come and
      // get the answer, and until then there is no lease to run out.
      delete turn.wake;
      await tx.setState(turn, "queued");
      return false;
    });
    this.#notifyInBackground();
    return { requestId, duplicate };
  }

  events(after?: string, signal?: AbortSignal) {
    return this.#journal.events(after, signal, async () => {
      if (await this.#journal.write((tx) => this.#expire(tx))) this.#notifyInBackground();
    });
  }

  async cancel(turnId: string) {
    const result = await this.#journal.write(async (tx) => {
      const turn = await tx.requireTurn(turnId);
      if (isFinal(turn.state)) return "already_finished" as const;
      await tx.setState(turn, "cancelled");
      return turn.claim === undefined ? ("withdrawn" as const) : ("access_revoked" as const);
    });
    this.#notifyInBackground();
    return { turnId, result };
  }

  async disconnect(): Promise<void> {
    await this.#journal.write(async (tx) => {
      tx.meta.revoked = true;
      for (const turn of await tx.openTurns()) await tx.setState(turn, "cancelled");
    });
  }

  async close(): Promise<void> {
    await Promise.all(this.#background);
    this.#journal.close();
  }

  // --- waking --------------------------------------------------------------

  async notifyPending(): Promise<void> {
    await this.#journal.write(async (tx) => {
      for (const turn of await tx.openTurns()) {
        if (turn.state !== "queued" || turn.wake === undefined || turn.wake === "accepted") continue;
        delete turn.wake;
        await tx.save(turn);
      }
    });
    await this.#notify();
  }

  hasWork(routeId?: string): Promise<boolean> {
    return this.#journal.write(async (tx) => {
      if (tx.meta.revoked === true) return false;
      await this.#expire(tx);
      const mine: TurnRecord[] = [];
      for (const turn of await tx.openTurns()) if ((await this.#routeOf(tx, turn)) === routeId) mine.push(turn);
      return !mine.some(({ state }) => HOLDS_SLOT.has(state)) && mine.some(({ state }) => state === "queued");
    });
  }

  #notifyInBackground(): void {
    const task = this.#notify()
      .catch(() => undefined) // Only the store can fail here; notifyPending() and the next open try again.
      .finally(() => this.#background.delete(task));
    this.#background.add(task);
  }

  /** Wakes each route whose next turn can be claimed now and has not been announced. */
  async #notify(): Promise<void> {
    const { notifier, connectionId } = this.#options;
    if (notifier === undefined || this.#journal.closed) return;
    const due = await this.#journal.write(async (tx) => {
      if (tx.meta.revoked === true) return [];
      const next = new Map<string | undefined, TurnRecord>();
      const busy = new Set<string | undefined>();
      for (const turn of await tx.openTurns()) {
        const routeId = await this.#routeOf(tx, turn);
        if (HOLDS_SLOT.has(turn.state)) busy.add(routeId);
        else if (turn.state === "queued" && !next.has(routeId)) next.set(routeId, turn);
      }
      const wakes: { turnId: string; routeId: string | undefined }[] = [];
      for (const [routeId, turn] of next) {
        if (busy.has(routeId) || turn.wake !== undefined) continue;
        // Marked before the call: if this process dies now, the next open wakes again.
        turn.wake = "uncertain";
        await tx.save(turn);
        wakes.push({ turnId: turn.turnId, routeId });
      }
      return wakes;
    });
    await Promise.all(
      due.map(async ({ turnId, routeId }) => {
        const outcome = await notifier
          .notify({ connectionId, ...(routeId === undefined ? {} : { routeId }) })
          .catch(() => ({ status: "uncertain" as const, detail: "The notifier failed." }));
        await this.#journal.write(async (tx) => {
          const turn = await tx.requireTurn(turnId);
          if (turn.state === "queued") {
            turn.wake = outcome.status;
            await tx.save(turn);
          }
          await tx.emit(turn, { type: "delivery.updated", strategy: notifier.strategy, ...outcome });
        });
      }),
    );
  }

  // --- assistant side ------------------------------------------------------

  claimNext(caller: AssistantCaller, input: { requestKey?: string } = {}): Promise<ClaimResult> {
    return this.#journal.write(async (tx): Promise<ClaimResult> => {
      tx.requireOpen();
      const routeId = this.#callerRoute(caller);
      await this.#expire(tx);
      const mine: TurnRecord[] = [];
      for (const turn of await tx.openTurns()) if ((await this.#routeOf(tx, turn)) === routeId) mine.push(turn);

      const active = mine.find((turn) => HOLDS_SLOT.has(turn.state));
      if (active !== undefined) {
        if (input.requestKey !== undefined && active.claim?.requestKey === input.requestKey && active.state !== "waiting_input") {
          return { status: "claimed", ...(await this.#context(tx, active)) };
        }
        const reason = active.state === "waiting_input" ? "The current turn waits for a person's answer." : "Another turn is in progress.";
        return { status: "busy", reason };
      }

      // A turn whose question was answered goes first: it was started first.
      const next = mine.find((turn) => turn.state === "queued" && turn.claim !== undefined) ?? mine.find((turn) => turn.state === "queued");
      if (next === undefined) return { status: "empty" };
      const resumed = next.claim !== undefined;
      next.claim ??= { claimId: `claim_${crypto.randomUUID()}`, ...(routeId === undefined ? {} : { routeId }) };
      if (input.requestKey !== undefined) next.claim.requestKey = input.requestKey;
      if (!resumed) await tx.put(claimKey(next.claim.claimId), next.turnId);
      tx.meta.lastPickupAt = tx.now;
      const context = await this.#context(tx, next);
      await tx.setState(next, resumed ? "working" : "accepted");
      return { status: resumed ? "resumed" : "claimed", ...context };
    });
  }

  getContext(caller: AssistantCaller, input: { claimId: string }): Promise<TurnContext> {
    return this.#withClaim(caller, input.claimId, (tx, turn) => this.#context(tx, turn));
  }

  reportProgress(caller: AssistantCaller, input: { claimId: string; text: string }) {
    return this.#withClaim(caller, input.claimId, async (tx, turn) => {
      await tx.emit(turn, { type: "message.progress", text: input.text });
      return { unreadMessages: turn.messages.length - turn.seen };
    });
  }

  requestInput(caller: AssistantCaller, input: { claimId: string; requestKey: string; question: string; options?: InputOption[] }) {
    input.options?.forEach((option) => InputOptionSchema.parse(option));
    return this.#journal.write(async (tx) => {
      const turn = await this.#claimed(tx, caller, input.claimId);
      const earlier = (await tx.requests(turn.turnId)).find((record) => record.requestKey === input.requestKey);
      if (earlier !== undefined) {
        const { requestId } = earlier.request;
        if (earlier.response === undefined) return { requestId, status: "waiting" as const };
        await this.#activate(tx, turn);
        await tx.saveRequest({ ...earlier, delivered: true });
        return { requestId, status: "answered" as const, answer: earlier.response.answer };
      }
      if (turn.state === "waiting_input") throw aaiError("validation", "This turn already waits for an answer. Ask one question at a time.");
      await this.#activate(tx, turn);
      const { question, options } = input;
      const request = {
        requestId: `request_${crypto.randomUUID()}`,
        turnId: turn.turnId,
        threadId: turn.threadId,
        question,
        ...(options === undefined || options.length === 0 ? {} : { options }),
      };
      await tx.saveRequest({ request, requestKey: input.requestKey });
      await tx.emit(turn, { type: "request.opened", request });
      delete turn.claim!.expiresAt;
      await tx.setState(turn, "waiting_input");
      return { requestId: request.requestId, status: "waiting" as const };
    });
  }

  async finish(caller: AssistantCaller, input: { claimId: string; text: string; outcome?: "completed" | "failed" }): Promise<FinishResult> {
    const outcome = input.outcome ?? "completed";
    const result = await this.#journal.write(async (tx): Promise<FinishResult> => {
      const turn = await this.#claimed(tx, caller, input.claimId, { allowFinal: true });
      if (isFinal(turn.state)) {
        // The response to the first finish was lost: say so instead of failing.
        if (turn.state === outcome && turn.finalText === input.text) return { status: "finished", duplicate: true, remaining: await this.#remaining(tx, turn) };
        throw finished(turn);
      }
      if (turn.seen < turn.messages.length) {
        const messages = turn.messages.slice(turn.seen).map(visible);
        turn.seen = turn.messages.length;
        await tx.save(turn);
        return { status: "unread_messages", messages };
      }
      const error = outcome === "failed" ? { code: "provider_error" as const, message: "The assistant reported that it could not complete the request." } : undefined;
      await tx.end(turn, outcome, input.text, error);
      return { status: "finished", duplicate: false, remaining: await this.#remaining(tx, turn) };
    });
    if (result.status === "finished") this.#notifyInBackground();
    return result;
  }

  // --- host tools ----------------------------------------------------------

  async searchTools(caller: AssistantCaller, input: { claimId: string; query?: string }) {
    const { tools } = await this.#eligibleTools(caller, input.claimId);
    const words = (input.query ?? "").toLowerCase().split(/\s+/).filter((word) => word !== "");
    return tools
      .filter((tool) => words.every((word) => `${tool.name} ${tool.description}`.toLowerCase().includes(word)))
      .map(({ name, description }) => ({ name, description }));
  }

  async getToolSchema(caller: AssistantCaller, input: { claimId: string; name: string }): Promise<HostTool> {
    return requireTool((await this.#eligibleTools(caller, input.claimId)).tools, input.name);
  }

  async callTool(
    caller: AssistantCaller,
    input: { claimId: string; callKey: string; name: string; args?: { [key: string]: unknown } },
  ): Promise<HostToolResult> {
    const args = input.args ?? {};
    const { scope, tools, host } = await this.#eligibleTools(caller, input.claimId);
    const tool = requireTool(tools, input.name);
    if (tool.requiresApproval === true) throw aaiError("approval_required", `"${tool.name}" needs a person's approval, which this version cannot collect.`);

    const key = `tool/${encodeURIComponent(scope.turnId)}/${encodeURIComponent(input.callKey)}`;
    const record: ToolCallRecord = { name: tool.name, args: JSON.stringify(args) };
    // Stored before the tool runs. If this process dies in between, the next
    // call with this key learns that the outcome is unknown.
    const earlier = await this.#withClaim(caller, input.claimId, async (tx) => {
      const known = (await tx.get(key)) as ToolCallRecord | undefined;
      if (known === undefined) await tx.put(key, record);
      return known;
    });
    if (earlier !== undefined) {
      if (earlier.name !== record.name || earlier.args !== record.args) throw aaiError("call_key_conflict", "This callKey was used for a different call.");
      if (earlier.result === undefined) throw aaiError("outcome_unknown", "This call was started and its result is not known. Do not repeat the action; check its effect first.");
      return earlier.result;
    }

    let result: HostToolResult;
    try {
      result = await host.call(scope, tool.name, args);
    } catch (error) {
      const data = toErrorData(error);
      result = { isError: true, text: data.code === "internal" ? "The tool failed, and it may have taken effect." : data.message };
    }
    await this.#journal.write((tx) => tx.put(key, { ...record, result }));
    // The turn may have been stopped while the tool ran: then its result stays here.
    await this.#withClaim(caller, input.claimId, async () => undefined);
    return result;
  }

  async #eligibleTools(caller: AssistantCaller, claimId: string): Promise<{ scope: ToolScope; tools: HostTool[]; host: HostTools }> {
    const host = this.#options.tools;
    if (host === undefined) throw aaiError("tools_unsupported", "This connection lends no tools.");
    const scope = await this.#withClaim(caller, claimId, async (_tx, turn) => ({
      connectionId: this.#options.connectionId,
      threadId: turn.threadId,
      turnId: turn.turnId,
      ...(turn.claim?.routeId === undefined ? {} : { routeId: turn.claim.routeId }),
    }));
    return { scope, tools: await host.list(scope), host };
  }

  // --- claims --------------------------------------------------------------

  /** Runs `work` for a live claim, renewing its lease. */
  #withClaim<T>(caller: AssistantCaller, claimId: string, work: (tx: JournalTx, turn: TurnRecord) => Promise<T>): Promise<T> {
    return this.#journal.write(async (tx) => {
      const turn = await this.#claimed(tx, caller, claimId);
      if (turn.state === "waiting_input") throw aaiError("validation", "This turn waits for a person's answer. Stop here; the answer arrives in a later claim.");
      await this.#activate(tx, turn);
      return work(tx, turn);
    });
  }

  async #claimed(tx: JournalTx, caller: AssistantCaller, claimId: string, options: { allowFinal?: boolean } = {}): Promise<TurnRecord> {
    tx.requireOpen();
    const routeId = this.#callerRoute(caller);
    await this.#expire(tx);
    const turnId = await tx.get(claimKey(claimId));
    const turn = turnId === undefined ? undefined : await tx.turn(turnId as string);
    // One error for "unknown" and "someone else's", so a caller cannot probe.
    if (turn === undefined || turn.claim?.claimId !== claimId || turn.claim.routeId !== routeId) {
      throw aaiError("claim_invalid", "This claim is not valid here. Call claim_next to get work.");
    }
    if (isFinal(turn.state) && options.allowFinal !== true) throw finished(turn);
    return turn;
  }

  /** Marks the turn as being worked on. A lapsed claim comes back only when nothing else took its place. */
  async #activate(tx: JournalTx, turn: TurnRecord): Promise<void> {
    if (turn.state === "uncertain") {
      for (const other of await tx.openTurns()) {
        if (HOLDS_SLOT.has(other.state) && (await this.#routeOf(tx, other)) === turn.claim?.routeId) {
          throw aaiError("claim_expired", "This claim lapsed and another turn has started. You can only finish this one.");
        }
      }
    }
    turn.claim!.expiresAt = tx.now + this.#leaseMs;
    await tx.setState(turn, "working");
  }

  /** Everything the assistant needs, marked as read. Renews the lease. */
  async #context(tx: JournalTx, turn: TurnRecord): Promise<TurnContext> {
    const answered = (await tx.requests(turn.turnId)).filter((record): record is Required<RequestRecord> => record.response !== undefined);
    for (const record of answered) if (record.delivered !== true) await tx.saveRequest({ ...record, delivered: true });
    turn.seen = turn.messages.length;
    const expiresAt = tx.now + this.#leaseMs;
    turn.claim!.expiresAt = expiresAt;
    await tx.save(turn);
    return {
      claimId: turn.claim!.claimId,
      turnId: turn.turnId,
      threadId: turn.threadId,
      messages: turn.messages.map(visible),
      answers: answered.map(({ request, response }) => ({ requestId: request.requestId, question: request.question, answer: response.answer })),
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  /** Moves lapsed claims to `uncertain`. True when one did. */
  async #expire(tx: JournalTx): Promise<boolean> {
    let any = false;
    for (const turn of await tx.openTurns()) {
      if (turn.state !== "accepted" && turn.state !== "working") continue;
      if (turn.claim?.expiresAt === undefined || turn.claim.expiresAt > tx.now) continue;
      await tx.setState(turn, "uncertain");
      any = true;
    }
    return any;
  }

  #callerRoute(caller: AssistantCaller): string | undefined {
    if (!this.#routed) return undefined;
    if (caller.routeId === undefined) throw aaiError("claim_invalid", "This credential is not tied to a conversation.");
    return caller.routeId;
  }

  async #routeOf(tx: JournalTx, turn: TurnRecord): Promise<string | undefined> {
    if (!this.#routed) return undefined;
    return turn.claim?.routeId ?? ((await tx.get(routeKey(turn.threadId))) as string | undefined);
  }

  async #remaining(tx: JournalTx, ended: TurnRecord): Promise<number> {
    let count = 0;
    for (const turn of await tx.openTurns()) if (turn.state === "queued" && (await this.#routeOf(tx, turn)) === ended.claim?.routeId) count += 1;
    return count;
  }
}

const routeKey = (threadId: string): string => `route/${encodeURIComponent(threadId)}`;
const claimKey = (claimId: string): string => `claim/${encodeURIComponent(claimId)}`;
const sameJson = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);

function visible({ messageId, text, replyTo }: OutboundMessage): TurnContext["messages"][number] {
  return { messageId, text, ...(replyTo === undefined ? {} : { replyTo }) };
}

function finished(turn: TurnRecord) {
  const why = turn.state === "cancelled" ? "was stopped by the user. Do no more work on it" : `is already ${turn.state}`;
  return aaiError("turn_finished", `This turn ${why}.`);
}

function requireTool(tools: HostTool[], name: string): HostTool {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw aaiError("tool_not_available", `"${name}" is not available for this turn.`);
  return tool;
}
