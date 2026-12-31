// A minimal OAuth 2.1 server for the testbed: one person, who allows each sign-in
// on the testbed page. Every assistant has an issuer of its own, so a sign-in for
// one opens no other.

import { createHash, randomBytes, randomInt } from "node:crypto";
import type { Store } from "aai";

const MINUTE = 60_000;
const ACCESS_MS = 60 * MINUTE;
const REFRESH_MS = 60 * 24 * 60 * MINUTE;
/** A refresh whose answer was lost can be repeated for this long. */
const REUSE_MS = MINUTE;
/** How long a sign-in waits to be allowed, and how many may wait for one assistant. */
const ASK_MS = 10 * MINUTE;
const MAX_ASKING = 5;

export interface SignInOptions {
  store: Store;
  /** The public address of the server. */
  base: string;
  /** The assistants that can sign in: what to call them, and where they may be sent back to if their provider documents it. */
  assistants: { [id: string]: { name: string; callback?: string } };
  log(what: string, detail?: object): void;
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("base64url");
const random = (bytes: number): string => randomBytes(bytes).toString("base64url");
const escape = (text: string): string => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const json = (status: number, body: object, headers = {}): Response => Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

const page = (body: string, status = 200, refresh = ""): Response =>
  new Response(`<!doctype html><meta name="viewport" content="width=device-width">${refresh}<title>AAI testbed</title><body style="font:16px system-ui;max-width:28rem;margin:4rem auto;padding:0 1rem"><h1>AAI testbed</h1>${body}`, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY", "cache-control": "no-store", "referrer-policy": "no-referrer" },
  });

/** A sign-in that waits for the person. Only the browser that began it knows its ticket. */
interface Asking {
  id: string;
  clientId: string;
  redirectUri: string;
  challenge: string;
  state: string;
  /** Shown in that browser and on the testbed page, so that the person allows the right one. */
  code: string;
  expires: number;
  allowed?: boolean;
}

export function createSignIn({ store, base, assistants, log }: SignInOptions) {
  const codes = new Map<string, { id: string; clientId: string; redirectUri: string; challenge: string; expires: number }>();
  const asking = new Map<string, Asking>();
  const waiting = (id?: string): [string, Asking][] => {
    for (const [ticket, { expires }] of asking) if (expires < Date.now()) asking.delete(ticket);
    return [...asking].filter(([, ask]) => ask.allowed === undefined && (id === undefined || ask.id === id));
  };
  const read = <T>(key: string): Promise<T | undefined> => store.transaction("sign-in", (tx) => tx.get(key)) as Promise<T | undefined>;
  const save = (key: string, value: object): Promise<void> => store.transaction("sign-in", (tx) => tx.put(key, value));

  const returnable = (id: string, uri: unknown): uri is string => {
    if (typeof uri !== "string" || !URL.canParse(uri)) return false;
    const { protocol, origin, hash, hostname } = new URL(uri);
    const { callback } = assistants[id]!;
    if (hash !== "") return false;
    if (callback !== undefined) return origin === callback;
    // Grok Bot signs in from a program on its own computer. PKCE keeps the code useless to others there.
    return protocol === "https:" || (protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname));
  };

  const issue = async (id: string): Promise<Response> => {
    const [access, refresh] = [random(32), random(32)];
    await save(`token/${id}/${sha256(access)}`, { expires: Date.now() + ACCESS_MS });
    await save(`refresh/${id}/${sha256(refresh)}`, { expires: Date.now() + REFRESH_MS });
    return json(200, { access_token: access, token_type: "Bearer", expires_in: ACCESS_MS / 1000, refresh_token: refresh, scope: "inbox offline_access" });
  };

  const authorize = async (id: string, request: Request): Promise<Response> => {
    const params = new URL(request.url).searchParams;
    const field = (name: string): string => params.get(name) ?? "";
    const ticket = field("ticket");
    if (ticket !== "") return proceed(id, ticket);
    const redirectUri = field("redirect_uri");
    const client = await read<{ redirectUris: string[] }>(`client/${id}/${field("client_id")}`);
    if (client === undefined || !client.redirectUris.includes(redirectUri)) return page("<p>Unknown client or return address.</p>", 400);
    if (field("response_type") !== "code" || field("code_challenge_method") !== "S256" || field("code_challenge") === "") return page("<p>PKCE with S256 is required.</p>", 400);
    if (waiting(id).length >= MAX_ASKING) return page("<p>Too many sign-ins are waiting. Answer them on your testbed page, then try again.</p>", 429);
    const fresh = random(24);
    asking.set(fresh, { id, clientId: field("client_id"), redirectUri, challenge: field("code_challenge"), state: field("state"), code: String(randomInt(1000, 10_000)), expires: Date.now() + ASK_MS });
    log("sign-in waits to be allowed", { assistant: id });
    return new Response(null, { status: 303, headers: { location: `${base}/${id}/authorize?ticket=${fresh}`, "cache-control": "no-store" } });
  };

  /** The page that waits for the person, and then goes back to the assistant. */
  const proceed = (id: string, ticket: string): Response => {
    waiting();
    const ask = asking.get(ticket);
    if (ask?.id !== id) return page("<p>This sign-in has ended. Start again from the assistant.</p>", 410);
    if (ask.allowed === undefined) {
      const name = escape(assistants[id]!.name);
      return page(`<p>To connect <strong>${name}</strong>, go to your testbed page and press <strong>Allow</strong> beside this number:</p><p id="code" style="font-size:2.5rem;letter-spacing:.2em;margin:1rem 0">${ask.code}</p><p>This page then goes on by itself.</p>`, 200, '<meta http-equiv="refresh" content="2">');
    }
    asking.delete(ticket);
    const target = new URL(ask.redirectUri);
    if (ask.allowed) {
      const code = random(24);
      codes.set(code, { id, clientId: ask.clientId, redirectUri: ask.redirectUri, challenge: ask.challenge, expires: Date.now() + MINUTE });
      target.searchParams.set("code", code);
    } else target.searchParams.set("error", "access_denied");
    target.searchParams.set("iss", `${base}/${id}`);
    if (ask.state !== "") target.searchParams.set("state", ask.state);
    return new Response(null, { status: 302, headers: { location: target.href, "cache-control": "no-store" } });
  };

  const token = async (id: string, request: Request): Promise<Response> => {
    const form = new URLSearchParams(await request.text());
    if (form.get("grant_type") === "refresh_token") {
      const key = `refresh/${id}/${sha256(form.get("refresh_token") ?? "")}`;
      const valid = await store.transaction("sign-in", async (tx) => {
        const grant = (await tx.get(key)) as { expires: number; used?: number } | undefined;
        const now = Date.now();
        if (grant === undefined || grant.expires < now || (grant.used !== undefined && now - grant.used > REUSE_MS)) return false;
        await tx.put(key, { ...grant, used: grant.used ?? now });
        return true;
      });
      log("sign-in renewed", { assistant: id, valid });
      return valid ? issue(id) : json(400, { error: "invalid_grant" });
    }
    const code = form.get("code") ?? "";
    const grant = codes.get(code);
    codes.delete(code);
    const valid =
      form.get("grant_type") === "authorization_code" &&
      grant?.id === id &&
      grant.expires > Date.now() &&
      grant.clientId === form.get("client_id") &&
      grant.redirectUri === form.get("redirect_uri") &&
      grant.challenge === sha256(form.get("code_verifier") ?? "");
    return valid ? issue(id) : json(400, { error: "invalid_grant" });
  };

  return {
    /** Undefined when the path has nothing to do with signing in. */
    async serve(request: Request): Promise<Response | undefined> {
      const { pathname } = new URL(request.url);
      const known = /^\/\.well-known\/([a-z-]+)\/([a-z]+)(\/mcp)?$/.exec(pathname) ?? /^\/([a-z]+)\/(?:\.well-known\/)?([a-z-]+)$/.exec(pathname);
      if (known === null) return undefined;
      const [what, id] = pathname.startsWith("/.well-known/") ? [known[1]!, known[2]!] : [known[2]!, known[1]!];
      if (!Object.hasOwn(assistants, id)) return undefined;
      const issuer = `${base}/${id}`;
      if (what === "oauth-protected-resource") return json(200, { resource: `${issuer}/mcp`, authorization_servers: [issuer], scopes_supported: ["inbox", "offline_access"] });
      if (what === "oauth-authorization-server" || what === "openid-configuration") {
        return json(200, {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          registration_endpoint: `${issuer}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: ["none"],
          code_challenge_methods_supported: ["S256"],
          scopes_supported: ["inbox", "offline_access"],
          authorization_response_iss_parameter_supported: true,
        });
      }
      if (what === "authorize") return authorize(id, request);
      if (what === "token" && request.method === "POST") return token(id, request);
      if (what === "register" && request.method === "POST") {
        const { redirect_uris: redirectUris } = (await request.json()) as { redirect_uris?: unknown };
        const accepted = Array.isArray(redirectUris) && redirectUris.length > 0 && redirectUris.every((uri) => returnable(id, uri));
        // Worth seeing: some providers do not document their return address.
        log("sign-in client", { assistant: id, accepted, returnsTo: Array.isArray(redirectUris) ? redirectUris.map((uri) => (URL.canParse(String(uri)) ? new URL(String(uri)).origin : "not an address")) : [] });
        if (!accepted) return json(400, { error: "invalid_redirect_uri" });
        const clientId = random(12);
        await save(`client/${id}/${clientId}`, { redirectUris });
        return json(201, { client_id: clientId, redirect_uris: redirectUris, token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });
      }
      return undefined;
    },

    /** Undefined when the request may pass. */
    async refuse(id: string, request: Request): Promise<Response | undefined> {
      const bearer = /^Bearer (.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
      const grant = bearer === undefined ? undefined : await read<{ expires: number }>(`token/${id}/${sha256(bearer)}`);
      if (grant !== undefined && grant.expires > Date.now()) return undefined;
      return json(401, { error: "invalid_token" }, { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/${id}/mcp"` });
    },

    /** The sign-ins that wait for the person. */
    waiting: () => waiting().map(([, { id, code, redirectUri }]) => ({ id, code, name: assistants[id]!.name, returnsTo: new URL(redirectUri).host })),

    /** The person's answer to the sign-in with this number. */
    decide(id: string, code: string, allowed: boolean): void {
      const found = waiting(id).filter(([, ask]) => ask.code === code);
      if (found.length !== 1) throw new Error("This sign-in has ended. Start again from the assistant.");
      found[0]![1].allowed = allowed;
      log(allowed ? "sign-in allowed" : "sign-in refused", { assistant: id });
    },

    async signedIn(id: string): Promise<boolean> {
      const grants = await store.transaction("sign-in", (tx) => tx.list(`refresh/${id}/`));
      return grants.some(({ value }) => (value as { expires: number }).expires > Date.now());
    },

    /** Ends every sign-in of one assistant. */
    async signOut(id: string): Promise<void> {
      await store.transaction("sign-in", async (tx) => {
        for (const kind of ["token", "refresh"]) for (const { key } of await tx.list(`${kind}/${id}/`)) await tx.delete(key);
      });
    },
  };
}
