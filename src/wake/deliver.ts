// Delivering a wake over HTTP. Repeating one never duplicates work, so failures
// that may pass are tried again.

export interface Delivery {
  status: "accepted" | "rejected" | "uncertain";
  detail?: string;
  /** The last status the receiver answered with. */
  code?: number;
}

export const RETRY_DELAYS_MS: readonly number[] = [1000, 4000];

/** `receiver` names the other side in the detail, for people. */
export async function deliver(receiver: string, attempt: () => Promise<{ status: number }>, delaysMs: readonly number[] = RETRY_DELAYS_MS): Promise<Delivery> {
  let outcome: Delivery = { status: "uncertain", detail: `${receiver} did not answer.` };
  for (const delay of [0, ...delaysMs]) {
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    const response = await attempt().catch(() => undefined);
    if (response === undefined) continue;
    const { status } = response;
    if (status >= 200 && status < 300) return { status: "accepted", code: status };
    outcome = { status: "rejected", detail: `${receiver} answered ${status}.`, code: status };
    if (status < 500 && status !== 408 && status !== 429) break;
  }
  return outcome;
}
