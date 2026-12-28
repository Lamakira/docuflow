/**
 * Work Schedule (#439): the working days and the hour the Daily Update reminder
 * goes out from, both read in the Workspace time zone.
 *
 * A day is an ISO weekday number: 1 is Monday, 7 is Sunday. A day key is the
 * "YYYY-MM-DD" date already resolved in the Workspace time zone, so nothing here
 * reads a clock.
 */

const WEEKDAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

export const WEEKDAYS: ReadonlyArray<{ day: number; name: string }> = WEEKDAY_NAMES.map((name, index) => ({
  day: index + 1,
  name,
}));

/** Monday to Friday. */
export const DEFAULT_WORKING_DAYS: readonly number[] = [1, 2, 3, 4, 5];
export const DEFAULT_REMINDER_HOUR = 18;

/** The hours an Administrator may choose: 12:00 to 23:00. */
export const REMINDER_HOURS: readonly number[] = Array.from({ length: 12 }, (_, index) => index + 12);

export type WorkScheduleSettings = {
  /** Sorted, without repeats. Empty: no automatic reminder. */
  workingDays: number[];
  reminderHour: number;
};

export type WorkSchedule = WorkScheduleSettings & { timeZone: string };

export function isWeekday(value: unknown): value is number {
  return WEEKDAYS.some(({ day }) => day === value);
}

export function isReminderHour(value: unknown): value is number {
  return REMINDER_HOURS.some((hour) => hour === value);
}

/** The same days in week order, each once. */
export function normalizeWorkingDays(days: readonly number[]): number[] {
  return WEEKDAYS.map(({ day }) => day).filter((day) => days.includes(day));
}

/** Both lists in week order, as saved. */
export function sameWorkingDays(a: readonly number[], b: readonly number[]): boolean {
  return a.join() === b.join();
}

function weekdayOf(dayKey: string): number {
  // The key is a calendar date, so UTC is only a neutral place to read it.
  return new Date(`${dayKey}T00:00:00.000Z`).getUTCDay() || 7;
}

export function isWorkingDay(workingDays: readonly number[], dayKey: string): boolean {
  return workingDays.includes(weekdayOf(dayKey));
}

export function weekdayName(dayKey: string): string {
  return WEEKDAY_NAMES[weekdayOf(dayKey) - 1];
}
