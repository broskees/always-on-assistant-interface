// A test server that connects one ChatGPT Dot to an AAI inbox. For trying things
// out, not for production: it has one user and a minimal OAuth server.
//
//   node examples/dots/server.ts https://YOUR-PUBLIC-ADDRESS
//
// The public port (8787) serves only MCP and sign-in. Sending messages happens on
// a second port that listens on this machine only. See README.md beside this file.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { createMcpHandler, openInbox } from "aai/inbox";
import { SqliteStore, postPublic } from "aai/node";
import { createMcpEvents } from "aai/wake/mcp-events";

const base = new URL(process.argv[2] ?? "").origin;
const directory = path.resolve(process.env.AAI_DOTS_DIR ?? ".aai-dots");
const PUBLIC_PORT = 8787;
const LOCAL_PORT = 8788;
const TOKEN_DAYS = 30;

fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
const passcodeFile = path.join(directory, "passcode");
if (!fs.existsSync(passcodeFile)) fs.writeFileSync(passcodeFile, randomBytes(9).toString("base64url"), { mode: 0o600 });
const passcode = fs.readFileSync(passcodeFile, "utf8").trim();

const log = (what: string, detail: object = {}): void => console.log(JSON.stringify({ at: new Date().toISOString(), what, ...detail }));

const startedAt = Date.now();

// --- the inbox ---------------------------------------------------------------

const store = new SqliteStore(path.join(directory, "aai.db"));
const connectionId = "dot";
const events = createMcpEvents({
  connectionId,
  store,
  post: async (url, request) => {
    const started = Date.now();
    const response = await postPublic(url, request);
    log("webhook", { host: new URL(url).host, status: response.status, ms: Date.now() - started });
    return response;
  },
  // Short on purpose: it shows within the hour whether the Dot renews by itself.
  maxTtlMs: Number(process.env.AAI_DOTS_TTL_MINUTES ?? 60) * 60_000,
  onSubscribed: () => void inbox.notifyPending(),
});
let reportEnabled = true;
const inbox = await openInbox({
  connectionId,
  store,
  adapter: "chatgpt-dots",
  notifier: events,
  tools: {
    list: async () => (reportEnabled ? [{ name: "read_test_report", description: "Read a made-up sales report", inputSchema: { type: "object", properties: {} } }] : []),
    call: async () => ({ text: "Test report: 42 widgets sold in December, up from 35 in November." }),
  },
});
const mcp = createMcpHandler(inbox.port, { events, serverInfo: { name: "AAI test inbox", version: "0.1.0" } });
void (async () => {
  for await (const event of inbox.events()) if (Date.parse("at" in event ? event.at : "") >= startedAt) log("event", event);
})();

// --- sign-in: OAuth 2.1 with PKCE, for ChatGPT only ----------------------------

const sha256 = (text: string): string => createHash("sha256").update(text).digest("base64url");
const same = (left: string, right: string): boolean => timingSafeEqual(Buffer.from(sha256(left)), Buffer.from(sha256(right)));
const codes = new Map<string, { clientId: string; redirectUri: string; challenge: string; expires: number }>();
let wrongTries = 0;

const saved = <T>(key: string): Promise<T | undefined> => store.transaction("oauth", (tx) => tx.get(key)) as Promise<T | undefined>;
const save = (key: string, value: object): Promise<void> => store.transaction("oauth", (tx) => tx.put(key, value));
const chatGpt = (uri: unknown): uri is string => typeof uri === "string" && URL.canParse(uri) && new URL(uri).origin === "https://chatgpt.com";
const json = (status: number, body: object, headers = {}): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
const escape = (text: string): string => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

async function serve(request: Request): Promise<Response> {
  const { pathname, searchParams } = new URL(request.url);
  if (pathname === "/mcp") {
    const token = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
    const grant = token === undefined ? undefined : await saved<{ expires: number }>(`token/${sha256(token)}`);
    if (grant === undefined || grant.expires < Date.now()) return json(401, { error: "invalid_token" }, { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"` });
    const body = await request.text();
    const message = body === "" ? {} : (JSON.parse(body) as { method?: string; params?: { name?: string } });
    log("mcp", { method: message.method, ...(message.method === "tools/call" ? { tool: message.params?.name } : {}) });
    return mcp(new Request(request.url, { method: request.method, headers: request.headers, ...(body === "" ? {} : { body }) }), {});
  }
  if (pathname.startsWith("/.well-known/oauth-protected-resource")) return json(200, { resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ["inbox"] });
  if (pathname.startsWith("/.well-known/oauth-authorization-server") || pathname.startsWith("/.well-known/openid-configuration")) {
    return json(200, {
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["inbox"],
      authorization_response_iss_parameter_supported: true,
    });
  }
  if (pathname === "/register" && request.method === "POST") {
    const { redirect_uris: redirectUris } = (await request.json()) as { redirect_uris?: unknown };
    if (!Array.isArray(redirectUris) || redirectUris.length === 0 || !redirectUris.every(chatGpt)) return json(400, { error: "invalid_redirect_uri" });
    const clientId = `client_${randomBytes(12).toString("base64url")}`;
    await save(`client/${clientId}`, { redirectUris });
    log("oauth client registered");
    return json(201, { client_id: clientId, redirect_uris: redirectUris, token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] });
  }
  if (pathname === "/authorize") {
    const form = request.method === "POST" ? new URLSearchParams(await request.text()) : searchParams;
    const field = (name: string): string => form.get(name) ?? "";
    const client = await saved<{ redirectUris: string[] }>(`client/${field("client_id")}`);
    if (client === undefined || !client.redirectUris.includes(field("redirect_uri"))) return new Response("Unknown client or redirect address.", { status: 400 });
    if (field("response_type") !== "code" || field("code_challenge_method") !== "S256" || field("code_challenge") === "") return new Response("PKCE with S256 is required.", { status: 400 });
    let notice = "";
    if (request.method === "POST") {
      if (wrongTries >= 10) return new Response("Too many wrong passcodes. Restart the test server.", { status: 429 });
      if (same(field("passcode"), passcode)) {
        const code = randomBytes(24).toString("base64url");
        codes.set(code, { clientId: field("client_id"), redirectUri: field("redirect_uri"), challenge: field("code_challenge"), expires: Date.now() + 60_000 });
        const target = new URL(field("redirect_uri"));
        target.searchParams.set("code", code);
        target.searchParams.set("iss", base);
        if (field("state") !== "") target.searchParams.set("state", field("state"));
        log("signed in");
        return new Response(null, { status: 302, headers: { location: target.href } });
      }
      wrongTries += 1;
      notice = "<p><strong>That passcode is wrong.</strong></p>";
    }
    const hidden = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state"].map((name) => `<input type="hidden" name="${name}" value="${escape(field(name))}">`).join("");
    const page = `<!doctype html><meta name="viewport" content="width=device-width"><title>AAI test inbox</title><body style="font:16px system-ui;max-width:26rem;margin:4rem auto;padding:0 1rem"><h1>AAI test inbox</h1><p>Let ChatGPT read and answer messages in this test inbox?</p>${notice}<form method="post" action="/authorize">${hidden}<label>Passcode <input name="passcode" type="password" autofocus required></label> <button>Allow</button></form>`;
    return new Response(page, { headers: { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY", "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  }
  if (pathname === "/token" && request.method === "POST") {
    const form = new URLSearchParams(await request.text());
    const code = form.get("code") ?? "";
    const grant = codes.get(code);
    codes.delete(code);
    const valid = form.get("grant_type") === "authorization_code" && grant !== undefined && grant.expires > Date.now() && grant.clientId === form.get("client_id") && grant.redirectUri === form.get("redirect_uri") && grant.challenge === sha256(form.get("code_verifier") ?? "");
    if (!valid) return json(400, { error: "invalid_grant" });
    const token = randomBytes(32).toString("base64url");
    await save(`token/${sha256(token)}`, { expires: Date.now() + TOKEN_DAYS * 86_400_000 });
    return json(200, { access_token: token, token_type: "Bearer", expires_in: TOKEN_DAYS * 86_400, scope: "inbox" });
  }
  return new Response("Not found", { status: 404 });
}

// --- this machine only ---------------------------------------------------------

async function control(request: Request): Promise<Response> {
  // A web page cannot set this header without permission, so it cannot send messages here.
  if (request.headers.get("x-aai-local") !== "1") return json(403, { error: "Set the header x-aai-local: 1" });
  const { pathname } = new URL(request.url);
  if (pathname === "/status") return json(200, { connection: await inbox.describe(), subscriptions: await events.subscriptions(), reportEnabled });
  if (pathname === "/tool" && request.method === "POST") {
    reportEnabled = (await request.text()) === "on";
    return json(200, { reportEnabled });
  }
  if (pathname === "/send" && request.method === "POST") {
    const id = randomBytes(4).toString("hex");
    return json(200, await inbox.send({ threadId: "test-chat", turnId: `turn-${id}`, messageId: `message-${id}`, text: await request.text() }));
  }
  return json(404, { error: "Try /status, /send or /tool." });
}

function listen(port: number, handle: (request: Request) => Promise<Response>): void {
  http
    .createServer(async (incoming, outgoing) => {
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
        const response = await handle(new Request(base + incoming.url, { method: incoming.method ?? "GET", headers, ...(size === 0 ? {} : { body: Buffer.concat(chunks) }) }));
        outgoing.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()));
      } catch (error) {
        log("error", { message: String(error) });
        if (!outgoing.headersSent) outgoing.writeHead(400);
        outgoing.end();
      }
    })
    .listen(port, "127.0.0.1");
}

listen(PUBLIC_PORT, serve);
listen(LOCAL_PORT, control);
log("ready", { mcp: `${base}/mcp`, passcodeFile });
