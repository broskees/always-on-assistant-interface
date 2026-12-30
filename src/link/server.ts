// The half that runs in the app. It looks like any other connection and keeps
// nothing durable: the store is with the client, beside the assistant.

import { AaiError, aaiError } from "../aai-error.ts";
import { ConnectionInfoSchema } from "../generated/connection.ts";
import type { ConnectionInfo } from "../generated/connection.ts";
import { ErrorDataSchema } from "../generated/errors.ts";
import type { AssistantEvent } from "../generated/events.ts";
import { LinkEventsResultSchema } from "../generated/link.ts";
import type { LinkFrame } from "../generated/link.ts";
import { ResponseReceiptSchema } from "../generated/request.ts";
import type { InputResponse } from "../generated/request.ts";
import { ReceiptSchema, StopReceiptSchema } from "../generated/turn.ts";
import type { OutboundMessage } from "../generated/turn.ts";
import type { AssistantConnection } from "../runtime.ts";
import type { Validator } from "../validation.ts";
import { LINK_PROTOCOL, LinkSlot } from "./protocol.ts";
import type { Link, SendFrame } from "./protocol.ts";

export type { Link, SendFrame } from "./protocol.ts";

export interface RemoteConnectionOptions {
  /** How long a call may take, reconnecting included. Default 30 seconds. */
  timeoutMs?: number;
}

/**
 * The connection that `serveConnection` serves at the other end. Calls wait for
 * the link and carry on over the next one when it drops. After `timeoutMs` they
 * throw `unreachable` when nothing was sent, or `outcome_unknown` when the
 * answer is missing. Both are retryable: repeat the call with the same ids.
 */
export interface RemoteConnection extends AssistantConnection {
  /** Uses a new link, in place of the previous one. Authenticate the client first. Does nothing once closed. */
  attach(send: SendFrame): Link;
}

interface Pending {
  frame: LinkFrame;
  sent: boolean;
  settle(result: { value: unknown } | { error: AaiError } | "closed"): void;
}

/** A request for events is repeated when it stays unanswered this long. */
const REPEAT_MS = 60_000;

export function createRemoteConnection(options: RemoteConnectionOptions = {}): RemoteConnection {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const pending = new Map<string, Pending>();
  let ready = false;
  let session: string | undefined;
  let closed = false;
  let mismatch: AaiError | undefined;
  let lastInfo: ConnectionInfo | undefined;

  const transmit = (call: Pending): void => {
    if (!ready) return;
    call.sent = true;
    slot.send(call.frame);
  };

  const slot: LinkSlot = new LinkSlot({
    hello: () => ({ type: "hello", protocol: LINK_PROTOCOL }),
    onFrame(frame) {
      if (frame.type === "hello") {
        if (ready && frame.session !== undefined && frame.session === session) return;
        session = frame.session;
        ready = frame.protocol === LINK_PROTOCOL;
        mismatch = ready ? undefined : new AaiError({ code: "unreachable", message: `The client uses link version ${frame.protocol} and this app uses ${LINK_PROTOCOL}. Update the older one.`, retryable: false });
        for (const call of [...pending.values()]) {
          if (mismatch === undefined) transmit(call);
          else call.settle({ error: mismatch });
        }
      } else if (frame.type === "result" || frame.type === "error") {
        slot.send({ type: "ack", id: frame.id });
        const call = pending.get(frame.id);
        if (call === undefined) return;
        if (frame.type === "result") call.settle({ value: frame.result });
        else if (ErrorDataSchema.is(frame.error)) call.settle({ error: new AaiError(frame.error) });
        else call.settle({ error: aaiError("provider_error", "The client reported an error that this version does not know.") });
      }
    },
    onDetach() {
      ready = false;
    },
  });

  /** Undefined only when a call without a deadline was ended by `signal` or `close()`. */
  const start = (method: string, params: object, deadline: boolean, signal?: AbortSignal): Promise<{ value: unknown } | undefined> =>
    new Promise((resolve, reject) => {
      if (closed) return deadline ? reject(aaiError("connection_closed", "This connection object was closed.")) : resolve(undefined);
      if (mismatch !== undefined) return reject(mismatch);
      if (signal?.aborted === true) return resolve(undefined);
      const id = crypto.randomUUID();
      const call: Pending = {
        frame: { type: "call", id, method, params: { ...params } },
        sent: false,
        settle(result) {
          pending.delete(id);
          clearTimeout(timer);
          clearInterval(repeat);
          signal?.removeEventListener("abort", abort);
          if (result === "closed") deadline ? reject(aaiError("connection_closed", "This connection object was closed.")) : resolve(undefined);
          else if ("error" in result) reject(result.error);
          else resolve(result);
        },
      };
      const abort = (): void => call.settle("closed");
      const timer = deadline
        ? setTimeout(() => {
            const error = call.sent
              ? aaiError("outcome_unknown", `The client did not answer "${method}" in time, so it may have happened. Repeat the call with the same ids.`, true)
              : aaiError("unreachable", "The client beside the assistant is not connected.", true);
            call.settle({ error });
          }, timeoutMs)
        : undefined;
      const repeat = deadline ? undefined : setInterval(() => transmit(call), REPEAT_MS);
      signal?.addEventListener("abort", abort);
      pending.set(id, call);
      transmit(call);
    });

  const read = <T>(schema: Validator<T>, value: unknown): T => {
    if (schema.is(value)) return value;
    throw aaiError("provider_error", `The client sent an invalid ${schema.name}.`);
  };
  const call = async <T>(schema: Validator<T>, method: string, params: object = {}): Promise<T> => read(schema, (await start(method, params, true))!.value);

  return {
    attach(send) {
      mismatch = undefined;
      return slot.attach(send);
    },

    async describe() {
      const offline = (info: ConnectionInfo): ConnectionInfo =>
        info.reachability === "revoked" ? info : { ...info, reachability: "unreachable", reason: mismatch?.message ?? "The client beside the assistant is not connected." };
      if (!closed && !ready && lastInfo !== undefined) return offline(lastInfo);
      try {
        return (lastInfo = await call(ConnectionInfoSchema, "describe"));
      } catch (error) {
        const lost = error instanceof AaiError && (error.code === "unreachable" || error.code === "outcome_unknown");
        if (lost && lastInfo !== undefined) return offline(lastInfo);
        throw error;
      }
    },

    send: (message: OutboundMessage) => call(ReceiptSchema, "send", message),
    respond: (response: InputResponse) => call(ResponseReceiptSchema, "respond", response),
    cancel: (turnId: string) => call(StopReceiptSchema, "cancel", { turnId }),
    async disconnect() {
      await start("disconnect", {}, true);
    },

    async *events(after?: string, signal?: AbortSignal): AsyncGenerator<AssistantEvent> {
      const stream = crypto.randomUUID();
      let cursor = after;
      try {
        for (;;) {
          const batch = await start("events", { stream, ...(cursor === undefined ? {} : { after: cursor }) }, false, signal);
          if (batch === undefined) return;
          for (const event of read(LinkEventsResultSchema, batch.value).events) {
            if (closed || signal?.aborted === true) return;
            yield event;
            if ("cursor" in event) cursor = event.cursor;
          }
        }
      } finally {
        slot.send({ type: "stop", stream });
      }
    },

    async close() {
      closed = true;
      for (const waiting of [...pending.values()]) waiting.settle("closed");
      // Streams say stop first.
      await new Promise((resolve) => setTimeout(resolve, 0));
      slot.close();
    },
  };
}
