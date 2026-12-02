import { VISIBLE_POLL_MS } from "@shared/idlePolling";

/** Raw-fetch equivalent of React Query's visible-tab polling policy. */
export function startVisiblePolling(check: () => void, immediate = false): () => void {
  const run = () => {
    if (document.visibilityState !== "hidden") check();
  };
  if (immediate) run();
  const timer = setInterval(run, VISIBLE_POLL_MS);
  return () => clearInterval(timer);
}
