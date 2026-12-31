// For an assistant that cannot be called, but can run a small check of its own
// every few seconds and start itself when the answer is yes. The host serves
// `check()` at an address that is hard to guess. The answer is only whether
// something waits, so the check needs no sign-in and can run without the model.

import type { InboxConnection } from "../inbox/connection.ts";
import { systemClock } from "../runtime.ts";
import type { Clock, Notifier, Store } from "../runtime.ts";

export interface CheckOptions {
  connectionId: string;
  store: Store;
  /** Without a check for this long, waking counts as broken. Default 90 seconds. */
  staleMs?: number;
  clock?: Clock;
}

/** Pass it as the inbox's `notifier`. */
export interface CheckNotifier extends Notifier {
  /** Answers one check. Ask again soon after `true`: it stays true until the work is claimed. */
  check(inbox: Pick<InboxConnection, "hasWork">): Promise<{ pending: boolean }>;
  /** When the assistant last checked. */
  lastCheckAt(): Promise<string | undefined>;
}

export function createCheckNotifier(options: CheckOptions): CheckNotifier {
  const { connectionId, store } = options;
  const clock = options.clock ?? systemClock;
  const staleMs = options.staleMs ?? 90_000;
  const last = (): Promise<number | undefined> => store.transaction(`check:${connectionId}`, (tx) => tx.get("last")) as Promise<number | undefined>;
  const available = async (): Promise<boolean> => clock.now() - ((await last()) ?? -Infinity) <= staleMs;
  let stored = -Infinity;
  return {
    strategy: "check",
    available,
    async notify() {
      // Nothing to send: the next check finds the work.
      return (await available()) ? { status: "accepted" } : { status: "rejected", detail: "The assistant has stopped checking for work." };
    },
    async check(inbox) {
      const now = clock.now();
      // Checks come every few seconds, so not every one is written down.
      if (now - stored >= staleMs / 6) {
        await store.transaction(`check:${connectionId}`, (tx) => tx.put("last", now));
        stored = now;
      }
      return { pending: await inbox.hasWork() };
    },
    async lastCheckAt() {
      const at = await last();
      return at === undefined ? undefined : new Date(at).toISOString();
    },
  };
}
