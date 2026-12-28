/**
 * Work Schedule — owned by the Time module (#117, ADR-0008).
 * `org_settings` stays unowned (shared with Activity's Tracking Policy); this
 * engine reads and writes the workspace timezone list stored there, the
 * Workspace time zone the Workday is counted in (#341), and the working days
 * and hour of the Daily Update reminder (#439).
 */

import { and, eq } from "drizzle-orm";
import { DEFAULT_ALLOWED_TIMEZONES, DEFAULT_WORKSPACE_TIME_ZONE, orgSettings } from "@shared/schema";
import {
  DEFAULT_REMINDER_HOUR,
  DEFAULT_WORKING_DAYS,
  normalizeWorkingDays,
  sameWorkingDays,
  type WorkSchedule,
  type WorkScheduleSettings,
} from "@shared/workSchedule";
import { db } from "../../db";
import { inWorkspace, requireWorkspaceContext, stampWorkspace } from "../../workspaceContext";

export async function getAllowedTimezones(): Promise<string[]> {
  requireWorkspaceContext();
  const [row] = await db
    .select()
    .from(orgSettings)
    .where(and(inWorkspace(orgSettings), eq(orgSettings.id, "default")));
  return row?.allowedTimezones ?? DEFAULT_ALLOWED_TIMEZONES;
}

type Executor = Pick<typeof db, "insert" | "select" | "update">;

/** Pass a transaction to save the list with other settings at once (F108). */
export async function upsertAllowedTimezones(timezones: string[], executor: Executor = db): Promise<void> {
  requireWorkspaceContext();
  await executor
    .insert(orgSettings)
    .values(stampWorkspace({ id: "default", allowedTimezones: timezones, updatedAt: new Date() }))
    .onConflictDoUpdate({
      target: [orgSettings.workspaceId, orgSettings.id],
      set: { allowedTimezones: timezones, updatedAt: new Date() },
    });
}

/** The Workspace time zone (#341). A Workspace that never saved settings reads the default. */
export async function getWorkspaceTimeZone(): Promise<string> {
  requireWorkspaceContext();
  const [row] = await db
    .select({ timeZone: orgSettings.timeZone })
    .from(orgSettings)
    .where(and(inWorkspace(orgSettings), eq(orgSettings.id, "default")));
  return row?.timeZone ?? DEFAULT_WORKSPACE_TIME_ZONE;
}

function defaultSettings(): WorkScheduleSettings {
  return { workingDays: [...DEFAULT_WORKING_DAYS], reminderHour: DEFAULT_REMINDER_HOUR };
}

/**
 * The Work Schedule (#439). A Workspace that never saved settings reads the
 * defaults; an empty `workingDays` is a saved choice, never replaced by them.
 */
export async function getWorkSchedule(): Promise<WorkSchedule> {
  requireWorkspaceContext();
  const [row] = await db
    .select({
      timeZone: orgSettings.timeZone,
      workingDays: orgSettings.workingDays,
      reminderHour: orgSettings.reminderHour,
    })
    .from(orgSettings)
    .where(and(inWorkspace(orgSettings), eq(orgSettings.id, "default")));
  return row ?? { timeZone: DEFAULT_WORKSPACE_TIME_ZONE, ...defaultSettings() };
}

/**
 * Saves the days, the hour, or both (#439), and says what moved so the caller
 * can record it; null when the save changes nothing. Callers validate first.
 */
export async function saveWorkSchedule(
  change: Partial<WorkScheduleSettings>,
  executor: Executor = db,
): Promise<{ from: WorkScheduleSettings; to: WorkScheduleSettings } | null> {
  requireWorkspaceContext();
  const isSettings = and(inWorkspace(orgSettings), eq(orgSettings.id, "default"));
  // A Workspace without settings gets its row first, so there is one to lock:
  // two first saves at once would otherwise each start from the defaults.
  await executor
    .insert(orgSettings)
    .values(stampWorkspace({ id: "default", ...defaultSettings() }))
    .onConflictDoNothing({ target: [orgSettings.workspaceId, orgSettings.id] });
  const [from] = await executor
    .select({ workingDays: orgSettings.workingDays, reminderHour: orgSettings.reminderHour })
    .from(orgSettings)
    .where(isSettings)
    .for("update");
  const to = {
    workingDays: change.workingDays ? normalizeWorkingDays(change.workingDays) : from.workingDays,
    reminderHour: change.reminderHour ?? from.reminderHour,
  };
  if (to.reminderHour === from.reminderHour && sameWorkingDays(to.workingDays, from.workingDays)) return null;
  await executor.update(orgSettings).set({ ...to, updatedAt: new Date() }).where(isSettings);
  return { from, to };
}

/** Callers validate the name first (`isIanaTimeZone`). */
export async function upsertWorkspaceTimeZone(timeZone: string, executor: Executor = db): Promise<void> {
  requireWorkspaceContext();
  await executor
    .insert(orgSettings)
    .values(stampWorkspace({ id: "default", timeZone, updatedAt: new Date() }))
    .onConflictDoUpdate({
      target: [orgSettings.workspaceId, orgSettings.id],
      set: { timeZone, updatedAt: new Date() },
    });
}
