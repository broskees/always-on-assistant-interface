// What to tell an assistant so that it finishes connecting itself. The person
// only says "set up my inbox"; the assistant calls `set_up` and reads this. It
// depends on how the assistant is woken, never on which product it is.

import { PICKUP_PROMPT } from "./mcp.ts";
import type { SetupStep } from "./mcp.ts";

export interface SetupState {
  /** How the host wakes this assistant. `manual` when it has no notifier. */
  wake: "mcp_events" | "webhook" | "check" | "manual";
  /** Whether that way works now. Ignored for `manual`, which needs nothing. */
  ready: boolean;
  /** For `check`: the address that answers `{ pending }`. Leave out when the assistant watches the tool `list_waiting`. */
  checkUrl?: string;
  /** A request waits that the assistant should take in this conversation. */
  requestWaiting?: boolean;
}

const SAY = 'Tell the user: after sending a message in the app, say "Check my inbox" here.';

/** The next step for `createMcpHandler`'s `setup`. */
export function setupStep({ wake, ready, checkUrl, requestWaiting = false }: SetupState): SetupStep {
  const take = requestWaiting ? ` A request is waiting now. Do this now: ${PICKUP_PROMPT}` : "";
  if (wake === "manual") return { status: "ready", instructions: `The inbox is connected. The app cannot start you, so the user does. ${SAY}${take}` };
  if (ready) return { status: "ready", instructions: `The inbox is connected, and the app can start you when a request arrives. Nothing is left to set up. Tell the user so.${take}` };
  switch (wake) {
    case "mcp_events":
      return {
        status: "incomplete",
        instructions: `Subscribe to the event inbox.changed on this server, and renew the subscription before it ends for as long as the user keeps this inbox. Whenever the event arrives, do this: ${PICKUP_PROMPT} After subscribing, tell the user it is done and stop. Do not call claim_next now: the app may send a test request, and the event should start you.`,
      };
    case "webhook":
      return {
        status: "incomplete",
        instructions: `Create a routine that starts only from a webhook, never on a schedule, with this instruction: ${PICKUP_PROMPT} Then ask the user to open the routine, copy the URL and the key from its webhook section, and enter both in the app that this inbox belongs to. The key is a secret: tell the user not to paste it in a chat.`,
      };
    case "check":
      if (checkUrl === undefined) {
        return {
          status: "incomplete",
          instructions: `${take === "" ? "" : `First:${take} Then: `}Create a routine that watches this connected app: every minute, or as often as you are allowed, it calls the tool list_waiting, and it starts a run only when an item with a new id appears, with this instruction: ${PICKUP_PROMPT} If you made an earlier routine for this inbox, replace it. If you cannot watch this app, do not make a scheduled routine instead: tell the user that you cannot, and why. ${SAY}`,
        };
      }
      return {
        status: "incomplete",
        instructions: `If you can run a background check that does not use the model, create one: every 5 seconds read ${checkUrl} and, only when "pending" is true, start yourself to do this: ${PICKUP_PROMPT} If you cannot, leave that out. ${SAY}${take}`,
      };
  }
}
