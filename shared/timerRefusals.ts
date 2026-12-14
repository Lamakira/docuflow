/**
 * Refusal messages of the Timer commands that a client reads, not only shows.
 * The web app compares against them, so the server and the client share one spelling.
 */

/** Stop asked on a Time Entry already stopped, usually from another device. */
export const ENTRY_ALREADY_STOPPED = "Entry is already stopped";

/** True when a failed stop means the Timer was already stopped: what was asked for is done. */
export function isAlreadyStopped(error: unknown): boolean {
  return error instanceof Error && error.message === ENTRY_ALREADY_STOPPED;
}
