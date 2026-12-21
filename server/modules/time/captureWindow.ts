import { and, asc, eq } from "drizzle-orm";
import { timerCommands, type TimeEntry } from "@shared/schema";
import { db } from "../../db";
import { inWorkspace } from "../../workspaceContext";
import { runningIntervals } from "./workedTime";

type EntryWindow = Pick<TimeEntry, "startTime" | "endTime" | "lastActivityAt" | "status">;
export type CaptureCommand = { kind: string; at: Date };

/** The entry's Timer Commands in the order `runningIntervals` reads them. The user filter is for `idx_timer_commands_user`. */
export async function loadCaptureCommands(timeEntryId: string, userId: string): Promise<CaptureCommand[]> {
  return await db
    .select({ kind: timerCommands.kind, at: timerCommands.claimedEffectiveAt })
    .from(timerCommands)
    .where(and(eq(timerCommands.userId, userId), eq(timerCommands.timeEntryId, timeEntryId), inWorkspace(timerCommands)))
    .orderBy(asc(timerCommands.claimedEffectiveAt), asc(timerCommands.receivedAt), asc(timerCommands.sequence));
}

export const CAPTURE_CLOCK_SKEW_MS = 5 * 60_000;
export const CAPTURED_OUTSIDE_RUNNING_TIME = "captured_outside_running_time";
export const CAPTURED_IN_FUTURE = "captured_in_future";

/**
 * #426: a capture is judged by when it was taken, not by the entry's status at
 * upload time. Returns why it is refused, or null. A running entry takes
 * anything (agent starts and resumes take effect at receipt, and a device clock
 * ahead is flagged by the route, not refused, ADR-0009). Any other entry needs
 * `capturedAt` no later than `now` plus a clock skew, and (inclusive) inside a
 * running interval of `startTime..endTime ?? now`.
 */
export function captureRefusal(
  entry: EntryWindow,
  commands: CaptureCommand[],
  capturedAt: Date,
  now: Date,
): null | typeof CAPTURED_OUTSIDE_RUNNING_TIME | typeof CAPTURED_IN_FUTURE {
  const t = capturedAt.getTime();
  if (Number.isNaN(t)) return CAPTURED_OUTSIDE_RUNNING_TIME;

  // Agent starts and resumes take effect at receipt: a Timer started or resumed
  // offline has captures before its start or inside its last recorded pause.
  if (entry.status === "running") return null;

  if (t > now.getTime() + CAPTURE_CLOCK_SKEW_MS) return CAPTURED_IN_FUTURE;

  // An entry started before Timer Commands existed has no start command of its own.
  const read =
    commands.length > 0 && commands[0].kind !== "start"
      ? [{ kind: "start", at: entry.startTime }, ...commands]
      : commands;

  let end: Date;
  if (read.length > 0) {
    end = entry.endTime ?? now;
  } else if (entry.endTime) {
    end = entry.endTime;
  } else if (entry.status === "paused") {
    end = entry.lastActivityAt ?? entry.startTime;
  } else {
    end = now;
  }
  return runningIntervals({ start: entry.startTime, end }, read).some(
    ({ start, end: stop }) => start <= t && t <= stop,
  )
    ? null
    : CAPTURED_OUTSIDE_RUNNING_TIME;
}
