/**
 * Leave a gap longer than the database's five-minute idle window.
 * Mutations still invalidate queries immediately; these are fallback reads.
 */
export const VISIBLE_POLL_MS = 6 * 60_000;
export const BACKGROUND_SCAN_MS = 30 * 60_000;
export const IDLE_POOL_OPTIONS = {
  idleTimeoutMillis: 10_000,
  min: 0,
  keepAlive: false,
} as const;
