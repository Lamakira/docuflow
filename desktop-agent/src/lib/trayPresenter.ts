/**
 * What the system bar shows for the agent, on every platform.
 *
 * Pure: the main process renders these strings and rows to an Electron Tray
 * (macOS, Windows, Linux fallback) or to the Linux indicator, which can show
 * text beside the icon (linuxTrayIndicator.ts).
 */

export interface TrayTimer {
  entryId: string;
  status: string;
  taskName: string | null;
  projectName: string | null;
  elapsedToday: number;
}

export interface TrayState {
  isPaired: boolean;
  /** All Timers together: running, paused or stopped. */
  status: string;
  /** The Timer the widget shows. */
  entryId: string | null;
  timers: TrayTimer[];
}

/** `key` names what the row does or shows, whatever its position or label. */
export type TrayRow =
  | { kind: "item"; key: string; label: string; enabled: boolean }
  | { kind: "separator"; key: string };

const NAME_LIMIT = 40;

/** `1:36:16`. Hours always show: beside a clock, `21:24` would read as a time of day. */
export function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const two = (n: number) => String(n).padStart(2, "0");
  return `${Math.floor(total / 3600)}:${two(Math.floor(total / 60) % 60)}:${two(total % 60)}`;
}

function shorten(name: string): string {
  const chars = Array.from(name);
  return chars.length > NAME_LIMIT ? `${chars.slice(0, NAME_LIMIT - 1).join("")}…` : name;
}

const timerName = (t: TrayTimer) => shorten(t.taskName || t.projectName || "Untitled task");

/** Active Timers, the one the widget shows first. */
function shownTimers(state: TrayState): TrayTimer[] {
  if (!state.isPaired || state.status === "stopped") return [];
  const main = state.timers.find((t) => t.entryId === state.entryId) ?? state.timers[state.timers.length - 1];
  return main ? [main, ...state.timers.filter((t) => t !== main)] : [];
}

/** The text beside the icon; empty when nothing is tracked. */
export function trayTitle(state: TrayState): string {
  const [main] = shownTimers(state);
  return main ? formatClock(main.elapsedToday) : "";
}

export function trayTooltip(state: TrayState): string {
  if (!state.isPaired) return "DocuFlow, not signed in";
  const timers = shownTimers(state);
  if (timers.length === 0) return "DocuFlow, not tracking";
  const name = timerName(timers[0]);
  const time = formatClock(timers[0].elapsedToday);
  const text = timers.length > 1 ? `${timers.length} timers, ${name} ${time}` : `${name}, ${time}`;
  return state.status === "paused" ? `${text} (paused)` : text;
}

/** `withTime: false` where the menu cannot be refreshed as it opens. */
export function trayMenuRows(state: TrayState, { withTime = true } = {}): TrayRow[] {
  const rows: TrayRow[] = [];
  const item = (key: string, label: string, enabled = true) => rows.push({ kind: "item", key, label, enabled });
  const separator = (key: string) => rows.push({ kind: "separator", key });

  const timers = shownTimers(state);
  for (const t of timers) {
    const time = withTime ? ` · ${formatClock(t.elapsedToday)}` : "";
    item(`timer:${t.entryId}`, `${timerName(t)}${time}${t.status === "paused" ? " (paused)" : ""}`);
    if (t.taskName && t.projectName) item(`project:${t.entryId}`, shorten(t.projectName), false);
  }
  if (timers.length > 0) separator("after-timers");

  item("show", "Show Agent");
  item("status", `Status: ${state.isPaired ? "Connected" : "Not paired"}`, false);
  separator("after-status");

  if (state.isPaired) {
    if (state.status === "running") {
      const running = state.timers.filter((t) => t.status === "running").length;
      item("pause", running > 1 ? "Pause all timers" : "Pause timer");
    } else if (state.status === "paused") {
      item("resume", "Resume timer");
    } else {
      item("start", "Start timer…");
    }
    separator("after-actions");
  }
  item("quit", "Quit");
  return rows;
}
