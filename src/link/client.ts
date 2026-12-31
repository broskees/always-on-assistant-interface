// The half that runs beside the assistant. It holds the real connection, and so
// the store that remembers what was sent, and serves it to the half in the app.

import { aaiError, toErrorData } from "../aai-error.ts";
import type { AssistantEvent } from "../generated/events.ts";
import { LinkEventsParamsSchema, LinkTurnParamsSchema } from "../generated/link.ts";
import type { LinkCall, LinkFrame } from "../generated/link.ts";
import { InputResponseSchema } from "../generated/request.ts";
import { OutboundMessageSchema } from "../generated/turn.ts";
import type { AssistantConnection } from "../runtime.ts";
import { LINK_PROTOCOL, LinkSlot } from "./protocol.ts";
import type { Link, SendFrame } from "./protocol.ts";

export type { Link, SendFrame } from "./protocol.ts";

export interface LinkClient {
  /** Starts serving over a new link, in place of the previous one. Does nothing once closed. */
  attach(send: SendFrame): Link;
  /** Stops serving. It does not close the connection: close this first, then the connection. */
  close(): void;
}

export interface LinkClientOptions {
  /** How long a request for events waits before it is answered with none. Default 20 seconds. */
  idleMs?: number;
}

/** Limits on events read ahead for a slow server. */
const MAX_EVENTS = 100;
const MAX_CHARS = 256 * 1024;
/** Answers kept for a server that has not confirmed them. */
const MAX_ANSWERS = 256;

/** Serves `connection` to `createRemoteConnection` at the other end of a link. */
export function serveConnection(connection: AssistantConnection, options: LinkClientOptions = {}): LinkClient {
  const idleMs = options.idleMs ?? 20_000;
  /** Undefined while the call runs. */
  const answers = new Map<string, LinkFrame | undefined>();
  const streams = new Map<string, Stream>();
  let closed = false;

  const nextEvents = async (params: unknown): Promise<object> => {
    const { stream: id, after } = LinkEventsParamsSchema.parse(params);
    let stream = streams.get(id);
    // Another position means that an answer was lost: read again from there.
    if (stream === undefined || stream.position !== after) {
      stream?.stop();
      stream = new Stream(connection, after);
      streams.set(id, stream);
    }
    clearTimeout(stream.unused);
    try {
      return { events: await stream.take(idleMs) };
    } finally {
      const current = stream;
      const drop = (): void => {
        current.stop();
        if (streams.get(id) === current) streams.delete(id);
      };
      if (closed || current.ended) drop();
      // A server that went away never says stop.
      else current.unused = setTimeout(drop, 6 * idleMs);
    }
  };

  const run = async ({ method, params }: LinkCall): Promise<object> => {
    switch (method) {
      case "describe":
        return connection.describe();
      case "send":
        return connection.send(OutboundMessageSchema.parse(params));
      case "respond":
        return connection.respond(InputResponseSchema.parse(params));
      case "cancel":
        return connection.cancel(LinkTurnParamsSchema.parse(params).turnId);
      case "disconnect":
        await connection.disconnect();
        return {};
      case "events":
        return nextEvents(params);
      default:
        throw aaiError("validation", `Unknown method "${method}".`);
    }
  };

  const answer = async (call: LinkCall): Promise<void> => {
    const { id } = call;
    if (answers.has(id)) {
      const known = answers.get(id);
      if (known !== undefined) slot.send(known);
      return;
    }
    answers.set(id, undefined);
    const frame: LinkFrame = await run(call).then(
      (result) => ({ type: "result", id, result: { ...result } }),
      (error: unknown) => ({ type: "error", id, error: { ...toErrorData(error) } }),
    );
    // Events are not kept: the call says where to read again.
    if (call.method === "events") answers.delete(id);
    else {
      answers.set(id, frame);
      for (const [old, kept] of answers) {
        if (answers.size <= MAX_ANSWERS) break;
        if (kept !== undefined) answers.delete(old);
      }
    }
    if (!closed) slot.send(frame);
  };

  let session = "";
  const hello = (): LinkFrame => ({ type: "hello", protocol: LINK_PROTOCOL, session });
  const slot: LinkSlot = new LinkSlot({
    hello,
    onFrame(frame) {
      if (frame.type === "hello") slot.send(hello());
      else if (frame.type === "call") void answer(frame);
      else if (frame.type === "ack") answers.delete(frame.id);
      else if (frame.type === "stop") {
        streams.get(frame.stream)?.stop();
        streams.delete(frame.stream);
      }
    },
  });

  return {
    attach(send) {
      session = crypto.randomUUID();
      return slot.attach(send);
    },
    close() {
      closed = true;
      slot.close();
      for (const stream of streams.values()) stream.stop();
      streams.clear();
    },
  };
}

/** Reads events ahead, up to a limit, so that the server gets them in batches. */
class Stream {
  /** The last stored event handed out. */
  position: string | undefined;
  ended = false;
  unused: ReturnType<typeof setTimeout> | undefined;
  readonly #abort = new AbortController();
  #buffer: AssistantEvent[] = [];
  #chars = 0;
  #error: unknown;
  #changed: () => void = () => undefined;
  #taken: () => void = () => undefined;

  constructor(connection: AssistantConnection, after: string | undefined) {
    this.position = after;
    void this.#read(connection.events(after, this.#abort.signal));
  }

  /** Waits for events. Empty after `idleMs`, or once stopped. */
  async take(idleMs: number): Promise<AssistantEvent[]> {
    if (this.#buffer.length === 0 && this.#error === undefined && !this.#abort.signal.aborted) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, idleMs);
        this.#changed = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    const events = this.#buffer;
    if (events.length === 0 && this.#error !== undefined) throw this.#error;
    this.#buffer = [];
    this.#chars = 0;
    for (const event of events) if ("cursor" in event) this.position = event.cursor;
    this.#taken();
    return events;
  }

  stop(): void {
    clearTimeout(this.unused);
    this.ended = true;
    this.#abort.abort();
    this.#changed();
    this.#taken();
  }

  async #read(events: AsyncIterable<AssistantEvent>): Promise<void> {
    try {
      for await (const event of events) {
        if (this.#abort.signal.aborted) return;
        if (event.type === "message.partial") {
          // Only the newest text of a turn matters.
          const old = this.#buffer.findIndex((other) => other.type === "message.partial" && other.turnId === event.turnId);
          if (old !== -1) this.#chars -= JSON.stringify(this.#buffer.splice(old, 1)[0]).length;
        }
        this.#buffer.push(event);
        this.#chars += JSON.stringify(event).length;
        this.#changed();
        while ((this.#buffer.length >= MAX_EVENTS || this.#chars >= MAX_CHARS) && !this.#abort.signal.aborted) {
          await new Promise<void>((resolve) => (this.#taken = resolve));
        }
      }
    } catch (error) {
      this.#error = error;
      this.#changed();
    }
    // The connection closed. The next request opens a new stream, or a restarted client answers it.
    this.ended = true;
  }
}
