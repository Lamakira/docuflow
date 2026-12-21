/**
 * How a failed capture send is treated by the sync drain (#421).
 *
 * Only a failure that says something about the capture counts toward giving
 * up on it. An outage, a paused Timer or a host that is asleep says nothing
 * about the capture, so it waits however long that lasts. A server error (a 500)
 * is not the capture's fault either, but unlike an outage it may be permanent:
 * it is retried with a growing backoff and judged by its age, not a count (#426).
 */

import { NETWORK_UNAVAILABLE } from "./timerCommandFailure";

export type CaptureFailure =
  | { kind: "refused"; reason: string }
  | { kind: "outside"; entryStatus: string }
  | { kind: "early" }
  | { kind: "paused" }
  | { kind: "unavailable" }
  | { kind: "serverError" }
  | { kind: "failed" };

/**
 * `atPresign`: only the presign names the Time Entry, so a refusal of it means
 * nothing at the upload or the confirm.
 */
export function captureFailure(error: unknown, atPresign: boolean): CaptureFailure {
  const e = error as any;
  const status = e?.status;
  if (atPresign) {
    // The device clock is ahead: the capture becomes acceptable as time passes (#426).
    if (status === 409 && e?.reason === "captured_in_future") return { kind: "early" };
    // This capture alone was taken outside the entry's running time; its siblings may be fine (#426).
    if (status === 409 && e?.reason === "captured_outside_running_time") {
      return { kind: "outside", entryStatus: String(e?.entryStatus ?? "") };
    }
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
  if (typeof status === "number" && status >= 500) return { kind: "serverError" };
  return { kind: "failed" };
}
