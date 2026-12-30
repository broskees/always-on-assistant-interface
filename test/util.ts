import type { AssistantConnection, AssistantEvent } from "../src/index.ts";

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
