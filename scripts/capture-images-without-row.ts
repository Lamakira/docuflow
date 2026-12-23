/**
 * capture-images-without-row.ts - Device capture images no capture row names (#68).
 *
 *   npm run captures:images-without-row                 # report only
 *   npm run captures:images-without-row -- --delete     # delete what an old report listed
 *
 * The purge pass works from capture rows and from the queue a deleted row
 * leaves. An image whose row went before that queue existed is named by
 * nothing: this script is the only thing that finds it. It reads the
 * `agent-screenshots/` keys of the bucket, legacy and per Workspace, and
 * compares them with every capture row of every Workspace.
 *
 * A run without a flag deletes nothing. It prints the count and saves the list
 * in the bucket, under `system/capture-images-without-row/`.
 *
 * `--delete` removes an image only when all of these hold:
 *   - a saved report at least 7 days old already listed it;
 *   - it still has no row, and is not waiting in the purge queue;
 *   - no File, Document or other capture uses the object;
 *   - its Workspace is not under Legal Hold. A legacy key names no Workspace,
 *     so legacy keys are skipped while any Workspace is under Legal Hold.
 * Each deletion is written to the Erasure Journal with the reason `no-row`.
 *
 * It refuses to delete when the database names fewer than half of the listed
 * images: that is what a database and a bucket from two different
 * environments look like. `--min-named-share 0.3` moves that floor.
 *
 * Runs as the database owner (`DATABASE_MIGRATE_URL`, else `DATABASE_URL`):
 * the application role sees one Workspace at a time, and every row it could
 * not see would read here as an image without a row. It refuses to run when
 * row-level security applies to its connection. It also needs the server's
 * object storage settings.
 */

import { eq, sql } from "drizzle-orm";
import { captureImagePurges, erasureJournal, workspaces } from "../shared/schema";
import {
  CAPTURE_IMAGE_RESOURCE,
  CAPTURE_PURGE_MARGIN_DAYS,
  type CaptureImagePurgeReason,
} from "../shared/captureRetention";
import type { StoragePort, StoredObjectRef } from "../server/storagePort";
import { flagValue } from "./lib/args";
import { openDb, type Report, type ScriptDb } from "./lib/db";
import { isEntryPoint } from "./lib/entrypoint";

const REPORT_DIRECTORY = "system/capture-images-without-row";
const LEGACY_PREFIX = "agent-screenshots/";
const WORKSPACE_KEY = /^ws\/([^/]+)\/agent-screenshots\/[^/]+$/;
const DEFAULT_MIN_NAMED_SHARE = 0.5;
const MARGIN_MS = CAPTURE_PURGE_MARGIN_DAYS * 86_400_000;

export interface ImagesWithoutRowOptions {
  delete?: boolean;
  minNamedShare?: number;
  now?: Date;
  storage?: StoragePort;
}

export interface ImagesWithoutRowResult {
  /** `agent-screenshots/` images the bucket holds. */
  listed: number;
  /** Of those, images a capture row names. */
  named: number;
  /** Of those, images waiting in the purge queue. */
  queued: number;
  /** Images nothing names: what this run's report lists. */
  withoutRow: number;
  /** The `/objects/…` path of the report this run saved. */
  reportKey: string;
  deleted: number;
  /** Listed by no report old enough. */
  tooRecent: number;
  skippedLegalHold: number;
  keptInUse: number;
}

interface SavedReport {
  version: 1;
  createdAt: string;
  listed: number;
  named: number;
  queued: number;
  keys: string[];
}

/** Images are compared and reported by the key a capture row would hold: `/objects/<name>`. */
const keyOf = (entityName: string) => `/objects/${entityName}`;

export async function imagesWithoutRow(
  db: ScriptDb,
  options: ImagesWithoutRowOptions = {},
  report: Report = () => {}
): Promise<ImagesWithoutRowResult> {
  const now = options.now ?? new Date();
  const minNamedShare = options.minNamedShare ?? DEFAULT_MIN_NAMED_SHARE;
  if (!(minNamedShare >= 0 && minNamedShare <= 1)) throw new Error("--min-named-share needs a number from 0 to 1");

  // Server modules resolve configuration at import; load them only when run.
  const { config } = await import("../server/config");
  const objectStorage = await import("../server/objectStorage");
  const { copyErasureJournalToStorage } = await import("../server/erasureJournal");
  const { captureImageStillUsed } = await import("../server/modules/activity/imageInUse");
  const storage = options.storage ?? objectStorage.storagePort;

  const scoped = await db.execute(sql`SELECT row_security_active('public.time_entry_screenshots') AS active`);
  if ((scoped.rows[0] as { active: boolean }).active) {
    throw new Error(
      "Row-level security applies to this connection, so most capture rows are hidden from it. " +
        "Run as the database owner (DATABASE_MIGRATE_URL). Nothing was read or deleted."
    );
  }

  const root = objectStorage.parseObjectPath(`${config.objectStorage.privateDir.replace(/\/+$/, "")}/`);
  const refOf = (entityName: string): StoredObjectRef => ({
    bucketName: root.bucketName,
    objectName: `${root.objectName}${entityName}`,
  });
  const listUnder = async (prefix: string) =>
    (await storage.list({ bucketName: root.bucketName, prefix: `${root.objectName}${prefix}` })).map(({ objectName }) =>
      objectName.slice(root.objectName.length)
    );

  const listed = [
    ...(await listUnder(LEGACY_PREFIX)),
    ...(await listUnder("ws/")).filter((name) => WORKSPACE_KEY.test(name)),
  ].map(keyOf);

  const named = new Set(
    (
      await db.execute(
        sql`SELECT storage_key FROM time_entry_screenshots WHERE storage_key LIKE '/objects/%agent-screenshots/%'`
      )
    ).rows.map((row) => (row as { storage_key: string }).storage_key)
  );
  const queued = new Set(
    (await db.select({ storageKey: captureImagePurges.storageKey }).from(captureImagePurges)).map((row) => row.storageKey)
  );

  // A capture whose key is in a form this script does not read could name any
  // of the images listed, so nothing is deleted while one exists.
  const unread = Number(
    (
      (
        await db.execute(sql`
          SELECT count(*)::int AS rows FROM time_entry_screenshots
           WHERE storage_key NOT LIKE '/objects/%'
             AND storage_key NOT LIKE 'pending-%'
             AND storage_key NOT LIKE 'purged/%'
        `)
      ).rows[0] as { rows: number }
    ).rows
  );

  const withoutRow = listed.filter((key) => !named.has(key) && !queued.has(key)).sort();
  const namedCount = listed.filter((key) => named.has(key)).length;
  const queuedCount = listed.filter((key) => !named.has(key) && queued.has(key)).length;
  report(
    `${listed.length} images in the bucket: ${namedCount} named by a capture, ${queuedCount} waiting in the purge queue, ` +
      `${withoutRow.length} without a row.`
  );

  // Old reports are read before this run's is written: a report never vouches for itself.
  const reportRoot = `${REPORT_DIRECTORY}/`;
  const vouched = new Set<string>();
  if (options.delete) {
    for (const name of (await listUnder(reportRoot)).filter((entry) => entry.endsWith(".json")).sort()) {
      const saved = JSON.parse((await storage.readBytes(refOf(name))).toString("utf8")) as SavedReport;
      const createdAt = new Date(saved.createdAt).getTime();
      if (Number.isNaN(createdAt) || createdAt + MARGIN_MS > now.getTime()) continue;
      for (const key of saved.keys) vouched.add(key);
    }
  }

  const reportName = `${reportRoot}${now.toISOString().replace(/[:.]/g, "-")}.json`;
  await storage.writeBytes(
    refOf(reportName),
    Buffer.from(
      JSON.stringify({
        version: 1,
        createdAt: now.toISOString(),
        listed: listed.length,
        named: namedCount,
        queued: queuedCount,
        keys: withoutRow,
      } satisfies SavedReport),
      "utf8"
    ),
    { contentType: "application/json" }
  );
  report(`Report saved: ${keyOf(reportName)}`);

  const result: ImagesWithoutRowResult = {
    listed: listed.length,
    named: namedCount,
    queued: queuedCount,
    withoutRow: withoutRow.length,
    reportKey: keyOf(reportName),
    deleted: 0,
    tooRecent: 0,
    skippedLegalHold: 0,
    keptInUse: 0,
  };
  if (!options.delete) {
    report(`Nothing deleted. Run again with --delete once this report is ${CAPTURE_PURGE_MARGIN_DAYS} days old.`);
    return result;
  }

  if (unread > 0) {
    throw new Error(
      `${unread} capture rows name their image in a form this script does not read, so any image listed ` +
        `could be theirs. Nothing was deleted.`
    );
  }

  if (listed.length > 0 && namedCount / listed.length < minNamedShare) {
    throw new Error(
      `The database names ${namedCount} of the ${listed.length} images listed, under the floor of ` +
        `${Math.round(minNamedShare * 100)}%. A database and a bucket from two environments look like this. ` +
        `Nothing was deleted.`
    );
  }

  for (const key of withoutRow) {
    if (!vouched.has(key)) {
      result.tooRecent += 1;
      continue;
    }
    const workspaceId = objectStorage.objectPathWorkspaceId(key);
    // One transaction per image, holding a shared lock on the Workspaces it
    // reads: a Legal Hold being set waits for it, and the next image sees it.
    const outcome = await db.transaction(async (tx) => {
      const held = new Set(
        (await tx.select({ id: workspaces.id, legalHoldAt: workspaces.legalHoldAt }).from(workspaces).for("share"))
          .filter((workspace) => workspace.legalHoldAt !== null)
          .map((workspace) => workspace.id)
      );
      // A key that names no Workspace could be any Workspace's.
      if (workspaceId === null ? held.size > 0 : held.has(workspaceId)) return "held" as const;

      // Asked again per image, at the moment of deleting: a row may have come since the listing.
      const [nowQueued] = await tx
        .select({ id: captureImagePurges.id })
        .from(captureImagePurges)
        .where(eq(captureImagePurges.storageKey, key))
        .limit(1);
      if (nowQueued || (await captureImageStillUsed(key, storage, tx))) return "in-use" as const;

      await storage.delete(objectStorage.objectRefFromEntityPath(key));
      await tx.insert(erasureJournal).values({
        workspaceId,
        resourceType: CAPTURE_IMAGE_RESOURCE,
        // A Device image is stored under its capture's id.
        resourceId: key.slice(key.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "") || null,
        storageKey: key,
        reason: "no-row" satisfies CaptureImagePurgeReason,
        erasedAt: now,
      });
      return "deleted" as const;
    });
    if (outcome === "held") result.skippedLegalHold += 1;
    else if (outcome === "in-use") result.keptInUse += 1;
    else result.deleted += 1;
  }
  await copyErasureJournalToStorage({ now, storage, database: db });

  report(
    `${result.deleted} deleted. Left: ${result.tooRecent} no report ${CAPTURE_PURGE_MARGIN_DAYS} days old lists yet, ` +
      `${result.skippedLegalHold} under Legal Hold, ${result.keptInUse} in use or queued.`
  );
  return result;
}

if (isEntryPoint(import.meta.url)) {
  const argv = process.argv.slice(2);
  const { db, close } = openDb();
  const run = async () => {
    const share = flagValue(argv, "--min-named-share", "a number from 0 to 1");
    await imagesWithoutRow(
      db,
      { delete: argv.includes("--delete"), minNamedShare: share === undefined ? undefined : Number(share) },
      (message) => console.log(message)
    );
  };
  run()
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    })
    .finally(async () => {
      await close();
      // server/erasureJournal.ts opened the application pool on import.
      const { pool } = await import("../server/db");
      await pool.end().catch(() => {});
    });
}
