/** One Project and Task on the Activity screen: its total is stopped + active. */
export interface TodayRow {
  projectName: string;
  taskId: string | null;
  taskName: string | null;
  /** Stopped entries today, all devices, from the server. */
  stoppedSeconds: number;
  /** The active Timer's own seconds today, without the Task's stopped ones. */
  activeSeconds?: number;
}

export interface ActiveTimerToday {
  projectName: string | null;
  taskId: string | null;
  taskName: string | null;
  ownSecondsToday: number;
}

/** Put each active Timer on its Task's row, or on a row of its own (#400: every Task counts in full). */
export function withActiveTimers(rows: readonly TodayRow[], timers: readonly ActiveTimerToday[]): TodayRow[] {
  const result = rows.map((row) => ({ ...row }));
  for (const timer of timers) {
    const row = timer.taskId ? result.find((r) => r.taskId === timer.taskId) : undefined;
    if (row) {
      row.activeSeconds = timer.ownSecondsToday;
      continue;
    }
    result.push({
      projectName: timer.projectName ?? "Unknown Project",
      taskId: timer.taskId,
      taskName: timer.taskName,
      stoppedSeconds: 0,
      activeSeconds: timer.ownSecondsToday,
    });
  }
  return result;
}
