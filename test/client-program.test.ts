// The `aai-client` program. Set AAI_CLIENT to test a standalone build instead.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { describe, it } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { AssistantEvent } from "../src/index.ts";
import { createRemoteConnection } from "../src/link/server.ts";
import type { Link } from "../src/link/server.ts";
import { FakeGateway } from "./fake-gateway.ts";
import { FakeHermes } from "./fake-hermes.ts";
import { collect, flaky } from "./util.ts";
import type { Breaks } from "./util.ts";

const SECRET = "very-secret-token";
const command: [string, ...string[]] = process.env.AAI_CLIENT === undefined ? [process.execPath, fileURLToPath(new URL("../src/node/aai-client.ts", import.meta.url))] : [path.resolve(process.env.AAI_CLIENT)];
const message = (n: number) => ({ threadId: "t", turnId: `turn-${n}`, messageId: `m-${n}`, text: `Request ${n}` });
const completed = (turnId: string) => (event: AssistantEvent) => event.type === "turn.updated" && event.turnId === turnId && event.state === "completed";

function start(t: TestContext, config: object | string): ChildProcess {
  const child = spawn(command[0], command.slice(1));
  t.after(() => void child.kill("SIGKILL"));
  child.stdin!.write(`${typeof config === "string" ? config : JSON.stringify(config)}\n`);
  return child;
}

async function setup(t: TestContext) {
  const gateway = await new FakeGateway().listen();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "aai-"));
  t.after(async () => {
    await gateway.stop();
    fs.rmSync(directory, { recursive: true });
  });
  return { gateway, config: { adapter: "openclaw", connectionId: "c", store: path.join(directory, "client.db"), url: gateway.url, auth: { token: SECRET } } };
}

/** Relays between the program and the app like a host whose own connection drops: only the app half hears of it. */
function relay(child: ChildProcess, remote: ReturnType<typeof createRemoteConnection>, breaks: Breaks = () => false) {
  let link: Link | undefined;
  let losses = 0;
  const lost = (): boolean => {
    if (link === undefined) return true;
    if (!breaks("")) return false;
    losses += 1;
    link.detach();
    link = undefined;
    setTimeout(connect, 3);
    return true;
  };
  const connect = (): void => {
    link = remote.attach((frame) => void (lost() || child.stdin!.write(`${frame}\n`)));
  };
  readline.createInterface({ input: child.stdout! }).on("line", (line) => void (lost() || link?.receive(line)));
  connect();
  return { losses: () => losses };
}

describe("the client program", { concurrency: true }, () => {
  it("serves an assistant while the app's connection keeps dropping", { timeout: 30_000 }, async (t) => {
    const { gateway, config } = await setup(t);
    const child = start(t, config);
    const remote = createRemoteConnection();
    const { losses } = relay(child, remote, flaky(3));
    const reading = collect(remote, completed("turn-8"));
    for (let n = 1; n <= 8; n += 1) {
      assert.equal((await remote.send(message(n))).turnId, `turn-${n}`);
      const run = await gateway.nextRun();
      gateway.answer(run, `Answer ${n}`);
    }
    const events = (await reading).filter((event) => event.type !== "message.partial");
    assert.deepEqual(events.flatMap((event) => (event.type === "message.final" ? [event.text] : [])), Array.from({ length: 8 }, (_, n) => `Answer ${n + 1}`));
    assert.equal(new Set(events.map((event) => event.cursor)).size, events.length);
    assert.equal(gateway.runs.size, 8);
    assert.ok(losses() > 3, `${losses()} losses`);
    await remote.close();
    child.stdin!.end();
    assert.deepEqual(await once(child, "exit"), [0, null]);
  });

  it("serves a Hermes too", { timeout: 30_000 }, async (t) => {
    const { config } = await setup(t);
    const hermes = await new FakeHermes().listen();
    t.after(() => hermes.stop());
    const child = start(t, { ...config, adapter: "hermes", url: hermes.url, auth: { token: hermes.key } });
    const remote = createRemoteConnection();
    relay(child, remote);
    await remote.send(message(1));
    hermes.end(await hermes.nextRun(), "completed", "Answer 1");
    const events = await collect(remote, completed("turn-1"));
    assert.ok(events.some((event) => event.type === "message.final" && event.text === "Answer 1"));
    child.stdin!.end();
    assert.deepEqual(await once(child, "exit"), [0, null]);
  });

  it("keeps its messages and its device key over a restart, readable by the owner only", { timeout: 30_000 }, async (t) => {
    const { gateway, config } = await setup(t);
    const first = start(t, config);
    const before = createRemoteConnection();
    relay(first, before);
    await before.send(message(1));
    const run = await gateway.nextRun();
    await collect(before, (event) => event.type === "turn.updated" && event.state === "accepted");
    if (process.platform !== "win32") assert.equal(fs.statSync(config.store).mode & 0o777, 0o600);
    first.kill("SIGKILL");
    await once(first, "exit");
    gateway.answer(run, "Answer");
    const second = start(t, config);
    const after = createRemoteConnection();
    relay(second, after);
    assert.ok((await collect(after, completed("turn-1"))).some((event) => event.type === "message.final" && event.text === "Answer"));
    assert.equal((await after.send(message(1))).duplicate, true);
    const devices = gateway.requests.filter(({ method }) => method === "connect").map(({ params }) => (params.device as { id: string }).id);
    assert.ok(devices.length >= 2);
    assert.equal(new Set(devices).size, 1);
    await before.close();
    await after.close();
    second.kill("SIGTERM");
    const exit = await once(second, "exit");
    // Windows has no signals to handle: it just ends the program.
    if (process.platform !== "win32") assert.deepEqual(exit, [0, null]);
  });

  it("takes a text with every line separator, in pieces", { timeout: 30_000 }, async (t) => {
    const { gateway, config } = await setup(t);
    const child = start(t, config);
    const remote = createRemoteConnection();
    relay(child, remote);
    const text = `one\u2028two\u2029three\r\nfour\u0085${"é".repeat(200_000)}`;
    await remote.send({ ...message(1), text });
    assert.equal((await gateway.nextRun()).text, text);
    await remote.close();
    // Windows does not remove the folder while the program has its store open.
    child.stdin!.end();
    await once(child, "exit");
  });

  it("says why it cannot start, without the secret", { timeout: 30_000 }, async (t) => {
    const good = { adapter: "openclaw", connectionId: "c", store: path.join(os.tmpdir(), "aai-never-made.db"), url: "ws://127.0.0.1:1", auth: { token: SECRET } };
    const cases: [object | string, RegExp][] = [
      [`{"auth":"${SECRET}"`, /first line/],
      ["null", /object/],
      [{ ...good, adapter: "other" }, /adapter/],
      [{ ...good, store: "" }, /"store"/],
      [{ ...good, url: `https://${SECRET}` }, /ws: or wss:/],
      [{ ...good, auth: {} }, /"auth"/],
      [{ ...good, adapter: "hermes" }, /http: or https:/],
      [{ ...good, adapter: "hermes", url: "http://127.0.0.1:1", auth: { password: SECRET } }, /"auth"/],
      [{ ...good, store: path.join(os.tmpdir(), "aai-no-such-folder", "x.db") }, /ENOENT/],
    ];
    await Promise.all(
      cases.map(async ([config, reason]) => {
        const child = start(t, config);
        let [out, error] = ["", ""];
        child.stdout!.on("data", (data) => (out += String(data)));
        child.stderr!.on("data", (data) => (error += String(data)));
        const [code] = await once(child, "close");
        assert.deepEqual([code, out], [1, ""]);
        assert.match(error, reason);
        assert.ok(!error.includes(SECRET));
      }),
    );
    assert.ok(!fs.existsSync(good.store));
  });
});
