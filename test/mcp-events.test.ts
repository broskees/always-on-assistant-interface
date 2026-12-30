import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { createMcpHandler, openInbox } from "../src/inbox/index.ts";
import { MemoryStore } from "../src/index.ts";
import { isPublicAddress, postPublic } from "../src/node/index.ts";
import { createMcpEvents } from "../src/wake/mcp-events.ts";
import type { McpEventsOptions } from "../src/wake/mcp-events.ts";
import { collect } from "./util.ts";

const url = "https://receiver.example.com/callback";
const newSecret = () => `whsec_${randomBytes(32).toString("base64")}`;

/** An inbox with events, and a receiver that checks signatures like ChatGPT does. */
async function setup(over: Partial<McpEventsOptions> = {}) {
  const clock = { time: Date.parse("2026-12-30T12:00:00Z"), now: () => clock.time };
  const store = new MemoryStore();
  const receiver = { secret: newSecret(), answers: [] as (number | "lost")[], echo: true, events: [] as { eventId: string; data: object }[], verifications: 0, attempts: [] as string[] };
  const post: McpEventsOptions["post"] = async (_url, { headers, body }) => {
    const expected = createHmac("sha256", Buffer.from(receiver.secret.slice(6), "base64")).update(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`).digest("base64");
    assert.ok(headers["webhook-signature"]!.split(" ").includes(`v1,${expected}`), "a valid signature");
    const message = JSON.parse(body);
    if (message.type === "verification") {
      receiver.verifications += 1;
      return { status: 200, body: JSON.stringify({ challenge: receiver.echo ? message.challenge : "wrong" }) };
    }
    assert.equal(headers["webhook-id"], message.eventId);
    receiver.attempts.push(message.eventId);
    const answer = receiver.answers.shift() ?? 202;
    if (answer === "lost") throw new Error("socket hang up");
    if (answer < 300) receiver.events.push(message);
    return { status: answer, body: "" };
  };
  const events = createMcpEvents({ connectionId: "c", store, post, clock, retryDelaysMs: [1, 1], onSubscribed: () => void inbox.notifyPending(), ...over });
  const inbox = await openInbox({ connectionId: "c", store, notifier: events, clock, pollMs: 20 });
  const handler = createMcpHandler(inbox.port, { events });
  const rpc = async (method: string, params: object = {}) => {
    const response = await handler(new Request("https://x/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }), {});
    return (await response.json()) as { result?: any; error?: { code: number; data?: { reason: string } } };
  };
  const subscribe = (more: object = {}) => rpc("events/subscribe", { name: "inbox.changed", arguments: {}, delivery: { mode: "webhook", url, secret: receiver.secret }, cursor: null, ...more });
  const send = (n: number) => inbox.send({ threadId: "t", turnId: `turn-${n}`, messageId: `m-${n}`, text: "A private request" });
  const delivery = (count: number) => {
    let seen = 0;
    return collect(inbox, (event) => event.type === "delivery.updated" && ++seen === count).then((all) => all.at(-1) as { status: string; detail?: string });
  };
  return { clock, receiver, events, inbox, rpc, subscribe, send, delivery };
}

describe("MCP Events", { concurrency: true }, () => {
  it("advertises, verifies the callback, and wakes with a signed event that carries no message text", async () => {
    const { receiver, rpc, subscribe, send, delivery, inbox } = await setup();
    assert.deepEqual((await rpc("initialize", { protocolVersion: "2025-11-25" })).result.capabilities, { tools: {}, events: {} });
    assert.equal((await rpc("events/list")).result.events[0].name, "inbox.changed");
    const { result } = await subscribe();
    assert.equal(result.refreshBefore, "2026-12-31T12:00:00.000Z");
    assert.equal(receiver.verifications, 1);
    await send(1);
    assert.equal((await delivery(1)).status, "accepted");
    assert.deepEqual(receiver.events.map((event) => event.data), [{ pending: true }]);
    assert.equal(JSON.stringify(receiver.events).includes("private"), false);
    assert.equal((await inbox.describe()).pickup.available, true);
    await inbox.close();
  });

  it("reports a message sent without a subscription, and delivers it when one starts", async () => {
    const { receiver, subscribe, send, delivery, inbox } = await setup();
    await send(1);
    assert.match((await delivery(1)).detail!, /No active subscription/);
    assert.equal((await inbox.describe()).pickup.available, false);
    await subscribe();
    assert.equal((await delivery(2)).status, "accepted");
    assert.equal(receiver.events.length, 1);
    await inbox.close();
  });

  it("renews in place, accepts a new secret, and stops when a subscription runs out", async () => {
    const { clock, receiver, events, subscribe, send, delivery, inbox } = await setup({ maxTtlMs: 3_600_000 });
    const first = await subscribe({ ttlMs: null });
    assert.equal(first.result.refreshBefore, "2026-12-30T13:00:00.000Z");
    clock.time += 3_000_000;
    const old = receiver.secret;
    receiver.secret = newSecret();
    const renewed = await subscribe();
    assert.equal(renewed.result.id, first.result.id);
    assert.equal((await events.subscriptions()).length, 1);
    assert.equal(receiver.verifications, 1);
    receiver.secret = old; // The receiver has not switched yet: both keys sign.
    await send(1);
    assert.equal((await delivery(1)).status, "accepted");
    clock.time += 3_600_001;
    assert.equal(await events.available!(), false);
    await inbox.close();
  });

  it("tries again with the same event id, and gives up on a final refusal", async () => {
    const { receiver, events, subscribe, send, delivery, inbox } = await setup();
    await subscribe();
    receiver.answers.push(503, "lost", 202);
    await send(1);
    assert.equal((await delivery(1)).status, "accepted");
    assert.equal(receiver.attempts.length, 3);
    assert.equal(new Set(receiver.attempts).size, 1);
    await inbox.cancel("turn-1");
    receiver.answers.push(410);
    await send(2);
    assert.equal((await delivery(2)).status, "rejected");
    assert.equal(receiver.attempts.length, 4);
    assert.deepEqual(await events.subscriptions(), []);
    await inbox.close();
  });

  it("refuses bad subscriptions and unsubscribes twice without error", async () => {
    const { receiver, events, rpc, subscribe, inbox } = await setup();
    const delivery = { mode: "webhook", url, secret: receiver.secret };
    for (const bad of [{ name: "other" }, { arguments: { x: 1 } }, { ttlMs: -1 }, { delivery: { ...delivery, url: "http://receiver.example.com" } }, { delivery: { ...delivery, secret: "whsec_c2hvcnQ=" } }, { delivery: { mode: "poll" } }]) {
      assert.equal((await subscribe(bad)).error?.code, -32602, JSON.stringify(bad));
    }
    receiver.echo = false;
    const failed = await subscribe();
    assert.deepEqual([failed.error?.code, failed.error?.data?.reason], [-32015, "challenge_failed"]);
    receiver.echo = true;
    await subscribe();
    const stop = { name: "inbox.changed", arguments: {}, delivery: { mode: "webhook", url } };
    assert.deepEqual((await rpc("events/unsubscribe", stop)).result, {});
    assert.deepEqual((await rpc("events/unsubscribe", stop)).result, {});
    assert.deepEqual(await events.subscriptions(), []);
    await inbox.close();
  });

  it("only posts to public addresses", async () => {
    for (const address of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "192.168.1.1", "172.20.0.1", "100.100.1.1", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "2002:7f00:1::"]) assert.equal(isPublicAddress(address), false, address);
    for (const address of ["8.8.8.8", "2606:4700::1111"]) assert.equal(isPublicAddress(address), true, address);
    const request = { headers: {}, body: "{}" };
    for (const target of ["https://127.0.0.1/", "https://[::1]/", "https://localhost/", "http://example.com/"]) await assert.rejects(postPublic(target, request), /not public|Only https/, target);
  });
});
