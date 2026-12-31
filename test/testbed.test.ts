// The testbed with a stand-in for every assistant. Runs as its own process,
// because it uses the package as a host would.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

it("the testbed checks a stand-in for each of the six assistants", { timeout: 60_000 }, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "aai-testbed-"));
  const child = spawn(process.execPath, ["--conditions=development", fileURLToPath(new URL("testbed-program.ts", import.meta.url)), directory], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(async () => {
    if (child.exitCode === null) {
      const gone = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await gone;
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  let output = "";
  for await (const chunk of child.stdout) {
    output += String(chunk);
    if (output.includes("\n")) break;
  }
  const { page, base } = JSON.parse(output) as { page: string; base: string };
  const local = { "x-aai-local": "1" };
  const act = (action: string, body: object): Promise<Response> => fetch(`${page}/${action}`, { method: "POST", headers: local, body: JSON.stringify(body) });
  const state = async (): Promise<any> => (await fetch(`${page}/state`, { headers: local })).json();
  const ids = ["dot", "grok", "duet", "muse", "openclaw", "hermes"];

  // Nobody else gets in.
  assert.equal((await fetch(`${page}/state`)).status, 403);
  assert.equal((await fetch(`${base}/state`, { headers: local })).status, 404);
  assert.equal((await fetch(`${base}/dot/mcp`, { method: "POST", body: "{}" })).status, 401);
  assert.equal((await fetch(`${base}/muse/check/guess`)).status, 404);
  assert.equal((await fetch(`${base}/duet/register`, { method: "POST", body: JSON.stringify({ redirect_uris: ["https://elsewhere.example/callback"] }) })).status, 400);

  // Only an assistant without a documented return address may use its own computer, and no other plain http.
  const register = async (id: string, uri: string): Promise<number> => (await fetch(`${base}/${id}/register`, { method: "POST", body: JSON.stringify({ redirect_uris: [uri] }) })).status;
  assert.deepEqual([await register("grok", "http://localhost:8787/callback"), await register("grok", "http://elsewhere.example/callback"), await register("dot", "http://localhost:8787/callback")], [201, 400, 400]);

  // A sign-in gives nothing until the person allows it, and nothing after a refusal.
  const callback = "https://claude.ai/callback";
  const client = (await (await fetch(`${base}/duet/register`, { method: "POST", body: JSON.stringify({ redirect_uris: [callback] }) })).json()) as { client_id: string };
  const asked = await fetch(`${base}/duet/authorize?${new URLSearchParams({ client_id: client.client_id, redirect_uri: callback, response_type: "code", code_challenge: "x", code_challenge_method: "S256", state: "s" })}`, { redirect: "manual" });
  const ticket = asked.headers.get("location")!;
  const shown = await (await fetch(ticket)).text();
  const [waiting, ...others] = (await state()).signIns;
  assert.deepEqual([waiting.id, waiting.returnsTo, others.length], ["duet", "claude.ai", 0]);
  assert.ok(shown.includes(waiting.code));
  assert.equal((await fetch(`${base}/dot/${ticket.split("/duet/")[1]}`)).status, 410);
  assert.equal((await act("allow", { id: "dot", code: waiting.code })).status, 400);
  assert.equal((await act("refuse", { id: "duet", code: waiting.code })).status, 200);
  const back = new URL((await fetch(ticket, { redirect: "manual" })).headers.get("location")!).searchParams;
  assert.deepEqual([back.get("error"), back.get("code"), back.get("state")], ["access_denied", null, "s"]);

  // The page answers only to names it was given. `fetch` cannot set the host.
  const openAs = (host: string): Promise<number | undefined> =>
    new Promise((resolve, reject) => void http.get(page, { headers: { host } }, (response) => (response.resume(), resolve(response.statusCode))).on("error", reject));
  assert.deepEqual([await openAs("my-mac:8788"), await openAs("elsewhere.example")], [200, 403]);

  // Every assistant is connected and tested without a further click.
  let assistants: any[];
  do {
    await new Promise((resolve) => setTimeout(resolve, 100));
    ({ assistants } = await state());
  } while (assistants.some(({ results, running }) => running || results.answer === undefined));
  assert.deepEqual(assistants.flatMap(({ id, steps }) => steps.filter((step: any) => !step.done).map((step: any) => `${id}: ${step.title}: ${step.text}`)), []);

  for (const id of ids) assert.equal((await act("check", { id })).status, 200);
  do {
    // Duet has no wake: this is the person asking it.
    await act("pick-up", { id: "duet" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    ({ assistants } = await state());
  } while (assistants.some(({ running }) => running));

  const outcomes = Object.fromEntries(assistants.map(({ id, results }) => [id, Object.fromEntries(Object.entries(results).map(([check, result]: [string, any]) => [check, result.status === "failed" ? result.detail : result.status]))]));
  const hosted = { answer: "passed", tool: "passed", question: "passed", stop: "passed" };
  assert.deepEqual(outcomes, { dot: hosted, grok: hosted, duet: hosted, muse: hosted, openclaw: { ...hosted, tool: "skipped", question: "skipped" }, hermes: { ...hosted, tool: "skipped" } });
  const modes = Object.fromEntries(assistants.map(({ id, connection }) => [id, connection.pickup.strategy ?? connection.pickup.mode]));
  assert.deepEqual(modes, { dot: "mcp_events", grok: "webhook", duet: "manual", muse: "check", openclaw: "direct", hermes: "direct" });
  child.stdin.end();
  assert.equal(await new Promise((resolve) => child.once("exit", resolve)), 0);
});
