import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openInbox } from "../src/inbox/index.ts";
import { MemoryStore } from "../src/index.ts";
import { createCheckNotifier } from "../src/wake/check.ts";
import { createWebhookNotifier } from "../src/wake/webhook.ts";
import { collect } from "./util.ts";

const SECRET = "crsr_secret";
const message = (n: number) => ({ threadId: "t", turnId: `turn-${n}`, messageId: `m${n}`, text: `Private ${n}` });

describe("the webhook wake", { concurrency: true }, () => {
  /** `answers` are statuses; undefined is a request without an answer. */
  const notify = async (...answers: (number | undefined)[]) => {
    const requests: { url: string; headers: { [name: string]: string }; body: string }[] = [];
    const notifier = createWebhookNotifier({
      url: "https://hooks.example/1",
      key: SECRET,
      retryDelaysMs: [1, 1],
      post: async (url, request) => {
        requests.push({ url, ...request });
        const status = answers.shift();
        if (status === undefined) throw new Error(`no answer from ${SECRET}`);
        return { status, body: SECRET };
      },
    });
    const inbox = await openInbox({ connectionId: "c", store: new MemoryStore(), notifier, pollMs: 20 });
    await inbox.send(message(1));
    const event = (await collect(inbox, ({ type }) => type === "delivery.updated")).at(-1);
    const info = await inbox.describe();
    await inbox.close();
    assert.ok(!JSON.stringify([event, info]).includes(SECRET), "the key stays private");
    assert.ok(event?.type === "delivery.updated");
    return { requests, status: event.status, detail: event.detail, pickup: info.pickup };
  };

  it("posts with the key, and says nothing about the message", async () => {
    const { requests, status, pickup } = await notify(200);
    assert.deepEqual(requests, [{ url: "https://hooks.example/1", headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" }, body: '{"event":"inbox.changed","pending":true}' }]);
    assert.equal(status, "accepted");
    assert.deepEqual(pickup, { mode: "notified", strategy: "webhook", available: true });
  });

  it("tries again when the receiver is busy, and stops at a clear refusal", async () => {
    assert.deepEqual((await notify(429, 503, 200)).status, "accepted");
    const refused = await notify(401);
    assert.deepEqual([refused.status, refused.detail, refused.requests.length], ["rejected", "The webhook answered 401.", 1]);
  });

  it("calls a wake without an answer uncertain", async () => {
    const silent = await notify();
    assert.deepEqual([silent.status, silent.requests.length], ["uncertain", 3]);
  });

  it("refuses an address or key that cannot work, without repeating it", () => {
    const post = async () => ({ status: 200, body: "" });
    for (const options of [{ url: `http://hooks.example/${SECRET}`, key: SECRET }, { url: SECRET, key: SECRET }, { url: "https://hooks.example", key: `${SECRET}\n` }, { url: "https://hooks.example", key: "" }]) {
      assert.throws(() => createWebhookNotifier({ ...options, post }), (error: Error) => !error.message.includes(SECRET));
    }
  });
});

describe("the check wake", () => {
  it("answers whether work waits, until it is claimed, and knows when checks stop", async (t) => {
    let now = 1_000_000;
    const clock = { now: () => now };
    const store = new MemoryStore();
    const notifier = createCheckNotifier({ connectionId: "c", store, clock });
    const inbox = await openInbox({ connectionId: "c", store, notifier, clock, pollMs: 20 });
    t.after(() => inbox.close());
    assert.equal((await inbox.describe()).pickup.available, false);
    assert.deepEqual(await notifier.check(inbox), { pending: false });
    assert.equal((await inbox.describe()).pickup.available, true);

    await inbox.send(message(1));
    assert.deepEqual(await notifier.check(inbox), { pending: true });
    assert.deepEqual(await notifier.check(inbox), { pending: true });
    const claim = await inbox.port.claimNext({});
    assert.ok(claim.status === "claimed");
    await inbox.send(message(2));
    assert.deepEqual(await notifier.check(inbox), { pending: false }, "one request at a time");
    await inbox.port.finish({}, { claimId: claim.claimId, text: "Done" });
    assert.deepEqual(await notifier.check(inbox), { pending: true });

    // For one that watches a list: the item stays the same until other work waits.
    const { items } = await notifier.waiting(inbox);
    assert.equal(items.length, 1);
    assert.deepEqual(await notifier.waiting(inbox), { items });
    const second = await inbox.port.claimNext({});
    assert.ok(second.status === "claimed");
    assert.deepEqual(await notifier.waiting(inbox), { items: [] });
    await inbox.port.finish({}, { claimId: second.claimId, text: "Done" });
    await inbox.send(message(3));
    await inbox.notifyPending();
    const [third] = (await notifier.waiting(inbox)).items;
    assert.ok(third !== undefined && third.id !== items[0]!.id);

    now += 91_000;
    assert.equal((await inbox.describe()).pickup.available, false);
    // A new process, after the checks resumed.
    await notifier.check(inbox);
    const other = createCheckNotifier({ connectionId: "c", store, clock });
    assert.equal(await other.available!(), true);
    assert.equal(await other.lastCheckAt(), new Date(now).toISOString());
    await inbox.disconnect();
    assert.deepEqual(await notifier.check(inbox), { pending: false });
  });
});
