import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { it } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { AssistantEventSchema, MemoryStore, OutboundMessageSchema } from "../src/index.ts";
import { SqliteStore } from "../src/node/index.ts";

const spec = new URL("../spec/v1/", import.meta.url);

it("the generated validators agree with a standard JSON Schema validator", () => {
  const ajv = new Ajv2020({ strict: false });
  for (const file of fs.readdirSync(spec)) ajv.addSchema(JSON.parse(fs.readFileSync(new URL(file, spec), "utf8")));
  const base = { cursor: "1", at: "2026-12-30T12:00:00.000Z", threadId: "t", turnId: "u" };
  const samples: [typeof AssistantEventSchema | typeof OutboundMessageSchema, unknown[]][] = [
    [OutboundMessageSchema, [{ threadId: "t", turnId: "u", messageId: "m", text: "x" }, { threadId: "t", turnId: "u", messageId: "m", text: "" }, { threadId: "", turnId: "u", messageId: "m", text: "x" }, {}, null]],
    [AssistantEventSchema, [{ ...base, type: "turn.updated", state: "queued" }, { ...base, type: "turn.updated", state: "sleeping" }, { ...base, type: "message.final", text: "x", complete: true }, { ...base, type: "message.final", text: "x" }, { type: "message.partial", threadId: "t", turnId: "u", text: "" }, { ...base, type: "other" }]],
  ];
  for (const [schema, values] of samples) for (const value of values) assert.equal(schema.is(value), ajv.validate(schema.schemaId, value), JSON.stringify(value));
});

for (const kind of ["memory", "SQLite"]) {
  it(`the ${kind} store commits everything or nothing and never overlaps transactions`, async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "aai-"));
    const sqlite = kind === "SQLite" ? new SqliteStore(path.join(directory, "a.db")) : undefined;
    const store = sqlite ?? new MemoryStore();
    t.after(async () => {
      await sqlite?.close();
      fs.rmSync(directory, { recursive: true });
    });
    await assert.rejects(
      store.transaction("c", async (tx) => {
        await tx.put("a", 1);
        throw new Error("stop");
      }),
      /stop/,
    );
    await Promise.all(Array.from({ length: 20 }, () => store.transaction("c", async (tx) => tx.put("n", (((await tx.get("n")) as number) ?? 0) + 1))));
    await store.transaction("other", (tx) => tx.put("n", "other"));
    await store.transaction("c", async (tx) => {
      assert.equal(await tx.get("a"), undefined);
      assert.equal(await tx.get("n"), 20);
      for (const key of ["e/2", "e/1", "e/3", "f/1"]) await tx.put(key, key);
      assert.deepEqual((await tx.list("e/")).map(({ key }) => key), ["e/1", "e/2", "e/3"]);
      assert.deepEqual((await tx.list("e/", { after: "e/1", limit: 1 })).map(({ key }) => key), ["e/2"]);
      await tx.delete("e/2");
      assert.equal((await tx.list("e/")).length, 2);
    });
  });
}
