// Scenarios every adapter must pass, whatever its provider can do. They use
// only the public interface and a scripted assistant, and throw on failure, so
// any test runner can run them.

import { AaiError } from "../aai-error.ts";
import type { ErrorCode } from "../aai-error.ts";
import { ConnectionInfoSchema } from "../generated/connection.ts";
import { AssistantEventSchema } from "../generated/events.ts";
import type { AssistantEvent, StoredEvent } from "../generated/events.ts";
import type { AssistantConnection } from "../runtime.ts";

/** A turn the scripted assistant is working on. */
export interface TakenTurn {
  text: string;
  answer(text: string): Promise<void>;
}

/** One adapter with a scripted assistant behind it, and state of its own. */
export interface Rig {
  /** Opens the connection. Called again after `close()`, it must reopen the same state, as a restarted host would. */
  open(): Promise<AssistantConnection>;
  /** Waits until the assistant has a new turn. Like a real one, it takes work only while the host is up. */
  take(): Promise<TakenTurn>;
  /** The text of every turn the assistant was given so far. */
  received(): readonly string[];
  dispose(): Promise<void>;
}

export interface Scenario {
  name: string;
  run(rig: Rig): Promise<void>;
}

const TIMEOUT_MS = 10_000;
const message = (n: number, text = `Request ${n}`, threadId = "thread-1") => ({ threadId, turnId: `turn-${n}`, messageId: `message-${n}`, text });

export const scenarios: readonly Scenario[] = [
  {
    name: "a message is answered in its own turn",
    async run(rig) {
      const connection = await rig.open();
      check(ConnectionInfoSchema.is(await connection.describe()), "describe() returns valid data");
      const receipt = await connection.send(message(1));
      equal([receipt.turnId, receipt.threadId, receipt.messageId, receipt.duplicate], ["turn-1", "thread-1", "message-1", false], "the receipt");
      const turn = await rig.take();
      check(turn.text.includes("Request 1"), "the assistant gets the text");
      await turn.answer("Answer 1");
      const events = await until(connection, ended("turn-1"));
      equal(finals(events), ["Answer 1"], "the answer");
      equal(states(events).at(0), "queued", "the first state");
      equal(states(events).at(-1), "completed", "the last state");
      await connection.close();
    },
  },
  {
    name: "sending a message again does nothing new",
    async run(rig) {
      const connection = await rig.open();
      await connection.send(message(1));
      check((await connection.send(message(1))).duplicate, "the second receipt says duplicate");
      await (await rig.take()).answer("Answer 1");
      await until(connection, ended("turn-1"));
      const late = await connection.send(message(1));
      equal([late.duplicate, late.state], [true, "completed"], "a repeat after the end");
      equal(rig.received().length, 1, "turns the assistant got");
      await connection.close();
    },
  },
  {
    name: "a reused message id with other content is refused",
    async run(rig) {
      const connection = await rig.open();
      await connection.send(message(1));
      await rejects("message_conflict", connection.send(message(1, "Something else")));
      await rejects("validation", connection.send({ ...message(2), text: "" }));
      await connection.close();
    },
  },
  {
    name: "a turn survives a host restart while the assistant works",
    async run(rig) {
      const first = await rig.open();
      await first.send(message(1));
      const turn = await rig.take();
      await until(first, (event) => event.type === "turn.updated" && event.state !== "queued");
      await first.close();
      const second = await rig.open();
      await turn.answer("Answer 1");
      const events = await until(second, ended("turn-1"));
      equal(finals(events), ["Answer 1"], "the answer");
      equal(rig.received().length, 1, "turns the assistant got");
      await second.close();
    },
  },
  {
    name: "events replay from a cursor without gaps or repeats",
    async run(rig) {
      const first = await rig.open();
      await first.send(message(1));
      await (await rig.take()).answer("Answer 1");
      const all = await until(first, ended("turn-1"));
      for (const event of all) check(AssistantEventSchema.is(event), `a valid ${event.type} event`);
      const cursors = all.map((event) => event.cursor);
      equal(new Set(cursors).size, cursors.length, "distinct cursors");
      await first.close();
      const second = await rig.open();
      equal(await until(second, ended("turn-1")), all, "a full replay after a restart");
      equal(await until(second, ended("turn-1"), cursors[0]), all.slice(1), "a replay from the first cursor");
      await second.close();
    },
  },
  {
    name: "turns of one thread are answered one at a time, in order",
    async run(rig) {
      const connection = await rig.open();
      await connection.send(message(1));
      await connection.send(message(2));
      const first = await rig.take();
      check(first.text.includes("Request 1"), "the first turn comes first");
      equal(rig.received().length, 1, "turns the assistant has while it works");
      await first.answer("Answer 1");
      const second = await rig.take();
      check(second.text.includes("Request 2"), "the second turn comes next");
      await second.answer("Answer 2");
      equal(finals(await until(connection, ended("turn-2"))), ["Answer 1", "Answer 2"], "the answers");
      await connection.close();
    },
  },
  {
    name: "a second thread gets its own conversation or a clear refusal",
    async run(rig) {
      const connection = await rig.open();
      await connection.send(message(1));
      const turn = await rig.take();
      const { conversations } = await connection.describe();
      const other = message(2, "Request 2", "thread-2");
      if (conversations.threadRouting === "single_bound") await rejects("separate_threads_unsupported", connection.send(other));
      else if (conversations.threadRouting === "manual_route_binding") await rejects("thread_binding_required", connection.send(other));
      else {
        await connection.send(other);
        await (await rig.take()).answer("Answer 2");
        const events = await until(connection, ended("turn-2"));
        equal(events.filter((event) => event.type === "message.final").map((event) => [event.threadId, event.text]), [["thread-2", "Answer 2"]], "the other thread's answer");
      }
      await turn.answer("Answer 1");
      await until(connection, ended("turn-1"));
      await connection.close();
    },
  },
  {
    name: "a waiting turn can be withdrawn and never reaches the assistant",
    async run(rig) {
      const connection = await rig.open();
      await connection.send(message(1));
      const turn = await rig.take();
      await connection.send(message(2));
      equal((await connection.cancel("turn-2")).result, "withdrawn", "the stop result");
      await turn.answer("Answer 1");
      await connection.send(message(3));
      check((await rig.take()).text.includes("Request 3"), "the next turn is the third");
      await connection.close();
    },
  },
  {
    name: "stopping a running turn is final, and a late answer is dropped",
    async run(rig) {
      const connection = await rig.open();
      const { execution } = await connection.describe();
      await connection.send(message(1));
      const turn = await rig.take();
      await until(connection, (event) => event.type === "turn.updated" && event.state !== "queued");
      equal((await connection.cancel("turn-1")).result, execution.stop === "provider" ? "provider_stopped" : "access_revoked", "the stop result");
      await turn.answer("Too late").catch(() => undefined);
      equal((await connection.cancel("turn-1")).result, "already_finished", "a second stop");
      await connection.send(message(2));
      await (await rig.take()).answer("Answer 2");
      const events = await until(connection, ended("turn-2"));
      check(!finals(events).includes("Too late"), "the late answer is not published");
      equal(events.filter((event) => event.type === "turn.updated" && event.turnId === "turn-1").at(-1), events.findLast((event) => event.turnId === "turn-1" && event.type === "turn.updated" && event.state === "cancelled"), "the last state");
      await connection.close();
    },
  },
  {
    name: "disconnecting ends open turns and refuses new ones, also after a restart",
    async run(rig) {
      const first = await rig.open();
      await first.send(message(1));
      await rig.take();
      await first.disconnect();
      await until(first, (event) => event.type === "turn.updated" && event.state === "cancelled");
      await rejects("connection_closed", first.send(message(2)));
      await first.close();
      const second = await rig.open();
      equal((await second.describe()).reachability, "revoked", "reachability");
      await rejects("connection_closed", second.send(message(3)));
      await second.close();
    },
  },
];

const ended = (turnId: string) => (event: StoredEvent): boolean =>
  event.type === "turn.updated" && event.turnId === turnId && ["completed", "failed", "cancelled"].includes(event.state);
const finals = (events: StoredEvent[]): string[] => events.flatMap((event) => (event.type === "message.final" && event.complete ? [event.text] : []));
const states = (events: StoredEvent[]): string[] => events.flatMap((event) => (event.type === "turn.updated" ? [event.state] : []));

/** Stored events from `after` up to and including the first that matches. */
async function until(connection: AssistantConnection, match: (event: StoredEvent) => boolean, after?: string): Promise<StoredEvent[]> {
  const seen: StoredEvent[] = [];
  const iterator = connection.events(after)[Symbol.asyncIterator]();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`No matching event. Seen: ${JSON.stringify(seen)}`)), TIMEOUT_MS);
  });
  try {
    for (;;) {
      const next: IteratorResult<AssistantEvent> = await Promise.race([iterator.next(), timeout]);
      if (next.done === true) throw new Error(`The events ended early. Seen: ${JSON.stringify(seen)}`);
      if (next.value.type === "message.partial") continue;
      seen.push(next.value);
      if (match(next.value)) return seen;
    }
  } finally {
    clearTimeout(timer);
    void iterator.return?.();
  }
}

function check(condition: boolean, what: string): void {
  if (!condition) throw new Error(`Expected: ${what}.`);
}

function equal(actual: unknown, expected: unknown, what: string): void {
  const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (left !== right) throw new Error(`Wrong value for ${what}: got ${left}, expected ${right}.`);
}

async function rejects(code: ErrorCode, call: Promise<unknown>): Promise<void> {
  const error = await call.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof AaiError) || error.code !== code) throw new Error(`Expected the error ${code}, got ${String(error)}.`);
}
