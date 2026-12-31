// The testbed: two web servers. The public one serves MCP and signing in. The
// other listens on this machine only and serves the page that controls it.

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { SqliteStore, postPublic } from "aai/node";
import { Assistant, DEFINITIONS, IDS } from "./assistants.ts";
import type { Id } from "./assistants.ts";
import { CHECKS, runCheck } from "./checks.ts";
import type { Check, Result } from "./checks.ts";
import { createSignIn } from "./sign-in.ts";
import { createSimulation } from "./simulated.ts";
import { connecting } from "./steps.ts";

export interface TestbedOptions {
  directory: string;
  /** The https address that leads to the public port. Without it only OpenClaw and Hermes can be tested. */
  base?: string;
  /** Use stand-ins for every assistant, and nothing outside this machine. */
  simulate?: boolean;
  publicPort?: number;
  localPort?: number;
  /** Other names the page may be opened under, for example this machine's name in a private network that forwards to it. */
  pageHosts?: readonly string[];
  limits?: { pickupMs: number; workMs: number };
  log?(what: string, detail?: object): void;
}

const LIMITS = { pickupMs: 25 * 60_000, workMs: 5 * 60_000 };
const PAGE = new URL("page.html", import.meta.url);

export async function startTestbed(options: TestbedOptions) {
  const { directory, simulate = false } = options;
  const log = options.log ?? (() => undefined);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const store = new SqliteStore(path.join(directory, "testbed.db"));
  const simulation = simulate ? createSimulation() : undefined;

  let handlePublic: Handler = async () => new Response(null, { status: 503 });
  const publicServer = await listen(options.publicPort ?? 8787, (request) => handlePublic(request), log);
  const base = simulate ? `http://127.0.0.1:${publicServer.port}` : options.base === undefined ? undefined : new URL(options.base).origin;
  const post = simulation?.post ?? postPublic;

  const assistants = new Map(IDS.map((id) => [id, new Assistant({ id, store, base, post, log, firstTest: (which) => firstTest(which) })]));
  await Promise.all([...assistants.values()].map((assistant) => assistant.open()));
  const callers = Object.fromEntries(IDS.filter((id) => DEFINITIONS[id].kind === "inbox").map((id) => [id, DEFINITIONS[id]]));
  const signIn = base === undefined ? undefined : createSignIn({ store, base, assistants: callers, log });

  // --- results -------------------------------------------------------------------

  const saved = ((await store.transaction("results", (tx) => tx.get("all"))) ?? {}) as { [key: string]: Result };
  // A check that ran when the testbed ended has no result.
  const results = new Map(Object.entries(saved).filter(([, { status }]) => status !== "running"));
  const running = new Set<Id>();
  const check = async (id: Id, names: Check[], onSent?: () => void): Promise<void> => {
    if (running.has(id)) return;
    running.add(id);
    try {
      for (const name of names) {
        const record = async (result: Result): Promise<void> => {
          results.set(`${id}/${name}`, result);
          await store.transaction("results", (tx) => tx.put("all", Object.fromEntries(results)));
        };
        await record({ status: "running", detail: "", at: new Date().toISOString() });
        const result = await runCheck(assistants.get(id)!, name, options.limits ?? LIMITS, onSent).catch((error: unknown): Result => ({ status: "failed", detail: String(error instanceof Error ? error.message : error), at: new Date().toISOString() }));
        await record(result);
        log("check", { assistant: id, check: name, ...result });
      }
    } finally {
      running.delete(id);
    }
  };

  const forget = async (id: Id): Promise<void> => {
    for (const name of Object.keys(CHECKS)) results.delete(`${id}/${name}`);
    await store.transaction("results", (tx) => tx.put("all", Object.fromEntries(results)));
  };

  /** Resolves once the message is sent, not when the test is over. */
  const firstTest = async (id: Id): Promise<void> => {
    if (running.has(id) || results.get(`${id}/answer`)?.status === "passed") return;
    await new Promise<void>((resolve) => void check(id, ["answer"], resolve).then(resolve));
  };

  /** Tests every assistant once, as soon as the testbed can start it. */
  const testNewcomers = async (): Promise<void> => {
    for (const assistant of assistants.values()) {
      const { id, definition, connection } = assistant;
      if (connection === undefined || running.has(id) || results.has(`${id}/answer`)) continue;
      const reachable = definition.kind === "direct" ? (await connection.describe()).reachability === "reachable" : assistant.setUp && (await assistant.wakes()) && (await signIn!.signedIn(id));
      if (reachable) await firstTest(id);
    }
  };
  let looking = false;
  const newcomers = setInterval(() => {
    if (looking) return;
    looking = true;
    void testNewcomers()
      .catch((error: unknown) => log("first test", { message: String(error) }))
      .finally(() => (looking = false));
  }, 1000);

  // --- for the assistants ----------------------------------------------------------

  handlePublic = async (request) => {
    const response = await signIn?.serve(request);
    if (response !== undefined) return response;
    const [, id, what, secret] = new URL(request.url).pathname.split("/");
    const assistant = assistants.get(id as Id);
    if (what === "check" && id === "muse" && assistant?.checks !== undefined && assistant.inbox !== undefined && secret === assistant.checkSecret) {
      return Response.json(await assistant.checks.check(assistant.inbox), { headers: { "cache-control": "no-store" } });
    }
    if (what !== "mcp" || assistant?.mcp === undefined || signIn === undefined) return new Response("Not found", { status: 404 });
    const refusal = await signIn.refuse(assistant.id, request);
    if (refusal !== undefined) return refusal;
    const text = await request.text();
    const { method, params } = (text === "" ? {} : JSON.parse(text)) as { method?: string; params?: { name?: string } };
    log("mcp", { assistant: id, method, ...(method === "tools/call" ? { tool: params?.name } : {}) });
    return assistant.mcp(new Request(request.url, { method: request.method, headers: request.headers, ...(text === "" ? {} : { body: text }) }), {});
  };

  // --- for the person, on this machine only --------------------------------------------

  const state = async (): Promise<object> => ({
    simulated: simulate,
    base,
    signIns: signIn?.waiting() ?? [],
    checks: CHECKS,
    assistants: await Promise.all(
      [...assistants.values()].map(async (assistant) => {
        const { id, definition, configured, events, partials } = assistant;
        const connection = await assistant.connection?.describe();
        const signedIn = definition.kind === "inbox" && (await signIn?.signedIn(id)) === true;
        return {
          id,
          name: definition.name,
          kind: definition.kind,
          fields: definition.fields,
          configured,
          steps: connecting({ id, base, signedIn, configured, setUp: assistant.setUp, connection, answer: results.get(`${id}/answer`) }),
          connection,
          signedIn,
          lastCheckAt: await assistant.checks?.lastCheckAt(),
          results: Object.fromEntries(Object.keys(CHECKS).flatMap((name) => (results.has(`${id}/${name}`) ? [[name, results.get(`${id}/${name}`)]] : []))),
          running: running.has(id),
          events: events.slice(-200),
          partials: Object.fromEntries(partials),
        };
      }),
    ),
  });

  const act = async (action: string, input: { [name: string]: unknown }): Promise<object> => {
    const assistant = assistants.get(input.id as Id);
    if (assistant === undefined) throw new Error("Unknown assistant.");
    const field = (name: string): string => {
      const value = input[name];
      if (typeof value !== "string" || value.trim() === "") throw new Error(`"${name}" is needed.`);
      return value.trim();
    };
    if (action === "setup") {
      const { fields } = assistant.definition;
      if (fields === undefined) throw new Error("There is nothing to enter for this assistant.");
      if (running.has(assistant.id)) throw new Error("Wait until its test is over.");
      await assistant.configure({ address: field("address"), secret: field("secret") });
      // Other settings need another test.
      await forget(assistant.id);
      return {};
    }
    if (action === "sign-out") {
      await signIn?.signOut(assistant.id);
      await assistant.markSetUp(false);
      await forget(assistant.id);
      return {};
    }
    if (action === "allow" || action === "refuse") {
      signIn?.decide(assistant.id, field("code"), action === "allow");
      return {};
    }
    if (action === "pick-up") {
      if (simulation === undefined) throw new Error("Only a simulated assistant can be asked from here.");
      await simulation.pickUp(assistant.id);
      return {};
    }
    const { connection } = assistant;
    if (connection === undefined) throw new Error("Set this assistant up first.");
    if (action === "check") {
      const names = (Object.keys(CHECKS) as Check[]).filter((name) => input.check === undefined || input.check === name);
      void check(assistant.id, names);
      return {};
    }
    if (action === "send") {
      const id = randomBytes(4).toString("hex");
      return connection.send({ threadId: "testbed", turnId: `turn-${id}`, messageId: `message-${id}`, text: field("text") });
    }
    if (action === "stop") return connection.cancel(field("turnId"));
    if (action === "answer") {
      const answer = typeof input.optionId === "string" ? { optionId: input.optionId } : { text: field("text") };
      return connection.respond({ requestId: field("requestId"), responseKey: field("requestId"), answer });
    }
    throw new Error("Unknown action.");
  };

  const localServer = await listen(
    options.localPort ?? 8788,
    async (request) => {
      const { pathname, hostname } = new URL(request.url);
      // Another site cannot use this server through a name of its own, nor set the header without permission.
      if (!["127.0.0.1", "localhost", ...(options.pageHosts ?? [])].includes(hostname)) return new Response("Open this page at 127.0.0.1.", { status: 403 });
      if (pathname === "/" && request.method === "GET") {
        return new Response(fs.readFileSync(PAGE), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'" } });
      }
      if (request.headers.get("x-aai-local") !== "1") return Response.json({ error: "Set the header x-aai-local: 1" }, { status: 403 });
      if (pathname === "/state") return Response.json(await state());
      if (request.method !== "POST") return Response.json({ error: "Not found." }, { status: 404 });
      try {
        return Response.json(await act(pathname.slice(1), (await request.json()) as { [name: string]: unknown }));
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : "It failed." }, { status: 400 });
      }
    },
    log,
  );

  await simulation?.start(assistants, base!, (id, code) => signIn!.decide(id, code, true));
  return {
    page: `http://127.0.0.1:${localServer.port}`,
    base,
    async close() {
      clearInterval(newcomers);
      await Promise.all([publicServer.close(), localServer.close()]);
      await Promise.all([...assistants.values()].map((assistant) => assistant.close()));
      await simulation?.stop();
      await store.close();
    },
  };
}

type Handler = (request: Request) => Promise<Response>;

async function listen(port: number, handle: Handler, log: (what: string, detail?: object) => void) {
  const server = http.createServer(async (incoming, outgoing) => {
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of incoming as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > 1_000_000) return void outgoing.writeHead(413).end();
        chunks.push(chunk);
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) if (typeof value === "string") headers.set(name, value);
      const url = new URL(incoming.url ?? "/", `http://${incoming.headers.host ?? "127.0.0.1"}`);
      const response = await handle(new Request(url, { method: incoming.method ?? "GET", headers, ...(size === 0 ? {} : { body: Buffer.concat(chunks) }) }));
      outgoing.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      log("bad request", { message: error instanceof Error ? error.message : "" });
      if (!outgoing.headersSent) outgoing.writeHead(400);
      outgoing.end();
    }
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => (server.close(() => resolve()), server.closeAllConnections())),
  };
}
