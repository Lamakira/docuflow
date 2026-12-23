import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { makeApp } from "../helpers/app";
import { resetDb, ownerDb, getOwnerPool } from "../helpers/db";
import { registerAdmin } from "../helpers/auth";
import { addWorkspaceMembership, plantParallelWorkspace } from "../helpers/workspace";
import { bucketPathOf, captureRow, purgeQueue, trackingUser, uploadCapture } from "../helpers/captures";
import { objectExists } from "../fakes/gcs";
import { users, workspaces, SEEDED_WORKSPACE_ID } from "../../shared/schema";

/**
 * Migration 0046 (#68): the image of every capture row that is deleted is
 * queued in the database, whatever deleted the row, and nothing is removed from
 * storage here. The server runs as `docuflow_app`, which row-level security
 * applies to; the queue must fill all the same.
 */
describe("capture image queue", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("queues the image when the capture's Time Entry is deleted, and leaves the object in storage", async () => {
    const app = await makeApp();
    const tracked = await trackingUser(app);
    const { user, device, entry } = tracked;
    const id = await uploadCapture(tracked, entry.id);
    const { storageKey } = await captureRow(id);

    expect((await user.agent.delete(`/api/time-tracking/${entry.id}`)).status).toBe(200);

    expect(await captureRow(id)).toBeUndefined();
    expect(await purgeQueue()).toMatchObject([
      { storage_key: storageKey, workspace_id: SEEDED_WORKSPACE_ID, screenshot_id: id, reason: "row-deleted" },
    ]);
    expect(objectExists(bucketPathOf(storageKey))).toBe(true);
  });

  it("queues the image when the capture's Project is deleted", async () => {
    const app = await makeApp();
    const admin = await registerAdmin(app);
    const tracked = await trackingUser(app);
    const { device, entry, crmProjectId } = tracked;
    const id = await uploadCapture(tracked, entry.id);
    const { storageKey } = await captureRow(id);

    expect((await admin.agent.delete(`/api/crm/projects/${crmProjectId}`)).status).toBeLessThan(300);

    expect(await captureRow(id)).toBeUndefined();
    expect((await purgeQueue()).map((row) => row.storage_key)).toEqual([storageKey]);
  });

  it("queues a User's images in every Workspace when the application role deletes the User", async () => {
    const app = await makeApp();
    const tracked = await trackingUser(app);
    const { user, device, entry } = tracked;
    const seededId = await uploadCapture(tracked, entry.id);
    const seededKey = (await captureRow(seededId)).storageKey;

    // The same User's capture in a second Workspace, planted as the owner.
    const other = await plantParallelWorkspace();
    await addWorkspaceMembership(user.id, other);
    const otherKey = `/objects/ws/${other}/agent-screenshots/shot-other.webp`;
    await getOwnerPool().query(
      `INSERT INTO projects (id, name, owner_id, workspace_id) VALUES ('p-other', 'Other', $1, $2);`,
      [user.id, other]
    );
    await getOwnerPool().query(
      `INSERT INTO crm_projects (id, project_id, workspace_id) VALUES ('cp-other', 'p-other', $1)`,
      [other]
    );
    await getOwnerPool().query(
      `INSERT INTO time_entries (id, user_id, crm_project_id, start_time, status, workspace_id)
       VALUES ('te-other', $1, 'cp-other', '2026-01-01', 'stopped', $2)`,
      [user.id, other]
    );
    await getOwnerPool().query(
      `INSERT INTO time_entry_screenshots (id, time_entry_id, user_id, crm_project_id, storage_key, workspace_id)
       VALUES ('shot-other', 'te-other', $1, 'cp-other', $2, $3)`,
      [user.id, otherKey, other]
    );

    // As the server would: `docuflow_app`, with no Workspace context at all.
    const { db } = await import("../../server/db");
    await db.delete(users).where(eq(users.id, user.id));

    const queued = await purgeQueue();
    expect(queued.map((row) => [row.storage_key, row.workspace_id]).sort()).toEqual(
      [
        [seededKey, SEEDED_WORKSPACE_ID],
        [otherKey, other],
      ].sort()
    );
  });

  it("does not queue a capture that was never uploaded", async () => {
    const app = await makeApp();
    const tracked = await trackingUser(app);
    const { user, device, entry } = tracked;
    const slot = await device.request.post("/api/agent/screenshots/presign").send({
      deviceId: device.deviceId,
      timeEntryId: entry.id,
      capturedAt: new Date().toISOString(),
      clientType: "desktop",
      clientVersion: "0.1.0",
    });
    expect(slot.status).toBe(200);
    expect((await captureRow(slot.body.screenshotId)).storageKey).toMatch(/^pending-/);

    expect((await user.agent.delete(`/api/time-tracking/${entry.id}`)).status).toBe(200);

    expect(await purgeQueue()).toEqual([]);
  });

  it("keeps the queue when the Workspace itself is deleted", async () => {
    const app = await makeApp();
    const tracked = await trackingUser(app);
    const { device, entry } = tracked;
    const id = await uploadCapture(tracked, entry.id);
    const { storageKey } = await captureRow(id);

    await ownerDb.delete(workspaces).where(eq(workspaces.id, SEEDED_WORKSPACE_ID));

    expect(await purgeQueue()).toMatchObject([
      { storage_key: storageKey, workspace_id: SEEDED_WORKSPACE_ID, reason: "row-deleted" },
    ]);
  });

  it("refuses to delete a Workspace under Legal Hold, whoever asks", async () => {
    await ownerDb.update(workspaces).set({ legalHoldAt: new Date() }).where(eq(workspaces.id, SEEDED_WORKSPACE_ID));

    await expect(ownerDb.delete(workspaces).where(eq(workspaces.id, SEEDED_WORKSPACE_ID))).rejects.toThrow(
      /Legal Hold/
    );

    const [still] = await ownerDb.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, SEEDED_WORKSPACE_ID));
    expect(still).toBeDefined();
  });
});
