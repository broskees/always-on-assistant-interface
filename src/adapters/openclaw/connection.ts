// The direct adapter for OpenClaw. Each host thread gets its own Gateway
// session, and each turn is one Gateway run whose id AAI chooses. Sending again
// with that id is safe by the Gateway's contract ("never runs a recorded
// message twice, even after a restart"), so recovery is: send again, then read
// the history when the run is already over.
//
// Turns of one thread are sent one at a time. The Gateway would otherwise steer
// a second message into the running reply, and that turn would get no answer.

import { aaiError } from "../../aai-error.ts";
import type { ConnectionInfo } from "../../generated/connection.ts";
import type { OutboundMessage, StopReceipt } from "../../generated/turn.ts";
import { sha256Hex } from "../../hash.ts";
import { Journal, isFinal, parseMessage } from "../../journal.ts";
import type { TurnRecord } from "../../journal.ts";
import { systemClock } from "../../runtime.ts";
import type { AssistantConnection, Clock, Store } from "../../runtime.ts";
import type { DeviceIdentity } from "./device.ts";
import { GatewayClient, GatewayError, record } from "./gateway-client.ts";

export interface OpenClawOptions {
  connectionId: string;
  store: Store;
  /** The Gateway's WebSocket address. Use `wss:` for anything but this machine. */
  url: string;
  auth: { token?: string; password?: string };
  /** From `createDeviceIdentity()`, kept by the host. The Gateway ignores scopes from most clients without one. */
  device?: DeviceIdentity;
  /** Called when the Gateway issues a device token. Store it as a secret and pass it as `auth.token` later. */
  onDeviceToken?: (token: string) => void;
  /** The OpenClaw agent to talk to. Default `main`. */
  agentId?: string;
  clock?: Clock;
  pollMs?: number;
  requestTimeoutMs?: number;
  maxBackoffMs?: number;
}

type Native = NonNullable<TurnRecord["native"]>;

/** Opens a connection, or reopens one that the store already knows, and starts connecting in the background. */
export async function openOpenClaw(options: OpenClawOptions): Promise<AssistantConnection> {
  const connection = new OpenClawConnection(options);
  await connection.start();
  return connection;
}

class OpenClawConnection implements AssistantConnection {
  readonly #options: OpenClawOptions;
  readonly #journal: Journal;
  readonly #client: GatewayClient;
  /** Runs this connection follows, by run id. */
  readonly #runs = new Map<string, { turnId: string; threadId: string; sessionKey: string; text: string }>();
  /** Turns already sent or checked since the last (re)connect. */
  readonly #settled = new Set<string>();
  readonly #submitting = new Map<string, Promise<void>>();
  /** Gateway events are applied in order, one at a time. */
  #eventTail: Promise<void> = Promise.resolve();
  #retry: ReturnType<typeof setTimeout> | undefined;

  constructor(options: OpenClawOptions) {
    this.#options = options;
    this.#journal = new Journal({
      store: options.store,
      connectionId: options.connectionId,
      clock: options.clock ?? systemClock,
      ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
    });
    const { url, auth, device, onDeviceToken, requestTimeoutMs, maxBackoffMs } = options;
    this.#client = new GatewayClient({
      url,
      auth,
      ...(device === undefined ? {} : { device }),
      ...(onDeviceToken === undefined ? {} : { onDeviceToken }),
      ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
      ...(maxBackoffMs === undefined ? {} : { maxBackoffMs }),
      onConnected: () => {
        this.#settled.clear();
        this.#advance();
      },
      onEvent: (event, payload) => {
        if (event !== "chat") return;
        this.#eventTail = this.#eventTail.then(() => this.#onChat(payload)).catch(() => {
          // An event was lost on the way to the store. Check every open turn again.
          this.#settled.clear();
          this.#retryLater();
        });
      },
    });
  }

  async start(): Promise<void> {
    const revoked = await this.#journal.write(async (tx) => tx.meta.revoked === true);
    if (revoked) this.#client.close();
    else this.#client.open();
  }

  async describe(): Promise<ConnectionInfo> {
    const meta = await this.#journal.write(async (tx) => tx.meta);
    const { status } = this.#client;
    const reachability = meta.revoked === true ? "revoked" : status.state === "connected" ? "reachable" : status.state === "connecting" ? "unknown" : "unreachable";
    return {
      protocolVersion: "0.1",
      connectionId: this.#options.connectionId,
      adapter: "openclaw",
      reachability,
      ...(status.state === "disconnected" ? { reason: status.reason } : {}),
      pickup: {
        mode: "direct",
        available: reachability === "reachable",
        ...(meta.lastPickupAt === undefined ? {} : { lastPickupAt: new Date(meta.lastPickupAt).toISOString() }),
      },
      // Sessions are separate conversations, but one agent shares its memory and workspace between them.
      conversations: { threadRouting: "dynamic_session_keys", callerAuth: "none", contextIsolation: "shared_provider_state" },
      execution: { maxActiveTurns: 1, stop: "provider", followUps: false, partialText: true, inputRequests: false },
      hostTools: { available: false, scoping: "none" },
    };
  }

  async send(input: OutboundMessage) {
    const message = parseMessage(input);
    // Hashed: host ids can hold characters or details that do not belong at the
    // Gateway. The connection is part of the run id because the Gateway tracks
    // runs across all sessions, so equal ids of two connections would collide.
    const sessionKey = `agent:${this.#options.agentId ?? "main"}:aai-${await this.#hash("thread", message.threadId)}`;
    const runId = `aai-${await this.#hash("message", message.messageId)}`;
    const { receipt } = await this.#journal.write(async (tx) => {
      tx.requireOpen();
      const recorded = await tx.record(message, { followUps: false });
      if (!recorded.receipt.duplicate) {
        recorded.turn.native = { sessionKey, runId, submitted: false };
        await tx.save(recorded.turn);
      }
      return recorded;
    });
    this.#advance();
    return receipt;
  }

  async respond(): Promise<never> {
    throw aaiError("input_unsupported", "OpenClaw asks its questions as normal messages. Answer with a new turn.");
  }

  events(after?: string, signal?: AbortSignal) {
    return this.#journal.events(after, signal);
  }

  async cancel(turnId: string): Promise<StopReceipt> {
    // A send in flight could start the run right after an abort that found nothing.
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

    let stopped: boolean;
    try {
      stopped = (await this.#client.request("chat.abort", { sessionKey: native.sessionKey, runId: native.runId })).aborted === true;
    } catch (error) {
      if (error instanceof GatewayError) throw aaiError("provider_error", `The Gateway could not stop the turn: ${error.message}`);
      throw aaiError("unreachable", "The Gateway did not confirm the stop. The assistant may still be working.", true);
    }
    // The run may have ended just before the abort: let its last event land first.
    await this.#eventTail;
    if (!stopped) await this.#reconcile(turnId, native);
    const result = await this.#journal.write(async (tx): Promise<StopReceipt["result"]> => {
      const turn = await tx.requireTurn(turnId);
      if (stopped) {
        if (!isFinal(turn.state)) await tx.end(turn, "cancelled", this.#runs.get(native.runId)?.text || undefined);
        return turn.state === "cancelled" ? "provider_stopped" : "already_finished";
      }
      return isFinal(turn.state) ? "already_finished" : "stop_requested";
    });
    this.#advance();
    return { turnId, result };
  }

  async disconnect(): Promise<void> {
    const open = await this.#journal.write(async (tx) => {
      tx.meta.revoked = true;
      const turns = await tx.openTurns();
      for (const turn of turns) await tx.setState(turn, "cancelled");
      return turns;
    });
    // Best effort: the relationship is over whether or not the Gateway answers.
    await Promise.allSettled(
      open.flatMap(({ native }) => (native?.submitted === true ? [this.#client.request("chat.abort", { sessionKey: native.sessionKey, runId: native.runId })] : [])),
    );
    this.#client.close();
  }

  async close(): Promise<void> {
    clearTimeout(this.#retry);
    this.#client.close();
    await Promise.allSettled([...this.#submitting.values(), this.#eventTail]);
    clearTimeout(this.#retry);
    this.#journal.close();
  }

  // --- sending -------------------------------------------------------------

  /** Moves every thread forward: sends its next turn, or checks one sent before the last reconnect. */
  #advance(): void {
    void this.#advanceAll().catch(() => this.#retryLater());
  }

  async #advanceAll(): Promise<void> {
    if (this.#client.status.state !== "connected" || this.#journal.closed) return;
    const turns = await this.#journal.write((tx) => tx.openTurns());
    const busy = new Set<string>();
    for (const turn of turns) {
      const { turnId, threadId, native, state } = turn;
      if (native === undefined) continue;
      if (state !== "uncertain") {
        if (busy.has(threadId)) continue;
        busy.add(threadId);
      }
      if (!this.#runs.has(native.runId)) this.#runs.set(native.runId, { turnId, threadId, sessionKey: native.sessionKey, text: "" });
      if (this.#settled.has(turnId) || this.#submitting.has(turnId)) continue;
      const task = (state === "uncertain" ? this.#reconcile(turnId, native) : this.#submit(turn, native))
        .then(() => void this.#settled.add(turnId))
        .catch((error: unknown) => this.#retryLater(error instanceof GatewayError ? error.retryAfterMs : undefined))
        .finally(() => this.#submitting.delete(turnId));
      this.#submitting.set(turnId, task);
    }
  }

  #retryLater(delayMs = 1000): void {
    clearTimeout(this.#retry);
    if (this.#client.status.state !== "closed") this.#retry = setTimeout(() => this.#advance(), delayMs);
  }

  /** Sends the turn. Throws when it should be tried again with the same run id. */
  async #submit(turn: TurnRecord, native: Native): Promise<void> {
    const { turnId } = turn;
    const { sessionKey, runId, submitted: sentBefore } = native;
    // Stored first: after a crash, `submitted` means "may have started".
    const proceed = await this.#journal.write(async (tx) => {
      const current = await tx.requireTurn(turnId);
      if (isFinal(current.state)) return false;
      current.native = { ...current.native!, submitted: true };
      await tx.save(current);
      return true;
    });
    if (!proceed) return;

    let status: unknown;
    try {
      await this.#client.request("sessions.messages.subscribe", { key: sessionKey });
      ({ status } = await this.#client.request("chat.send", { sessionKey, message: turn.messages[0]!.text, idempotencyKey: runId, queueMode: "followup" }));
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error;
      if (error.retryable) {
        // Not recorded by the Gateway, so the turn can still be withdrawn.
        if (!sentBefore) await this.#update(turnId, (current) => void (current.native = { ...native, submitted: false }));
        throw error;
      }
      const refused = error.details.reason === "chat-input-failed" || (!sentBefore && (error.code === "INVALID_REQUEST" || error.code === "FORBIDDEN"));
      await this.#journal.write(async (tx) => {
        const current = await tx.requireTurn(turnId);
        const data = { code: "provider_error" as const, message: `OpenClaw: ${error.message}` };
        if (!isFinal(current.state)) await tx.setState(current, refused ? "failed" : "uncertain", data);
      });
      this.#advance();
      return;
    }
    await this.#journal.write(async (tx) => {
      const current = await tx.requireTurn(turnId);
      if (current.state !== "queued") return;
      tx.meta.lastPickupAt = tx.now;
      await tx.setState(current, "accepted");
    });
    // "ok": the Gateway already knows this message and is not running it now.
    if (status === "ok") await this.#reconcile(turnId, native);
  }

  /** Finds out from the history what became of a turn whose events were missed. */
  async #reconcile(turnId: string, native: Native): Promise<void> {
    const { reply, running } = await this.#lookUp(native);
    await this.#journal.write(async (tx) => {
      const turn = await tx.requireTurn(turnId);
      if (isFinal(turn.state)) return;
      if (reply !== undefined) await tx.end(turn, "completed", messageText(reply));
      // Not running and no answer: it may have acted before it stopped. A
      // restarted Gateway can still pick it up, and then the answer counts.
      else if (!running) await tx.setState(turn, "uncertain");
    });
    this.#advance();
  }

  /**
   * The finished reply to a turn, and whether the turn is still being worked on.
   * The run id is not enough: a restarted Gateway records the interrupted run as
   * aborted and continues it under a new id. But only this connection writes to
   * the session, one turn at a time, so whatever the assistant says between this
   * turn's message and the next one belongs to this turn.
   */
  async #lookUp({ sessionKey, runId }: Native): Promise<{ reply: { [key: string]: unknown } | undefined; running: boolean }> {
    const { messages, sessionInfo } = await this.#client.request("chat.history", { sessionKey, limit: 200 });
    const history = (Array.isArray(messages) ? messages : []).map(record);
    const start = history.findIndex((message) => message.idempotencyKey === `${runId}:user`);
    const rest = start === -1 ? [] : history.slice(start + 1);
    const next = rest.findIndex((message) => message.role === "user");
    const own = next === -1 ? rest : rest.slice(0, next);
    return {
      reply: own.findLast((message) => message.role === "assistant" && (message.stopReason === "stop" || message.stopReason === "length")),
      running: next === -1 && record(sessionInfo).hasActiveRun === true,
    };
  }

  // --- receiving -----------------------------------------------------------

  async #onChat(payload: { [key: string]: unknown }): Promise<void> {
    if (this.#journal.closed) return;
    const run = this.#runs.get(String(payload.runId));
    if (run === undefined) {
      // Maybe a turn that continued under a new id: check the session's open
      // turns, a moment later so that the history has the reply.
      const ended = payload.state === "final" || payload.state === "error" || payload.state === "aborted";
      const open = [...this.#runs.values()].filter(({ sessionKey }) => ended && sessionKey === payload.sessionKey);
      for (const { turnId } of open) this.#settled.delete(turnId);
      if (open.length > 0) this.#retryLater();
      return;
    }
    const { turnId } = run;
    const text = payload.message === undefined ? undefined : messageText(record(payload.message));
    switch (payload.state) {
      case "status":
        await this.#markWorking(turnId);
        return;
      case "delta": {
        const delta = typeof payload.deltaText === "string" ? payload.deltaText : "";
        run.text = text ?? (payload.replace === true ? delta : run.text + delta);
        if ((await this.#markWorking(turnId)) && run.text !== "") this.#journal.partial(run, run.text);
        return;
      }
      case "final": {
        // Some runs end without a message in the event. The history has it.
        let answer = text;
        if (answer === undefined) {
          const { native } = await this.#journal.write((tx) => tx.requireTurn(turnId));
          const { reply } = await this.#lookUp(native!);
          answer = reply === undefined ? "" : messageText(reply);
        }
        await this.#end(turnId, "completed", answer);
        break;
      }
      case "aborted": {
        const { native } = await this.#journal.write((tx) => tx.requireTurn(turnId));
        if (native?.stopping !== true) {
          // Not stopped from here. A Gateway that restarts says this too, and
          // then goes on with the work: the history tells what became of it.
          this.#settled.delete(turnId);
          this.#retryLater();
          return;
        }
        await this.#end(turnId, "cancelled", (text ?? run.text) || undefined);
        break;
      }
      case "error": {
        const message = typeof payload.errorMessage === "string" ? payload.errorMessage : "The reply failed.";
        await this.#end(turnId, "failed", (text ?? run.text) || undefined, `OpenClaw: ${message}`);
        break;
      }
      default:
        return;
    }
    this.#runs.delete(String(payload.runId));
  }

  /** False when the turn is already over. */
  #markWorking(turnId: string): Promise<boolean> {
    return this.#journal.write(async (tx) => {
      const turn = await tx.requireTurn(turnId);
      if (isFinal(turn.state)) return false;
      if (turn.state !== "working") await tx.setState(turn, "working");
      return true;
    });
  }

  async #end(turnId: string, state: "completed" | "failed" | "cancelled", text: string | undefined, error?: string): Promise<void> {
    await this.#journal.write(async (tx) => {
      const turn = await tx.requireTurn(turnId);
      if (!isFinal(turn.state)) await tx.end(turn, state, text, error === undefined ? undefined : { code: "provider_error", message: error });
    });
    this.#advance();
  }

  async #update(turnId: string, change: (turn: TurnRecord) => void): Promise<void> {
    await this.#journal.write(async (tx) => {
      const turn = await tx.requireTurn(turnId);
      change(turn);
      await tx.save(turn);
    });
  }

  async #hash(kind: string, id: string): Promise<string> {
    return (await sha256Hex(new TextEncoder().encode(JSON.stringify([this.#options.connectionId, kind, id])))).slice(0, 32);
  }
}

function messageText(message: { [key: string]: unknown }): string {
  // `openclawDisplayContent` is what the Gateway wants shown, but it is often an
  // empty list beside a full answer in `content`.
  return contentText(message.openclawDisplayContent) || contentText(message.content);
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map(record)
    .flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
    .join("");
}
