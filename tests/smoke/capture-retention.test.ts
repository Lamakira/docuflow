import { describe, it, expect, beforeEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { makeApp } from "../helpers/app";
import { resetDb, ownerDb } from "../helpers/db";
import { registerAdmin, registerUser } from "../helpers/auth";
import { removeAllMemberships } from "../helpers/workspace";
import { captureRow, setCaptureTimes, trackingUser, uploadCapture } from "../helpers/captures";
import { auditEvents, orgSettings, workspaces, SEEDED_WORKSPACE_ID } from "../../shared/schema";

const DAY_MS = 86_400_000;
const monthsAgo = (months: number) => new Date(Date.now() - months * 30.5 * DAY_MS);

async function auditOf(action: string) {
  return ownerDb
    .select({ actorKind: auditEvents.actorKind, actorId: auditEvents.actorId, resourceId: auditEvents.resourceId, payload: auditEvents.payload })
    .from(auditEvents)
    .where(eq(auditEvents.action, action));
}

async function retentionColumns(workspaceId = SEEDED_WORKSPACE_ID) {
  const [row] = await ownerDb
    .select({
      policy: orgSettings.screenshotPolicy,
      shortenedAt: orgSettings.captureRetentionShortenedAt,
      previousMonths: orgSettings.captureRetentionPreviousMonths,
    })
    .from(orgSettings)
    .where(and(eq(orgSettings.workspaceId, workspaceId), eq(orgSettings.id, "default")));
  return row;
}

/** The retention period of capture images, a Tracking Policy setting (#68). */
describe("capture image retention setting", () => {
  beforeEach(async () => {
    await resetDb();
  });

  const choose = (admin: Awaited<ReturnType<typeof registerAdmin>>, retentionMonths: unknown) =>
    admin.agent.patch("/api/admin/org-settings").send({ screenshotPolicy: { retentionMonths } });

  it("leaves an existing Workspace on never until someone chooses", async () => {
    const app = await makeApp();
    const admin = await registerAdmin(app);

    const settings = await admin.agent.get("/api/admin/org-settings");
    expect(settings.status).toBe(200);
    expect(settings.body.screenshotPolicy.retentionMonths).toBeNull();
    expect(settings.body.captureRetention).toEqual({ appliesAt: null, inForceMonths: null });

    const applied = await admin.agent.get("/api/time-tracking/tracking-policy");
    expect(applied.body.screenshotPolicy.retentionMonths).toBeNull();
  });

  it("starts a new Workspace on 12 months, with or without a time zone", async () => {
    const app = await makeApp();
    for (const body of [{ name: "Keystone" }, { name: "Harbour", timeZone: "Europe/Paris" }]) {
      const founder = await registerUser(app);
      await removeAllMemberships(founder.id);
      const created = await founder.agent.post("/api/workspaces").send(body);
      expect(created.status).toBe(201);

      const row = await retentionColumns(created.body.workspaceId);
      expect(row?.policy?.retentionMonths, body.name).toBe(12);
      expect(row?.shortenedAt, body.name).toBeNull();
    }
  });

  it("lets an Administrator choose 3, 6 or 12 months or never, and shows the period to Members", async () => {
    const app = await makeApp();
    const admin = await registerAdmin(app);
    const member = await registerUser(app);

    for (const months of [12, 6, 3, null]) {
      expect((await choose(admin, months)).status, String(months)).toBe(200);
      const applied = await member.agent.get("/api/time-tracking/tracking-policy");
      expect(applied.body.screenshotPolicy.retentionMonths).toBe(months);
    }
  });

  it("refuses any other period, and a Member", async () => {
    const app = await makeApp();
    const admin = await registerAdmin(app);
    const member = await registerUser(app);

    for (const bad of [1, 5, 24, "6", 0]) {
      const res = await choose(admin, bad);
      expect(res.status, String(bad)).toBe(400);
      expect(res.body.message).toBe("Images are kept for 3, 6 or 12 months, or for ever");
    }
    expect((await member.agent.patch("/api/admin/org-settings").send({ screenshotPolicy: { retentionMonths: 3 } })).status).toBe(403);
    expect((await retentionColumns())?.policy?.retentionMonths ?? null).toBeNull();
  });

  it("waits 7 days after a shortening, and takes it back when the period is lengthened again", async () => {
    const app = await makeApp();
    const admin = await registerAdmin(app);

    expect((await choose(admin, 3)).status).toBe(200);
    const waiting = await admin.agent.get("/api/admin/org-settings");
    expect(waiting.body.screenshotPolicy.retentionMonths).toBe(3);
    expect(waiting.body.captureRetention.inForceMonths).toBeNull();
    const appliesIn = Date.parse(waiting.body.captureRetention.appliesAt) - Date.now();
    expect(appliesIn).toBeGreaterThan(7 * DAY_MS - 60_000);
    expect(appliesIn).toBeLessThanOrEqual(7 * DAY_MS);

    expect((await choose(admin, null)).status).toBe(200);
    const back = await admin.agent.get("/api/admin/org-settings");
    expect(back.body.captureRetention).toEqual({ appliesAt: null, inForceMonths: null });
    expect(await retentionColumns()).toMatchObject({ shortenedAt: null, previousMonths: null });
  });

  it("records each change of period as an Audit Event with its author, and nothing for an unchanged save", async () => {
    const app = await makeApp();
    const admin = await registerAdmin(app);

    expect((await choose(admin, 6)).status).toBe(200);
    expect((await choose(admin, 6)).status).toBe(200);
    expect((await admin.agent.patch("/api/admin/org-settings").send({ screenshotPolicy: { idleTimeoutMinutes: 12 } })).status).toBe(200);
    expect((await choose(admin, 12)).status).toBe(200);

    expect(await auditOf("tracking_policy.retention_changed")).toEqual([
      { actorKind: "user", actorId: admin.id, resourceId: "default", payload: { fromMonths: null, toMonths: 6 } },
      { actorKind: "user", actorId: admin.id, resourceId: "default", payload: { fromMonths: 6, toMonths: 12 } },
    ]);
  });

  it("says how many images a shorter period would remove, and when", async () => {
    const app = await makeApp();
    const admin = await registerAdmin(app);
    const tracked = await trackingUser(app);
    const { device, entry } = tracked;
    const recent = await uploadCapture(tracked, entry.id);
    const fourMonths = await uploadCapture(tracked, entry.id);
    const eightMonths = await uploadCapture(tracked, entry.id);
    const deleted = await uploadCapture(tracked, entry.id);
    await setCaptureTimes(fourMonths, { capturedAt: monthsAgo(4) });
    await setCaptureTimes(eightMonths, { capturedAt: monthsAgo(8) });
    await setCaptureTimes(deleted, { capturedAt: monthsAgo(8), deletedAt: new Date() });
    expect(recent).toBeTruthy();

    const three = await admin.agent.get("/api/admin/capture-retention/impact?months=3");
    expect(three.status).toBe(200);
    expect(three.body).toMatchObject({ months: 3, images: 2 });
    expect(Date.parse(three.body.firstPurgeAt) - Date.now()).toBeGreaterThan(7 * DAY_MS - 60_000);
    expect((await admin.agent.get("/api/admin/capture-retention/impact?months=6")).body.images).toBe(1);
    expect((await admin.agent.get("/api/admin/capture-retention/impact?months=12")).body.images).toBe(0);

    // Once 6 months is in force, 3 months only adds what 6 months keeps.
    expect((await choose(admin, 6)).status).toBe(200);
    await ownerDb
      .update(orgSettings)
      .set({ captureRetentionShortenedAt: new Date(Date.now() - 8 * DAY_MS) })
      .where(eq(orgSettings.workspaceId, SEEDED_WORKSPACE_ID));
    expect((await admin.agent.get("/api/admin/capture-retention/impact?months=3")).body.images).toBe(1);
    expect((await admin.agent.get("/api/admin/capture-retention/impact?months=12")).body).toMatchObject({
      images: 0,
      firstPurgeAt: null,
    });

    expect((await admin.agent.get("/api/admin/capture-retention/impact?months=4")).status).toBe(400);
    const member = await registerUser(app);
    expect((await member.agent.get("/api/admin/capture-retention/impact?months=3")).status).toBe(403);
  });

  it("records a capture deletion as an Audit Event with its author, without the typed reason", async () => {
    const app = await makeApp();
    const admin = await registerAdmin(app);
    const tracked = await trackingUser(app);
    const { user, device, entry } = tracked;
    const id = await uploadCapture(tracked, entry.id);

    const removed = await admin.agent.delete(`/api/time-tracking/screenshots/${id}`).send({ reason: "Shows a private chat" });
    expect(removed.status).toBe(200);
    expect((await admin.agent.delete(`/api/time-tracking/screenshots/${id}`).send({})).status).toBe(409);

    expect(await auditOf("capture.deleted")).toEqual([
      {
        actorKind: "user",
        actorId: admin.id,
        resourceId: id,
        payload: { timeEntryId: entry.id, capturedByUserId: user.id },
      },
    ]);
    expect((await captureRow(id)).deleteReason).toBe("Shows a private chat");
  });

  it("refuses to delete a Workspace under Legal Hold, with a message the Owner can act on", async () => {
    const app = await makeApp();
    const founder = await registerUser(app);
    await removeAllMemberships(founder.id);
    const created = await founder.agent.post("/api/workspaces").send({ name: "Keystone" });
    expect(created.status).toBe(201);
    const workspaceId = created.body.workspaceId as string;
    await ownerDb.update(workspaces).set({ legalHoldAt: new Date() }).where(eq(workspaces.id, workspaceId));

    const refused = await founder.agent.delete(`/api/workspaces/${workspaceId}`).send({ confirmName: "Keystone" });
    expect(refused.status).toBe(409);
    expect(refused.body.message).toBe("This Workspace is under a Legal Hold and cannot be deleted. Contact DocuFlow support.");

    await ownerDb.update(workspaces).set({ legalHoldAt: null }).where(eq(workspaces.id, workspaceId));
    expect((await founder.agent.delete(`/api/workspaces/${workspaceId}`).send({ confirmName: "Keystone" })).status).toBe(200);
  });
});
