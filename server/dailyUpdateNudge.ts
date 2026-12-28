/**
 * Daily Update nudge (#84). On a working day, from the reminder hour of the Work
 * Schedule (#439), read in the Workspace time zone (#341), a member who has not
 * submitted today's Daily Update is nudged in-app and by email. The Workday is
 * the calendar day in that zone, so two Workspaces can be on different Workdays
 * at the same instant. The occurrence key is the Workday, so a retry the same
 * day does not double-nudge. The HTTP interval and the Worker Job both call
 * this, always inside a Workspace context.
 */

import { isWorkingDay, weekdayName } from "@shared/workSchedule";
import { config } from "./config";
import { sendDailyUpdateReminderEmail } from "./email";
import type { Job, JobTypeDeclaration, JobsPort } from "./jobs";
import { workspaceOfCause } from "./jobs";
import { emailEnabledForUser } from "./modules/notifications/deliveryPreference";
import { getWorkSchedule, getWorkspaceTimeZone } from "./modules/time";
import { storage } from "./storage";
import { activeMemberUserIds, forEachWorkspace, requireWorkspaceContext } from "./workspaceContext";

export const DAILY_UPDATE_NUDGE_JOB = "daily-update-nudge.deliver";

export const DAILY_UPDATE_NUDGE_JOB_TYPE: JobTypeDeclaration = {
  attempts: 5,
  backoffMs: 60_000,
  timeoutMs: 30_000,
  concurrencyClass: "external-delivery",
};

export function dailyUpdateNudgeOccurrenceKey(userId: string, workday: string): string {
  return `daily-update-nudge:${userId}:${workday}`;
}

/** Calendar day key ("YYYY-MM-DD") and hour (0–23) in an IANA timezone. */
export function tzDayKeyAndHour(d: Date, timeZone: string): { dayKey: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  let hour = parseInt(get("hour"), 10);
  if (hour === 24) hour = 0;
  return { dayKey: `${get("year")}-${get("month")}-${get("day")}`, hour };
}

export function workdayAt(at: Date, timeZone: string): { workday: string; hour: number } {
  const { dayKey, hour } = tzDayKeyAndHour(at, timeZone);
  return { workday: dayKey, hour };
}

export function startOfWorkday(workday: string, timeZone: string): Date {
  const [year, month, day] = workday.split("-").map(Number);
  const noonUtc = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  const { hour } = tzDayKeyAndHour(noonUtc, timeZone);
  return new Date(noonUtc.getTime() - hour * 60 * 60 * 1000);
}

function isOnWorkday(when: Date, workday: string, timeZone: string): boolean {
  return workdayAt(when, timeZone).workday === workday;
}

export type DailyUpdateRollCallMember = {
  id: string;
  firstName: string | null;
  lastName: string | null;
  email: string;
  profileImageUrl: string | null;
};

export type MissingDailyUpdateMember = DailyUpdateRollCallMember & { remindedToday: boolean };

/** Asking to remind on a day the Work Schedule leaves out (#439). */
export class NotAWorkingDayError extends Error {
  constructor(workday: string) {
    super(`${weekdayName(workday)} is not a working day, so no reminder was sent.`);
    this.name = "NotAWorkingDayError";
  }
}

/** On a non-working day nobody is missing (#439); who submitted is still listed. */
export async function todayDailyUpdateStatus(at: Date): Promise<{
  date: string;
  workingDay: boolean;
  submitted: DailyUpdateRollCallMember[];
  missing: MissingDailyUpdateMember[];
}> {
  const { timeZone, workingDays } = await getWorkSchedule();
  const { workday } = workdayAt(at, timeZone);
  const workingDay = isWorkingDay(workingDays, workday);
  const inWorkspace = await activeMemberUserIds();
  const since = new Date(at.getTime() - 36 * 60 * 60 * 1000);
  const recent = await storage.getProjectDailyUpdatesForAdmin({ startDate: since });
  const submittedIds = new Set(
    recent
      .filter((u) => tzDayKeyAndHour(new Date(u.updateDate), timeZone).dayKey === workday)
      .map((u) => u.userId),
  );
  const members = (await storage.getAllUsers()).filter(
    (u) => u.role === "user" && !u.isArchived && inWorkspace.has(u.id),
  );
  const toDto = (u: (typeof members)[number]): DailyUpdateRollCallMember => ({
    id: u.id,
    firstName: u.firstName,
    lastName: u.lastName,
    email: u.email,
    profileImageUrl: u.profileImageUrl,
  });
  const remindSince = startOfWorkday(workday, timeZone);
  const missing: MissingDailyUpdateMember[] = [];
  for (const u of workingDay ? members.filter((m) => !submittedIds.has(m.id)) : []) {
    missing.push({
      ...toDto(u),
      remindedToday: await storage.hasRecentNotification(u.id, "daily_update_reminder", remindSince),
    });
  }
  return {
    date: workday,
    workingDay,
    submitted: members.filter((u) => submittedIds.has(u.id)).map(toDto),
    missing,
  };
}

export async function remindMissingDailyUpdates(at: Date): Promise<{
  date: string;
  sent: number;
  missing: number;
}> {
  const rollCall = await todayDailyUpdateStatus(at);
  if (!rollCall.workingDay) throw new NotAWorkingDayError(rollCall.date);
  let sent = 0;
  for (const member of rollCall.missing) {
    if (await nudgeMemberForWorkday(member.id, rollCall.date)) sent += 1;
  }
  return { date: rollCall.date, sent, missing: rollCall.missing.length };
}

/**
 * The Workday whose automatic reminder is due at this instant, or null: the day
 * is not a working day, or its reminder hour has not come. Both paths that send
 * on their own ask here, at every check, so a change applies from the next one.
 */
async function workdayDueForReminder(at: Date): Promise<string | null> {
  const { timeZone, workingDays, reminderHour } = await getWorkSchedule();
  const { workday, hour } = workdayAt(at, timeZone);
  return isWorkingDay(workingDays, workday) && hour >= reminderHour ? workday : null;
}

async function membersMissingDailyUpdate(workday: string): Promise<{ id: string }[]> {
  const timeZone = await getWorkspaceTimeZone();

  const recent = await storage.getProjectDailyUpdatesForAdmin({
    startDate: startOfWorkday(workday, timeZone),
  });
  const submittedToday = new Set(
    recent.filter((u) => isOnWorkday(new Date(u.updateDate), workday, timeZone)).map((u) => u.userId),
  );

  const members = await activeMemberUserIds();
  return (await storage.getAllUsers()).filter(
    (u) =>
      u.role === "user" &&
      !u.isArchived &&
      members.has(u.id) &&
      !submittedToday.has(u.id),
  );
}

export async function nudgeMemberForWorkday(userId: string, workday: string): Promise<boolean> {
  const user = await storage.getUser(userId);
  if (!user || user.role !== "user" || user.isArchived) return false;

  const timeZone = await getWorkspaceTimeZone();
  const since = startOfWorkday(workday, timeZone);
  const submitted = await storage.getProjectDailyUpdatesForAdmin({
    userId,
    startDate: since,
  });
  if (submitted.some((u) => isOnWorkday(new Date(u.updateDate), workday, timeZone))) {
    return false;
  }

  if (await storage.hasRecentNotification(userId, "daily_update_reminder", since)) {
    return false;
  }

  await storage.createNotification({
    userId,
    type: "daily_update_reminder",
    message: "Don't forget to submit your daily update before you finish your day.",
  });
  if (user.email && (await emailEnabledForUser(userId, "reminders"))) {
    await sendDailyUpdateReminderEmail(user.email, user.firstName || user.email, config.appUrl);
  }
  return true;
}

/**
 * Nudge every Workspace whose own reminder is due. `done` holds the
 * `${workspaceId}:${workday}` pairs an earlier tick already handled, so the
 * HTTP interval skips them per Workspace rather than per instant. A Workday
 * whose reminder is not due is not marked: the schedule may still change today.
 */
export async function nudgeMembersMissingDailyUpdate(
  at: Date,
  done: Set<string> = new Set(),
): Promise<number> {
  const counts = await forEachWorkspace(async () => {
    const workday = await workdayDueForReminder(at);
    if (!workday) return 0;
    const key = `${requireWorkspaceContext().workspaceId}:${workday}`;
    if (done.has(key)) return 0;

    const members = await membersMissingDailyUpdate(workday);
    let sent = 0;
    for (const member of members) {
      try {
        if (await nudgeMemberForWorkday(member.id, workday)) sent += 1;
      } catch (innerErr) {
        console.error("[DailyUpdateNudge] Failed for member", member.id, innerErr);
      }
    }
    done.add(key);
    return sent;
  });
  return counts.reduce((sum, n) => sum + n, 0);
}

export async function enqueueDailyUpdateNudgeJobs(jobs: JobsPort, at: Date): Promise<number> {
  const workday = await workdayDueForReminder(at);
  if (!workday) return 0;
  const members = await membersMissingDailyUpdate(workday);
  let created = 0;
  for (const member of members) {
    const enqueued = await jobs.enqueue({
      type: DAILY_UPDATE_NUDGE_JOB,
      payload: { userId: member.id, workday },
      occurrenceKey: dailyUpdateNudgeOccurrenceKey(member.id, workday),
      workspaceId: workspaceOfCause(requireWorkspaceContext().workspaceId),
    });
    if (enqueued.created) created += 1;
  }
  return created;
}

/**
 * A Job can wait: a stopped Worker, a retry. It sends nothing once its Workday
 * is over or no longer a working day (#439). A later reminder hour does not hold
 * it back: the occurrence key would keep a second Job from being queued.
 */
export async function handleDailyUpdateNudgeJob(job: Job, at: Date = new Date()): Promise<void> {
  const payload = job.payload as { userId?: unknown; workday?: unknown };
  const userId = payload.userId;
  const workday = payload.workday;
  if (typeof userId !== "string" || userId.length === 0) {
    throw new Error(`Job "${job.id}" is missing a userId.`);
  }
  if (typeof workday !== "string" || workday.length === 0) {
    throw new Error(`Job "${job.id}" is missing a workday.`);
  }
  const { timeZone, workingDays } = await getWorkSchedule();
  if (!isOnWorkday(at, workday, timeZone) || !isWorkingDay(workingDays, workday)) return;
  await nudgeMemberForWorkday(userId, workday);
}
