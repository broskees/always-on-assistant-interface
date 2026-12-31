import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TestContext } from "node:test";
import { openHermes } from "../src/adapters/hermes/index.ts";
import type { HermesOptions } from "../src/adapters/hermes/index.ts";
import { MemoryStore } from "../src/index.ts";
import type { AssistantConnection, AssistantEvent } from "../src/index.ts";
import { FakeHermes } from "./fake-hermes.ts";
import { collect } from "./util.ts";

async function setup(t: TestContext, options: Partial<HermesOptions> = {}) {
  const hermes = await new FakeHermes().listen();
  const store = new MemoryStore();
  const opened: AssistantConnection[] = [];
  const open = async (): Promise<AssistantConnection> => {
    const connection = await openHermes({ connectionId: "c", store, url: hermes.url, key: hermes.key, pollMs: 20, maxBackoffMs: 50, ...options });
    opened.push(connection);
    return connection;
  };
  t.after(async () => {
    await Promise.all(opened.map((connection) => connection.close()));
    await hermes.stop().catch(() => undefined);
  });
  return { hermes, open, connection: await open() };
}
const message = (n = 1, threadId = "t") => ({ threadId, turnId: `turn-${n}`, messageId: `m${n}`, text: `Request ${n}` });
const state = (wanted: string, turnId = "turn-1") => (event: AssistantEvent) => event.type === "turn.updated" && event.turnId === turnId && event.state === wanted;
const until = async (what: () => boolean | Promise<boolean>): Promise<void> => {
  while (!(await what())) await new Promise((resolve) => setTimeout(resolve, 5));
};
const posts = (hermes: FakeHermes, path = "/v1/runs") => hermes.requests.filter((request) => request.method === "POST" && request.path === path);

describe("hermes", { concurrency: true, timeout: 20_000 }, () => {
  it("shows live text of the answer, without what was said before a tool", async (t) => {
    const { hermes, connection } = await setup(t);
    await connection.send(message());
    const run = await hermes.nextRun();
    hermes.say(run, "Let me look.");
    await collect(connection, (event) => event.type === "message.partial" && event.text === "Let me look.");
    hermes.emit(run, "tool.started");
    hermes.say(run, "It is ");
    hermes.say(run, "four.");
    const events = await collect(connection, (event) => event.type === "message.partial" && event.text.endsWith("four."));
    assert.equal((events.at(-1) as { text: string }).text, "It is four.");
    hermes.end(run, "completed", "It is four.");
    await collect(connection, state("completed"));
  });

  it("shows that work began, although Hermes sends no event for it", async (t) => {
    const { hermes, connection } = await setup(t);
    await connection.send(message());
    const run = await hermes.nextRun();
    run.status = "queued";
    await collect(connection, state("accepted"));
    // Long enough for the stream to be open.
    await new Promise((resolve) => setTimeout(resolve, 100));
    run.status = "running";
    await collect(connection, state("working"));
  });

  it("starts a run once when the answer to the request was lost", async (t) => {
    const { hermes, connection } = await setup(t);
    hermes.dropNextAnswer = true;
    await connection.send(message());
    const run = await hermes.nextRun();
    hermes.end(run, "completed", "Done");
    await collect(connection, state("completed"));
    assert.equal(hermes.runs.size, 1);
    const keys = posts(hermes).map(({ headers }) => headers["idempotency-key"]);
    assert.ok(keys.length >= 2);
    assert.equal(new Set(keys).size, 1);
  });

  it("never asks again once Hermes may have forgotten the key", async (t) => {
    let now = Date.now();
    const { hermes, open, connection } = await setup(t, { clock: { now: () => now } });
    hermes.dropNextAnswer = true;
    await connection.send(message());
    await hermes.nextRun();
    await connection.close();
    const before = posts(hermes).length;
    now += 24 * 3_600_000;
    await collect(await open(), state("uncertain"));
    assert.equal(posts(hermes).length, before);
  });

  it("waits while Hermes is full, and the turn can still be withdrawn", async (t) => {
    const { hermes, connection } = await setup(t);
    hermes.refusals.push({ status: 429, code: "too_many", retryAfter: "30" });
    await connection.send(message());
    await until(() => hermes.refusals.length === 0);
    await until(async () => (await connection.cancel("turn-1").catch(() => undefined))?.result !== undefined);
    const events = await collect(connection, state("cancelled"));
    assert.deepEqual(events.map((event) => event.type === "turn.updated" && event.state), ["queued", "cancelled"]);
    assert.equal(hermes.runs.size, 0);
  });

  it("fails a turn that Hermes refuses", async (t) => {
    const { hermes, connection } = await setup(t);
    hermes.refusals.push({ status: 409, code: "permission_denied" });
    await connection.send(message());
    const failed = (await collect(connection, state("failed"))).at(-1);
    assert.deepEqual(failed?.type === "turn.updated" && failed.error, { code: "provider_error", message: "Hermes: permission_denied" });
  });

  it("publishes the incomplete answer of a run that failed", async (t) => {
    const { hermes, connection } = await setup(t);
    await connection.send(message());
    hermes.end(await hermes.nextRun(), "failed", "So far: two files.", "Out of budget");
    const events = await collect(connection, state("failed"));
    assert.deepEqual(events.flatMap((event) => (event.type === "message.final" ? [[event.text, event.complete]] : [])), [["So far: two files.", false]]);
  });

  it("reports a crash during a run as uncertain, never runs it again, and frees the thread", async (t) => {
    const { hermes, connection } = await setup(t);
    await connection.send(message());
    await hermes.nextRun();
    await collect(connection, state("working"));
    await hermes.stop({ crash: true });
    await until(async () => (await connection.describe()).reachability === "unreachable");
    await hermes.listen();
    await collect(connection, state("uncertain"));
    await connection.send(message(2));
    const next = await hermes.nextRun();
    assert.equal(next.input, "Request 2");
    hermes.end(next, "completed", "Answer 2");
    const events = await collect(connection, state("completed", "turn-2"));
    assert.equal(events.some(state("cancelled")), false);
    assert.equal(hermes.runs.size, 2);
    // The person has looked, and puts it away.
    assert.equal((await connection.cancel("turn-1")).result, "provider_stopped");
  });

  it("does not call a turn cancelled that nobody here stopped", async (t) => {
    const { hermes, connection } = await setup(t);
    await connection.send(message());
    hermes.end(await hermes.nextRun(), "cancelled", "Operation interrupted.");
    const events = await collect(connection, state("uncertain"));
    assert.equal(events.some((event) => event.type === "message.final"), false);
  });

  it("asks the host to approve, and passes the answer on once", async (t) => {
    const { hermes, connection } = await setup(t);
    await connection.send(message());
    const run = await hermes.nextRun();
    hermes.ask(run, { kind: "approval", prompt_id: "p1", description: "Delete files", command: "rm -r build", choices: ["once", "deny"] });
    const opened = (await collect(connection, state("waiting_input"))).find((event) => event.type === "request.opened");
    assert.ok(opened?.type === "request.opened");
    const { requestId, question, options } = opened.request;
    assert.equal(question, "Delete files\nrm -r build");
    assert.deepEqual(options, [{ optionId: "once", label: "Allow once" }, { optionId: "deny", label: "Deny" }]);
    await assert.rejects(connection.respond({ requestId, responseKey: "k", answer: { text: "sure" } }), { code: "validation" });
    await assert.rejects(connection.respond({ requestId, responseKey: "k", answer: { optionId: "always" } }), { code: "validation" });
    assert.equal((await connection.respond({ requestId, responseKey: "k", answer: { optionId: "deny" } })).duplicate, false);
    assert.equal((await connection.respond({ requestId, responseKey: "k", answer: { optionId: "deny" } })).duplicate, true);
    await assert.rejects(connection.respond({ requestId, responseKey: "k2", answer: { optionId: "once" } }), { code: "request_resolved" });
    await until(() => run.answers.length > 0);
    hermes.end(run, "completed", "I left them.");
    await collect(connection, state("completed"));
    assert.deepEqual(run.answers, [{ kind: "approval", value: "deny" }]);
  });

  it("answers a question that was asked before the host restarted, and while Hermes was away", async (t) => {
    const { hermes, open, connection } = await setup(t);
    await connection.send(message());
    const run = await hermes.nextRun();
    hermes.ask(run, { kind: "clarify", prompt_id: "q1", question: "Which one?", choices: ["Red", "Blue"] });
    await collect(connection, state("waiting_input"));
    await connection.close();
    const second = await open();
    const opened = (await collect(second, state("waiting_input"))).find((event) => event.type === "request.opened");
    assert.ok(opened?.type === "request.opened");
    await hermes.stop();
    await second.respond({ requestId: opened.request.requestId, responseKey: "k", answer: { optionId: "2" } });
    await hermes.listen();
    await until(() => run.answers.length > 0);
    assert.deepEqual(run.answers, [{ kind: "clarify", value: "Blue" }]);
    hermes.end(run, "completed", "Blue it is.");
    const events = await collect(second, state("completed"));
    assert.equal(events.filter((event) => event.type === "request.opened").length, 1);
  });

  it("withdraws a question that Hermes stopped asking", async (t) => {
    const { hermes, connection } = await setup(t);
    await connection.send(message());
    const run = await hermes.nextRun();
    hermes.ask(run, { kind: "approval", prompt_id: "p1", command: "ls", choices: ["once", "deny"] });
    await collect(connection, state("waiting_input"));
    hermes.expire(run);
    const events = await collect(connection, (event) => event.type === "request.resolved");
    assert.equal((events.at(-1) as { outcome: string }).outcome, "withdrawn");
    hermes.end(run, "completed", "Went on.");
    await collect(connection, state("completed"));
  });

  it("says why Hermes cannot be used, and never shows the key", async (t) => {
    const { connection } = await setup(t, { key: "wrong-secret" });
    await until(async () => (await connection.describe()).reachability === "unreachable");
    const info = await connection.describe();
    assert.equal(info.reason, "Hermes refused the key.");
    assert.equal(JSON.stringify(info).includes("wrong-secret"), false);
    await connection.send(message());
    assert.equal((await connection.cancel("turn-1")).result, "withdrawn");
  });

  it("does not use a Hermes that could run a repeated request twice", async (t) => {
    const { hermes, connection } = await setup(t);
    await until(async () => (await connection.describe()).reachability === "reachable");
    await connection.close();
    hermes.durable = false;
    const second = await openHermes({ connectionId: "other", store: new MemoryStore(), url: `${hermes.url}/v1/`, key: hermes.key, maxBackoffMs: 50 });
    t.after(() => second.close());
    await until(async () => (await second.describe()).reachability === "unreachable");
    assert.match((await second.describe()).reason!, /only once/);
    await second.send(message());
    assert.equal(posts(hermes).length, 0);
  });

  it("notices an idle Hermes going away and coming back", async (t) => {
    const { hermes, connection } = await setup(t, { probeMs: 20 });
    await until(async () => (await connection.describe()).reachability === "reachable");
    await hermes.stop();
    await until(async () => (await connection.describe()).reachability === "unreachable");
    await hermes.listen();
    await until(async () => (await connection.describe()).reachability === "reachable");
  });

  it("stops a running turn when the connection is ended", async (t) => {
    const { hermes, connection } = await setup(t);
    await connection.send(message());
    const run = await hermes.nextRun();
    await collect(connection, state("working"));
    await connection.disconnect();
    assert.equal(run.status, "cancelled");
  });
});
