// Runs the Hermes adapter against a real Hermes API server with a stub model.
// Not part of `pnpm test`: it needs a Hermes installation, 1.1.2 or later.
//
//   HERMES_BIN=/path/to/hermes pnpm run test:hermes

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { openHermes } from "../../src/adapters/hermes/index.ts";
import { scenarios } from "../../src/conformance/index.ts";
import type { Rig } from "../../src/conformance/index.ts";
import { MemoryStore } from "../../src/index.ts";
import type { AssistantConnection, AssistantEvent } from "../../src/index.ts";
import { serveConnection } from "../../src/link/client.ts";
import { createRemoteConnection } from "../../src/link/server.ts";
import { collect, flaky, linkUp, mailbox } from "../util.ts";
import { startStubModel } from "./real-gateway.ts";
import type { StubRequest } from "./real-gateway.ts";
import { KEY, startRealHermes } from "./real-hermes.ts";

type Reply = string | { tool: string; args: object };
interface Prompt extends StubRequest {
  text: string;
  answer(reply: Reply): void;
}

/** A stub model whose prompts go to the test named by the `[tag]` in their text. */
async function startWorld() {
  const boxes = new Map<string, ReturnType<typeof mailbox<Prompt>>>();
  const box = (tag: string) => boxes.get(tag) ?? (boxes.set(tag, mailbox<Prompt>()), boxes.get(tag)!);
  const model = await startStubModel((prompt, request) => {
    const match = [...prompt.matchAll(/\[([\w-]+)\] [^\n]*/g)].at(-1);
    // Without tools it is Hermes's own work, such as a title for the conversation.
    if (match === undefined || !request.hasTools) return Promise.resolve("Title");
    return new Promise((resolve) => box(match[1]!).push({ ...request, text: match[0], answer: resolve }));
  });
  const hermes = await startRealHermes(model.port);
  const store = new MemoryStore();
  return {
    hermes,
    box,
    open: (connectionId: string) => openHermes({ connectionId, store, url: hermes.url, key: KEY, pollMs: 50, maxBackoffMs: 1000 }),
    async dispose() {
      await hermes.dispose();
      model.close();
    },
  };
}
type World = Awaited<ReturnType<typeof startWorld>>;

/** Uses the connection through a link that keeps dropping. Closing the result closes everything. */
function linked(connection: AssistantConnection): AssistantConnection {
  const client = serveConnection(connection);
  const remote = createRemoteConnection();
  const link = linkUp(client, remote, flaky(1));
  const close = async (): Promise<void> => {
    link.stop();
    await remote.close();
    client.close();
    await connection.close();
  };
  return { ...remote, close };
}
const ways: [string, (connection: AssistantConnection) => AssistantConnection][] = [["directly", (connection) => connection], ["over a failing link", linked]];

/** Adds the tag to everything sent, so that tests can share one Hermes. */
function tagged(connection: AssistantConnection, tag: string): AssistantConnection {
  const send: AssistantConnection["send"] = (message) => connection.send({ ...message, text: message.text === "" ? "" : `[${tag}] ${message.text}` });
  return new Proxy(connection, { get: (target, key) => (key === "send" ? send : typeof Reflect.get(target, key) === "function" ? Reflect.get(target, key).bind(target) : Reflect.get(target, key)) });
}

const message = (tag: string, n = 1) => ({ threadId: "t", turnId: `turn-${n}`, messageId: `m${n}`, text: `[${tag}] Request ${n}` });
const state = (wanted: string, turnId = "turn-1") => (event: AssistantEvent) => event.type === "turn.updated" && event.turnId === turnId && event.state === wanted;
const finals = (events: AssistantEvent[]) => events.flatMap((event) => (event.type === "message.final" ? [event.text] : []));

describe("a real Hermes", { concurrency: 5 }, () => {
  let world: World;
  before(async () => void (world = await startWorld()));
  after(() => world.dispose());

  const cases = ways.flatMap(([way, wrap]) => scenarios.map((scenario) => ({ way, wrap, scenario })));
  for (const [index, { way, wrap, scenario }] of cases.entries()) {
    it(`${way}: ${scenario.name}`, { timeout: 40_000 }, async () => {
      const tag = `rig-${index}`;
      const received: string[] = [];
      const opened: AssistantConnection[] = [];
      const rig: Rig = {
        async open() {
          const connection = wrap(await world.open(tag));
          opened.push(connection);
          return tagged(connection, tag);
        },
        async take() {
          const prompt = await world.box(tag).next();
          received.push(prompt.text);
          return { text: prompt.text, answer: async (text) => prompt.answer(text) };
        },
        received: () => received,
        dispose: async () => void (await Promise.all(opened.map((connection) => connection.close()))),
      };
      try {
        await scenario.run(rig);
      } finally {
        await rig.dispose();
      }
    });
  }

  it("asks for approval, and a refusal keeps the command from running", { timeout: 40_000 }, async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "aai-approval-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const connection = await world.open("approval");
    t.after(() => connection.close());
    await connection.send(message("approval"));
    (await world.box("approval").next()).answer({ tool: "terminal", args: { command: `rm -rf ${directory}` } });
    const events = await collect(connection, (event) => event.type === "request.opened" || state("completed")(event));
    const opened = events.at(-1);
    assert.ok(opened?.type === "request.opened");
    t.diagnostic(JSON.stringify(opened.request));
    assert.ok(opened.request.question.includes(directory));
    await connection.respond({ requestId: opened.request.requestId, responseKey: "k", answer: { optionId: "deny" } });
    const after = await world.box("approval").next();
    assert.equal(after.lastRole, "tool");
    after.answer("I left it.");
    assert.deepEqual(finals(await collect(connection, state("completed"))), ["I left it."]);
    assert.ok(fs.existsSync(directory));
  });

  it("asks a question, and the assistant gets the answer", { timeout: 40_000 }, async (t) => {
    const connection = await world.open("question");
    t.after(() => connection.close());
    await connection.send(message("question"));
    (await world.box("question").next()).answer({ tool: "clarify", args: { questions: [{ question: "Which color?", choices: ["Red", "Blue"] }] } });
    const opened = (await collect(connection, (event) => event.type === "request.opened" || state("completed")(event))).at(-1);
    assert.ok(opened?.type === "request.opened");
    t.diagnostic(JSON.stringify(opened.request));
    const blue = opened.request.options?.find(({ label }) => label.includes("Blue"));
    await connection.respond({ requestId: opened.request.requestId, responseKey: "k", answer: blue === undefined ? { text: "Blue" } : { optionId: blue.optionId } });
    const after = await world.box("question").next();
    assert.equal(after.lastRole, "tool");
    assert.match(after.lastContent, /user_response[^}]*Blue/);
    after.answer("Blue it is.");
    assert.deepEqual(finals(await collect(connection, state("completed"))), ["Blue it is."]);
  });
});

describe("a real Hermes goes away during a turn", { concurrency: true }, () => {
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    it(`${signal === "SIGTERM" ? "restart" : "crash"}: the turn ends or is reported uncertain, and the thread goes on`, { timeout: 40_000 }, async (t) => {
      const world = await startWorld();
      t.after(() => world.dispose());
      const connection = await world.open("c");
      t.after(() => connection.close());
      await connection.send(message("c"));
      const first = await world.box("c").next();
      await collect(connection, state("working"));
      const stopped = world.hermes.stop(signal);
      if (signal === "SIGTERM") setTimeout(() => first.answer("Answer 1"), 2000);
      await stopped;
      await world.hermes.start();
      const settled = await collect(connection, (event) => event.type === "turn.updated" && ["completed", "uncertain"].includes(event.state));
      t.diagnostic(`turn 1 after ${signal}: ${JSON.stringify(settled.at(-1))} ${JSON.stringify(finals(settled))}`);
      await connection.send(message("c", 2));
      const next = await world.box("c").next();
      assert.match(next.text, /Request 2/);
      next.answer("Answer 2");
      const events = await collect(connection, state("completed", "turn-2"));
      assert.equal(finals(events).at(-1), "Answer 2");
    });
  }
});
