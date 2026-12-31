// Wakes an assistant through MCP Events: the assistant subscribes on the inbox's
// own MCP endpoint and leaves a callback URL, and each wake is a signed POST to
// it. Follows OpenAI's guide (https://developers.openai.com/plugins/build/mcp-events)
// and Standard Webhooks signatures.

import type { AssistantCaller } from "../inbox/connection.ts";
import { McpRpcError } from "../inbox/mcp.ts";
import type { McpEvents } from "../inbox/mcp.ts";
import { systemClock } from "../runtime.ts";
import type { Clock, Notifier, Store, StoreTransaction } from "../runtime.ts";

/**
 * POSTs to a URL that the assistant chose. It must accept HTTPS only, refuse
 * addresses that are not public (checked on the address it really connects to),
 * never follow redirects, and give up in about ten seconds. `postPublic` in
 * `aai/node` does this.
 */
export type WebhookPost = (url: string, request: { headers: { [name: string]: string }; body: string }) => Promise<{ status: number; body: string }>;

export interface McpEventsOptions {
  connectionId: string;
  store: Store;
  post: WebhookPost;
  /** The longest a subscription lasts before the assistant must renew it. Default 24 hours. */
  maxTtlMs?: number;
  /** Called after a subscription starts or is renewed, for example to run `inbox.notifyPending()`. */
  onSubscribed?: () => void;
  clock?: Clock;
  /** Waits between delivery attempts. Default 1 and 4 seconds, so three attempts. */
  retryDelaysMs?: readonly number[];
}

/** Pass it as the inbox's `notifier` and as the MCP handler's `events`. */
export interface McpEventsNotifier extends Notifier, McpEvents {
  /** Subscriptions that can be used now. */
  subscriptions(): Promise<{ id: string; routeId?: string; expiresAt: string }[]>;
}

interface Subscription {
  id: string;
  routeId?: string;
  url: string;
  secret: string;
  /** Still used for signing until `until`, so a delivery during a key change is accepted. */
  previous?: { secret: string; until: number };
  verifiedAt: number;
  expiresAt: number;
}

const EVENT = "inbox.changed";
const HOUR = 3_600_000;
const MIN_TTL_MS = 60_000;
const PREFIX = "subscription/";

const DEFINITION = {
  name: EVENT,
  description: "A request from the user is waiting in the inbox. Call claim_next to take it.",
  delivery: ["webhook"],
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  payloadSchema: { type: "object", properties: { pending: { type: "boolean" } }, required: ["pending"], additionalProperties: false },
};

export function createMcpEvents(options: McpEventsOptions): McpEventsNotifier {
  const { post, store } = options;
  const clock = options.clock ?? systemClock;
  // Kept apart from the inbox's own records.
  const transaction = <T>(work: (tx: StoreTransaction) => Promise<T>): Promise<T> => store.transaction(`mcp-events:${options.connectionId}`, work);

  const active = (): Promise<Subscription[]> =>
    transaction(async (tx) => {
      const live: Subscription[] = [];
      for (const { key, value } of await tx.list(PREFIX)) {
        const subscription = value as Subscription;
        if (subscription.expiresAt > clock.now()) live.push(subscription);
        else await tx.delete(key);
      }
      return live;
    });

  const send = async (subscription: Subscription, messageId: string, payload: object) => {
    const now = clock.now();
    const body = JSON.stringify(payload);
    const secrets = [subscription.secret, ...(subscription.previous !== undefined && subscription.previous.until > now ? [subscription.previous.secret] : [])];
    const timestamp = String(Math.floor(now / 1000));
    const signatures = await Promise.all(secrets.map((secret) => sign(secret, `${messageId}.${timestamp}.${body}`)));
    return post(subscription.url, {
      headers: {
        "content-type": "application/json",
        "webhook-id": messageId,
        "webhook-timestamp": timestamp,
        "webhook-signature": signatures.join(" "),
        "x-mcp-subscription-id": subscription.id,
      },
      body,
    });
  };

  const verify = async (subscription: Subscription): Promise<void> => {
    const challenge = crypto.randomUUID() + crypto.randomUUID();
    let reason = "challenge_failed";
    try {
      const { status, body } = await send(subscription, `msg_verification_${crypto.randomUUID()}`, { type: "verification", challenge });
      if (status >= 200 && status < 300 && (JSON.parse(body) as { challenge?: unknown } | null)?.challenge === challenge) return;
    } catch {
      reason = "unreachable";
    }
    throw new McpRpcError(-32015, "The callback could not be verified.", { reason });
  };

  /** Sends one wake, trying again after failures that may pass. */
  const deliver = async (subscription: Subscription): Promise<{ status: "accepted" | "rejected" | "uncertain"; detail?: string }> => {
    const eventId = `evt_${crypto.randomUUID()}`;
    const event = { eventId, name: EVENT, timestamp: new Date(clock.now()).toISOString(), data: { pending: true }, cursor: null };
    let outcome: { status: "rejected" | "uncertain"; detail: string } = { status: "uncertain", detail: "The callback did not answer." };
    for (const delay of [0, ...(options.retryDelaysMs ?? [1000, 4000])]) {
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      const response = await send(subscription, eventId, event).catch(() => undefined);
      if (response === undefined) continue;
      const { status } = response;
      if (status >= 200 && status < 300) return { status: "accepted" };
      outcome = { status: "rejected", detail: `The callback answered ${status}.` };
      if (status === 410) await transaction((tx) => tx.delete(PREFIX + subscription.id));
      if (status < 500 && status !== 408 && status !== 429) break;
    }
    return outcome;
  };

  /** Checks a subscribe or unsubscribe request and names the subscription it is about. */
  const parse = async (caller: AssistantCaller, params: { [key: string]: unknown }) => {
    const { name, arguments: filters } = params;
    if (name !== EVENT) throw new McpRpcError(-32602, `Unknown event: ${String(name)}`);
    if (filters !== undefined && filters !== null && (!isObject(filters) || Object.keys(filters).length > 0)) throw new McpRpcError(-32602, `${EVENT} takes no arguments.`);
    const delivery = isObject(params.delivery) ? params.delivery : {};
    const { mode, url } = delivery;
    if (mode !== "webhook" || typeof url !== "string" || !URL.canParse(url)) throw new McpRpcError(-32602, "Only webhook delivery to an https URL is supported.");
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") {
      throw new McpRpcError(-32602, "The callback must be an https URL without credentials or a fragment.");
    }
    const identity = new TextEncoder().encode(JSON.stringify([options.connectionId, caller.routeId ?? null, url, EVENT]));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", identity));
    const id = `sub_${[...digest.slice(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
    return { id, url, secret: delivery.secret };
  };

  return {
    strategy: "mcp_events",

    async available() {
      return (await active()).length > 0;
    },

    async subscriptions() {
      return (await active()).map(({ id, routeId, expiresAt }) => ({ id, ...(routeId === undefined ? {} : { routeId }), expiresAt: new Date(expiresAt).toISOString() }));
    },

    async notify({ routeId }) {
      const targets = (await active()).filter((subscription) => subscription.routeId === routeId);
      if (targets.length === 0) return { status: "rejected", detail: "No active subscription. Ask the assistant to subscribe again." };
      const outcomes = await Promise.all(targets.map(deliver));
      return outcomes.find(({ status }) => status === "accepted") ?? outcomes.find(({ status }) => status === "uncertain") ?? outcomes[0]!;
    },

    async list() {
      return { events: [DEFINITION] };
    },

    async subscribe(caller, params) {
      const { id, url, secret } = await parse(caller, params);
      if (typeof secret !== "string" || !validSecret(secret)) throw new McpRpcError(-32602, "The signing secret must be whsec_ and 24 to 64 bytes in base64.");
      const { ttlMs } = params;
      if (ttlMs !== undefined && ttlMs !== null && (typeof ttlMs !== "number" || !(ttlMs > 0))) throw new McpRpcError(-32602, "ttlMs must be a positive number.");
      const maximum = options.maxTtlMs ?? 24 * HOUR;
      const ttl = Math.min(maximum, Math.max(MIN_TTL_MS, typeof ttlMs === "number" ? ttlMs : maximum));

      const now = clock.now();
      const known = (await transaction((tx) => tx.get(PREFIX + id))) as Subscription | undefined;
      const rotated = known !== undefined && known.secret !== secret ? { secret: known.secret, until: now + HOUR / 6 } : known?.previous;
      const subscription: Subscription = {
        id,
        ...(caller.routeId === undefined ? {} : { routeId: caller.routeId }),
        url,
        secret,
        ...(rotated === undefined ? {} : { previous: rotated }),
        verifiedAt: known?.verifiedAt ?? 0,
        expiresAt: now + ttl,
      };
      if (now - subscription.verifiedAt > 24 * HOUR) {
        await verify(subscription);
        subscription.verifiedAt = now;
      }
      await transaction((tx) => tx.put(PREFIX + id, subscription));
      options.onSubscribed?.();
      return { id, refreshBefore: new Date(subscription.expiresAt).toISOString(), cursor: null, truncated: false };
    },

    async unsubscribe(caller, params) {
      const { id } = await parse(caller, params);
      await transaction((tx) => tx.delete(PREFIX + id));
      return {};
    },
  };
}

async function sign(secret: string, content: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", decodeSecret(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(content)));
  return `v1,${btoa(String.fromCharCode(...signature))}`;
}

function decodeSecret(secret: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(secret.slice("whsec_".length)), (char) => char.charCodeAt(0));
}

function validSecret(secret: string): boolean {
  if (!secret.startsWith("whsec_")) return false;
  try {
    const { length } = decodeSecret(secret);
    return length >= 24 && length <= 64;
  } catch {
    return false;
  }
}

function isObject(value: unknown): value is { [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
