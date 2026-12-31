import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openInbox } from "../src/inbox/index.ts";
import type { InboxOptions } from "../src/inbox/index.ts";
import { MemoryStore } from "../src/index.ts";
import type { HostTool, HostTools } from "../src/index.ts";
import { collect } from "./util.ts";

const message = (n: number, over: object = {}) => ({ threadId: "thread-1", turnId: `turn-${n}`, messageId: `message-${n}`, text: `Request ${n}`, ...over });
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;

function setup(over: Partial<InboxOptions> = {}) {
  const clock = { time: Date.parse("2026-12-30T12:00:00Z"), now: () => clock.time };
  const options: InboxOptions = { connectionId: "c", store: new MemoryStore(), clock, leaseMs: 60_000, pollMs: 20, ...over };
  return { clock, options, open: () => openInbox(options) };
}

async function claim(inbox: Awaited<ReturnType<typeof openInbox>>, caller = {}) {
  const result = await inbox.port.claimNext(caller);
  assert.ok(result.status === "claimed" || result.status === "resumed", `claim_next returned ${result.status}`);
  return result;
}

describe("claims", { concurrency: true }, () => {
  it("lapse to uncertain, are never handed out again, and a late answer still counts", async () => {
    const { clock, open } = setup();
    const inbox = await open();
    await inbox.send(message(1));
    const { claimId } = await claim(inbox);
    clock.time += 60_001;
    await collect(inbox, (event) => event.type === "turn.updated" && event.state === "uncertain");
    assert.deepEqual(await inbox.port.claimNext({}), { status: "empty" });
    assert.equal((await inbox.port.finish({}, { claimId, text: "Late but real" })).status, "finished");
    const events = await collect(inbox, (event) => event.type === "turn.updated" && event.state === "completed");
    assert.equal(events.filter((event) => event.type === "message.final").length, 1);
    await inbox.close();
  });

  it("stay alive while the assistant reports progress", async () => {
    const { clock, open } = setup();
    const inbox = await open();
    await inbox.send(message(1));
    const { claimId } = await claim(inbox);
    for (let step = 0; step < 3; step++) {
      clock.time += 45_000;
      await inbox.port.reportProgress({}, { claimId, text: "Still working" });
    }
    assert.equal((await inbox.port.claimNext({})).status, "busy");
    await inbox.close();
  });

  it("cannot use tools after lapsing once another turn started, but can still finish", async () => {
    const { clock, open } = setup({ tools: { list: async () => [], call: async () => ({ text: "" }) } });
    const inbox = await open();
    await inbox.send(message(1));
    await inbox.send(message(2));
    const first = await claim(inbox);
    clock.time += 60_001;
    const second = await claim(inbox);
    assert.equal(second.turnId, "turn-2");
    await assert.rejects(inbox.port.searchTools({}, { claimId: first.claimId }), code("claim_expired"));
    assert.equal((await inbox.port.finish({}, { claimId: first.claimId, text: "Done" })).status, "finished");
    await inbox.close();
  });

  it("are returned again for the same request key, and only then", async () => {
    const inbox = await setup().open();
    await inbox.send(message(1));
    const first = await inbox.port.claimNext({}, { requestKey: "k" });
    const retry = await inbox.port.claimNext({}, { requestKey: "k" });
    assert.ok(first.status === "claimed" && retry.status === "claimed");
    assert.equal(retry.claimId, first.claimId);
    assert.equal((await inbox.port.claimNext({}, { requestKey: "other" })).status, "busy");
    await inbox.close();
  });

  it("accept a repeated finish once and refuse a different one", async () => {
    const inbox = await setup().open();
    await inbox.send(message(1));
    const { claimId } = await claim(inbox);
    await inbox.port.finish({}, { claimId, text: "Answer" });
    assert.deepEqual(await inbox.port.finish({}, { claimId, text: "Answer" }), { status: "finished", duplicate: true, remaining: 0 });
    await assert.rejects(inbox.port.finish({}, { claimId, text: "Other" }), code("turn_finished"));
    await inbox.close();
  });

  it("deliver a correction before the turn can finish", async () => {
    const inbox = await setup().open();
    await inbox.send(message(1));
    const { claimId } = await claim(inbox);
    await inbox.send(message(1, { messageId: "correction", text: "In French, please" }));
    assert.equal((await inbox.port.reportProgress({}, { claimId, text: "…" })).unreadMessages, 1);
    assert.deepEqual(await inbox.port.finish({}, { claimId, text: "Answer" }), { status: "unread_messages", messages: [{ messageId: "correction", text: "In French, please" }] });
    assert.equal((await inbox.port.finish({}, { claimId, text: "Réponse" })).status, "finished");
    await inbox.close();
  });
});

describe("questions", { concurrency: true }, () => {
  it("wait without a deadline, survive a restart, and resume the same turn", async () => {
    const { clock, open } = setup();
    let inbox = await open();
    await inbox.send(message(1));
    const { claimId } = await claim(inbox);
    const ask = { claimId, requestKey: "q1", question: "Which report?", options: [{ optionId: "a", label: "Sales" }] };
    const asked = await inbox.port.requestInput({}, ask);
    assert.equal(asked.status, "waiting");
    assert.deepEqual(await inbox.port.requestInput({}, ask), asked);
    clock.time += 24 * 3_600_000;
    assert.equal((await inbox.port.claimNext({})).status, "busy");
    await inbox.close();

    inbox = await open();
    const { requestId } = asked;
    await assert.rejects(inbox.respond({ requestId, responseKey: "r0", answer: { optionId: "nope" } }), code("validation"));
    const response = { requestId, responseKey: "r1", answer: { optionId: "a" } };
    assert.equal((await inbox.respond(response)).duplicate, false);
    assert.equal((await inbox.respond(response)).duplicate, true);
    await assert.rejects(inbox.respond({ ...response, responseKey: "r2" }), code("request_resolved"));
    clock.time += 24 * 3_600_000; // The assistant is slow to come back: nothing lapses.
    const resumed = await claim(inbox);
    assert.equal(resumed.status, "resumed");
    assert.equal(resumed.claimId, claimId);
    assert.deepEqual(resumed.answers, [{ requestId, question: "Which report?", answer: { optionId: "a" } }]);
    await inbox.close();
  });

  it("are withdrawn when the turn is stopped", async () => {
    const inbox = await setup().open();
    await inbox.send(message(1));
    const { claimId } = await claim(inbox);
    const { requestId } = await inbox.port.requestInput({}, { claimId, requestKey: "q", question: "Sure?" });
    assert.equal((await inbox.cancel("turn-1")).result, "access_revoked");
    await assert.rejects(inbox.respond({ requestId, responseKey: "r", answer: { text: "Yes" } }), code("request_resolved"));
    const events = await collect(inbox, (event) => event.type === "request.resolved");
    assert.equal((events.at(-1) as { outcome: string }).outcome, "withdrawn");
    await inbox.close();
  });
});

describe("host tools", { concurrency: true }, () => {
  const report: HostTool = { name: "read_report", description: "Read a synthetic report", inputSchema: { type: "object" } };
  function lend() {
    const state = { listed: [report] as HostTool[], calls: 0, scopes: [] as unknown[], during: async () => {} };
    const tools: HostTools = {
      list: async () => state.listed,
      call: async (scope) => {
        state.calls += 1;
        state.scopes.push(scope);
        await state.during();
        return { text: "42" };
      },
    };
    return { state, tools };
  }

  it("run with the turn's own scope, and stop working the moment the host removes them", async () => {
    const { state, tools } = lend();
    const inbox = await setup({ tools }).open();
    await inbox.send(message(1));
    const { claimId } = await claim(inbox);
    assert.deepEqual(await inbox.port.searchTools({}, { claimId, query: "report" }), [{ name: "read_report", description: report.description }]);
    assert.equal((await inbox.port.callTool({}, { claimId, callKey: "1", name: "read_report" })).text, "42");
    assert.deepEqual(state.scopes, [{ connectionId: "c", threadId: "thread-1", turnId: "turn-1" }]);
    state.listed = [];
    await assert.rejects(inbox.port.callTool({}, { claimId, callKey: "2", name: "read_report" }), code("tool_not_available"));
    assert.equal(state.calls, 1);
    await inbox.close();
  });

  it("run once per call key, even when the outcome was lost in a crash", async () => {
    const { state, tools } = lend();
    const { open } = setup({ tools });
    let inbox = await open();
    await inbox.send(message(1));
    const { claimId } = await claim(inbox);
    const call = { claimId, callKey: "1", name: "read_report", args: { id: 1 } };
    await inbox.port.callTool({}, call);
    await inbox.port.callTool({}, call);
    assert.equal(state.calls, 1);
    await assert.rejects(inbox.port.callTool({}, { ...call, args: { id: 2 } }), code("call_key_conflict"));

    state.during = () => new Promise(() => {}); // The process dies while the tool runs.
    void inbox.port.callTool({}, { ...call, callKey: "2" });
    while (state.calls < 2) await new Promise((resolve) => setImmediate(resolve));
    inbox = await open();
    await assert.rejects(inbox.port.callTool({}, { ...call, callKey: "2" }), code("outcome_unknown"));
    assert.equal(state.calls, 2);
    await inbox.close();
  });

  it("do not hand over a result after the turn was stopped", async () => {
    const { state, tools } = lend();
    const inbox = await setup({ tools }).open();
    await inbox.send(message(1));
    const { claimId } = await claim(inbox);
    state.during = async () => void (await inbox.cancel("turn-1"));
    await assert.rejects(inbox.port.callTool({}, { claimId, callKey: "1", name: "read_report" }), code("turn_finished"));
    await assert.rejects(inbox.port.callTool({}, { claimId, callKey: "2", name: "read_report" }), code("turn_finished"));
    await inbox.close();
  });

  it("refuse tools that need approval", async () => {
    const { state, tools } = lend();
    state.listed = [{ ...report, requiresApproval: true }];
    const inbox = await setup({ tools }).open();
    await inbox.send(message(1));
    const { claimId } = await claim(inbox);
    await assert.rejects(inbox.port.callTool({}, { claimId, callKey: "1", name: "read_report" }), code("approval_required"));
    assert.equal(state.calls, 0);
    await inbox.close();
  });
});

describe("routes", { concurrency: true }, () => {
  it("keep threads apart: a caller sees and uses only its own route's turns", async () => {
    const inbox = await setup({ threadRouting: "manual_route_binding" }).open();
    await assert.rejects(inbox.send(message(1)), code("thread_binding_required"));
    await inbox.bindThread("thread-1", "route-a");
    await inbox.bindThread("thread-2", "route-b");
    await inbox.send(message(1));
    await inbox.send(message(2, { threadId: "thread-2" }));
    const a = await claim(inbox, { routeId: "route-a" });
    const b = await claim(inbox, { routeId: "route-b" });
    assert.deepEqual([a.threadId, b.threadId], ["thread-1", "thread-2"]);
    await assert.rejects(inbox.port.getContext({ routeId: "route-b" }, { claimId: a.claimId }), code("claim_invalid"));
    await assert.rejects(inbox.port.finish({ routeId: "route-b" }, { claimId: a.claimId, text: "x" }), code("claim_invalid"));
    await assert.rejects(inbox.port.claimNext({}), code("claim_invalid"));
    await assert.rejects(inbox.bindThread("thread-1", "route-b"), code("validation"));
    await inbox.close();
  });
});

describe("waking", { concurrency: true }, () => {
  function notifier(statuses: ("accepted" | "rejected" | "uncertain")[]) {
    const wakes: object[] = [];
    return { wakes, notifier: { strategy: "webhook", notify: async (wake: object) => (wakes.push(wake), { status: statuses.shift() ?? ("accepted" as const) }) } };
  }
  const delivered = (count: number) => {
    let seen = 0;
    return (event: { type: string }) => event.type === "delivery.updated" && ++seen === count;
  };

  it("happens once per claimable turn and carries no message text", async () => {
    const { wakes, notifier: hook } = notifier([]);
    const inbox = await setup({ notifier: hook }).open();
    await inbox.send(message(1));
    await inbox.send(message(2));
    await inbox.send(message(2));
    await collect(inbox, delivered(1));
    const { claimId } = await claim(inbox);
    assert.deepEqual(wakes, [{ connectionId: "c" }]);
    await inbox.port.finish({}, { claimId, text: "Answer" });
    await collect(inbox, delivered(2)); // The second turn became claimable.
    assert.equal(wakes.length, 2);
    await inbox.close();
  });

  it("is repeated after a restart only when it did not get through", async () => {
    const { wakes, notifier: hook } = notifier(["rejected", "accepted"]);
    const { open } = setup({ notifier: hook });
    let inbox = await open();
    await inbox.send(message(1));
    const events = await collect(inbox, delivered(1));
    assert.equal((events.at(-1) as { status: string }).status, "rejected");
    await inbox.close();
    inbox = await open();
    assert.equal(wakes.length, 2);
    await inbox.close();
    await (await open()).close();
    assert.equal(wakes.length, 2);
  });

  it("reports manual pickup and a broken wake honestly", async () => {
    const manual = await setup().open();
    assert.deepEqual((await manual.describe()).pickup, { mode: "manual", available: true });
    const broken = await setup({ notifier: { ...notifier([]).notifier, available: async () => false } }).open();
    assert.deepEqual((await broken.describe()).pickup, { mode: "notified", strategy: "webhook", available: false });
    await manual.close();
    await broken.close();
  });
});

it("a reader hears of every change at once, not at its next look", { timeout: 5000 }, async () => {
  const { open } = setup({ pollMs: 60_000 });
  const inbox = await open();
  await inbox.send(message(1));
  // Reading before each of the next changes happens.
  const reading = collect(inbox, (event) => event.type === "turn.updated" && event.state === "completed");
  const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
  await pause();
  const { claimId } = await claim(inbox);
  await pause();
  await inbox.port.reportProgress({}, { claimId, text: "Halfway" });
  await pause();
  await inbox.port.finish({}, { claimId, text: "Done" });
  await reading;
  await inbox.close();
});
