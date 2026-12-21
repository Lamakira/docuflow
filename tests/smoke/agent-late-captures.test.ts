import { beforeEach, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { timeEntries, timerCommands } from "../../shared/schema";
import { makeApp } from "../helpers/app";
import { ownerDb, resetDb } from "../helpers/db";
import { registerUser } from "../helpers/auth";
import { createCrmProject, createTask } from "../helpers/fixtures";
import { loginDevice, PNG_1X1, type AgentDevice } from "../helpers/agent";

/**
 * #426 (server half): a desktop agent that lost the network queues its
 * captures. Presign judges each one by when it was taken, not by the status the
 * entry has when the network returns — and never touches the Time Entry.
 */

const MIN = 60_000;
const ago = (minutes: number) => new Date(Date.now() - minutes * MIN);

async function tracking() {
  const app = await makeApp();
  const user = await registerUser(app);
  const device = await loginDevice(app, user);
  const { crmProject } = await createCrmProject(user.agent);
  const task = await createTask(user.agent, crmProject.id);
  const started = await device.request
    .post("/api/agent/timer/start")
    .send({ crmProjectId: crmProject.id, taskId: task.id });
  expect(started.status).toBe(200);
  return { app, user, device, entryId: started.body.id as string };
}

/** Move the entry's start, and the command behind it, `minutes` into the past. */
async function startedAgo(entryId: string, minutes: number): Promise<Date> {
  const at = ago(minutes);
  await ownerDb.update(timeEntries).set({ startTime: at, lastActivityAt: at }).where(eq(timeEntries.id, entryId));
  await ownerDb
    .update(timerCommands)
    .set({ claimedEffectiveAt: at, receivedAt: at })
    .where(eq(timerCommands.timeEntryId, entryId));
  return at;
}

async function entry(id: string) {
  const [row] = await ownerDb.select().from(timeEntries).where(eq(timeEntries.id, id));
  return row;
}

function act(device: AgentDevice, entryId: string, action: "pause" | "resume" | "stop", effectiveAt?: Date) {
  return device.request
    .post(`/api/agent/timer/${entryId}/${action}`)
    .send(effectiveAt ? { effectiveAt: effectiveAt.toISOString() } : {});
}

function presign(device: AgentDevice, timeEntryId: string, capturedAt: Date) {
  return device.request.post("/api/agent/screenshots/presign").send({
    deviceId: device.deviceId,
    timeEntryId,
    capturedAt: capturedAt.toISOString(),
    clientType: "desktop",
    clientVersion: "0.1.0",
  });
}

/** All three legs, the way the desktop agent runs them. */
async function capture(device: AgentDevice, timeEntryId: string, capturedAt: Date) {
  const slot = await presign(device, timeEntryId, capturedAt);
  expect(slot.status).toBe(200);
  const put = await device.request.put(slot.body.uploadURL).set("Content-Type", "image/png").send(PNG_1X1);
  expect(put.status).toBe(200);
  const confirmed = await device.request
    .post("/api/agent/screenshots/confirm")
    .send({ screenshotId: slot.body.screenshotId, deviceId: device.deviceId });
  expect(confirmed.status).toBe(200);
  return slot.body.screenshotId as string;
}

function heartbeat(device: AgentDevice, timeEntryId: string | null) {
  return device.request.post("/api/agent/heartbeat").send({
    deviceId: device.deviceId,
    timeEntryId,
    timestamp: new Date().toISOString(),
    clientType: "electron",
    clientVersion: "0.1.0",
  });
}

function expectOutside(res: { status: number; body: any }, entryStatus: string) {
  expect(res.status).toBe(409);
  expect(res.body).toEqual({
    message: "Screenshot rejected: taken while its time entry was not running",
    entryStatus,
    reason: "captured_outside_running_time",
  });
}

describe("late captures (#426)", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("takes a capture made while running after the Timer was stopped", async () => {
    const { user, device, entryId } = await tracking();
    await startedAgo(entryId, 60);
    expect((await act(device, entryId, "stop")).status).toBe(200);

    const takenAt = ago(10);
    const screenshotId = await capture(device, entryId, takenAt);

    const list = await user.agent.get("/api/time-tracking/screenshots");
    expect(list.body.total).toBe(1);
    expect(list.body.data[0]).toMatchObject({ id: screenshotId, timeEntryId: entryId, userId: user.id });
  });

  it("takes a capture made before a back-dated pause, and another after the stop", async () => {
    const { device, entryId } = await tracking();
    await startedAgo(entryId, 60);
    expect((await act(device, entryId, "pause", ago(20))).status).toBe(200);

    expect((await presign(device, entryId, ago(30))).status).toBe(200);
    expect((await act(device, entryId, "stop")).status).toBe(200);
    expect((await presign(device, entryId, ago(25))).status).toBe(200);
  });

  it("refuses a capture taken during a recorded pause", async () => {
    const { device, entryId } = await tracking();
    await startedAgo(entryId, 60);
    await act(device, entryId, "pause", ago(40));
    await act(device, entryId, "resume");
    await act(device, entryId, "stop");

    expectOutside(await presign(device, entryId, ago(35)), "stopped");
  });

  it("refuses a capture taken after the entry ended", async () => {
    const { device, entryId } = await tracking();
    await startedAgo(entryId, 60);
    await act(device, entryId, "stop", ago(10));

    expectOutside(await presign(device, entryId, ago(5)), "stopped");
  });

  it("refuses a capture taken before the entry started", async () => {
    const { device, entryId } = await tracking();
    await startedAgo(entryId, 60);
    await act(device, entryId, "stop");

    expectOutside(await presign(device, entryId, ago(70)), "stopped");
  });

  it("refuses a capture taken during the pause while the entry is still paused", async () => {
    const { device, entryId } = await tracking();
    await startedAgo(entryId, 60);
    await act(device, entryId, "pause", ago(20));

    expectOutside(await presign(device, entryId, ago(10)), "paused");
  });

  it("takes a capture before a back-dated pause, after heartbeats", async () => {
    const { device, entryId } = await tracking();
    await startedAgo(entryId, 60);
    expect((await heartbeat(device, entryId)).status).toBe(200);
    await act(device, entryId, "pause", ago(20));
    expect((await presign(device, entryId, ago(30))).status).toBe(200);
  });

  it("keeps taking anything on a running entry, even before its start", async () => {
    const { device, entryId } = await tracking();
    await startedAgo(entryId, 60);

    expect((await presign(device, entryId, ago(70))).status).toBe(200);
  });

  it("leaves the Time Entry untouched across presign, upload and confirm", async () => {
    const { device, entryId } = await tracking();
    await startedAgo(entryId, 60);
    await act(device, entryId, "pause", ago(20));
    await act(device, entryId, "stop");
    const before = await entry(entryId);

    await capture(device, entryId, ago(30));

    expect(await entry(entryId)).toEqual(before);
  });

  it("answers 404 for another Member's entry, running or stopped", async () => {
    const { app, device, entryId } = await tracking();
    const stranger = await registerUser(app);
    const strangersDevice = await loginDevice(app, stranger);

    const running = await presign(strangersDevice, entryId, new Date());
    expect(running.status).toBe(404);
    expect(running.body).toEqual({ message: "Time entry not found" });

    await startedAgo(entryId, 60);
    await act(device, entryId, "stop");
    const stopped = await presign(strangersDevice, entryId, ago(10));
    expect(stopped.status).toBe(404);
    expect(stopped.body).toEqual({ message: "Time entry not found" });
  });

  it("judges an entry with no Timer Commands by its start and end", async () => {
    const { device, entryId } = await tracking();
    await startedAgo(entryId, 60);
    await act(device, entryId, "stop", ago(10));
    await ownerDb.delete(timerCommands).where(eq(timerCommands.timeEntryId, entryId));

    expect((await presign(device, entryId, ago(30))).status).toBe(200);
    expectOutside(await presign(device, entryId, ago(5)), "stopped");
    expectOutside(await presign(device, entryId, ago(70)), "stopped");
  });

  // A resume, like a start, takes effect when the server receives it: a Timer
  // resumed offline has captures inside the pause the server recorded.
  it("takes a capture from a recorded pause while the entry runs again", async () => {
    const { device, entryId } = await tracking();
    await startedAgo(entryId, 60);
    await act(device, entryId, "pause", ago(40));
    await act(device, entryId, "resume");

    expect((await presign(device, entryId, ago(35))).status).toBe(200);
    expect((await presign(device, entryId, ago(50))).status).toBe(200);
    expect((await presign(device, entryId, ago(70))).status).toBe(200);
  });

  it("accepts a future capture on a running entry, and refuses it on a paused one", async () => {
    const { device, entryId } = await tracking();
    await startedAgo(entryId, 60);

    expect((await presign(device, entryId, ago(-10))).status).toBe(200);

    await act(device, entryId, "pause", ago(20));
    const res = await presign(device, entryId, ago(-10));
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      message: "Screenshot rejected: taken in the future",
      entryStatus: "paused",
      reason: "captured_in_future",
    });
    expect((await presign(device, entryId, ago(-2))).status).toBe(409);
  });

  it("starts an entry at its start time when its first command is a resume", async () => {
    const { device, entryId } = await tracking();
    await startedAgo(entryId, 60);
    await act(device, entryId, "pause", ago(40));
    await act(device, entryId, "resume", ago(30));
    await act(device, entryId, "stop");
    await ownerDb
      .delete(timerCommands)
      .where(and(eq(timerCommands.timeEntryId, entryId), inArray(timerCommands.kind, ["start", "pause"])));

    // Only resume and stop remain: the time before the resume still ran.
    expect((await presign(device, entryId, ago(50))).status).toBe(200);
  });

  it("refuses a capturedAt that is not an ISO date", async () => {
    const { device, entryId } = await tracking();
    for (const capturedAt of ["1", "yesterday"]) {
      const res = await device.request.post("/api/agent/screenshots/presign").send({
        deviceId: device.deviceId,
        timeEntryId: entryId,
        capturedAt,
        clientType: "desktop",
        clientVersion: "0.1.0",
      });
      expect(res.status, capturedAt).toBe(400);
    }
  });

  it("treats an entry whose first command is not a start as started at its start time", async () => {
    const { device, entryId } = await tracking();
    await startedAgo(entryId, 60);
    await act(device, entryId, "stop");
    await ownerDb
      .delete(timerCommands)
      .where(and(eq(timerCommands.timeEntryId, entryId), eq(timerCommands.kind, "start")));

    expect((await presign(device, entryId, ago(30))).status).toBe(200);
  });

  it("known limit: loses a capture when a stop was claimed before the start (agent starts are not back-dated)", async () => {
    const { device, entryId } = await tracking();
    await act(device, entryId, "stop", ago(30));

    expectOutside(await presign(device, entryId, ago(20)), "stopped");
  });
});
