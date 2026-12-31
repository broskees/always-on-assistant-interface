// The six assistants of the testbed: how each is reached.

import { randomBytes } from "node:crypto";
import type { AssistantConnection, AssistantEvent, Notifier, Store } from "aai";
import { openHermes } from "aai/adapters/hermes";
import { createDeviceIdentity, openOpenClaw } from "aai/adapters/openclaw";
import type { DeviceIdentity } from "aai/adapters/openclaw";
import { createMcpHandler, openInbox, setupStep } from "aai/inbox";
import type { InboxConnection, McpEvents, SetupState } from "aai/inbox";
import { createCheckNotifier } from "aai/wake/check";
import type { CheckNotifier } from "aai/wake/check";
import { createMcpEvents } from "aai/wake/mcp-events";
import type { WebhookPost } from "aai/wake/mcp-events";
import { createWebhookNotifier } from "aai/wake/webhook";

export const IDS = ["dot", "grok", "duet", "muse", "openclaw", "hermes"] as const;
export type Id = (typeof IDS)[number];

interface Definition {
  name: string;
  /** `inbox`: it calls the testbed. `direct`: the testbed calls it. */
  kind: "inbox" | "direct";
  /** Where its sign-in returns to, if the provider documents it. */
  callback?: string;
  /** What the person fills in on the page. */
  fields?: { address: string; secret: string };
}

export const DEFINITIONS: { [id in Id]: Definition } = {
  dot: { name: "ChatGPT Dot", kind: "inbox", callback: "https://chatgpt.com" },
  grok: { name: "Grok Bot", kind: "inbox", fields: { address: "Webhook URL", secret: "Webhook key" } },
  duet: { name: "Claude Duet", kind: "inbox", callback: "https://claude.ai" },
  muse: { name: "Meta Muse", kind: "inbox" },
  openclaw: { name: "OpenClaw", kind: "direct", fields: { address: "Gateway address, such as ws://127.0.0.1:18789", secret: "Gateway token" } },
  hermes: { name: "Hermes", kind: "direct", fields: { address: "API server address, such as http://localhost:8642", secret: "API_SERVER_KEY" } },
};

type Settings = { address?: string; secret?: string };

export interface AssistantOptions {
  id: Id;
  store: Store;
  /** The public address, or undefined when only direct assistants can be used. */
  base: string | undefined;
  post: WebhookPost;
  /** Sends the first test, unless it passed already. Resolves once the message is in the inbox. */
  firstTest(id: Id): Promise<void>;
  log(what: string, detail?: object): void;
}

/** One assistant of the testbed, over all changes of its settings. */
export class Assistant {
  readonly id: Id;
  readonly definition: Definition;
  readonly #options: AssistantOptions;
  readonly #waiting = new Set<() => void>();
  /** Everything that happened, oldest first. */
  events: Exclude<AssistantEvent, { type: "message.partial" }>[] = [];
  /** Unfinished text of running turns. */
  readonly partials = new Map<string, string>();
  /** Calls of the test tool. */
  toolCalls = 0;
  report = 0;
  connection: AssistantConnection | undefined;
  inbox: InboxConnection | undefined;
  mcp: ReturnType<typeof createMcpHandler> | undefined;
  checks: CheckNotifier | undefined;
  checkSecret = "";
  configured = false;
  /** The assistant asked how to finish connecting. */
  setUp = false;

  constructor(options: AssistantOptions) {
    this.id = options.id;
    this.definition = DEFINITIONS[options.id];
    this.#options = options;
  }

  /** Where its own background check asks. */
  get checkUrl(): string {
    return `${this.#options.base}/${this.id}/check/${this.checkSecret}`;
  }

  /** Whether the testbed can start it now. */
  async wakes(): Promise<boolean> {
    const pickup = (await this.connection?.describe())?.pickup;
    return pickup !== undefined && pickup.mode === "notified" && pickup.available === true;
  }

  async markSetUp(value: boolean): Promise<void> {
    this.setUp = value;
    await this.#options.store.transaction("settings", (tx) => tx.put(`set-up/${this.id}`, value));
  }

  async open(): Promise<void> {
    const { id, store, base } = this.#options;
    const settings = await store.transaction("settings", async (tx) => {
      const secret = ((await tx.get(`check/${id}`)) as string | undefined) ?? randomBytes(18).toString("base64url");
      await tx.put(`check/${id}`, secret);
      this.checkSecret = secret;
      this.setUp = (await tx.get(`set-up/${id}`)) === true;
      return ((await tx.get(id)) ?? {}) as Settings;
    });
    const { address, secret } = settings;
    const filled = address !== undefined && secret !== undefined;
    this.configured = this.definition.fields === undefined || filled;
    if (this.definition.kind === "direct") {
      if (!filled) return;
      this.connection =
        id === "hermes"
          ? await openHermes({ connectionId: id, store, url: address, key: secret })
          : await openOpenClaw({ connectionId: id, store, url: address, auth: { token: secret }, device: await this.#device() });
    } else {
      if (base === undefined) return;
      this.connection = this.inbox = await this.#openInbox(settings);
    }
    void this.#record(this.connection);
  }

  async configure(settings: Settings): Promise<void> {
    const { id, store } = this.#options;
    await store.transaction("settings", (tx) => tx.put(id, settings));
    await this.close();
    await this.open();
  }

  async close(): Promise<void> {
    await this.connection?.close();
    this.connection = this.inbox = this.mcp = this.checks = undefined;
  }

  /** The first event of a turn that matches, or undefined after `ms`. */
  async wait(turnId: string, match: (event: Assistant["events"][number]) => boolean, ms: number): Promise<Assistant["events"][number] | undefined> {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = this.events.find((event) => event.turnId === turnId && match(event));
      const left = deadline - Date.now();
      if (found !== undefined || left <= 0) return found;
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          this.#waiting.delete(done);
          resolve();
        };
        const timer = setTimeout(done, left);
        this.#waiting.add(done);
      });
    }
  }

  async #openInbox({ address, secret }: Settings): Promise<InboxConnection> {
    const { id, store, post, log } = this.#options;
    let notifier: Notifier | undefined;
    let events: McpEvents | undefined;
    if (id === "dot") {
      // An hour, so that a test shows whether the Dot renews by itself.
      notifier = events = createMcpEvents({ connectionId: id, store, post, maxTtlMs: 3_600_000, onSubscribed: () => void this.inbox?.notifyPending() });
    } else if (id === "muse") notifier = this.checks = createCheckNotifier({ connectionId: id, store });
    else if (id === "grok") {
      // It watches the inbox by itself. The webhook is quicker, but its key must be copied from the Grok Bot app.
      if (address !== undefined && secret !== undefined) notifier = createWebhookNotifier({ url: address, key: secret, post });
      else notifier = this.checks = createCheckNotifier({ connectionId: id, store, staleMs: 25 * 60_000 });
    }
    const inbox = await openInbox({
      connectionId: id,
      store,
      adapter: id,
      ...(notifier === undefined ? {} : { notifier }),
      tools: {
        list: async () => [{ name: "read_test_report", description: "Read the made-up sales report of the testbed", inputSchema: { type: "object", properties: {} } }],
        call: async () => {
          this.toolCalls += 1;
          log("test tool", { assistant: id });
          return { text: `Test report: ${this.report} widgets sold in December.` };
        },
      },
    });
    this.mcp = createMcpHandler(inbox.port, {
      ...(events === undefined ? {} : { events }),
      ...(id === "grok" && this.checks !== undefined ? { waiting: () => this.checks!.waiting(inbox) } : {}),
      serverInfo: { name: "AAI testbed", version: "0.1.0" },
      setup: async () => {
        await this.markSetUp(true);
        const wake = (notifier?.strategy ?? "manual") as SetupState["wake"];
        const ready = await this.wakes();
        // One that is not started by the testbed takes the first test in this conversation.
        if (wake === "manual" || (wake === "check" && !ready)) await this.#options.firstTest(id);
        return setupStep({ wake, ready, ...(id === "muse" ? { checkUrl: this.checkUrl } : {}), requestWaiting: !ready && (await inbox.hasWork()) });
      },
    });
    return inbox;
  }

  /** The key the Gateway approves. A new one would need approval again. */
  #device(): Promise<DeviceIdentity> {
    return this.#options.store.transaction("settings", async (tx) => {
      const known = (await tx.get("device")) as DeviceIdentity | undefined;
      const device = known ?? (await createDeviceIdentity());
      if (known === undefined) await tx.put("device", device);
      return device;
    });
  }

  async #record(connection: AssistantConnection): Promise<void> {
    this.events = [];
    this.partials.clear();
    for await (const event of connection.events()) {
      if (event.type === "message.partial") {
        this.partials.set(event.turnId, event.text);
        continue;
      }
      if (event.type === "message.final") this.partials.delete(event.turnId);
      this.events.push(event);
      for (const resolve of [...this.#waiting]) resolve();
    }
  }
}
