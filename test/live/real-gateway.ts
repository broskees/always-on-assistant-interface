// Runs a real OpenClaw Gateway for tests: its own state folder, loopback only,
// and a stub model on this machine in place of a paid one. Needs
// OPENCLAW_ENTRY, the path of an installed openclaw.mjs.

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

export const TOKEN = "aai-live-test-token";

/** What a stub model sees of a request: the last message, and whether it may use tools. */
export interface StubRequest {
  lastRole: string | undefined;
  lastContent: string;
  hasTools: boolean;
}

/** Answers each prompt with `reply(prompt)`, which may take its time. */
export async function startStubModel(reply: (prompt: string, request: StubRequest) => Promise<string | { tool: string; args: object }>) {
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", async () => {
      const { messages = [], tools = [] } = JSON.parse(body || "{}");
      const last = messages.filter((message: { role: string }) => message.role === "user").at(-1)?.content;
      const prompt = typeof last === "string" ? last : (last ?? []).map((part: { text?: string }) => part.text ?? "").join("");
      const send = (delta: object, finish: string | null = null) =>
        response.write(`data: ${JSON.stringify({ id: "stub", object: "chat.completion.chunk", created: 1, model: "stub", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      response.writeHead(200, { "content-type": "text/event-stream" });
      send({ role: "assistant", content: "" });
      const text = await reply(prompt, { lastRole: messages.at(-1)?.role, lastContent: JSON.stringify(messages.at(-1)?.content ?? ""), hasTools: tools.length > 0 });
      if (response.destroyed) return;
      if (typeof text === "string") {
        send({ content: text.slice(0, 5) });
        send({ content: text.slice(5) });
        send({}, "stop");
      } else {
        send({ tool_calls: [{ index: 0, id: `call_${messages.length}`, type: "function", function: { name: text.tool, arguments: JSON.stringify(text.args) } }] });
        send({}, "tool_calls");
      }
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, close: () => (server.closeAllConnections(), server.close()) };
}

export async function startRealGateway(modelPort: number) {
  const entry = process.env.OPENCLAW_ENTRY;
  if (entry === undefined) throw new Error("Set OPENCLAW_ENTRY to the path of openclaw.mjs.");
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "aai-openclaw-"));
  const port = await freePort();
  const model = { id: "stub", name: "Stub", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 4096 };
  const config = {
    gateway: { mode: "local", port, bind: "loopback", auth: { mode: "token", token: TOKEN } },
    agents: { defaults: { model: { primary: "stub/stub" }, workspace: path.join(home, "workspace"), skipBootstrap: true } },
    models: { mode: "merge", providers: { stub: { baseUrl: `http://127.0.0.1:${modelPort}/v1`, apiKey: "stub", api: "openai-completions", models: [model] } } },
  };
  fs.writeFileSync(path.join(home, "openclaw.json"), JSON.stringify(config));
  let child: ChildProcess;
  let log = "";
  const start = async (): Promise<void> => {
    // Only what the child needs: none of this machine's keys or settings.
    const env = { PATH: process.env.PATH, HOME: home, TMPDIR: os.tmpdir(), OPENCLAW_HOME: home, OPENCLAW_STATE_DIR: home, OPENCLAW_CONFIG_PATH: path.join(home, "openclaw.json"), OPENCLAW_DISABLE_BONJOUR: "1", OPENCLAW_NO_RESPAWN: "1", OPENCLAW_EXEC_SHELL_SNAPSHOT: "0", OPENCLAW_SKIP_CHANNELS: "1" };
    child = spawn(process.execPath, [entry, "gateway"], { env, cwd: home, stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk) => (log += chunk));
    for (let attempt = 0; attempt < 240; attempt++) {
      if (child.exitCode !== null) throw new Error(`The Gateway exited with ${child.exitCode}:\n${log.slice(-3000)}`);
      if (await canConnect(port)) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`The Gateway did not start:\n${log.slice(-3000)}`);
  };
  const stop = async (signal: NodeJS.Signals): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill(signal);
    await exited;
  };
  await start();
  return {
    url: `ws://127.0.0.1:${port}`,
    log: () => log,
    /** SIGKILL is a crash; SIGTERM a normal restart. */
    stop,
    start,
    async dispose() {
      await stop("SIGKILL");
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
  });
}
