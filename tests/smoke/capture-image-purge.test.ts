import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { makeApp } from "../helpers/app";
import { resetDb, ownerDb, getOwnerPool } from "../helpers/db";
import { registerAdmin, registerUser } from "../helpers/auth";
import { plantParallelWorkspace, removeAllMemberships } from "../helpers/workspace";
import { completeUpload, objectPathFor } from "../helpers/objects";
import {
  bucketPathOf,
  captureRow,
  erasureJournalRows,
  purgeQueue,
  setCaptureTimes,
  trackingUser,
  uploadCapture,
  type TrackingUser,
} from "../helpers/captures";
import { bearer, PNG_1X1 } from "../helpers/agent";
import { objectExists, putObject } from "../fakes/gcs";
import { orgSettings, timeEntryScreenshots, workspaces, SEEDED_WORKSPACE_ID } from "../../shared/schema";
import type { CaptureImagePurgeOptions } from "../../server/modules/activity/imagePurge";

const DAY_MS = 86_400_000;
const daysFromNow = (days: number) => new Date(Date.now() + days * DAY_MS);
const monthsAgo = (months: number) => new Date(Date.now() - months * 30.5 * DAY_MS);

async function purge(options: CaptureImagePurgeOptions = {}) {
  const { runCaptureImagePurgePass } = await import("../../server/modules/activity/imagePurge");
  return runCaptureImagePurgePass(options);
}

/** The 7 days after a shortening, already spent. */
async function retentionInForce(months: 3 | 6 | 12, workspaceId = SEEDED_WORKSPACE_ID) {
  const { DEFAULT_SCREENSHOT_POLICY } = await import("../../shared/schema");
  await ownerDb
    .insert(orgSettings)
    .values({ id: "default", workspaceId, screenshotPolicy: { ...DEFAULT_SCREENSHOT_POLICY, retentionMonths: months } })
    .onConflictDoUpdate({
      target: [orgSettings.workspaceId, orgSettings.id],
      set: {
        screenshotPolicy: { ...DEFAULT_SCREENSHOT_POLICY, retentionMonths: months },
        captureRetentionShortenedAt: null,
        captureRetentionPreviousMonths: null,
      },
    });
}

async function deletedCapture(app: Awaited<ReturnType<typeof makeApp>>, tracked: TrackingUser) {
  const admin = await registerAdmin(app);
  const id = await uploadCapture(tracked, tracked.entry.id);
  const before = await captureRow(id);
  expect((await admin.agent.delete(`/api/time-tracking/screenshots/${id}`).send({})).status).toBe(200);
  return { id, admin, storageKey: before.storageKey, object: bucketPathOf(before.storageKey), before };
}

/**
 * Capture images leave storage (#68). Every case here goes through the real
 * pass against the fake bucket; time moves by the `now` the pass is given.
 */
describe("capture image purge", () => {
  beforeEach(async () => {
    await resetDb();
    process.env.CAPTURE_IMAGE_PURGE_FROM = new Date(Date.now() - 60 * DAY_MS).toISOString();
  });

  afterEach(() => {
    delete process.env.CAPTURE_IMAGE_PURGE_FROM;
    vi.restoreAllMocks();
  });

  describe("what must stay", () => {
    it("does nothing while the purge is not switched on", async () => {
      const app = await makeApp();
      const tracked = await trackingUser(app);
      const { id, storageKey, object } = await deletedCapture(app, tracked);

      for (const setting of [undefined, "", "soon", daysFromNow(30).toISOString()]) {
        if (setting === undefined) delete process.env.CAPTURE_IMAGE_PURGE_FROM;
        else process.env.CAPTURE_IMAGE_PURGE_FROM = setting;
        expect(await purge({ now: daysFromNow(8) }), String(setting)).toBeNull();
      }

      expect(objectExists(object)).toBe(true);
      expect((await captureRow(id)).storageKey).toBe(storageKey);
      expect(await purgeQueue()).toEqual([]);
      expect(await erasureJournalRows()).toEqual([]);
    });

    it("keeps every live capture of a Workspace that has chosen no period, however old", async () => {
      const app = await makeApp();
      const tracked = await trackingUser(app);
      const id = await uploadCapture(tracked, tracked.entry.id);
      await setCaptureTimes(id, { capturedAt: monthsAgo(30) });
      const { storageKey } = await captureRow(id);

      const report = await purge({ now: daysFromNow(400) });

      expect(report).toMatchObject({ detached: 0, purged: 0 });
      expect(objectExists(bucketPathOf(storageKey))).toBe(true);
      expect(await captureRow(id)).toMatchObject({ storageKey, imagePurgedAt: null });
    });

    it("keeps a deleted capture's image for 7 days", async () => {
      const app = await makeApp();
      const tracked = await trackingUser(app);
      const { id, storageKey, object } = await deletedCapture(app, tracked);

      expect(await purge({ now: daysFromNow(6.9) })).toMatchObject({ detached: 0, purged: 0 });

      expect(objectExists(object)).toBe(true);
      expect((await captureRow(id)).storageKey).toBe(storageKey);
    });

    it("counts the 7 days of a capture deleted before the switch from the switch date", async () => {
      const app = await makeApp();
      const tracked = await trackingUser(app);
      const { id, object } = await deletedCapture(app, tracked);
      await setCaptureTimes(id, { deletedAt: new Date(Date.now() - 90 * DAY_MS) });
      process.env.CAPTURE_IMAGE_PURGE_FROM = new Date(Date.now() - 2 * DAY_MS).toISOString();

      expect(await purge({ now: daysFromNow(4.9) })).toMatchObject({ detached: 0, purged: 0 });
      expect(objectExists(object)).toBe(true);

      expect(await purge({ now: daysFromNow(5.1) })).toMatchObject({ detached: 1, purged: 1 });
      expect(objectExists(object)).toBe(false);
    });

    it("removes no expired image either in the 7 days after the switch date", async () => {
      const app = await makeApp();
      const tracked = await trackingUser(app);
      const id = await uploadCapture(tracked, tracked.entry.id);
      await setCaptureTimes(id, { capturedAt: monthsAgo(5) });
      const object = bucketPathOf((await captureRow(id)).storageKey);
      await retentionInForce(3);
      process.env.CAPTURE_IMAGE_PURGE_FROM = new Date(Date.now() - 2 * DAY_MS).toISOString();

      expect(await purge({ now: daysFromNow(0) })).toMatchObject({ detached: 0, purged: 0 });
      expect(await purge({ now: daysFromNow(4.9) })).toMatchObject({ detached: 0, purged: 0 });
      expect(objectExists(object)).toBe(true);
      expect((await captureRow(id)).imagePurgedAt).toBeNull();

      expect(await purge({ now: daysFromNow(5.1) })).toMatchObject({ detached: 1, purged: 1 });
      expect(objectExists(object)).toBe(false);
    });

    it("waits 7 days after the period is shortened, and never purges when it is lengthened again in time", async () => {
      const app = await makeApp();
      const admin = await registerAdmin(app);
      const tracked = await trackingUser(app);
      const id = await uploadCapture(tracked, tracked.entry.id);
      await setCaptureTimes(id, { capturedAt: monthsAgo(5) });
      const { storageKey } = await captureRow(id);
      const choose = (retentionMonths: number | null) =>
        admin.agent.patch("/api/admin/org-settings").send({ screenshotPolicy: { retentionMonths } });

      expect((await choose(3)).status).toBe(200);
      expect(await purge({ now: daysFromNow(6.9) })).toMatchObject({ detached: 0, purged: 0 });
      expect(objectExists(bucketPathOf(storageKey))).toBe(true);

      expect((await choose(12)).status).toBe(200);
      expect(await purge({ now: daysFromNow(30) })).toMatchObject({ detached: 0, purged: 0 });
      expect(objectExists(bucketPathOf(storageKey))).toBe(true);
      expect((await captureRow(id)).imagePurgedAt).toBeNull();
    });

    it("purges nothing of a Workspace under Legal Hold, says so, and resumes once it is lifted", async () => {
      const app = await makeApp();
      const tracked = await trackingUser(app);
      const { object: deletedObject } = await deletedCapture(app, tracked);
      const expiredId = await uploadCapture(tracked, tracked.entry.id);
      await setCaptureTimes(expiredId, { capturedAt: monthsAgo(5) });
      const expiredObject = bucketPathOf((await captureRow(expiredId)).storageKey);
      await retentionInForce(3);
      // A capture whose Time Entry went: its image is already in the queue.
      const gone = await trackingUser(app);
      const goneId = await uploadCapture(gone, gone.entry.id);
      const goneObject = bucketPathOf((await captureRow(goneId)).storageKey);
      expect((await gone.user.agent.delete(`/api/time-tracking/${gone.entry.id}`)).status).toBe(200);

      await ownerDb.update(workspaces).set({ legalHoldAt: new Date() }).where(eq(workspaces.id, SEEDED_WORKSPACE_ID));
      const warned = vi.spyOn(console, "warn").mockImplementation(() => {});

      const held = await purge({ now: daysFromNow(8) });

      expect(held).toMatchObject({ detached: 0, purged: 0 });
      expect(held?.blockedByLegalHold).toEqual([{ workspaceId: SEEDED_WORKSPACE_ID, images: 3 }]);
      for (const object of [deletedObject, expiredObject, goneObject]) expect(objectExists(object)).toBe(true);
      expect((await captureRow(expiredId)).imagePurgedAt).toBeNull();
      expect(warned.mock.calls.flat().join(" ")).toContain("capture-image-purge.legal-hold");

      await ownerDb.update(workspaces).set({ legalHoldAt: null }).where(eq(workspaces.id, SEEDED_WORKSPACE_ID));
      expect(await purge({ now: daysFromNow(8) })).toMatchObject({ purged: 3, blockedByLegalHold: [] });
      for (const object of [deletedObject, expiredObject, goneObject]) expect(objectExists(object)).toBe(false);
    });

    it("does not let a Workspace under Legal Hold spend the budget of the others", async () => {
      const app = await makeApp();
      const tracked = await trackingUser(app);
      const { object } = await deletedCapture(app, tracked);
      // Three keys of a held Workspace, queued long ago: they sort ahead of everything.
      const heldId = await plantParallelWorkspace();
      await ownerDb.update(workspaces).set({ legalHoldAt: new Date() }).where(eq(workspaces.id, heldId));
      const pool = getOwnerPool();
      for (const n of [1, 2, 3]) {
        putObject(bucketPathOf(`/objects/ws/${heldId}/agent-screenshots/held-${n}.webp`), PNG_1X1);
        await pool.query(
          `INSERT INTO capture_image_purges (storage_key, workspace_id, screenshot_id, reason, created_at)
           VALUES ($1, $2, $3, 'row-deleted', now() - interval '30 days')`,
          [`/objects/ws/${heldId}/agent-screenshots/held-${n}.webp`, heldId, `held-${n}`]
        );
      }

      const report = await purge({ now: daysFromNow(8), maxImages: 2 });

      expect(report).toMatchObject({ purged: 1, blockedByLegalHold: [{ workspaceId: heldId, images: 3 }] });
      expect(objectExists(object)).toBe(false);
      for (const n of [1, 2, 3]) {
        expect(objectExists(bucketPathOf(`/objects/ws/${heldId}/agent-screenshots/held-${n}.webp`))).toBe(true);
      }
      expect((await purgeQueue()).map((row) => row.workspace_id)).toEqual([heldId, heldId, heldId]);
    });

    it("keeps an object a File also names, and one tied to a Document, while the capture lets go of it", async () => {
      const app = await makeApp();
      const tracked = await trackingUser(app);
      const { user, entry } = tracked;
      // A web capture, whose object sits under the same keys as Files.
      const webCapture = async (secondsAgo: number) => {
        const slot = await user.agent.post("/api/time-tracking/screenshots/upload-url").send({ timeEntryId: entry.id });
        expect(slot.status).toBe(200);
        completeUpload(slot.body.uploadURL, PNG_1X1, "image/png");
        const saved = await user.agent
          .post("/api/time-tracking/screenshots")
          .send({
            timeEntryId: entry.id,
            storageKey: slot.body.uploadURL,
            capturedAt: new Date(Date.now() - secondsAgo * 1000).toISOString(),
          });
        expect(saved.status).toBeLessThan(300);
        return { id: saved.body.id as string, objectPath: objectPathFor(slot.body.uploadURL) };
      };
      const named = await webCapture(2);
      const tied = await webCapture(1);
      await getOwnerPool().query(
        `INSERT INTO files (id, name, file_name, mime_type, storage_path, uploaded_by_id, workspace_id)
         VALUES ('file-shared', 'Shared', 'shared.png', 'image/png', $1, $2, $3)`,
        [named.objectPath, user.id, SEEDED_WORKSPACE_ID]
      );
      const { storagePort, objectRefFromEntityPath } = await import("../../server/objectStorage");
      const { ObjectAccessGroupType, ObjectPermission } = await import("../../server/objectAcl");
      await storagePort.setAclPolicy(objectRefFromEntityPath(tied.objectPath), {
        owner: user.id,
        visibility: "private",
        aclRules: [{ group: { type: ObjectAccessGroupType.WORKSPACE_DOCUMENT, id: "doc-1" }, permission: ObjectPermission.READ }],
      });
      for (const { id } of [named, tied]) await setCaptureTimes(id, { capturedAt: monthsAgo(5) });
      await retentionInForce(3);

      const report = await purge();

      expect(report).toMatchObject({ detached: 2, purged: 0, keptInUse: 2 });
      for (const { id, objectPath } of [named, tied]) {
        expect(objectExists(bucketPathOf(objectPath)), objectPath).toBe(true);
        expect((await captureRow(id)).storageKey).toBe(`purged/web/${id}`);
      }
      expect(await purgeQueue()).toEqual([]);
      expect(await erasureJournalRows()).toEqual([]);
    });

    it("keeps for 7 days the image of a capture whose Time Entry was deleted", async () => {
      const app = await makeApp();
      const tracked = await trackingUser(app);
      const id = await uploadCapture(tracked, tracked.entry.id);
      const object = bucketPathOf((await captureRow(id)).storageKey);
      expect((await tracked.user.agent.delete(`/api/time-tracking/${tracked.entry.id}`)).status).toBe(200);

      expect(await purge({ now: daysFromNow(6.9) })).toMatchObject({ purged: 0 });
      expect(objectExists(object)).toBe(true);
      expect(await purgeQueue()).toHaveLength(1);
    });

    it("never touches a capture that was not uploaded, and skips a key it does not recognise", async () => {
      const app = await makeApp();
      const tracked = await trackingUser(app);
      const slot = await bearer(app, tracked.device.accessToken).post("/api/agent/screenshots/presign").send({
        deviceId: tracked.device.deviceId,
        timeEntryId: tracked.entry.id,
        capturedAt: monthsAgo(5).toISOString(),
        clientType: "desktop",
        clientVersion: "0.1.0",
      });
      expect(slot.status).toBe(200);
      const odd = await uploadCapture(tracked, tracked.entry.id);
      // Not a form any row was measured with; planted to prove it is left alone.
      putObject("test-bucket/.private/agent-screenshots/odd.webp", PNG_1X1);
      await ownerDb
        .update(timeEntryScreenshots)
        .set({ storageKey: "agent-screenshots/odd.webp", capturedAt: monthsAgo(5) })
        .where(eq(timeEntryScreenshots.id, odd));
      await ownerDb
        .update(timeEntryScreenshots)
        .set({ capturedAt: monthsAgo(5) })
        .where(eq(timeEntryScreenshots.id, slot.body.screenshotId));
      await retentionInForce(3);

      const report = await purge();

      expect(report).toMatchObject({ detached: 0, purged: 0, unrecognised: 1 });
      expect((await captureRow(slot.body.screenshotId)).storageKey).toMatch(/^pending-/);
      expect(await captureRow(odd)).toMatchObject({ storageKey: "agent-screenshots/odd.webp", imagePurgedAt: null });
      expect(objectExists("test-bucket/.private/agent-screenshots/odd.webp")).toBe(true);
    });

    it("refuses to run when the trigger that queues deleted rows is missing", async () => {
      const app = await makeApp();
      const tracked = await trackingUser(app);
      const { object } = await deletedCapture(app, tracked);
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      await getOwnerPool().query(`ALTER TABLE time_entry_screenshots DISABLE TRIGGER capture_image_purge_on_delete`);
      try {
        expect(await purge({ now: daysFromNow(8) })).toBeNull();
      } finally {
        await getOwnerPool().query(`ALTER TABLE time_entry_screenshots ENABLE TRIGGER capture_image_purge_on_delete`);
      }
      expect(objectExists(object)).toBe(true);
      expect(errors.mock.calls.flat().join(" ")).toContain("capture-image-purge.trigger-missing");
    });
  });

  describe("what goes", () => {
    it("removes a deleted capture's image after 7 days, keeps the row with its hashes, and journals it", async () => {
      const app = await makeApp();
      const tracked = await trackingUser(app);
      const { id, admin, storageKey, object, before } = await deletedCapture(app, tracked);
      const now = daysFromNow(7.1);

      const report = await purge({ now });

      expect(report).toMatchObject({ detached: 1, purged: 1, keptInUse: 0, failed: 0, journalCopied: 1 });
      expect(objectExists(object)).toBe(false);
      const row = await captureRow(id);
      expect(row).toMatchObject({
        storageKey: `purged/agent-screenshots/${id}`,
        imagePurgedAt: now,
        contentHash: before.contentHash,
        perceptualHash: before.perceptualHash,
        deletedBy: admin.id,
      });
      expect(row.contentHash).toMatch(/^[0-9a-f]{64}$/);
      expect(row.deletedAt).not.toBeNull();
      expect(await purgeQueue()).toEqual([]);

      const journal = await erasureJournalRows();
      expect(journal).toMatchObject([
        {
          resource_workspace_id: SEEDED_WORKSPACE_ID,
          resource_type: "capture_image",
          resource_id: id,
          storage_key: storageKey,
          reason: "deleted",
          erased_at: now,
        },
      ]);
      expect(journal[0].copied_at).not.toBeNull();

      // The copy in storage: identifiers, date and reason, nothing else.
      const { readErasureJournalCopies } = await import("../../server/erasureJournal");
      expect(await readErasureJournalCopies()).toEqual([
        {
          id: journal[0].id,
          workspaceId: SEEDED_WORKSPACE_ID,
          resourceType: "capture_image",
          resourceId: id,
          storageKey,
          reason: "deleted",
          erasedAt: now.toISOString(),
        },
      ]);
    });

    it("removes an expired image, keeps the capture in Activity and in the reports, and answers 410 for the image", async () => {
      const app = await makeApp();
      const admin = await registerAdmin(app);
      const tracked = await trackingUser(app);
      const expiredId = await uploadCapture(tracked, tracked.entry.id);
      const keptId = await uploadCapture(tracked, tracked.entry.id);
      await setCaptureTimes(expiredId, { capturedAt: monthsAgo(4) });
      const expired = await captureRow(expiredId);
      const kept = await captureRow(keptId);
      await retentionInForce(3);
      const range = `startDate=${monthsAgo(6).toISOString()}&endDate=${daysFromNow(1).toISOString()}`;
      const coverageBefore = await admin.agent.get(`/api/admin/analytics/coverage?${range}`);
      expect(coverageBefore.status).toBe(200);
      const statsBefore = await admin.agent.get(`/api/admin/analytics/screenshots?${range}`);

      const report = await purge();

      expect(report).toMatchObject({ detached: 1, purged: 1 });
      expect(objectExists(bucketPathOf(expired.storageKey))).toBe(false);
      expect(objectExists(bucketPathOf(kept.storageKey))).toBe(true);
      expect(await captureRow(expiredId)).toMatchObject({
        storageKey: `purged/agent-screenshots/${expiredId}`,
        deletedAt: null,
        contentHash: expired.contentHash,
      });
      expect((await erasureJournalRows()).map((row) => [row.resource_id, row.reason])).toEqual([[expiredId, "expired"]]);

      const list = await admin.agent.get(`/api/time-tracking/screenshots?${range}`);
      expect(list.status).toBe(200);
      expect(list.body.total).toBe(2);
      const tile = list.body.data.find((row: { id: string }) => row.id === expiredId);
      expect(tile.imagePurgedAt).not.toBeNull();
      expect(tile.source).toBe("device");
      expect(list.body.data.find((row: { id: string }) => row.id === keptId).imagePurgedAt).toBeNull();

      const image = await admin.agent.get(`/api/time-tracking/screenshots/${expiredId}/image`);
      expect(image.status).toBe(410);
      expect(image.body).toMatchObject({ code: "image_no_longer_kept", message: "Image no longer kept" });
      expect((await admin.agent.get(`/api/time-tracking/screenshots/${keptId}/image`)).status).toBe(200);

      expect((await admin.agent.get(`/api/admin/analytics/coverage?${range}`)).body).toEqual(coverageBefore.body);
      expect((await admin.agent.get(`/api/admin/analytics/screenshots?${range}`)).body).toEqual(statsBefore.body);
    });

    it("does not bring a purged image back when the agent sends it again", async () => {
      const app = await makeApp();
      const tracked = await trackingUser(app);
      const id = await uploadCapture(tracked, tracked.entry.id);
      await setCaptureTimes(id, { capturedAt: monthsAgo(4) });
      const { storageKey } = await captureRow(id);
      await retentionInForce(3);
      expect(await purge()).toMatchObject({ purged: 1 });

      const again = await bearer(app, tracked.device.accessToken)
        .put(`/api/agent/screenshots/upload/${id}`)
        .set("Content-Type", "image/png")
        .send(PNG_1X1);

      expect(again.status).toBe(200);
      expect(again.body).toEqual({ ok: true });
      expect(objectExists(bucketPathOf(storageKey))).toBe(false);
      expect((await captureRow(id)).storageKey).toBe(`purged/agent-screenshots/${id}`);

      // The same retry, had it passed that check an instant before the purge:
      // the write refuses a row whose image has gone.
      const { runWithWorkspaceContext } = await import("../../server/workspaceContext");
      const { updateTimeEntryScreenshot } = await import("../../server/modules/activity/evidence");
      const written = await runWithWorkspaceContext(
        { workspaceId: SEEDED_WORKSPACE_ID },
        async () => await updateTimeEntryScreenshot(id, { storageKey })
      );
      expect(written).toBeUndefined();
      expect((await captureRow(id)).storageKey).toBe(`purged/agent-screenshots/${id}`);
    });

    it("removes the images of a deleted Time Entry and of a deleted Workspace 7 days later", async () => {
      const app = await makeApp();
      const tracked = await trackingUser(app);
      const entryShot = await uploadCapture(tracked, tracked.entry.id);
      const entryKey = (await captureRow(entryShot)).storageKey;
      expect((await tracked.user.agent.delete(`/api/time-tracking/${tracked.entry.id}`)).status).toBe(200);

      // A Workspace of its own, deleted by its Owner with its capture in it.
      const founder = await registerUser(app);
      await removeAllMemberships(founder.id);
      const created = await founder.agent.post("/api/workspaces").send({ name: "Keystone" });
      expect(created.status).toBe(201);
      const workspaceId = created.body.workspaceId as string;
      const workspaceKey = `/objects/ws/${workspaceId}/agent-screenshots/shot-ws.webp`;
      putObject(bucketPathOf(workspaceKey), PNG_1X1);
      const pool = getOwnerPool();
      await pool.query(`INSERT INTO projects (id, name, owner_id, workspace_id) VALUES ('p-ws', 'P', $1, $2)`, [founder.id, workspaceId]);
      await pool.query(`INSERT INTO crm_projects (id, project_id, workspace_id) VALUES ('cp-ws', 'p-ws', $1)`, [workspaceId]);
      await pool.query(
        `INSERT INTO time_entries (id, user_id, crm_project_id, start_time, status, workspace_id)
         VALUES ('te-ws', $1, 'cp-ws', '2026-01-01', 'stopped', $2)`,
        [founder.id, workspaceId]
      );
      await pool.query(
        `INSERT INTO time_entry_screenshots (id, time_entry_id, user_id, crm_project_id, storage_key, workspace_id)
         VALUES ('shot-ws', 'te-ws', $1, 'cp-ws', $2, $3)`,
        [founder.id, workspaceKey, workspaceId]
      );
      expect((await founder.agent.delete(`/api/workspaces/${workspaceId}`).send({ confirmName: "Keystone" })).status).toBe(200);

      expect(await purge({ now: daysFromNow(6.9) })).toMatchObject({ purged: 0 });
      const report = await purge({ now: daysFromNow(7.1) });

      expect(report).toMatchObject({ detached: 0, purged: 2 });
      expect(objectExists(bucketPathOf(entryKey))).toBe(false);
      expect(objectExists(bucketPathOf(workspaceKey))).toBe(false);
      expect((await erasureJournalRows()).map((row) => [row.resource_workspace_id, row.resource_id, row.reason]).sort()).toEqual(
        [
          [SEEDED_WORKSPACE_ID, entryShot, "row-deleted"],
          [workspaceId, "shot-ws", "row-deleted"],
        ].sort()
      );
      expect(await purgeQueue()).toEqual([]);
    });

    it("removes a hidden duplicate's image, leaves the original, and undo cannot bring the copy back", async () => {
      const app = await makeApp();
      const tracked = await trackingUser(app);
      const at = new Date().toISOString();
      const original = await uploadCapture(tracked, tracked.entry.id, at);
      const copy = await uploadCapture(tracked, tracked.entry.id, at);
      const originalRow = await captureRow(original);
      const copyRow = await captureRow(copy);
      expect(copyRow.deleteReason).toBe("system:duplicate-capture");
      expect(originalRow.deletedAt).toBeNull();

      expect(await purge({ now: daysFromNow(7.1) })).toMatchObject({ detached: 1, purged: 1 });

      expect(objectExists(bucketPathOf(copyRow.storageKey))).toBe(false);
      expect(objectExists(bucketPathOf(originalRow.storageKey))).toBe(true);
      expect((await captureRow(original)).storageKey).toBe(originalRow.storageKey);

      const { restoreDuplicateCaptures } = await import("../../server/modules/activity/duplicates");
      const { runWithWorkspaceContext } = await import("../../server/workspaceContext");
      expect(await runWithWorkspaceContext({ workspaceId: SEEDED_WORKSPACE_ID }, () => restoreDuplicateCaptures())).toBe(0);
      expect((await captureRow(copy)).deletedAt).not.toBeNull();
    });

    it("retries an image storage refused to delete: the row has let go, the queue keeps the key", async () => {
      const app = await makeApp();
      const tracked = await trackingUser(app);
      const { id, storageKey, object } = await deletedCapture(app, tracked);
      const { storagePort } = await import("../../server/objectStorage");
      const failing = vi.spyOn(storagePort, "delete").mockRejectedValueOnce(new Error("storage is down"));
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});

      const first = await purge({ now: daysFromNow(8) });

      expect(first).toMatchObject({ detached: 1, purged: 0, failed: 1 });
      expect(objectExists(object)).toBe(true);
      expect((await captureRow(id)).storageKey).toBe(`purged/agent-screenshots/${id}`);
      expect(await purgeQueue()).toMatchObject([{ storage_key: storageKey, reason: "deleted", attempts: 1, last_error: "storage is down" }]);
      expect(await erasureJournalRows()).toEqual([]);
      expect(errors).toHaveBeenCalled();

      failing.mockRestore();
      expect(await purge({ now: daysFromNow(8) })).toMatchObject({ detached: 0, purged: 1, failed: 0 });
      expect(objectExists(object)).toBe(false);
      expect(await purgeQueue()).toEqual([]);
      expect((await erasureJournalRows()).map((row) => row.resource_id)).toEqual([id]);
    });

    it("still records the rest of a batch when the database refuses one image's entry", async () => {
      const app = await makeApp();
      const tracked = await trackingUser(app);
      const refused = await deletedCapture(app, tracked);
      const fine = await deletedCapture(app, tracked);
      const pool = getOwnerPool();
      await pool.query(`
        CREATE FUNCTION refuse_one_entry() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.resource_id = '${refused.id}' THEN RAISE EXCEPTION 'journal refused'; END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER refuse_one_entry BEFORE INSERT ON erasure_journal
          FOR EACH ROW EXECUTE FUNCTION refuse_one_entry();
      `);
      vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        // One transaction holds both images: the refusal must undo only its own.
        const report = await purge({ now: daysFromNow(8), batchSize: 10 });

        expect(report).toMatchObject({ detached: 2, purged: 1, failed: 1 });
        expect((await erasureJournalRows()).map((row) => row.resource_id)).toEqual([fine.id]);
        expect(await purgeQueue()).toMatchObject([{ screenshot_id: refused.id, attempts: 1 }]);
        expect((await purgeQueue())[0].last_error).toContain("journal refused");
      } finally {
        await pool.query(`DROP TRIGGER refuse_one_entry ON erasure_journal; DROP FUNCTION refuse_one_entry();`);
      }

      // The object went with the first try; the next pass records it.
      expect(objectExists(refused.object)).toBe(false);
      expect(await purge({ now: daysFromNow(8) })).toMatchObject({ purged: 1, failed: 0 });
      expect((await erasureJournalRows()).map((row) => row.resource_id).sort()).toEqual([fine.id, refused.id].sort());
      expect(await purgeQueue()).toEqual([]);
    });

    it("journals each image once when two passes run at the same moment, and a later pass finds nothing", async () => {
      const app = await makeApp();
      const tracked = await trackingUser(app);
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) {
        const id = await uploadCapture(tracked, tracked.entry.id);
        await setCaptureTimes(id, { capturedAt: monthsAgo(4 + i) });
        ids.push(id);
      }
      await retentionInForce(3);

      const reports = await Promise.all([purge({ batchSize: 2 }), purge({ batchSize: 2 })]);

      expect(reports.reduce((sum, report) => sum + (report?.purged ?? 0), 0)).toBe(4);
      expect((await erasureJournalRows()).map((row) => row.resource_id).sort()).toEqual([...ids].sort());
      expect(await purge()).toMatchObject({ detached: 0, purged: 0, journalCopied: 0 });
    });

    it("stops at the pass budget and finishes on the next pass", async () => {
      const app = await makeApp();
      const tracked = await trackingUser(app);
      for (let i = 0; i < 3; i++) {
        const id = await uploadCapture(tracked, tracked.entry.id);
        await setCaptureTimes(id, { capturedAt: monthsAgo(4 + i) });
      }
      await retentionInForce(3);

      expect(await purge({ batchSize: 1, maxImages: 2 })).toMatchObject({ detached: 2, purged: 2 });
      expect(await purge({ batchSize: 1, maxImages: 2 })).toMatchObject({ detached: 1, purged: 1 });
      expect(await purge({ batchSize: 1, maxImages: 2 })).toMatchObject({ detached: 0, purged: 0 });
      const kept = await ownerDb
        .select({ id: timeEntryScreenshots.id })
        .from(timeEntryScreenshots)
        .where(and(eq(timeEntryScreenshots.workspaceId, SEEDED_WORKSPACE_ID), isNull(timeEntryScreenshots.imagePurgedAt)));
      expect(kept).toEqual([]);
    });
  });
});
