// Runs the OpenClaw adapter against a real Gateway with a stub model. Not part
// of `pnpm test`: it needs an OpenClaw installation.
//
//   OPENCLAW_ENTRY=/path/to/node_modules/openclaw/openclaw.mjs pnpm run test:openclaw

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { after, before, describe, it } from "node:test";
import { createDeviceIdentity, openOpenClaw } from "../../src/adapters/openclaw/index.ts";
import { scenarios } from "../../src/conformance/index.ts";
import type { Rig } from "../../src/conformance/index.ts";
import { MemoryStore } from "../../src/index.ts";
import type { AssistantConnection, AssistantEvent } from "../../src/index.ts";
import { serveConnection } from "../../src/link/client.ts";
import { createRemoteConnection } from "../../src/link/server.ts";
import { collect, flaky, linkUp, mailbox } from "../util.ts";
import { TOKEN, startRealGateway, startStubModel } from "./real-gateway.ts";

interface Prompt {
  text: string;
  answer(text: string): void;
}

/** A stub model whose prompts go to the test named by the `[tag]` in their text. */
async function startWorld() {
  const boxes = new Map<string, ReturnType<typeof mailbox<Prompt>>>();
  const box = (tag: string) => boxes.get(tag) ?? (boxes.set(tag, mailbox<Prompt>()), boxes.get(tag)!);
  const model = await startStubModel((prompt) => {
    // The Gateway puts its own context around the message, and asks without it when it continues a turn.
    const match = [...prompt.matchAll(/\[(rig-\d+|warm|c)\] [^\n]*/g)].at(-1);
    if (match === undefined) return Promise.resolve("Continued answer");
    return new Promise((resolve) => box(match[1]!).push({ text: match[0], answer: resolve }));
  });
  const gateway = await startRealGateway(model.port);
  const device = await createDeviceIdentity();
  const store = new MemoryStore();
  return {
    gateway,
    box,
    open: (connectionId: string) => openOpenClaw({ connectionId, store, url: gateway.url, auth: { token: TOKEN }, device, pollMs: 50, maxBackoffMs: 1000 }),
    async dispose() {
      await gateway.dispose();
      model.close();
    },
  };
}
type World = Awaited<ReturnType<typeof startWorld>>;

/** Adds the tag to everything sent, so that tests can share one Gateway. */
function tagged(connection: AssistantConnection, tag: string): AssistantConnection {
  const send: AssistantConnection["send"] = (message) => connection.send({ ...message, text: message.text === "" ? "" : `[${tag}] ${message.text}` });
  return new Proxy(connection, { get: (target, key) => (key === "send" ? send : typeof Reflect.get(target, key) === "function" ? Reflect.get(target, key).bind(target) : Reflect.get(target, key)) });
}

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

const state = (wanted: string, turnId = "turn-1") => (event: AssistantEvent) => event.type === "turn.updated" && event.turnId === turnId && event.state === wanted;
const finals = (events: AssistantEvent[]) => events.flatMap((event) => (event.type === "message.final" ? [event.text] : []));

describe("conformance: a real OpenClaw Gateway", { concurrency: 4 }, () => {
  let world: World;
  before(async () => {
    world = await startWorld();
    // The Gateway refuses messages while it finishes starting. Get that out of the way.
    const warm = tagged(await world.open("warm"), "warm");
    await warm.send({ threadId: "t", turnId: "turn-1", messageId: "m", text: "Hello" });
    (await world.box("warm").next()).answer("Ready");
    await collect(warm, state("completed"));
    await warm.close();
  });
  after(() => world.dispose());

  const cases = ways.flatMap(([way, wrap]) => scenarios.map((scenario) => ({ way, wrap, scenario })));
  for (const [index, { way, wrap, scenario }] of cases.entries()) {
    it(`${way}: ${scenario.name}`, { timeout: 12_000 }, async () => {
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
});

// The standalone build brings its own WebSocket and signing code, so it is tried on the real thing too: AAI_CLIENT=build/aai-client-…
it("the client program serves a real OpenClaw Gateway, also after a restart", { timeout: 45_000 }, async (t) => {
  const world = await startWorld();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "aai-"));
  const program = process.env.AAI_CLIENT === undefined ? [process.execPath, path.resolve("src/node/aai-client.ts")] : [path.resolve(process.env.AAI_CLIENT)];
  t.after(async () => {
    await world.dispose();
    fs.rmSync(directory, { recursive: true });
  });
  for (const n of [1, 2]) {
    const child = spawn(program[0]!, program.slice(1), { stdio: ["pipe", "pipe", "inherit"] });
    t.after(() => void child.kill("SIGKILL"));
    child.stdin.write(`${JSON.stringify({ adapter: "openclaw", connectionId: "program", store: path.join(directory, "c.db"), url: world.gateway.url, auth: { token: TOKEN } })}\n`);
    const remote = createRemoteConnection();
    const link = remote.attach((frame) => void child.stdin.write(`${frame}\n`));
    readline.createInterface({ input: child.stdout }).on("line", (line) => link.receive(line));
    await remote.send({ threadId: "t", turnId: `turn-${n}`, messageId: `m${n}`, text: `[c] Request ${n}` });
    (await world.box("c").next()).answer(`Answer ${n}`);
    const events = await collect(remote, state("completed", `turn-${n}`));
    assert.deepEqual(finals(events), ["Answer 1", "Answer 2"].slice(0, n));
    await remote.close();
    child.stdin.end();
    assert.deepEqual(await once(child, "exit"), [0, null]);
  }
});

describe("a real OpenClaw Gateway goes away during a turn", { concurrency: true }, () => {
  for (const [signal, way, wrap] of (["SIGTERM", "SIGKILL"] as const).flatMap((signal) => ways.map(([way, wrap]) => [signal, way, wrap] as const))) {
    it(`${way}, ${signal === "SIGTERM" ? "restart" : "crash"}: the turn ends or is reported uncertain, and the thread goes on`, { timeout: 45_000 }, async (t) => {
      const world = await startWorld();
      t.after(() => world.dispose());
      const connection = tagged(wrap(await world.open("c")), "c");
      t.after(() => connection.close());
      await connection.send({ threadId: "t", turnId: "turn-1", messageId: "m1", text: "Request 1" });
      await world.box("c").next();
      await collect(connection, state("accepted"));
      await world.gateway.stop(signal);
      await world.gateway.start();
      const settled = await collect(connection, (event) => event.type === "turn.updated" && ["completed", "uncertain"].includes(event.state));
      t.diagnostic(`turn 1 after ${signal}: ${JSON.stringify(settled.at(-1))} ${JSON.stringify(finals(settled))}`);
      if (signal === "SIGTERM") assert.deepEqual(finals(settled), ["Continued answer"]);
      await connection.send({ threadId: "t", turnId: "turn-2", messageId: "m2", text: "Request 2" });
      // After a resume the Gateway may word the prompt without our text; the stub then answers by itself.
      void world.box("c").next().then((prompt) => prompt.answer("Answer 2"));
      const events = await collect(connection, state("completed", "turn-2"));
      const answer = events.find((event) => event.type === "message.final" && event.turnId === "turn-2");
      assert.match((answer as { text: string }).text, /^(Answer 2|Continued answer)$/);
    });
  }
});
