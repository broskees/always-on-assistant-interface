// The interfaces a host uses and the services it supplies. Data shapes are
// generated from spec/v1; this file holds only behavior.

import type { ConnectionInfo } from "./generated/connection.ts";
import type { AssistantEvent } from "./generated/events.ts";
import type { InputResponse, ResponseReceipt } from "./generated/request.ts";
import type { HostTool, HostToolResult, ToolScope } from "./generated/tools.ts";
import type { OutboundMessage, Receipt, StopReceipt } from "./generated/turn.ts";

/** One authorized relationship between a host and one always-on assistant. */
export interface AssistantConnection {
  /** What this connection can do now. */
  describe(): Promise<ConnectionInfo>;
  /**
   * Stores the message, then delivers it, waking the assistant when needed.
   * Safe to repeat: the same `messageId` with the same content sends nothing new.
   */
  send(message: OutboundMessage): Promise<Receipt>;
  /** Answers a `request.opened`. Safe to repeat with the same `responseKey`. */
  respond(response: InputResponse): Promise<ResponseReceipt>;
  /**
   * Stored events after `after` (from the start when omitted), then live ones,
   * until `close()` or until `signal` aborts. Delivery is at least once across restarts: save the cursor
   * together with whatever you derive from the event.
   */
  events(after?: string, signal?: AbortSignal): AsyncIterable<AssistantEvent>;
  /** Stops one turn and says what was really stopped. */
  cancel(turnId: string): Promise<StopReceipt>;
  /** Ends the relationship for good: cancels open turns and refuses the assistant from now on. */
  disconnect(): Promise<void>;
  /** Releases local resources, for example at shutdown. Reopening on the same store continues where it stopped. */
  close(): Promise<void>;
}

/** Reads and writes inside one atomic store transaction. */
export interface StoreTransaction {
  get(key: string): Promise<unknown>;
  /** `value` is plain JSON data. */
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  /** Entries whose key starts with `prefix`, in ascending code-unit order of the key. */
  list(prefix: string, options?: { after?: string; limit?: number }): Promise<{ key: string; value: unknown }[]>;
}

/**
 * Durable state, supplied by the host. AAI owns the content of the records and
 * the host owns where they live and how long they are kept.
 */
export interface Store {
  /**
   * Runs `work` with exclusive access to one connection's records. Everything
   * it wrote is committed together, or nothing is when it throws. Transactions
   * on one connection must not overlap, across processes included.
   */
  transaction<T>(connectionId: string, work: (tx: StoreTransaction) => Promise<T>): Promise<T>;
}

/** Wakes an assistant that picks work up from an inbox. */
export interface Notifier {
  /** Names the mechanism, for example `webhook`. */
  readonly strategy: string;
  /** False while waking is known to fail, such as after a subscription expired. */
  available?(): Promise<boolean>;
  /**
   * Says that work is waiting. It carries no message text. Return `uncertain`
   * when the outcome is unknown, such as after a timeout. A wake is not an
   * assignment, so repeating one never duplicates work.
   */
  notify(wake: { connectionId: string; routeId?: string }): Promise<{ status: "accepted" | "rejected" | "uncertain"; detail?: string }>;
}

/**
 * Tools the host lends to the assistant. AAI calls `list` again before every
 * call, so a tool that is no longer listed cannot be used, even when the
 * assistant found it earlier.
 */
export interface HostTools {
  list(scope: ToolScope): Promise<HostTool[]>;
  call(scope: ToolScope, name: string, args: { [key: string]: unknown }): Promise<HostToolResult>;
}

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };
