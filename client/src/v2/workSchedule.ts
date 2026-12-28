/**
 * The Work Schedule in words (#439): which days the Daily Update reminder goes
 * out, and from what hour.
 */

import { WEEKDAYS, normalizeWorkingDays, type WorkScheduleSettings } from "@shared/workSchedule";

export function reminderHourLabel(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

export function workingDaysLabel(days: readonly number[]): string {
  const chosen = normalizeWorkingDays(days);
  const names = chosen.map((day) => WEEKDAYS[day - 1].name);
  if (names.length === 0) return "no day";
  if (names.length === WEEKDAYS.length) return "every day";
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  const last = names[names.length - 1];
  const consecutive = chosen[chosen.length - 1] - chosen[0] === chosen.length - 1;
  return consecutive ? `${names[0]} to ${last}` : `${names.slice(0, -1).join(", ")}, and ${last}`;
}

/** "From", never "at": the server checks every 30 minutes, so no minute is promised. */
export function reminderScheduleSentence({
  workingDays,
  reminderHour,
  timeZone,
}: WorkScheduleSettings & { timeZone?: string }): string {
  if (workingDays.length === 0) return "No Daily Update reminder is sent.";
  const zone = timeZone ? `, in the ${timeZone} time zone` : "";
  return `Daily Update reminders go out from ${reminderHourLabel(reminderHour)}, ${workingDaysLabel(workingDays)}${zone}.`;
}
