// The MCP endpoint, driven by the official MCP client over real HTTP.

import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PICKUP_PROMPT, createMcpHandler, openInbox, setupStep } from "../src/inbox/index.ts";
import type { InboxConnection, McpHandler } from "../src/inbox/index.ts";
import { MemoryStore } from "../src/index.ts";

let inbox: InboxConnection;
let handler: McpHandler;
let server: http.Server;
let client: Client;
let enabled = true;

before(async () => {
  const report = { name: "read_report", description: "Read a synthetic report", inputSchema: { type: "object" } };
  const tools = { list: async () => (enabled ? [report] : []), call: async () => ({ text: "Revenue: 42" }) };
  inbox = await openInbox({ connectionId: "c", store: new MemoryStore(), tools });
  handler = createMcpHandler(inbox.port);
  server = http.createServer(async (incoming, outgoing) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const body = chunks.length === 0 ? null : Buffer.concat(chunks);
    const response = await handler(new Request("http://127.0.0.1/mcp", { method: incoming.method!, headers: incoming.headers as Record<string, string>, body }), {});
    outgoing.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`)));
});

after(async () => {
  await client.close();
  server.close();
  await inbox.close();
});

async function call(name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; value: any }> {
  const result = await client.callTool({ name, arguments: args });
  return { isError: result.isError === true, value: result.structuredContent };
}

describe("MCP", () => {
  it("lists one stable set of tools", async () => {
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    assert.deepEqual(names, ["claim_next", "get_context", "report_progress", "request_input", "finish", "search_tools", "get_tool_schema", "call_tool"]);
  });

  it("carries a whole turn, and refuses a tool the user turned off midway", async () => {
    await inbox.send({ threadId: "t", turnId: "turn", messageId: "m", text: "Summarize the report" });
    const { value: claim } = await call("claim_next");
    assert.equal(claim.messages[0].text, "Summarize the report");
    const { claimId } = claim;
    assert.deepEqual((await call("search_tools", { claimId })).value.tools, [{ name: "read_report", description: "Read a synthetic report" }]);
    assert.equal((await call("call_tool", { claimId, callKey: "1", name: "read_report", args: {} })).value.text, "Revenue: 42");
    enabled = false;
    const refused = await call("call_tool", { claimId, callKey: "2", name: "read_report", args: {} });
    assert.deepEqual([refused.isError, refused.value.code], [true, "tool_not_available"]);
    assert.equal((await call("finish", { claimId, text: "Revenue was 42." })).value.status, "finished");
    assert.equal((await call("claim_next")).value.status, "empty");
  });

  it("tells the assistant how to finish connecting, when the host wants that", async () => {
    let ready = false;
    const withSetup = createMcpHandler(inbox.port, { waiting: async () => ({ items: [{ id: "1" }] }), setup: async () => setupStep({ wake: "mcp_events", ready }) });
    const rpc = async (method: string, params: object = {}): Promise<any> => {
      const response = await withSetup(new Request("http://127.0.0.1/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }), {});
      return ((await response.json()) as { result: unknown }).result;
    };
    assert.equal((await rpc("tools/list")).tools.at(-1).name, "set_up");
    assert.deepEqual((await rpc("tools/call", { name: "list_waiting" })).structuredContent, { items: [{ id: "1" }] });
    assert.match((await rpc("initialize")).instructions, /set_up/);
    const first = (await rpc("tools/call", { name: "set_up" })).structuredContent;
    assert.equal(first.status, "incomplete");
    assert.match(first.instructions, /inbox\.changed/);
    ready = true;
    assert.equal((await rpc("tools/call", { name: "set_up" })).structuredContent.status, "ready");
  });

  it("has a setup step for every way of waking", () => {
    const checkUrl = "https://app.example/check/secret";
    for (const wake of ["mcp_events", "webhook", "check"] as const) {
      const step = setupStep({ wake, ready: false, checkUrl });
      assert.equal(step.status, "incomplete");
      assert.ok(step.instructions.includes(PICKUP_PROMPT));
      assert.equal(step.instructions.includes(checkUrl), wake === "check");
      assert.equal(setupStep({ wake, ready: true }).status, "ready");
    }
    // Without an address it watches the tool, and first takes what waits.
    const watch = setupStep({ wake: "check", ready: false, requestWaiting: true }).instructions;
    assert.match(watch, /^First: A request is waiting now.*list_waiting/);
    // Nothing can start it, so it takes what waits while the user is there.
    assert.equal(setupStep({ wake: "manual", ready: false }).instructions.includes(PICKUP_PROMPT), false);
    assert.ok(setupStep({ wake: "manual", ready: false, requestWaiting: true }).instructions.includes(PICKUP_PROMPT));
  });

  it("answers bad input with an error the assistant can act on", async () => {
    const missing = await call("finish", { text: "x" });
    assert.deepEqual([missing.isError, missing.value.message], [true, '"claimId" is required.']);
    assert.equal((await call("get_context", { claimId: "guess" })).value.code, "claim_invalid");
    await assert.rejects(client.callTool({ name: "nope" }), /Unknown tool/);
  });

  it("refuses malformed HTTP", async () => {
    const post = (body: string, headers = {}) => handler(new Request("http://x/mcp", { method: "POST", body, headers }), {});
    assert.equal((await handler(new Request("http://x/mcp"), {})).status, 405);
    assert.equal((await post("{")).status, 400);
    assert.equal((await post("[]")).status, 400);
    assert.equal((await post("{}", { "mcp-protocol-version": "1999-01-01" })).status, 400);
    assert.equal((await post('{"jsonrpc":"2.0","method":"notifications/initialized"}')).status, 202);
  });
});
