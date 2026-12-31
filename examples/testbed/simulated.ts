// Stand-ins for the six assistants, for trying the testbed without an account.
// Those that call the testbed do it like the real ones: over HTTP, with OAuth,
// MCP and their own way of being woken. They show that the testbed works. They
// say nothing about the real assistants.

import { createHash, randomBytes } from "node:crypto";
import type { WebhookPost } from "aai/wake/mcp-events";
import { FakeGateway } from "../../test/fake-gateway.ts";
import { FakeHermes } from "../../test/fake-hermes.ts";
import type { Assistant, Id } from "./assistants.ts";

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What a clever assistant would answer. Undefined for work that takes long. */
function think(text: string): string | undefined {
  const sum = /(\d+) \+ (\d+)/.exec(text);
  if (sum !== null) return String(Number(sum[1]) + Number(sum[2]));
  return /story/.test(text) ? undefined : `You wrote: ${text}`;
}

/** An assistant at a provider, with the testbed as its connector. */
class Caller {
  readonly #issuer: string;
  readonly #allow: (code: string) => void;
  #token = "";
  #busy: Promise<void> = Promise.resolve();

  constructor(issuer: string, allow: (code: string) => void) {
    this.#issuer = issuer;
    this.#allow = allow;
  }

  async signIn(callback: string): Promise<void> {
    const post = (path: string, body: string | URLSearchParams, headers = {}): Promise<Response> => fetch(this.#issuer + path, { method: "POST", body, headers, redirect: "manual" });
    const registered = (await (await post("/register", JSON.stringify({ redirect_uris: [callback] }))).json()) as { client_id: string };
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const asked = await fetch(`${this.#issuer}/authorize?${new URLSearchParams({ client_id: registered.client_id, redirect_uri: callback, response_type: "code", code_challenge: challenge, code_challenge_method: "S256" })}`, { redirect: "manual" });
    const waiting = asked.headers.get("location")!;
    // The person reads the number and presses Allow.
    this.#allow(/id="code"[^>]*>(\d+)</.exec(await (await fetch(waiting)).text())![1]!);
    const allowed = await fetch(waiting, { redirect: "manual" });
    const code = new URL(allowed.headers.get("location")!).searchParams.get("code")!;
    const first = (await (await post("/token", new URLSearchParams({ grant_type: "authorization_code", code, client_id: registered.client_id, redirect_uri: callback, code_verifier: verifier }))).json()) as { refresh_token: string };
    // Renewed at once, to go through that too.
    const renewed = (await (await post("/token", new URLSearchParams({ grant_type: "refresh_token", refresh_token: first.refresh_token }))).json()) as { access_token: string };
    this.#token = renewed.access_token;
  }

  async rpc(method: string, params: object): Promise<any> {
    const response = await fetch(`${this.#issuer}/mcp`, { method: "POST", headers: { authorization: `Bearer ${this.#token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const { result, error } = (await response.json()) as { result?: any; error?: { message: string } };
    if (error !== undefined) throw new Error(error.message);
    return result;
  }

  async #tool(name: string, args: object): Promise<any> {
    const { structuredContent, isError } = await this.rpc("tools/call", { name, arguments: args });
    if (isError === true) throw new Error(structuredContent.message);
    return structuredContent;
  }

  /** What it does when the person says "set up my inbox". */
  async setUp(): Promise<void> {
    const { instructions } = (await this.#tool("set_up", {})) as { instructions: string };
    if (instructions.startsWith("Subscribe to")) {
      await this.rpc("events/subscribe", { name: "inbox.changed", delivery: { mode: "webhook", url: "https://dot.simulated/callback", secret: `whsec_${randomBytes(32).toString("base64")}` } });
    }
    if (instructions.includes("A request is waiting now.")) await this.pickUp();
  }

  /** Does what the pickup prompt says. */
  pickUp(): Promise<void> {
    return (this.#busy = this.#busy.then(() => this.#work()).catch(() => undefined));
  }

  async #work(): Promise<void> {
    for (;;) {
      const claim = await this.#tool("claim_next", {});
      if (claim.status !== "claimed" && claim.status !== "resumed") return;
      const { claimId } = claim as { claimId: string };
      const text = claim.messages.map((message: { text: string }) => message.text).join("\n") as string;
      await pause(50);
      if (/test code/.test(text) && claim.answers.length === 0) {
        await this.#tool("request_input", { claimId, requestKey: "code", question: "What is your test code?" });
        return;
      }
      let answer = think(text);
      if (/test code/.test(text)) answer = claim.answers[0].answer.text;
      if (/read_test_report/.test(text)) {
        const { tools } = await this.#tool("search_tools", { claimId });
        const { text: report } = await this.#tool("call_tool", { claimId, callKey: claimId, name: tools[0].name });
        answer = /\d+/.exec(report)![0];
      }
      if (answer === undefined) await pause(1500);
      // Refused when the app stopped the turn meanwhile.
      await this.#tool("finish", { claimId, text: answer ?? "A long story" }).catch(() => undefined);
    }
  }
}

export interface Simulation {
  /** Carries wakes to the simulated assistants. */
  post: WebhookPost;
  start(assistants: Map<Id, Assistant>, base: string, allow: (id: Id, code: string) => void): Promise<void>;
  /** What a person does for an assistant that nothing can wake. */
  pickUp(id: Id): Promise<void>;
  stop(): Promise<void>;
}

export function createSimulation(): Simulation {
  const callers = new Map<string, Caller>();
  const gateway = new FakeGateway();
  const hermes = new FakeHermes();
  const webhookKey = "simulated-webhook-key";
  let checking: ReturnType<typeof setInterval> | undefined;

  const serveOpenClaw = async (): Promise<void> => {
    for (;;) {
      const run = await gateway.nextRun();
      const answer = think(run.text);
      if (answer === undefined) continue;
      gateway.delta(run, answer.slice(0, 2));
      setTimeout(() => gateway.answer(run, answer), 50);
    }
  };
  const serveHermes = async (): Promise<void> => {
    for (;;) {
      const run = await hermes.nextRun();
      if (/test code/.test(run.input)) {
        hermes.ask(run, { kind: "clarify", prompt_id: run.run_id, question: "What is your test code?", choices: [] });
        void (async () => {
          while (run.answers.length === 0 && run.status === "running") await pause(20);
          hermes.end(run, "completed", String(run.answers[0]?.value));
        })();
        continue;
      }
      const answer = think(run.input);
      if (answer === undefined) continue;
      hermes.say(run, answer.slice(0, 2));
      setTimeout(() => hermes.end(run, "completed", answer), 50);
    }
  };

  return {
    async post(url, { headers, body }) {
      const { hostname } = new URL(url);
      const message = JSON.parse(body) as { type?: string; challenge?: string };
      if (hostname === "dot.simulated") {
        if (message.type === "verification") return { status: 200, body: JSON.stringify({ challenge: message.challenge }) };
        void callers.get("dot")?.pickUp();
        return { status: 202, body: "" };
      }
      if (hostname === "grok.simulated") {
        if (headers.authorization !== `Bearer ${webhookKey}`) return { status: 401, body: "" };
        void callers.get("grok")?.pickUp();
        return { status: 200, body: "" };
      }
      throw new Error("A simulated testbed calls nobody else.");
    },

    async start(assistants, base, allow) {
      await Promise.all([gateway.listen(), hermes.listen()]);
      void serveOpenClaw();
      void serveHermes();
      await assistants.get("openclaw")!.configure({ address: gateway.url, secret: "token" });
      await assistants.get("hermes")!.configure({ address: hermes.url, secret: hermes.key });
      for (const [id, callback] of [["dot", "https://chatgpt.com/callback"], ["grok", "https://grok.simulated/callback"], ["duet", "https://claude.ai/api/mcp/auth_callback"], ["muse", "https://muse.simulated/callback"]] as const) {
        const caller = new Caller(`${base}/${id}`, (code) => allow(id, code));
        await caller.signIn(callback);
        callers.set(id, caller);
        await caller.setUp();
      }
      // The person copies these from the routine that the Bot made.
      await assistants.get("grok")!.configure({ address: "https://grok.simulated/hook", secret: webhookKey });
      const muse = `${base}/muse/check/${assistants.get("muse")!.checkSecret}`;
      checking = setInterval(async () => {
        const answer = (await fetch(muse).then((response) => response.json(), () => ({}))) as { pending?: boolean };
        if (answer.pending === true) void callers.get("muse")!.pickUp();
      }, 500);
    },

    async pickUp(id) {
      await callers.get(id)?.pickUp();
    },

    async stop() {
      clearInterval(checking);
      await Promise.all([gateway.stop(), hermes.stop()]);
    },
  };
}
