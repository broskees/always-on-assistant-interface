// A minimal OAuth 2.1 server for the testbed: one person, one passcode. Every
// assistant has an issuer of its own, so a sign-in for one opens no other.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Store } from "aai";

const MINUTE = 60_000;
const ACCESS_MS = 60 * MINUTE;
const REFRESH_MS = 60 * 24 * 60 * MINUTE;
/** A refresh whose answer was lost can be repeated for this long. */
const REUSE_MS = MINUTE;

export interface SignInOptions {
  store: Store;
  /** The public address of the server. */
  base: string;
  passcode: string;
  /** The assistants that can sign in: what to call them, and where they may be sent back to if their provider documents it. */
  assistants: { [id: string]: { name: string; callback?: string } };
  log(what: string, detail?: object): void;
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("base64url");
const same = (left: string, right: string): boolean => timingSafeEqual(Buffer.from(sha256(left)), Buffer.from(sha256(right)));
const random = (bytes: number): string => randomBytes(bytes).toString("base64url");
const escape = (text: string): string => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const json = (status: number, body: object, headers = {}): Response => Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

export function createSignIn({ store, base, passcode, assistants, log }: SignInOptions) {
  const codes = new Map<string, { id: string; clientId: string; redirectUri: string; challenge: string; expires: number }>();
  let wrongTries = 0;
  const read = <T>(key: string): Promise<T | undefined> => store.transaction("sign-in", (tx) => tx.get(key)) as Promise<T | undefined>;
  const save = (key: string, value: object): Promise<void> => store.transaction("sign-in", (tx) => tx.put(key, value));

  const returnable = (id: string, uri: unknown): uri is string => {
    if (typeof uri !== "string" || !URL.canParse(uri)) return false;
    const { protocol, origin, hash } = new URL(uri);
    const { callback } = assistants[id]!;
    return protocol === "https:" && hash === "" && (callback === undefined || origin === callback);
  };

  const issue = async (id: string): Promise<Response> => {
    const [access, refresh] = [random(32), random(32)];
    await save(`token/${id}/${sha256(access)}`, { expires: Date.now() + ACCESS_MS });
    await save(`refresh/${id}/${sha256(refresh)}`, { expires: Date.now() + REFRESH_MS });
    return json(200, { access_token: access, token_type: "Bearer", expires_in: ACCESS_MS / 1000, refresh_token: refresh, scope: "inbox offline_access" });
  };

  const authorize = async (id: string, request: Request): Promise<Response> => {
    const form = request.method === "POST" ? new URLSearchParams(await request.text()) : new URL(request.url).searchParams;
    const field = (name: string): string => form.get(name) ?? "";
    const redirectUri = field("redirect_uri");
    const client = await read<{ redirectUris: string[] }>(`client/${id}/${field("client_id")}`);
    if (client === undefined || !client.redirectUris.includes(redirectUri)) return new Response("Unknown client or return address.", { status: 400 });
    if (field("response_type") !== "code" || field("code_challenge_method") !== "S256" || field("code_challenge") === "") return new Response("PKCE with S256 is required.", { status: 400 });
    let notice = "";
    if (request.method === "POST") {
      if (wrongTries >= 10) return new Response("Too many wrong passcodes. Restart the testbed.", { status: 429 });
      if (same(field("passcode"), passcode)) {
        const code = random(24);
        codes.set(code, { id, clientId: field("client_id"), redirectUri, challenge: field("code_challenge"), expires: Date.now() + MINUTE });
        const target = new URL(redirectUri);
        target.searchParams.set("code", code);
        target.searchParams.set("iss", `${base}/${id}`);
        if (field("state") !== "") target.searchParams.set("state", field("state"));
        log("signed in", { assistant: id });
        return new Response(null, { status: 302, headers: { location: target.href } });
      }
      wrongTries += 1;
      notice = "<p><strong>That passcode is wrong.</strong></p>";
    }
    const hidden = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state"].map((name) => `<input type="hidden" name="${name}" value="${escape(field(name))}">`).join("");
    const name = escape(assistants[id]!.name);
    const page = `<!doctype html><meta name="viewport" content="width=device-width"><title>AAI testbed</title><body style="font:16px system-ui;max-width:28rem;margin:4rem auto;padding:0 1rem"><h1>AAI testbed</h1><p>Let <strong>${name}</strong> read and answer messages in its test inbox?</p><p>You will go back to <strong>${escape(new URL(redirectUri).host)}</strong>. Stop here if that is not where you came from.</p>${notice}<form method="post">${hidden}<label>Passcode <input name="passcode" type="password" autofocus required></label> <button>Allow</button></form>`;
    return new Response(page, { headers: { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY", "cache-control": "no-store", "referrer-policy": "no-referrer" } });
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
