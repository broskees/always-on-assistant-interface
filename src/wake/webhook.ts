// Wakes an assistant through a webhook that its owner made for it, such as the
// webhook trigger of a Grok Bot routine: a POST with a bearer key. The routine's
// instruction tells the assistant to check its inbox. The wake says only that
// something waits.

import type { Notifier } from "../runtime.ts";
import { deliver } from "./deliver.ts";
import type { WebhookPost } from "./mcp-events.ts";

export interface WebhookOptions {
  /** An https address. */
  url: string;
  /** Sent as `Authorization: Bearer`. A secret: it can start the assistant. */
  key: string;
  /** `postPublic` in `aai/node` does what this needs. */
  post: WebhookPost;
  /** Waits between delivery attempts. Default 1 and 4 seconds, so three attempts. */
  retryDelaysMs?: readonly number[];
}

/** Pass it as the inbox's `notifier`. */
export function createWebhookNotifier(options: WebhookOptions): Notifier {
  const { url, key, post } = options;
  // Without the values, which are secrets.
  if (!URL.canParse(url) || new URL(url).protocol !== "https:") throw new Error("The webhook needs an https address.");
  if (!/^[\x21-\x7e]+$/.test(key)) throw new Error("The webhook needs its key, without spaces.");
  const request = { headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ event: "inbox.changed", pending: true }) };
  return {
    strategy: "webhook",
    async notify() {
      const { status, detail } = await deliver("The webhook", () => post(url, request), options.retryDelaysMs);
      return { status, ...(detail === undefined ? {} : { detail }) };
    },
  };
}
