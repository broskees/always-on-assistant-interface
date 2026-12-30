import assert from "node:assert/strict";
import { once } from "node:events";
import { describe, it } from "node:test";
import type { TestContext } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { openInbox } from "../src/inbox/index.ts";
import { AaiError, MemoryStore } from "../src/index.ts";
import type { AssistantEvent } from "../src/index.ts";
import { serveConnection } from "../src/link/client.ts";
import { createRemoteConnection } from "../src/link/server.ts";
import type { RemoteConnectionOptions } from "../src/link/server.ts";
import { collect, linkUp } from "./util.ts";
import type { Breaks } from "./util.ts";

const message = (n: number) => ({ threadId: "t", turnId: `turn-${n}`, messageId: `m-${n}`, text: `Request ${n}` });
const ended = (turnId: string) => (event: AssistantEvent) => event.type === "turn.updated" && event.turnId === turnId && ["completed", "cancelled"].includes(event.state);
const code = (wanted: string, retryable?: boolean) => (error: unknown) => error instanceof AaiError && error.code === wanted && (retryable === undefined || error.data.retryable === retryable);
/** Waits for something that must happen, however slow the machine is. */
const until = async (condition: () => boolean): Promise<void> => {
  for (const limit = Date.now() + 5000; !condition(); await tick()) assert.ok(Date.now() < limit, `never happened: ${condition}`);
};
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

async function setup(t: TestContext, { breaks, ...options }: RemoteConnectionOptions & { breaks?: Breaks } = {}) {
  const store = new MemoryStore();
  const inbox = await openInbox({ connectionId: "c", store, pollMs: 20 });
  const client = serveConnection(inbox, { idleMs: 100 });
  const remote = createRemoteConnection({ timeoutMs: 5000, ...options });
  const link = linkUp(client, remote, breaks);
  t.after(async () => {
    link.stop();
    client.close();
    await remote.close();
    await inbox.close();
  });
  const work = async (text: string) => {
    const claim = await inbox.port.claimNext({});
    assert.ok(claim.status === "claimed");
    await inbox.port.finish({}, { claimId: claim.claimId, text });
  };
  return { store, inbox, client, remote, link, work };
}

describe("link", { concurrency: true }, () => {
  it("loses and repeats nothing, whichever frame the link breaks on", async (t) => {
    /** One full exchange. Returns how many frames it took. */
    const exchange = async (breakAt: number): Promise<number> => {
      let count = 0;
      const { inbox, remote, link, work } = await setup(t, { breaks: () => ++count === breakAt });
      const where = `break at frame ${breakAt}`;
      const reading = collect(remote, ended("turn-2"));
      assert.equal((await remote.send(message(1))).duplicate, false, where);
      await work("Answer 1");
      await remote.send(message(2));
      assert.equal((await remote.cancel("turn-2")).result, "withdrawn", where);
      const seen = await reading;
      assert.deepEqual(seen, await collect(inbox, ended("turn-2")), where);
      await tick(1);
      const kinds = link.frames.map((frame) => JSON.parse(frame).type as string);
      if (breakAt === 0) assert.equal(kinds.filter((kind) => kind === "ack").length, kinds.filter((kind) => kind === "result").length, "every answer is confirmed");
      const total = count;
      link.stop();
      return total;
    };
    const total = await exchange(0);
    assert.ok(total > 15, `${total} frames`);
    // Reconnecting adds frames, so go a little past the undisturbed count.
    for (let n = 1; n <= total + 5; n += 1) await exchange(n);
  });

  it("carries on when the client restarts on the same store", async (t) => {
    const { store, inbox, client, remote, link } = await setup(t);
    const reading = collect(remote, ended("turn-1"));
    await remote.send(message(1));
    link.stop();
    client.close();
    await inbox.close();
    const reopened = await openInbox({ connectionId: "c", store, pollMs: 20 });
    const restarted = serveConnection(reopened);
    const again = linkUp(restarted, remote);
    t.after(async () => {
      again.stop();
      restarted.close();
      await reopened.close();
    });
    assert.equal((await remote.send(message(1))).duplicate, true);
    const claim = await reopened.port.claimNext({});
    assert.ok(claim.status === "claimed");
    await reopened.port.finish({}, { claimId: claim.claimId, text: "Answer" });
    const cursors = (await reading).flatMap((event) => ("cursor" in event ? [event.cursor] : []));
    assert.equal(new Set(cursors).size, cursors.length);
    assert.deepEqual(cursors, [...cursors].sort());
  });

  it("says when the client is away, waits for it, and tells unsent from unanswered", async (t) => {
    const { remote, link } = await setup(t, { timeoutMs: 1000 });
    assert.equal((await remote.describe()).reachability, "unknown");
    link.cut();
    const away = await remote.describe();
    assert.equal(away.reachability, "unreachable");
    assert.match(away.reason!, /not connected/);
    await assert.rejects(remote.send(message(1)), code("unreachable", true));
    const waiting = remote.send(message(1));
    link.connect();
    assert.equal((await waiting).duplicate, false);

    const silent = createRemoteConnection({ timeoutMs: 30 });
    silent.attach(() => undefined).receive(JSON.stringify({ type: "hello", protocol: 1 }));
    await assert.rejects(silent.send(message(1)), code("outcome_unknown", true));
    await assert.rejects(createRemoteConnection({ timeoutMs: 10 }).describe(), code("unreachable", true));
  });

  it("refuses a client with another link version at once", async () => {
    const remote = createRemoteConnection();
    const sent = remote.send(message(1));
    remote.attach(() => undefined).receive(JSON.stringify({ type: "hello", protocol: 2 }));
    await assert.rejects(sent, code("unreachable", false));
    await assert.rejects(remote.send(message(1)), code("unreachable", false));
    await remote.close();
  });

  it("checks what arrives and offers only the methods of the interface", async (t) => {
    const { client } = await setup(t);
    const out: { type: string; id?: string; error?: { code: string } }[] = [];
    const link = client.attach((frame) => void out.push(JSON.parse(frame)));
    for (const junk of ["", "{", "null", "[]", '{"type":"later"}', '{"type":"call"}']) link.receive(junk);
    const calls = [["close", {}], ["constructor", {}], ["port", {}], ["send", { text: 1 }], ["cancel", {}], ["events", {}]] as const;
    calls.forEach(([method, params], index) => link.receive(JSON.stringify({ type: "call", id: `c${index}`, method, params })));
    await tick(20);
    assert.deepEqual(out.filter(({ type }) => type !== "hello").map(({ id, error }) => [id, error?.code]), calls.map((_, index) => [`c${index}`, "validation"]));

    const remote = createRemoteConnection();
    const end = remote.attach((frame) => {
      const { type, id } = JSON.parse(frame);
      if (type === "call") queueMicrotask(() => end.receive(JSON.stringify({ type: "result", id, result: { state: "sleeping" } })));
    });
    end.receive(JSON.stringify({ type: "hello", protocol: 1 }));
    await assert.rejects(remote.send(message(1)), code("provider_error"));
    await remote.close();
  });

  it("ignores a link that was replaced", async (t) => {
    const { client, remote } = await setup(t);
    const old: string[] = [];
    const first = client.attach((frame) => void old.push(frame));
    linkUp(client, remote);
    first.receive(JSON.stringify({ type: "call", id: "x", method: "disconnect", params: {} }));
    first.detach();
    assert.equal((await remote.describe()).reachability, "unknown");
    assert.deepEqual(old, []);
  });

  it("reads ahead only a little for a slow reader, and loses nothing", async (t) => {
    const { inbox, client, remote, link } = await setup(t);
    link.stop();
    client.close();
    let read = 0;
    const counted = serveConnection({
      ...bound(inbox),
      async *events(after, signal) {
        for await (const event of inbox.events(after, signal)) {
          read += 1;
          yield event;
        }
      },
    });
    const counting = linkUp(counted, remote);
    t.after(() => {
      counting.stop();
      counted.close();
    });
    for (let n = 1; n <= 200; n += 1) {
      await inbox.send(message(n));
      await inbox.cancel(`turn-${n}`);
    }
    const slow = remote.events()[Symbol.asyncIterator]();
    const seen = [(await slow.next()).value as AssistantEvent];
    await until(() => read > 100);
    await tick(50);
    assert.ok(read <= 201, `${read} of 400 events read for a reader that took one`);
    while (!ended("turn-200")(seen.at(-1)!)) seen.push((await slow.next()).value);
    assert.deepEqual(seen, await collect(inbox, ended("turn-200")));
  });

  it("stops reading at the source when the reader stops", async (t) => {
    const { inbox, client, remote, link } = await setup(t);
    link.stop();
    let reading = 0;
    const counted = serveConnection({
      ...bound(inbox),
      async *events(after, signal) {
        reading += 1;
        try {
          yield* inbox.events(after, signal);
        } finally {
          reading -= 1;
        }
      },
    }, { idleMs: 10 });
    client.close();
    const counting = linkUp(counted, remote);
    const stop = new AbortController();
    const done = (async () => {
      for await (const _ of remote.events(undefined, stop.signal));
    })();
    await until(() => reading === 1);
    stop.abort();
    await done;
    await until(() => reading === 0);

    // A server that vanished says nothing. The client gives up on it by itself.
    void remote.events()[Symbol.asyncIterator]().next().catch(() => undefined);
    await until(() => reading === 1);
    counting.stop();
    await until(() => reading === 0);
    counted.close();
  });

  it("ends calls and streams when closed, and leaves the assistant's connection open", async (t) => {
    const { inbox, remote, link } = await setup(t);
    const reading = (async () => {
      for await (const _ of remote.events());
    })();
    await tick(20);
    link.cut();
    const sending = assert.rejects(remote.send(message(1)), code("connection_closed"));
    await remote.close();
    await Promise.all([reading, sending]);
    remote.attach(() => assert.fail("a closed connection sent something")).receive("{}");
    await assert.rejects(remote.send(message(1)), code("connection_closed"));
    assert.equal((await inbox.send(message(1))).duplicate, false);
  });

  it("works over a real WebSocket", async (t) => {
    const { client, link, work } = await setup(t);
    link.stop();
    const remote = createRemoteConnection();
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    server.on("connection", (socket) => {
      const end = remote.attach((frame) => socket.send(frame));
      socket.on("message", (data) => end.receive(String(data)));
      socket.on("close", () => end.detach());
    });
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}`);
    await once(socket, "open");
    const end = client.attach((frame) => socket.send(frame));
    socket.on("message", (data) => end.receive(String(data)));
    socket.on("close", () => end.detach());
    await remote.send(message(1));
    await work("Answer");
    assert.ok((await collect(remote, ended("turn-1"))).some((event) => event.type === "message.final" && event.text === "Answer"));
    await remote.close();
    socket.terminate();
    server.close();
  });
});

/** The connection's methods as own properties, so that they can be spread. */
function bound(connection: Awaited<ReturnType<typeof openInbox>>) {
  return {
    describe: () => connection.describe(),
    send: connection.send.bind(connection),
    respond: connection.respond.bind(connection),
    cancel: connection.cancel.bind(connection),
    disconnect: () => connection.disconnect(),
    close: () => connection.close(),
  };
}
