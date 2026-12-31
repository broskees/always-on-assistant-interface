// The durable record of one connection: turns, messages and events. Adapters
// change state only through `Journal.write`, so a state change and the events
// that report it are always stored together.

import { aaiError } from "./aai-error.ts";
import type { AssistantEvent, StoredEvent } from "./generated/events.ts";
import type { InputAnswer, InputRequest } from "./generated/request.ts";
import type { ErrorData } from "./generated/errors.ts";
import { OutboundMessageSchema } from "./generated/turn.ts";
import type { OutboundMessage, Receipt, TurnState } from "./generated/turn.ts";
import type { Clock, Store, StoreTransaction } from "./runtime.ts";

export interface Claim {
  claimId: string;
  routeId?: string;
  requestKey?: string;
  /** Absent while the turn waits for a person: that wait has no deadline. */
  expiresAt?: number;
}

export interface TurnRecord {
  turnId: string;
  threadId: string;
  /** Position in the queue. */
  order: number;
  state: TurnState;
  messages: OutboundMessage[];
  /** How many of `messages` the assistant has been given. */
  seen: number;
  claim?: Claim;
  /** Set once a wake was tried for the current wait. */
  wake?: "accepted" | "rejected" | "uncertain";
  finalText?: string;
  /** What a direct adapter needs to find the turn at the provider again. */
  native?: {
    sessionKey: string;
    /** Empty while the provider has yet to name the run. */
    runId: string;
    /** True from just before the first attempt to send it. */
    submitted: boolean;
    submittedAt?: number;
    /** A stop was asked for, but not confirmed when this was stored. */
    stopping?: boolean;
  };
}

export interface RequestRecord {
  request: InputRequest;
  requestKey: string;
  response?: { responseKey: string; answer: InputAnswer };
  withdrawn?: boolean;
  /** True once the assistant received the answer. */
  delivered?: boolean;
}

export interface Meta {
  cursor: number;
  order: number;
  revoked?: boolean;
  /** The only thread of a `single_bound` connection. */
  boundThread?: string;
  lastPickupAt?: number;
}

const FINAL_STATES: ReadonlySet<TurnState> = new Set(["completed", "failed", "cancelled"]);
export const isFinal = (state: TurnState): boolean => FINAL_STATES.has(state);

const pad = (value: number): string => String(value).padStart(16, "0");
const part = encodeURIComponent;

type WithoutBase<E> = E extends unknown ? Omit<E, "cursor" | "at" | "threadId" | "turnId"> : never;

/** Typed access to the records inside one transaction. */
export class JournalTx {
  readonly #tx: StoreTransaction;
  readonly now: number;
  readonly meta: Meta;
  /** Turns that reached a final state in this transaction. */
  readonly ended: string[] = [];

  constructor(tx: StoreTransaction, now: number, meta: Meta) {
    this.#tx = tx;
    this.now = now;
    this.meta = meta;
  }

  requireOpen(): void {
    if (this.meta.revoked === true) throw aaiError("connection_closed", "This connection was disconnected.");
  }

  async turn(turnId: string): Promise<TurnRecord | undefined> {
    return (await this.#tx.get(`turn/${part(turnId)}`)) as TurnRecord | undefined;
  }

  async requireTurn(turnId: string): Promise<TurnRecord> {
    const turn = await this.turn(turnId);
    if (turn === undefined) throw aaiError("turn_not_found", `There is no turn "${turnId}" on this connection.`);
    return turn;
  }

  async save(turn: TurnRecord): Promise<void> {
    await this.#tx.put(`turn/${part(turn.turnId)}`, turn);
  }

  /** Turns that are not final, oldest first. */
  async openTurns(): Promise<TurnRecord[]> {
    const turns: TurnRecord[] = [];
    for (const { value } of await this.#tx.list("open/")) turns.push(await this.requireTurn(value as string));
    return turns;
  }

  /** Stores the turn with a new state and reports it. No event when the state is unchanged. */
  async setState(turn: TurnRecord, state: TurnState, error?: ErrorData): Promise<void> {
    if (turn.state !== state) {
      turn.state = state;
      await this.emit(turn, { type: "turn.updated", state, ...(error === undefined ? {} : { error }) });
      if (isFinal(state)) {
        this.ended.push(turn.turnId);
        await this.#tx.delete(`open/${pad(turn.order)}`);
        for (const record of await this.requests(turn.turnId)) {
          if (record.response !== undefined || record.withdrawn === true) continue;
          await this.saveRequest({ ...record, withdrawn: true });
          await this.emit(turn, { type: "request.resolved", requestId: record.request.requestId, outcome: "withdrawn" });
        }
      }
    }
    await this.save(turn);
  }

  /** Ends the turn with its answer, in one step. */
  async end(turn: TurnRecord, state: "completed" | "failed" | "cancelled", text: string | undefined, error?: ErrorData): Promise<void> {
    if (text !== undefined) {
      turn.finalText = text;
      await this.emit(turn, { type: "message.final", text, complete: state === "completed" });
    }
    await this.setState(turn, state, error);
  }

  async emit(turn: { turnId: string; threadId: string }, event: WithoutBase<StoredEvent>): Promise<void> {
    this.meta.cursor += 1;
    const cursor = pad(this.meta.cursor);
    const stored = { ...event, cursor, at: new Date(this.now).toISOString(), threadId: turn.threadId, turnId: turn.turnId };
    await this.#tx.put(`event/${cursor}`, stored);
  }

  async eventsAfter(cursor: string, limit: number): Promise<StoredEvent[]> {
    return (await this.#tx.list("event/", { after: `event/${cursor}`, limit })).map(({ value }) => value as StoredEvent);
  }

  /** Records a message. `turn` is new, or gained a message, unless `receipt.duplicate`. */
  async record(message: OutboundMessage, options: { followUps: boolean }): Promise<{ receipt: Receipt; turn: TurnRecord }> {
    const { threadId, turnId, messageId } = message;
    const receipt = (turn: TurnRecord, duplicate: boolean) => ({ receipt: { threadId, turnId, messageId, state: turn.state, duplicate }, turn });

    const knownTurn = await this.#tx.get(`message/${part(messageId)}`);
    if (knownTurn !== undefined) {
      const turn = await this.requireTurn(knownTurn as string);
      const original = turn.messages.find((candidate) => candidate.messageId === messageId);
      const same = original?.turnId === turnId && original.threadId === threadId && original.text === message.text && original.replyTo === message.replyTo;
      if (!same) throw aaiError("message_conflict", `Message "${messageId}" was already sent with different content.`);
      return receipt(turn, true);
    }

    const stored: OutboundMessage = { threadId, turnId, messageId, text: message.text, ...(message.replyTo === undefined ? {} : { replyTo: message.replyTo }) };
    const existing = await this.turn(turnId);
    if (existing !== undefined) {
      if (existing.threadId !== threadId) throw aaiError("message_conflict", `Turn "${turnId}" belongs to another thread.`);
      if (isFinal(existing.state)) throw aaiError("turn_finished", `Turn "${turnId}" is ${existing.state}. Send the message as a new turn.`);
      if (!options.followUps) throw aaiError("follow_up_unsupported", "This assistant cannot take another message in a running turn. Send it as a new turn.");
      existing.messages.push(stored);
      await this.save(existing);
      await this.#tx.put(`message/${part(messageId)}`, turnId);
      return receipt(existing, false);
    }

    this.meta.order += 1;
    const turn: TurnRecord = { turnId, threadId, order: this.meta.order, state: "queued", messages: [stored], seen: 0 };
    await this.save(turn);
    await this.#tx.put(`message/${part(messageId)}`, turnId);
    await this.#tx.put(`open/${pad(turn.order)}`, turnId);
    await this.emit(turn, { type: "turn.updated", state: "queued" });
    return receipt(turn, false);
  }

  async requests(turnId: string): Promise<RequestRecord[]> {
    const ids = await this.#tx.list(`turn-request/${part(turnId)}/`);
    return Promise.all(ids.map(async ({ value }) => (await this.request(value as string))!));
  }

  async request(requestId: string): Promise<RequestRecord | undefined> {
    return (await this.#tx.get(`request/${part(requestId)}`)) as RequestRecord | undefined;
  }

  async saveRequest(record: RequestRecord): Promise<void> {
    const { requestId, turnId } = record.request;
    await this.#tx.put(`request/${part(requestId)}`, record);
    await this.#tx.put(`turn-request/${part(turnId)}/${part(requestId)}`, requestId);
  }

  /** Free-form records an adapter needs, kept apart from the journal's own. */
  async get(key: string): Promise<unknown> {
    return this.#tx.get(`x/${key}`);
  }
  async put(key: string, value: unknown): Promise<void> {
    await this.#tx.put(`x/${key}`, value);
  }
}

export interface JournalOptions {
  store: Store;
  connectionId: string;
  clock: Clock;
  /** How often `events()` looks for changes made by other processes that share the store. */
  pollMs?: number;
}

export class Journal {
  readonly connectionId: string;
  readonly #options: JournalOptions;
  readonly #waiting = new Set<() => void>();
  readonly #partials = new Map<string, { threadId: string; text: string; version: number }>();
  #partialVersion = 0;
  #closed = false;

  constructor(options: JournalOptions) {
    this.#options = options;
    this.connectionId = options.connectionId;
  }

  get closed(): boolean {
    return this.#closed;
  }

  async write<T>(work: (tx: JournalTx) => Promise<T>): Promise<T> {
    if (this.#closed) throw aaiError("connection_closed", "This connection object was closed.");
    const { store, connectionId, clock } = this.#options;
    let ended: readonly string[] = [];
    let emitted = false;
    const result = await store.transaction(connectionId, async (tx) => {
      const before = (await tx.get("meta")) as Meta | undefined;
      const text = JSON.stringify(before);
      // Read now: the work below changes `before` itself.
      const cursor = before?.cursor ?? 0;
      const journal = new JournalTx(tx, clock.now(), before ?? { cursor: 0, order: 0 });
      const value = await work(journal);
      if (JSON.stringify(journal.meta) !== text) await tx.put("meta", journal.meta);
      ended = journal.ended;
      emitted = journal.meta.cursor !== cursor;
      return value;
    });
    for (const turnId of ended) this.#partials.delete(turnId);
    if (emitted) this.#wake();
    return result;
  }

  /** Publishes live text. Not stored; slow readers get only the newest snapshot. */
  partial(turn: { turnId: string; threadId: string }, text: string): void {
    this.#partials.set(turn.turnId, { threadId: turn.threadId, text, version: ++this.#partialVersion });
    this.#wake();
  }

  /** `maintain` runs before each look at the log, so time-based changes appear without another call. */
  async *events(after: string | undefined, signal?: AbortSignal, maintain?: () => Promise<void>): AsyncGenerator<AssistantEvent> {
    let cursor = after ?? pad(0);
    let version = 0;
    const stopped = (): boolean => this.#closed || signal?.aborted === true;
    while (!stopped()) {
      const changed = this.#nextChange(signal);
      if (maintain !== undefined) await maintain();
      if (stopped()) return;
      const batch = await this.#options.store.transaction(this.connectionId, (tx) =>
        new JournalTx(tx, 0, { cursor: 0, order: 0 }).eventsAfter(cursor, 100),
      );
      for (const event of batch) {
        yield event;
        cursor = event.cursor;
      }
      if (batch.length > 0) continue;
      const fresh = [...this.#partials].filter(([, partial]) => partial.version > version);
      version = this.#partialVersion;
      for (const [turnId, { threadId, text }] of fresh) yield { type: "message.partial", threadId, turnId, text };
      if (fresh.length === 0) await changed;
    }
  }

  close(): void {
    this.#closed = true;
    this.#wake();
  }

  #wake(): void {
    for (const resolve of [...this.#waiting]) resolve();
  }

  #nextChange(signal: AbortSignal | undefined): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        this.#waiting.delete(done);
        resolve();
      };
      const timer = setTimeout(done, this.#options.pollMs ?? 1000);
      this.#waiting.add(done);
      signal?.addEventListener("abort", done);
    });
  }
}

/** Rejects anything that is not a valid message before it is stored. */
export function parseMessage(message: OutboundMessage): OutboundMessage {
  return OutboundMessageSchema.parse(message);
}
