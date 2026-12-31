import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TestContext } from "node:test";
import { createDeviceIdentity, openOpenClaw } from "../src/adapters/openclaw/index.ts";
import type { OpenClawOptions } from "../src/adapters/openclaw/index.ts";
import { MemoryStore } from "../src/index.ts";
import type { AssistantEvent } from "../src/index.ts";
import { FakeGateway } from "./fake-gateway.ts";
import { collect } from "./util.ts";

const message = (n: number, threadId = "thread-1") => ({ threadId, turnId: `turn-${n}`, messageId: `message-${n}`, text: `Request ${n}` });
const state = (wanted: string, turnId = "turn-1") => (event: AssistantEvent) => event.type === "turn.updated" && event.turnId === turnId && event.state === wanted;

async function setup(t: TestContext, over: Partial<OpenClawOptions> = {}) {
  const gateway = await new FakeGateway().listen();
  const options: OpenClawOptions = { connectionId: "c", store: new MemoryStore(), url: gateway.url, auth: { token: "token" }, pollMs: 20, maxBackoffMs: 50, ...over };
  const connection = await openOpenClaw(options);
  t.after(async () => {
    await connection.close();
    await gateway.stop().catch(() => undefined);
  });
  const sends = () => gateway.requests.filter((request) => request.method === "chat.send");
  return { gateway, connection, options, sends };
}

describe("OpenClaw", { concurrency: true }, () => {
  it("sends the same run id again when the first answer was lost, so the turn runs once", async (t) => {
    const { gateway, connection, sends } = await setup(t);
    gateway.dropNextAnswer = true;
    await connection.send(message(1));
    const run = await gateway.nextRun();
    await collect(connection, state("accepted"));
    gateway.answer(run, "Answer");
    await collect(connection, state("completed"));
    assert.equal(gateway.runs.size, 1);
    assert.equal(new Set(sends().map(({ params }) => params.idempotencyKey)).size, 1);
    assert.equal(sends().length, 2);
  });

  it("finds an answer that was given while the connection was down", async (t) => {
    const { gateway, connection } = await setup(t);
    await connection.send(message(1));
    const run = await gateway.nextRun();
    await collect(connection, state("accepted"));
    await gateway.stop();
    gateway.answer(run, "Answer nobody heard");
    while ((await connection.describe()).reachability === "reachable") await new Promise((resolve) => setImmediate(resolve));
    await gateway.listen();
    const events = await collect(connection, state("completed"));
    assert.deepEqual(events.flatMap((event) => (event.type === "message.final" ? [event.text] : [])), ["Answer nobody heard"]);
  });

  it("reports uncertain, and does not resend, when the Gateway crashed mid-run; the thread goes on", async (t) => {
    const { gateway, connection } = await setup(t);
    await connection.send(message(1));
    await gateway.nextRun();
    await collect(connection, state("accepted"));
    await gateway.stop({ crash: true });
    await gateway.listen();
    await collect(connection, state("uncertain"));
    assert.equal(gateway.runs.size, 1);
    await connection.send(message(2));
    gateway.answer(await gateway.nextRun(), "Answer 2");
    await collect(connection, state("completed", "turn-2"));
  });

  it("does not call a turn cancelled that nobody here stopped, and still takes its answer", async (t) => {
    const { gateway, connection } = await setup(t);
    await connection.send(message(1));
    const run = await gateway.nextRun();
    await collect(connection, state("accepted"));
    // As at the start of a normal restart.
    gateway.abort(run);
    const before = await collect(connection, state("uncertain"));
    assert.equal(before.some(state("cancelled")), false);
    await gateway.stop();
    await gateway.listen();
    while ((await connection.describe()).reachability !== "reachable") await new Promise((resolve) => setImmediate(resolve));
    gateway.resume(run, "Continued answer");
    const events = await collect(connection, state("completed"));
    assert.deepEqual(events.flatMap((event) => (event.type === "message.final" ? [event.text] : [])), ["Continued answer"]);
  });

  it("takes the answer of a turn that a restarted Gateway continued under a new run id", async (t) => {
    const { gateway, connection } = await setup(t);
    await connection.send(message(1));
    const run = await gateway.nextRun();
    await collect(connection, state("accepted"));
    await gateway.stop({ crash: true });
    run.interrupted = true;
    await gateway.listen();
    await collect(connection, state("uncertain"));
    gateway.resume(run, "Continued answer");
    const events = await collect(connection, state("completed"));
    assert.deepEqual(events.flatMap((event) => (event.type === "message.final" ? [[event.text, event.complete]] : [])), [["Continued answer", true]]);
  });

  it("waits out a Gateway that is starting, and fails a turn it refuses", async (t) => {
    const { gateway, connection } = await setup(t);
    gateway.refusals.push({ code: "UNAVAILABLE", message: "starting", retryable: true, retryAfterMs: 10 });
    await connection.send(message(1));
    gateway.answer(await gateway.nextRun(), "Answer");
    await collect(connection, state("completed"));
    gateway.refusals.push({ code: "FORBIDDEN", message: "missing scope" });
    await connection.send(message(2));
    const failed = (await collect(connection, state("failed", "turn-2"))).at(-1);
    assert.match(JSON.stringify(failed), /missing scope/);
  });

  it("streams snapshots, keeps the text of a failed reply, and marks it incomplete", async (t) => {
    const { gateway, connection } = await setup(t);
    await connection.send(message(1));
    const run = await gateway.nextRun();
    await collect(connection, state("accepted"));
    const partial = collect(connection, (event) => event.type === "message.partial");
    gateway.delta(run, "Half an ans");
    assert.equal(((await partial).at(-1) as { text: string }).text, "Half an ans");
    gateway.fail(run, "model overloaded");
    const events = await collect(connection, state("failed"));
    assert.deepEqual(events.flatMap((event) => (event.type === "message.final" ? [[event.text, event.complete]] : [])), [["Half an ans", false]]);
  });

  it("reads the history when the final event has no text", async (t) => {
    const { gateway, connection } = await setup(t);
    await connection.send(message(1));
    gateway.answer(await gateway.nextRun(), "From the history", { silent: true });
    const events = await collect(connection, state("completed"));
    assert.equal(events.some((event) => event.type === "message.final" && event.text === "From the history"), true);
  });

  it("keeps one session per thread and hides host ids from the Gateway", async (t) => {
    const { gateway, connection } = await setup(t);
    await connection.send(message(1, "private-thread-name"));
    await connection.send(message(2, "other"));
    const keys = [(await gateway.nextRun()).sessionKey, (await gateway.nextRun()).sessionKey];
    assert.notEqual(keys[0], keys[1]);
    for (const key of keys) assert.match(key, /^agent:main:aai-[0-9a-f]{32}$/);
  });

  it("holds a thread's next turn back until the current one ends", async (t) => {
    const { gateway, connection } = await setup(t);
    await connection.send(message(1));
    const first = await gateway.nextRun();
    await collect(connection, state("accepted"));
    await connection.send(message(2));
    await connection.send(message(3, "thread-2"));
    assert.equal((await gateway.nextRun()).text, "Request 3"); // Sent later, but its thread is free.
    gateway.answer(first, "Answer 1");
    assert.equal((await gateway.nextRun()).text, "Request 2");
  });

  it("does not mix up two connections that use the same ids on one Gateway", async (t) => {
    const { gateway, connection, options } = await setup(t);
    const other = await openOpenClaw({ ...options, connectionId: "other" });
    t.after(() => other.close());
    await connection.send(message(1));
    await other.send(message(1));
    const runs = [await gateway.nextRun(), await gateway.nextRun()];
    assert.notEqual(runs[0]!.sessionKey, runs[1]!.sessionKey);
    for (const run of runs) gateway.answer(run, "Answer");
    await collect(connection, state("completed"));
    await collect(other, state("completed"));
  });

  it("does not claim a stop it could not confirm", async (t) => {
    const { gateway, connection } = await setup(t);
    await connection.send(message(1));
    await gateway.nextRun();
    await collect(connection, state("accepted"));
    await gateway.stop();
    await assert.rejects(connection.cancel("turn-1"), (error: { code?: string }) => error.code === "unreachable");
  });

  it("signs the challenge with the device key and passes on the device token", async (t) => {
    const tokens: string[] = [];
    const { gateway, connection } = await setup(t, { device: await createDeviceIdentity(), onDeviceToken: (token) => tokens.push(token) });
    await connection.send(message(1));
    await gateway.nextRun();
    const { device } = gateway.requests[0]!.params as { device: { id: string; nonce: string; signedAt: number } };
    assert.match(device.id, /^[0-9a-f]{64}$/);
    assert.deepEqual([device.nonce, device.signedAt], ["nonce", 1]);
    assert.deepEqual(tokens, ["device-token"]);
  });
});
