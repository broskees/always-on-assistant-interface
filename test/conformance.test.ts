import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { openHermes } from "../src/adapters/hermes/index.ts";
import { openOpenClaw } from "../src/adapters/openclaw/index.ts";
import { scenarios } from "../src/conformance/index.ts";
import type { Rig } from "../src/conformance/index.ts";
import { openInbox } from "../src/inbox/index.ts";
import type { InboxConnection } from "../src/inbox/index.ts";
import { MemoryStore } from "../src/index.ts";
import { SqliteStore } from "../src/node/index.ts";
import { FakeGateway } from "./fake-gateway.ts";
import { FakeHermes } from "./fake-hermes.ts";
import { flaky, linkUp, mailbox } from "./util.ts";
import { serveConnection } from "../src/link/client.ts";
import type { LinkClient } from "../src/link/client.ts";
import { createRemoteConnection } from "../src/link/server.ts";

const connectionId = "connection-1";

/** The scripted assistant wakes on notifications and claims what it can, like a real one would. */
function inboxRig(durable: boolean): Rig {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "aai-"));
  const memory = new MemoryStore();
  let sqlite: SqliteStore | undefined;
  let inbox: InboxConnection;
  const received: string[] = [];
  const wakes = mailbox<void>();
  const notifier = { strategy: "webhook", notify: async () => (wakes.push(), { status: "accepted" as const }) };
  return {
    async open() {
      // A new store object on the same file, as in a new process.
      await sqlite?.close();
      if (durable) sqlite = new SqliteStore(path.join(directory, "aai.db"));
      inbox = await openInbox({ connectionId, store: sqlite ?? memory, notifier, pollMs: 50 });
      return inbox;
    },
    async take() {
      for (;;) {
        const claim = await inbox.port.claimNext({});
        if (claim.status !== "claimed") {
          await wakes.next();
          continue;
        }
        const text = claim.messages.map((message) => message.text).join("\n");
        received.push(text);
        return { text, answer: async (answer) => void (await inbox.port.finish({}, { claimId: claim.claimId, text: answer })) };
      }
    },
    received: () => received,
    async dispose() {
      await inbox.close();
      await sqlite?.close();
      fs.rmSync(directory, { recursive: true });
    },
  };
}

async function openClawRig(): Promise<Rig> {
  const gateway = await new FakeGateway().listen();
  const store = new MemoryStore();
  const received: string[] = [];
  const open = [] as Awaited<ReturnType<typeof openOpenClaw>>[];
  return {
    async open() {
      const connection = await openOpenClaw({ connectionId, store, url: gateway.url, auth: { token: "token" }, pollMs: 50 });
      open.push(connection);
      return connection;
    },
    async take() {
      const run = await gateway.nextRun();
      received.push(run.text);
      return { text: run.text, answer: async (text) => gateway.answer(run, text) };
    },
    received: () => received,
    async dispose() {
      await Promise.all(open.map((connection) => connection.close()));
      await gateway.stop();
    },
  };
}

async function hermesRig(): Promise<Rig> {
  const hermes = await new FakeHermes().listen();
  const store = new MemoryStore();
  const received: string[] = [];
  const open = [] as Awaited<ReturnType<typeof openHermes>>[];
  return {
    async open() {
      const connection = await openHermes({ connectionId, store, url: hermes.url, key: hermes.key, pollMs: 50 });
      open.push(connection);
      return connection;
    },
    async take() {
      const run = await hermes.nextRun();
      received.push(run.input);
      return { text: run.input, answer: async (text) => hermes.end(run, "completed", text) };
    },
    received: () => received,
    async dispose() {
      await Promise.all(open.map((connection) => connection.close()));
      await hermes.stop();
    },
  };
}

/**
 * The same adapter, used through a link that keeps dropping. Reopening restarts
 * the app only: the client beside the assistant goes on.
 */
async function linkedRig(rig: Rig): Promise<Rig> {
  let client: LinkClient | undefined;
  let inner: Awaited<ReturnType<Rig["open"]>> | undefined;
  const cables: ReturnType<typeof linkUp>[] = [];
  return {
    ...rig,
    async open() {
      inner ??= await rig.open();
      client ??= serveConnection(inner, { idleMs: 200 });
      const remote = createRemoteConnection({ timeoutMs: 10_000 });
      cables.at(-1)?.stop();
      cables.push(linkUp(client, remote, flaky(cables.length + 1)));
      return remote;
    },
    async dispose() {
      cables.at(-1)?.stop();
      client?.close();
      await rig.dispose();
    },
  };
}

const adapters: { [name: string]: () => Rig | Promise<Rig> } = {
  "inbox in memory": () => inboxRig(false),
  "inbox in SQLite": () => inboxRig(true),
  openclaw: openClawRig,
  hermes: hermesRig,
  "inbox over a failing link": () => linkedRig(inboxRig(false)),
  "openclaw over a failing link": async () => linkedRig(await openClawRig()),
  "hermes over a failing link": async () => linkedRig(await hermesRig()),
};

for (const [name, setup] of Object.entries(adapters)) {
  describe(`conformance: ${name}`, { concurrency: true }, () => {
    for (const scenario of scenarios) {
      it(scenario.name, { timeout: 15_000 }, async () => {
        const rig = await setup();
        try {
          await scenario.run(rig);
        } finally {
          await rig.dispose();
        }
      });
    }
  });
}
