import type { AssistantConnection, AssistantEvent } from "../src/index.ts";
import type { Link, LinkClient } from "../src/link/client.ts";
import type { RemoteConnection } from "../src/link/server.ts";

/** A mailbox: `next()` waits for the next `push()`. */
export function mailbox<T>() {
  const items: T[] = [];
  const readers: ((item: T) => void)[] = [];
  return {
    push(item: T): void {
      const reader = readers.shift();
      if (reader === undefined) items.push(item);
      else reader(item);
    },
    next(): Promise<T> {
      const item = items.shift();
      return item === undefined ? new Promise((resolve) => readers.push(resolve)) : Promise.resolve(item);
    },
  };
}

/** Events up to and including the first that matches. */
export async function collect(connection: AssistantConnection, match: (event: AssistantEvent) => boolean, after?: string): Promise<AssistantEvent[]> {
  const seen: AssistantEvent[] = [];
  for await (const event of connection.events(after)) {
    seen.push(event);
    if (match(event)) return seen;
  }
  throw new Error(`The events ended early: ${JSON.stringify(seen)}`);
}

/** Says for each frame whether the link breaks instead of delivering it. */
export type Breaks = (frame: string) => boolean;

/** Breaks about one frame in six, the same way every time for a seed. */
export function flaky(seed: number): Breaks {
  let state = seed * 2654435761;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32 < 1 / 6;
  };
}

/** Joins two halves in memory. When it breaks, frames on their way are lost and a new link follows. */
export function linkUp(client: LinkClient, server: RemoteConnection, breaks: Breaks = () => false) {
  let current: { cut(): void } | undefined;
  let stopped = false;
  const frames: string[] = [];
  const connect = (): void => {
    if (stopped) return;
    let up = true;
    const cut = (): void => {
      up = false;
      ends.server.detach();
      ends.client.detach();
    };
    const wire = (to: "client" | "server") => (frame: string) =>
      void setImmediate(() => {
        if (!up) return;
        frames.push(frame);
        if (breaks(frame)) {
          cut();
          setTimeout(connect, 2);
        } else ends[to].receive(frame);
      });
    const ends: { client: Link; server: Link } = { server: server.attach(wire("client")), client: client.attach(wire("server")) };
    current = { cut };
  };
  connect();
  return {
    frames,
    cut: () => current?.cut(),
    connect,
    stop() {
      stopped = true;
      current?.cut();
    },
  };
}
