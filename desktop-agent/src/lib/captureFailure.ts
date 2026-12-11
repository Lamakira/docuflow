/**
 * How a failed capture send is treated by the sync drain (#421).
 *
 * Only a failure that says something about the capture counts toward giving
 * up on it. An outage, a paused Timer or a host that is asleep says nothing
 * about the capture, so it waits however long that lasts.
 */

import { NETWORK_UNAVAILABLE } from "./timerCommandFailure";

export type CaptureFailure =
  | { kind: "refused"; reason: string }
  | { kind: "paused" }
  | { kind: "unavailable" }
  | { kind: "failed" };

/**
 * `atPresign`: only the presign names the Time Entry, so a refusal of it means
 * nothing at the upload or the confirm.
 */
export function captureFailure(error: unknown, atPresign: boolean): CaptureFailure {
  const e = error as any;
  const status = e?.status;
  if (atPresign) {
    if (status === 409 && e?.entryStatus === "stopped") return { kind: "refused", reason: "its Time Entry is stopped" };
    // Exact text: a sleeping or deploying host answers 404 too, from a page that says something else.
    if (status === 404 && /^Time entry not found$/i.test(String(e?.message ?? "").trim())) {
      return { kind: "refused", reason: "its Time Entry is gone" };
    }
  }
  if (status === 409 && e?.entryStatus === "paused") return { kind: "paused" };
  if (
    e?.code === NETWORK_UNAVAILABLE ||
    status === 429 || status === 502 || status === 503 || status === 504 ||
    e?.temporary === true
  ) {
    return { kind: "unavailable" };
  }
  return { kind: "failed" };
}
