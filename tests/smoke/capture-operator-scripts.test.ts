import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq, like, sql } from "drizzle-orm";
import { makeApp } from "../helpers/app";
import { resetDb, getOwnerPool } from "../helpers/db";
import { registerAdmin, registerPlatformStaff, registerUser } from "../helpers/auth";
import {
  bucketPathOf,
  captureRow,
  erasureJournalRows,
  purgeQueue,
  trackingUser,
  uploadCapture,
} from "../helpers/captures";
import { PNG_1X1 } from "../helpers/agent";
import { plantParallelWorkspace } from "../helpers/workspace";
import { objectExists, putObject } from "../fakes/gcs";
import { openDb } from "../../scripts/lib/db";
import { liftLegalHold, listLegalHolds, setLegalHold } from "../../scripts/legal-hold";
import { imagesWithoutRow } from "../../scripts/capture-images-without-row";
import { replayErasureJournal } from "../../scripts/erasure-journal-replay";
import { auditEvents, workspaces, SEEDED_WORKSPACE_ID } from "../../shared/schema";
import { resolveTestAppDatabaseUrl, resolveTestDatabaseUrl } from "../test-db-url";

const DAY_MS = 86_400_000;
const daysFromNow = (days: number) => new Date(Date.now() + days * DAY_MS);

/** The operator scripts of #68, called the way their commands call them: as the database owner. */
const { db, close } = openDb(resolveTestDatabaseUrl());

afterAll(() => close());

beforeEach(async () => {
  await resetDb();
  process.env.CAPTURE_IMAGE_PURGE_FROM = new Date(Date.now() - 60 * DAY_MS).toISOString();
});

afterEach(() => {
  delete process.env.CAPTURE_IMAGE_PURGE_FROM;
});

async function purge(now: Date) {
  const { runCaptureImagePurgePass } = await import("../../server/modules/activity/imagePurge");
  return runCaptureImagePurgePass({ now });
}

const legalHoldEvents = () =>
  db
    .select({
      action: auditEvents.action,
      actorKind: auditEvents.actorKind,
      actorId: auditEvents.actorId,
      workspaceId: auditEvents.workspaceId,
      resourceId: auditEvents.resourceId,
    })
    .from(auditEvents)
    .where(like(auditEvents.action, "workspace.legal_hold_%"))
    .orderBy(auditEvents.createdAt);

describe("workspace:legal-hold", () => {
  it("sets and lifts a Legal Hold, each with an Audit Event that names who decided", async () => {
    const app = await makeApp();
    const staff = await registerPlatformStaff(app);
    const user = await registerUser(app);

    expect(await setLegalHold(db, { workspaceId: SEEDED_WORKSPACE_ID, by: staff.email.toUpperCase() })).toBe(true);
    expect((await listLegalHolds(db)).map((held) => held.id)).toEqual([SEEDED_WORKSPACE_ID]);
    // Already set: nothing changes and nothing is written.
    expect(await setLegalHold(db, { workspaceId: SEEDED_WORKSPACE_ID, by: staff.email })).toBe(false);

    expect(await liftLegalHold(db, { workspaceId: SEEDED_WORKSPACE_ID, by: user.email })).toBe(true);
    expect(await liftLegalHold(db, { workspaceId: SEEDED_WORKSPACE_ID, by: user.email })).toBe(false);
    expect(await listLegalHolds(db)).toEqual([]);

    expect(await legalHoldEvents()).toEqual([
      {
        action: "workspace.legal_hold_set",
        actorKind: "platform_staff",
        actorId: staff.staffId,
        workspaceId: SEEDED_WORKSPACE_ID,
        resourceId: SEEDED_WORKSPACE_ID,
      },
      {
        action: "workspace.legal_hold_lifted",
        actorKind: "user",
        actorId: user.id,
        workspaceId: SEEDED_WORKSPACE_ID,
        resourceId: SEEDED_WORKSPACE_ID,
      },
    ]);
  });

  it("refuses an author nobody is, and a Workspace that does not exist, without changing anything", async () => {
    const app = await makeApp();
    const user = await registerUser(app);

    await expect(setLegalHold(db, { workspaceId: SEEDED_WORKSPACE_ID, by: "nobody@example.test" })).rejects.toThrow(
      /names no Platform Staff member and no User/
    );
    await expect(setLegalHold(db, { workspaceId: "no-such-workspace", by: user.email })).rejects.toThrow(
      /No Workspace has the id/
    );

    expect(await listLegalHolds(db)).toEqual([]);
    expect(await legalHoldEvents()).toEqual([]);
  });

  it("stops the purge of a Workspace it holds, until it is lifted", async () => {
    const app = await makeApp();
    const admin = await registerAdmin(app);
    const tracked = await trackingUser(app);
    const id = await uploadCapture(tracked, tracked.entry.id);
    const object = bucketPathOf((await captureRow(id)).storageKey);
    expect((await admin.agent.delete(`/api/time-tracking/screenshots/${id}`).send({})).status).toBe(200);

    await setLegalHold(db, { workspaceId: SEEDED_WORKSPACE_ID, by: admin.email });
    expect(await purge(daysFromNow(8))).toMatchObject({
      purged: 0,
      blockedByLegalHold: [{ workspaceId: SEEDED_WORKSPACE_ID, images: 1 }],
    });
    expect(objectExists(object)).toBe(true);

    await liftLegalHold(db, { workspaceId: SEEDED_WORKSPACE_ID, by: admin.email });
    expect(await purge(daysFromNow(8))).toMatchObject({ purged: 1, blockedByLegalHold: [] });
    expect(objectExists(object)).toBe(false);
  });
});

/** An image in the bucket that no row names, under the key form given. */
function plantImage(entityName: string): string {
  putObject(`test-bucket/.private/${entityName}`, PNG_1X1, { contentType: "image/webp" });
  return `/objects/${entityName}`;
}

describe("captures:images-without-row", () => {
  it("reports images no capture names and saves the list, deleting nothing", async () => {
    const app = await makeApp();
    const tracked = await trackingUser(app);
    const named = await uploadCapture(tracked, tracked.entry.id);
    const namedKey = (await captureRow(named)).storageKey;
    // Its row goes with its Time Entry: the purge queue has the key, this script leaves it.
    const gone = await trackingUser(app);
    const queuedKey = (await captureRow(await uploadCapture(gone, gone.entry.id))).storageKey;
    expect((await gone.user.agent.delete(`/api/time-tracking/${gone.entry.id}`)).status).toBe(200);
    const legacy = plantImage("agent-screenshots/legacy-orphan.webp");
    const scoped = plantImage(`ws/${SEEDED_WORKSPACE_ID}/agent-screenshots/scoped-orphan.webp`);
    // Not a capture image, though under a Workspace: never listed.
    plantImage(`ws/${SEEDED_WORKSPACE_ID}/files/a/b`);
    const lines: string[] = [];

    const result = await imagesWithoutRow(db, {}, (line) => lines.push(line));

    expect(result).toMatchObject({ listed: 4, named: 1, queued: 1, withoutRow: 2, deleted: 0 });
    for (const key of [namedKey, queuedKey, legacy, scoped]) expect(objectExists(bucketPathOf(key)), key).toBe(true);
    expect(objectExists(bucketPathOf(result.reportKey))).toBe(true);
    const { storagePort, objectRefFromEntityPath } = await import("../../server/objectStorage");
    const saved = JSON.parse((await storagePort.readBytes(objectRefFromEntityPath(result.reportKey))).toString("utf8"));
    expect(saved).toMatchObject({ version: 1, listed: 4, named: 1, queued: 1, keys: [legacy, scoped].sort() });
    expect(lines.join("\n")).toContain("Nothing deleted");
    expect(await erasureJournalRows()).toEqual([]);
  });

  it("deletes only what a report at least 7 days old listed and that still has no row", async () => {
    const app = await makeApp();
    const tracked = await trackingUser(app);
    const namedKey = (await captureRow(await uploadCapture(tracked, tracked.entry.id))).storageKey;
    const second = (await captureRow(await uploadCapture(tracked, tracked.entry.id))).storageKey;
    await uploadCapture(tracked, tracked.entry.id);
    const legacy = plantImage("agent-screenshots/legacy-orphan.webp");
    const scoped = plantImage(`ws/${SEEDED_WORKSPACE_ID}/agent-screenshots/scoped-orphan.webp`);

    await imagesWithoutRow(db, {});
    // The same day, and six days on: the report is not old enough to delete from.
    expect(await imagesWithoutRow(db, { delete: true })).toMatchObject({ deleted: 0, tooRecent: 2 });
    expect(await imagesWithoutRow(db, { delete: true, now: daysFromNow(6.9) })).toMatchObject({ deleted: 0, tooRecent: 2 });

    // Appeared after the first report: no report old enough lists it.
    const late = plantImage("agent-screenshots/late-orphan.webp");
    const at = daysFromNow(7.1);
    const result = await imagesWithoutRow(db, { delete: true, now: at });

    expect(result).toMatchObject({ listed: 6, named: 3, withoutRow: 3, deleted: 2, tooRecent: 1, keptInUse: 0 });
    expect(objectExists(bucketPathOf(legacy))).toBe(false);
    expect(objectExists(bucketPathOf(scoped))).toBe(false);
    for (const key of [namedKey, second, late]) expect(objectExists(bucketPathOf(key)), key).toBe(true);

    const journal = await erasureJournalRows();
    expect(journal.map((row) => [row.resource_workspace_id, row.resource_type, row.resource_id, row.storage_key, row.reason])).toEqual([
      [null, "capture_image", "legacy-orphan", legacy, "no-row"],
      [SEEDED_WORKSPACE_ID, "capture_image", "scoped-orphan", scoped, "no-row"],
    ]);
    expect(journal.every((row) => row.erased_at.getTime() === at.getTime() && row.copied_at !== null)).toBe(true);
    const { readErasureJournalCopies } = await import("../../server/erasureJournal");
    expect((await readErasureJournalCopies()).map((entry) => entry.storageKey).sort()).toEqual([legacy, scoped]);
  });

  it("keeps an image a capture or a File has come to name since the report, and one in the purge queue", async () => {
    const app = await makeApp();
    const tracked = await trackingUser(app);
    for (let i = 0; i < 3; i++) await uploadCapture(tracked, tracked.entry.id);
    const adopted = plantImage("agent-screenshots/adopted.webp");
    const filed = plantImage("agent-screenshots/filed.webp");
    await imagesWithoutRow(db, {});

    const id = await uploadCapture(tracked, tracked.entry.id);
    await getOwnerPool().query(`UPDATE time_entry_screenshots SET storage_key = $1 WHERE id = $2`, [adopted, id]);
    await getOwnerPool().query(
      `INSERT INTO files (id, name, file_name, mime_type, storage_path, uploaded_by_id, workspace_id)
       VALUES ('file-on-capture-key', 'Shared', 'shared.webp', 'image/webp', $1, $2, $3)`,
      [filed, tracked.user.id, SEEDED_WORKSPACE_ID]
    );

    const result = await imagesWithoutRow(db, { delete: true, now: daysFromNow(8) });

    expect(result).toMatchObject({ deleted: 0, keptInUse: 1 });
    expect(objectExists(bucketPathOf(adopted))).toBe(true);
    expect(objectExists(bucketPathOf(filed))).toBe(true);
    expect(await erasureJournalRows()).toEqual([]);
  });

  it("skips legacy keys while any Workspace is under Legal Hold, and that Workspace's own keys", async () => {
    const app = await makeApp();
    const tracked = await trackingUser(app);
    for (let i = 0; i < 3; i++) await uploadCapture(tracked, tracked.entry.id);
    const otherWorkspace = await plantParallelWorkspace();
    const legacy = plantImage("agent-screenshots/legacy-orphan.webp");
    const held = plantImage(`ws/${SEEDED_WORKSPACE_ID}/agent-screenshots/held-orphan.webp`);
    const free = plantImage(`ws/${otherWorkspace}/agent-screenshots/free-orphan.webp`);
    await imagesWithoutRow(db, {});
    await db.update(workspaces).set({ legalHoldAt: new Date() }).where(eq(workspaces.id, SEEDED_WORKSPACE_ID));

    const result = await imagesWithoutRow(db, { delete: true, now: daysFromNow(8) });

    expect(result).toMatchObject({ deleted: 1, skippedLegalHold: 2 });
    expect(objectExists(bucketPathOf(legacy))).toBe(true);
    expect(objectExists(bucketPathOf(held))).toBe(true);
    expect(objectExists(bucketPathOf(free))).toBe(false);
  });

  it("refuses to delete when the database names few of the listed images", async () => {
    const app = await makeApp();
    const tracked = await trackingUser(app);
    await uploadCapture(tracked, tracked.entry.id);
    const orphans = ["a", "b", "c"].map((name) => plantImage(`agent-screenshots/${name}.webp`));
    await imagesWithoutRow(db, {});

    await expect(imagesWithoutRow(db, { delete: true, now: daysFromNow(8) })).rejects.toThrow(
      /names 1 of the 4 images listed.*Nothing was deleted/
    );
    for (const key of orphans) expect(objectExists(bucketPathOf(key))).toBe(true);
    expect(await erasureJournalRows()).toEqual([]);

    // The operator read the numbers and moved the floor.
    expect(
      await imagesWithoutRow(db, { delete: true, now: daysFromNow(8), minNamedShare: 0.2 })
    ).toMatchObject({ deleted: 3 });
  });

  it("deletes nothing while a capture names its image in a form the script does not read", async () => {
    const app = await makeApp();
    const tracked = await trackingUser(app);
    const first = await uploadCapture(tracked, tracked.entry.id);
    const second = await uploadCapture(tracked, tracked.entry.id);
    // An image no row names, and a row that names its image the way one old build did.
    const orphan = "agent-screenshots/orphan-old-form.png";
    putObject(`${process.env.PRIVATE_OBJECT_DIR!.slice(1)}/${orphan}`, PNG_1X1);
    expect(await imagesWithoutRow(db, { now: daysFromNow(0) })).toMatchObject({ withoutRow: 1 });
    const kept = (await captureRow(second)).storageKey;
    await getOwnerPool().query(`UPDATE time_entry_screenshots SET storage_key = $1 WHERE id = $2`, [
      `${process.env.PRIVATE_OBJECT_DIR}/agent-screenshots/${second}.png`,
      second,
    ]);

    await expect(imagesWithoutRow(db, { delete: true, now: daysFromNow(8) })).rejects.toThrow(
      /1 capture rows name their image in a form this script does not read/
    );

    expect(objectExists(bucketPathOf(kept))).toBe(true);
    expect(objectExists(`${process.env.PRIVATE_OBJECT_DIR!.slice(1)}/${orphan}`)).toBe(true);
    expect(objectExists(bucketPathOf((await captureRow(first)).storageKey))).toBe(true);
    expect(await erasureJournalRows()).toEqual([]);
  });

  it("refuses to run as the application role, which sees one Workspace at a time", async () => {
    const app = await makeApp();
    const tracked = await trackingUser(app);
    const key = (await captureRow(await uploadCapture(tracked, tracked.entry.id))).storageKey;
    const asApp = openDb(resolveTestAppDatabaseUrl());
    try {
      await expect(imagesWithoutRow(asApp.db, { delete: true, now: daysFromNow(8) })).rejects.toThrow(
        /Row-level security applies to this connection/
      );
    } finally {
      await asApp.close();
    }
    expect(objectExists(bucketPathOf(key))).toBe(true);
  });
});

describe("erasure-journal:replay", () => {
  it("after a restore, marks the capture again, restores the journal entry and never deletes an object", async () => {
    const app = await makeApp();
    const admin = await registerAdmin(app);
    const tracked = await trackingUser(app);
    const id = await uploadCapture(tracked, tracked.entry.id);
    const { storageKey } = await captureRow(id);
    expect((await admin.agent.delete(`/api/time-tracking/screenshots/${id}`).send({})).status).toBe(200);
    const erasedAt = daysFromNow(8);
    expect(await purge(erasedAt)).toMatchObject({ purged: 1, journalCopied: 1 });
    const [journalled] = await erasureJournalRows();

    // What a restore to the day before the purge leaves: the row names the
    // image again, the queue holds its key, and the journal has forgotten.
    const pool = getOwnerPool();
    await pool.query(`UPDATE time_entry_screenshots SET storage_key = $1, image_purged_at = NULL WHERE id = $2`, [storageKey, id]);
    await pool.query(
      `INSERT INTO capture_image_purges (storage_key, workspace_id, screenshot_id, reason) VALUES ($1, $2, $3, 'deleted')`,
      [storageKey, SEEDED_WORKSPACE_ID, id]
    );
    await pool.query(`DELETE FROM erasure_journal`);

    const dryRun = await replayErasureJournal(db, {});
    expect(dryRun).toEqual({
      entries: 1,
      journalRestored: 1,
      capturesMarked: 1,
      queueCleared: 1,
      objectsPresent: 0,
      requeued: 0,
    });
    expect((await captureRow(id)).storageKey).toBe(storageKey);
    expect(await erasureJournalRows()).toEqual([]);

    expect(await replayErasureJournal(db, { apply: true })).toEqual(dryRun);
    expect(await captureRow(id)).toMatchObject({ storageKey: `purged/agent-screenshots/${id}`, imagePurgedAt: erasedAt });
    expect(await purgeQueue()).toEqual([]);
    expect(await erasureJournalRows()).toMatchObject([
      { id: journalled.id, resource_id: id, storage_key: storageKey, reason: "deleted", erased_at: erasedAt },
    ]);
    expect((await erasureJournalRows())[0].copied_at).not.toBeNull();

    // A rerun finds nothing left to do, and the next purge pass copies nothing twice.
    expect(await replayErasureJournal(db, { apply: true })).toEqual({
      entries: 1,
      journalRestored: 0,
      capturesMarked: 0,
      queueCleared: 0,
      objectsPresent: 0,
      requeued: 0,
    });
    expect(await purge(erasedAt)).toMatchObject({ purged: 0, journalCopied: 0 });

    // The bucket was restored too. The replay deletes nothing itself: it hands
    // the object to the purge pass, which removes it under its usual rules.
    putObject(bucketPathOf(storageKey), PNG_1X1);
    expect(await replayErasureJournal(db, { apply: true })).toMatchObject({ objectsPresent: 1, requeued: 1 });
    expect(objectExists(bucketPathOf(storageKey))).toBe(true);
    expect((await purgeQueue()).map((row) => [row.storage_key, row.screenshot_id, row.reason])).toEqual([
      [storageKey, id, "deleted"],
    ]);
    expect(await purge(daysFromNow(9))).toMatchObject({ purged: 1 });
    expect(objectExists(bucketPathOf(storageKey))).toBe(false);
  });

  it("refuses to run as the application role, which could not see the captures to mark", async () => {
    const app = await makeApp();
    const admin = await registerAdmin(app);
    const tracked = await trackingUser(app);
    const id = await uploadCapture(tracked, tracked.entry.id);
    const { storageKey } = await captureRow(id);
    expect((await admin.agent.delete(`/api/time-tracking/screenshots/${id}`).send({})).status).toBe(200);
    expect(await purge(daysFromNow(8))).toMatchObject({ purged: 1 });
    const pool = getOwnerPool();
    await pool.query(`UPDATE time_entry_screenshots SET storage_key = $1, image_purged_at = NULL WHERE id = $2`, [storageKey, id]);
    await pool.query(
      `INSERT INTO capture_image_purges (storage_key, workspace_id, screenshot_id, reason) VALUES ($1, $2, $3, 'deleted')`,
      [storageKey, SEEDED_WORKSPACE_ID, id]
    );

    const asApp = openDb(resolveTestAppDatabaseUrl());
    try {
      await expect(replayErasureJournal(asApp.db, { apply: true })).rejects.toThrow(
        /Row-level security applies to this connection/
      );
    } finally {
      await asApp.close();
    }
    // Nothing was half done: the queue still holds the key the row names.
    expect(await purgeQueue()).toHaveLength(1);
    expect((await captureRow(id)).storageKey).toBe(storageKey);
  });
});

describe("Erasure Journal", () => {
  it("lets the application role add an entry and mark it copied, never rewrite or remove one", async () => {
    const asApp = openDb(resolveTestAppDatabaseUrl());
    try {
      await asApp.db.execute(sql`
        INSERT INTO erasure_journal (id, resource_type, storage_key, reason, erased_at)
        VALUES ('entry-1', 'capture_image', '/objects/agent-screenshots/x.webp', 'deleted', now())
      `);
      await asApp.db.execute(sql`UPDATE erasure_journal SET copied_at = now() WHERE id = 'entry-1'`);

      for (const forbidden of [
        sql`UPDATE erasure_journal SET reason = 'expired' WHERE id = 'entry-1'`,
        sql`UPDATE erasure_journal SET storage_key = '/objects/other' WHERE id = 'entry-1'`,
        sql`DELETE FROM erasure_journal WHERE id = 'entry-1'`,
        sql`TRUNCATE erasure_journal`,
      ]) {
        await expect(asApp.db.execute(forbidden)).rejects.toThrow(/permission denied/i);
      }
    } finally {
      await asApp.close();
    }
    expect(await erasureJournalRows()).toMatchObject([{ id: "entry-1", reason: "deleted" }]);
    expect((await erasureJournalRows())[0].copied_at).not.toBeNull();
  });
});
