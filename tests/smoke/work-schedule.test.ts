import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { auditEvents, notifications, orgSettings } from "../../shared/schema";
import { makeApp } from "../helpers/app";
import { ownerDb, resetDb } from "../helpers/db";
import { newAgent, registerAdmin, registerUser, setWorkspaceRole } from "../helpers/auth";
import { createCrmProject } from "../helpers/fixtures";
import { inSeededWorkspace, removeAllMemberships } from "../helpers/workspace";
import { sentEmails, resetEmails } from "../fakes/resend";

/**
 * Work Schedule (#439): the working days and the reminder time of the Daily
 * Update reminder. Seams: `/api/admin/org-settings`, `/api/work-schedule`, the
 * Remind and roll call routes, and the two paths that send on their own, the
 * HTTP interval and the Worker scheduler.
 *
 * The Workspace is in America/Toronto unless a case says otherwise (EDT, UTC-4).
 */

/** 18:00 in Toronto on Friday 21 August 2026. */
const FRIDAY_18 = new Date("2026-08-21T22:00:00.000Z");
const SATURDAY_18 = new Date("2026-08-22T22:00:00.000Z");
const SUNDAY_18 = new Date("2026-08-23T22:00:00.000Z");
const MONDAY_18 = new Date("2026-08-24T22:00:00.000Z");

type Actor = Awaited<ReturnType<typeof registerUser>>;

async function setup() {
  const app = await makeApp();
  const admin = await registerAdmin(app);
  const member = await registerUser(app, { firstName: "Ada" });
  return { app, admin, member };
}

function setSchedule(actor: Actor, body: Record<string, unknown>) {
  return actor.agent.patch("/api/admin/org-settings").send({ workSchedule: body });
}

async function reminders(actor: Actor): Promise<number> {
  const inbox = await actor.agent.get("/api/notifications");
  expect(inbox.status).toBe(200);
  return inbox.body.filter((row: { type: string }) => row.type === "daily_update_reminder").length;
}

/** One check of the HTTP interval. */
async function httpCheck(at: Date, done?: Set<string>): Promise<number> {
  const { nudgeMembersMissingDailyUpdate } = await import("../../server/dailyUpdateNudge");
  return nudgeMembersMissingDailyUpdate(at, done);
}

/** The Jobs port both halves of the Worker share. */
async function nudgeJobs() {
  const { db } = await import("../../server/db");
  const { createJobsPort } = await import("../../server/jobs");
  const { DAILY_UPDATE_NUDGE_JOB, DAILY_UPDATE_NUDGE_JOB_TYPE } = await import("../../server/dailyUpdateNudge");
  return createJobsPort({ db, types: { [DAILY_UPDATE_NUDGE_JOB]: DAILY_UPDATE_NUDGE_JOB_TYPE } });
}

/** One tick of the Worker scheduler. */
async function workerTick(at: Date): Promise<number> {
  const { createDailyUpdateNudgeScheduler } = await import("../../server/scheduler");
  const jobs = await nudgeJobs();
  return createDailyUpdateNudgeScheduler({ role: "worker", jobs, holderId: "worker-1", now: () => at }).tick();
}

/** The Worker takes the oldest queued reminder at that instant. */
async function runQueuedReminder(at: Date): Promise<void> {
  const { createJobRunner } = await import("../../server/worker");
  const { DAILY_UPDATE_NUDGE_JOB, handleDailyUpdateNudgeJob } = await import("../../server/dailyUpdateNudge");
  const runner = createJobRunner({
    role: "worker",
    jobs: await nudgeJobs(),
    handlers: { [DAILY_UPDATE_NUDGE_JOB]: (job) => handleDailyUpdateNudgeJob(job, at) },
    claimerId: "worker-1",
  });
  expect(await runner.runOne()).toMatchObject({ type: DAILY_UPDATE_NUDGE_JOB });
}

describe("Work Schedule (#439)", () => {
  beforeEach(async () => {
    await resetDb();
    resetEmails();
  });

  it("reminds nobody on a Saturday or a Sunday by default, in the app or by email", async () => {
    const { member } = await setup();

    // Before any reminder: one already sent would hold the next one back.
    for (const at of [SATURDAY_18, SUNDAY_18]) {
      expect(await httpCheck(at)).toBe(0);
      expect(await workerTick(at)).toBe(0);
    }
    expect(await reminders(member)).toBe(0);
    expect(sentEmails()).toEqual([]);

    expect(await httpCheck(FRIDAY_18)).toBe(1);
    expect(await reminders(member)).toBe(1);
    expect(sentEmails()).toHaveLength(1);
    expect(await workerTick(MONDAY_18)).toBe(1);
  });

  it("reads Monday to Friday from 18:00 until someone chooses, for a new Workspace too", async () => {
    const { app, admin, member } = await setup();
    const defaults = { timeZone: "America/Toronto", workingDays: [1, 2, 3, 4, 5], reminderHour: 18 };

    expect((await admin.agent.get("/api/admin/org-settings")).body.workSchedule).toEqual(defaults);
    // A Member may read it, and may not change it.
    const read = await member.agent.get("/api/work-schedule");
    expect(read.status).toBe(200);
    expect(read.body).toEqual(defaults);
    expect((await newAgent(app).get("/api/work-schedule")).status).toBe(401);

    const founder = await registerUser(app);
    await removeAllMemberships(founder.id);
    const created = await founder.agent.post("/api/workspaces").send({ name: "Keystone", timeZone: "Asia/Tokyo" });
    expect(created.status).toBe(201);
    await founder.agent.put("/api/memberships/active").send({ workspaceId: created.body.workspaceId });
    expect((await founder.agent.get("/api/work-schedule")).body).toEqual({ ...defaults, timeZone: "Asia/Tokyo" });
  });

  it("lets an Owner and an Administrator change it, each value alone, and refuses a Member", async () => {
    const { app, admin, member } = await setup();
    const owner = await registerUser(app);
    await setWorkspaceRole(owner.id, "owner");

    expect((await setSchedule(admin, { reminderHour: 17 })).status).toBe(200);
    expect((await setSchedule(owner, { workingDays: [6, 1, 2, 2] })).status).toBe(200);
    expect((await member.agent.get("/api/work-schedule")).body).toMatchObject({ workingDays: [1, 2, 6], reminderHour: 17 });

    expect((await setSchedule(member, { reminderHour: 20 })).status).toBe(403);
    expect((await member.agent.get("/api/work-schedule")).body.reminderHour).toBe(17);
  });

  it("refuses an hour outside 12 to 23 and a day that is not one, and saves nothing", async () => {
    const { admin } = await setup();
    const before = (await admin.agent.get("/api/work-schedule")).body;

    for (const reminderHour of [11, 24, 18.5, "18", null]) {
      const res = await setSchedule(admin, { workingDays: [1], reminderHour });
      expect(res.status, String(reminderHour)).toBe(400);
      expect(res.body.message).toBe("The reminder time must be on the hour, from 12:00 to 23:00");
    }
    for (const workingDays of [[0], [8], ["monday"], "1", null]) {
      const res = await setSchedule(admin, { workingDays });
      expect(res.status, JSON.stringify(workingDays)).toBe(400);
      expect(res.body.message).toBe("Working days must be a list of days from 1 (Monday) to 7 (Sunday)");
    }
    expect((await setSchedule(admin, {})).body).toEqual({ message: "Nothing to update" });
    expect((await admin.agent.get("/api/work-schedule")).body).toEqual(before);
  });

  it("records each change as an Audit Event with its author, and nothing for an unchanged save", async () => {
    const { admin } = await setup();

    expect((await setSchedule(admin, { workingDays: [1, 2, 3, 4], reminderHour: 17 })).status).toBe(200);
    expect((await setSchedule(admin, { workingDays: [4, 3, 2, 1], reminderHour: 17 })).status).toBe(200);
    expect((await setSchedule(admin, { workingDays: [] })).status).toBe(200);

    const events = await ownerDb
      .select({ actorKind: auditEvents.actorKind, actorId: auditEvents.actorId, payload: auditEvents.payload })
      .from(auditEvents)
      .where(eq(auditEvents.action, "work_schedule.changed"))
      .orderBy(auditEvents.createdAt);
    expect(events).toEqual([
      {
        actorKind: "user",
        actorId: admin.id,
        payload: {
          from: { workingDays: [1, 2, 3, 4, 5], reminderHour: 18 },
          to: { workingDays: [1, 2, 3, 4], reminderHour: 17 },
        },
      },
      {
        actorKind: "user",
        actorId: admin.id,
        payload: {
          from: { workingDays: [1, 2, 3, 4], reminderHour: 17 },
          to: { workingDays: [], reminderHour: 17 },
        },
      },
    ]);
  });

  it("follows the chosen hour and days: nothing on an unchecked Friday, 17:00 on the others", async () => {
    const { admin } = await setup();
    await setSchedule(admin, { workingDays: [1, 2, 3, 4], reminderHour: 17 });

    expect(await httpCheck(FRIDAY_18)).toBe(0);
    expect(await workerTick(FRIDAY_18)).toBe(0);

    const mondayAt = (utc: string) => new Date(`2026-08-24T${utc}:00.000Z`);
    expect(await httpCheck(mondayAt("20:59"))).toBe(0);
    expect(await workerTick(mondayAt("20:59"))).toBe(0);
    expect(await workerTick(mondayAt("21:00"))).toBe(1);
    expect(await httpCheck(mondayAt("21:00"))).toBe(1);
  });

  it("sends nothing on any day when every day is unchecked", async () => {
    const { admin, member } = await setup();
    await setSchedule(admin, { workingDays: [] });

    for (let day = 0; day < 7; day += 1) {
      const at = new Date(MONDAY_18.getTime() + day * 86_400_000);
      expect(await httpCheck(at)).toBe(0);
      expect(await workerTick(at)).toBe(0);
    }
    expect(await reminders(member)).toBe(0);
  });

  it("reads the day in the Workspace time zone, not in UTC", async () => {
    const { admin, member } = await setup();
    await admin.agent.patch("/api/admin/org-settings").send({ timeZone: "Pacific/Honolulu" });

    // 18:30 on Sunday in Honolulu is already Monday in UTC.
    expect(await httpCheck(new Date("2026-08-24T04:30:00.000Z"))).toBe(0);
    // 18:30 on Friday in Honolulu is already Saturday in UTC.
    expect(await httpCheck(new Date("2026-08-22T04:30:00.000Z"))).toBe(1);
    expect(await reminders(member)).toBe(1);
  });

  it("counts a Daily Update submitted that day in a zone 12 hours ahead of UTC", async () => {
    const { admin, member } = await setup();
    await admin.agent.patch("/api/admin/org-settings").send({ timeZone: "Pacific/Auckland" });
    const { crmProject } = await createCrmProject(admin.agent, { memberIds: [member.id] });
    // 14:00 on Friday 21 August in Auckland (NZST, UTC+12).
    const submitted = await member.agent
      .post("/api/daily-updates")
      .send({ crmProjectId: crmProject.id, status: "on_track", updateDate: "2026-08-21T02:00:00.000Z" });
    expect(submitted.status).toBe(201);

    // 18:00 the same day.
    expect(await httpCheck(new Date("2026-08-21T06:00:00.000Z"))).toBe(0);
    expect(await reminders(member)).toBe(0);
  });

  it("reminds on the day the clocks go forward after a 23:00 reminder the evening before", async () => {
    const { admin, member } = await setup();
    await setSchedule(admin, { workingDays: [6, 7], reminderHour: 23 });

    // 23:30 on Saturday 13 March 2027 in Toronto (EST), the reminder dated then.
    const saturday = new Date("2027-03-14T04:30:00.000Z");
    expect(await httpCheck(saturday)).toBe(1);
    await ownerDb.update(notifications).set({ createdAt: saturday }).where(eq(notifications.userId, member.id));

    // 23:00 on Sunday 14 March (EDT): that day is 23 hours long.
    expect(await httpCheck(new Date("2027-03-15T03:00:00.000Z"))).toBe(1);
    expect(await reminders(member)).toBe(2);
  });

  it("keeps both of two first saves made at once, each recorded from what it found", async () => {
    await setup();
    const { db } = await import("../../server/db");
    const { getWorkSchedule, saveWorkSchedule } = await import("../../server/modules/time");
    await ownerDb.delete(orgSettings);

    await inSeededWorkspace(async () => {
      let second: ReturnType<typeof saveWorkSchedule> | undefined;
      await db.transaction(async (first) => {
        await saveWorkSchedule({ reminderHour: 17 }, first);
        // Starts while the first is not committed, and has to wait for it.
        second = db.transaction((tx) => saveWorkSchedule({ workingDays: [1, 2, 3, 4] }, tx));
        await new Promise((resolve) => setTimeout(resolve, 200));
      });
      expect(await second).toEqual({
        from: { workingDays: [1, 2, 3, 4, 5], reminderHour: 17 },
        to: { workingDays: [1, 2, 3, 4], reminderHour: 17 },
      });
      expect(await getWorkSchedule()).toMatchObject({ workingDays: [1, 2, 3, 4], reminderHour: 17 });
    });
  });

  it("applies a change from the next check the same day, and reminds nobody twice", async () => {
    const { admin, member } = await setup();
    // The HTTP process keeps this set from one check to the next.
    const done = new Set<string>();

    await setSchedule(admin, { workingDays: [1, 2, 3, 4] });
    expect(await httpCheck(FRIDAY_18, done)).toBe(0);
    await setSchedule(admin, { workingDays: [1, 2, 3, 4, 5] });
    expect(await httpCheck(FRIDAY_18, done)).toBe(1);

    // Unchecking the day afterwards undoes nothing; a later hour sends nothing again.
    await setSchedule(admin, { workingDays: [1, 2, 3, 4] });
    await setSchedule(admin, { workingDays: [1, 2, 3, 4, 5], reminderHour: 19 });
    const later = new Date(FRIDAY_18.getTime() + 60 * 60_000);
    expect(await httpCheck(later, done)).toBe(0);
    expect(await httpCheck(later)).toBe(0);
    expect(await reminders(member)).toBe(1);
  });

  it("drops a reminder still queued when its day is unchecked", async () => {
    const { admin, member } = await setup();
    expect(await workerTick(FRIDAY_18)).toBe(1);
    await setSchedule(admin, { workingDays: [1, 2, 3, 4] });

    await runQueuedReminder(FRIDAY_18);
    expect(await reminders(member)).toBe(0);
    expect(sentEmails()).toEqual([]);
  });

  it("drops a reminder still queued once its day is over, even on another working day", async () => {
    const { admin, member } = await setup();
    await setSchedule(admin, { workingDays: [5, 6] });
    expect(await workerTick(FRIDAY_18)).toBe(1);

    // 00:30 on Saturday in Toronto.
    await runQueuedReminder(new Date("2026-08-22T04:30:00.000Z"));
    expect(await reminders(member)).toBe(0);
    expect(sentEmails()).toEqual([]);
  });

  it("still sends a queued reminder when only the hour moves later: its key would block a second one", async () => {
    const { admin, member } = await setup();
    expect(await workerTick(FRIDAY_18)).toBe(1);
    await setSchedule(admin, { reminderHour: 20 });

    await runQueuedReminder(FRIDAY_18);
    expect(await reminders(member)).toBe(1);
  });

  it("names a non-working day on the roll call, keeps who submitted, and refuses to remind", async () => {
    const { app, admin, member } = await setup();
    const late = await registerUser(app, { firstName: "Late" });
    const { crmProject } = await createCrmProject(admin.agent, { memberIds: [member.id] });
    // With no working day, today is a non-working day whatever day the suite runs on.
    await setSchedule(admin, { workingDays: [] });

    const submitted = await member.agent
      .post("/api/daily-updates")
      .send({ crmProjectId: crmProject.id, status: "on_track" });
    expect(submitted.status).toBe(201);

    const rollCall = await admin.agent.get("/api/admin/daily-updates/today-status");
    expect(rollCall.status).toBe(200);
    expect(rollCall.body.workingDay).toBe(false);
    expect(rollCall.body.submitted.map((row: { id: string }) => row.id)).toEqual([member.id]);
    expect(rollCall.body.missing).toEqual([]);

    const refused = await admin.agent.post("/api/admin/daily-updates/remind");
    expect(refused.status).toBe(409);
    expect(refused.body.message).toMatch(/^\w+day is not a working day, so no reminder was sent\.$/);
    expect(await reminders(late)).toBe(0);
    expect(sentEmails()).toEqual([]);

    // The same day as a working day: the hour does not hold a manual reminder back.
    await setSchedule(admin, { workingDays: [1, 2, 3, 4, 5, 6, 7], reminderHour: 23 });
    const working = await admin.agent.get("/api/admin/daily-updates/today-status");
    expect(working.body.workingDay).toBe(true);
    expect(working.body.missing.map((row: { id: string }) => row.id)).toEqual([late.id]);
    expect((await admin.agent.post("/api/admin/daily-updates/remind")).body.sent).toBe(1);
    expect(await reminders(late)).toBe(1);
  });

  it("names the day in the Workspace time zone when it refuses", async () => {
    const { remindMissingDailyUpdates } = await import("../../server/dailyUpdateNudge");
    await setup();
    await expect(inSeededWorkspace(() => remindMissingDailyUpdates(SATURDAY_18))).rejects.toThrow(
      "Saturday is not a working day, so no reminder was sent.",
    );
  });

  it("files a Daily Update submitted on a Saturday on that day", async () => {
    const { admin, member } = await setup();
    const { crmProject } = await createCrmProject(admin.agent, { memberIds: [member.id] });
    const created = await member.agent
      .post("/api/daily-updates")
      .send({ crmProjectId: crmProject.id, status: "on_track", updateDate: "2026-08-22T14:00:00.000Z" });
    expect(created.status).toBe(201);

    const { todayDailyUpdateStatus } = await import("../../server/dailyUpdateNudge");
    const saturday = await inSeededWorkspace(() => todayDailyUpdateStatus(SATURDAY_18));
    expect(saturday).toMatchObject({ date: "2026-08-22", workingDay: false });
    expect(saturday.submitted.map((row) => row.id)).toEqual([member.id]);
  });
});
