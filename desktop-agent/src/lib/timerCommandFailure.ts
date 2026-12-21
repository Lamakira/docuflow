/**
 * How a failed timer command is treated by the sync drain (#333).
 *
 * A command that never reached the server stays queued, so a pause made at
 * sleep still reaches it on wake when the network is not back yet. A refusal
 * stays a permanent failure.
 */

/** Tag on errors thrown when the server could not be reached at all. */
export const NETWORK_UNAVAILABLE = "network_unavailable";

const CONFLICT_MESSAGES = ["not running", "not paused", "already stopped", "not found"];

export function timerCommandFailure(error: unknown): "conflict" | "retry" | "fail" {
  const e = error as any;
  // The host answered, not the app (asleep, deploying, a token refresh it could
  // not serve: #426). Checked first: that page's text says nothing about the entry.
  if (e?.temporary === true) return "retry";
  const msg: string = e?.message ?? "";
  if (CONFLICT_MESSAGES.some((m) => msg.includes(m))) return "conflict";
  const status = e?.status;
  // Any 5xx is the server's trouble, not a verdict on the command (#426).
  if (e?.code === NETWORK_UNAVAILABLE || (typeof status === "number" && status >= 500)) {
    return "retry";
  }
  return "fail";
}
