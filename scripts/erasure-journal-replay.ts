/**
 * erasure-journal-replay.ts - after a database restore, forget again what was erased (#68).
 *
 *   npm run erasure-journal:replay                # dry run
 *   npm run erasure-journal:replay -- --apply
 *
 * A database restore brings back rows from before an erasure: a capture row
 * that names an image long gone from storage, and an Erasure Journal that no
 * longer says so. The copies of the journal in object storage are out of the
 * restore's reach. This script reads them and, for each entry:
 *
 *   - puts the entry back in the Erasure Journal when the restore removed it;
 *   - marks the capture row as no longer having an image, when the row is
 *     back and still names the erased object;
 *   - takes the erased key out of the purge queue, where the restore may
 *     have put it back.
 *
 * It never deletes an object itself. An erased object that is in storage again
 * (the bucket was restored too) is put in the purge queue instead, so the
 * hourly pass removes it under its usual rules: not while something else uses
 * it, not under a Legal Hold. One that no capture and no Workspace is recorded
 * for is counted, reported and left where it is.
 *
 * Runs as the database owner (`DATABASE_MIGRATE_URL`, else `DATABASE_URL`) and
 * needs the server's object storage settings. Idempotent.
 */

import { and, eq, inArray, sql } from "drizzle-orm";
import { captureImagePurges, erasureJournal, timeEntryScreenshots } from "../shared/schema";
import { purgedStorageKey } from "../shared/captureRetention";
import type { StoragePort } from "../server/storagePort";
import { openDb, type Report, type ScriptDb } from "./lib/db";
import { isEntryPoint } from "./lib/entrypoint";

export interface ReplayOptions {
  apply?: boolean;
  now?: Date;
  storage?: StoragePort;
}

export interface ReplayResult {
  /** Entries the copies in storage hold. */
  entries: number;
  journalRestored: number;
  capturesMarked: number;
  queueCleared: number;
  /** Erased objects that are in storage again. Never deleted here. */
  objectsPresent: number;
  /** Of those, the ones put in the purge queue for the hourly pass. */
  requeued: number;
}

export async function replayErasureJournal(
  db: ScriptDb,
  options: ReplayOptions = {},
  report: Report = () => {}
): Promise<ReplayResult> {
  const now = options.now ?? new Date();
  // Server modules resolve configuration at import; load them only when run.
  const objectStorage = await import("../server/objectStorage");
  const { readErasureJournalCopies } = await import("../server/erasureJournal");
  const storage = options.storage ?? objectStorage.storagePort;

  const copies = await readErasureJournalCopies({ storage });
  const scoped = await db.execute(sql`SELECT row_security_active('public.time_entry_screenshots') AS active`);
  if ((scoped.rows[0] as { active: boolean }).active) {
    throw new Error(
      "Row-level security applies to this connection, so the captures to mark are hidden from it. " +
        "Run as the database owner (DATABASE_MIGRATE_URL). Nothing was changed."
    );
  }

  const result: ReplayResult = {
    entries: copies.length,
    journalRestored: 0,
    capturesMarked: 0,
    queueCleared: 0,
    objectsPresent: 0,
    requeued: 0,
  };

  for (let start = 0; start < copies.length; start += 500) {
    const batch = copies.slice(start, start + 500);
    const known = new Set(
      (
        await db
          .select({ id: erasureJournal.id })
          .from(erasureJournal)
          .where(inArray(erasureJournal.id, batch.map((entry) => entry.id)))
      ).map((row) => row.id)
    );

    for (const entry of batch) {
      const erasedAt = new Date(entry.erasedAt);
      const present = await storage.exists(objectStorage.objectRefFromEntityPath(entry.storageKey));
      const requeue = present && entry.workspaceId !== null && entry.resourceId !== null;
      if (present) {
        result.objectsPresent += 1;
        if (requeue) result.requeued += 1;
        else report(`in storage again, left alone: ${entry.resourceType} ${entry.resourceId ?? entry.id}`);
      }

      await db.transaction(async (tx) => {
        if (!known.has(entry.id)) {
          result.journalRestored += 1;
          if (options.apply) {
            await tx
              .insert(erasureJournal)
              .values({
                id: entry.id,
                workspaceId: entry.workspaceId,
                resourceType: entry.resourceType,
                resourceId: entry.resourceId,
                storageKey: entry.storageKey,
                reason: entry.reason,
                erasedAt,
                copiedAt: now,
              })
              .onConflictDoNothing({ target: erasureJournal.id });
          }
        }

        if (entry.resourceId) {
          const stillNaming = and(
            eq(timeEntryScreenshots.id, entry.resourceId),
            eq(timeEntryScreenshots.storageKey, entry.storageKey)
          );
          const rows = options.apply
            ? await tx
                .update(timeEntryScreenshots)
                .set({ storageKey: purgedStorageKey(entry.storageKey, entry.resourceId), imagePurgedAt: erasedAt })
                .where(stillNaming)
                .returning({ id: timeEntryScreenshots.id })
            : await tx.select({ id: timeEntryScreenshots.id }).from(timeEntryScreenshots).where(stillNaming);
          result.capturesMarked += rows.length;
        }

        if (requeue) {
          if (options.apply) {
            await tx
              .insert(captureImagePurges)
              .values({
                storageKey: entry.storageKey,
                workspaceId: entry.workspaceId!,
                screenshotId: entry.resourceId!,
                reason: entry.reason,
                createdAt: now,
              })
              .onConflictDoNothing({ target: captureImagePurges.storageKey });
          }
          return;
        }

        const queuedKey = eq(captureImagePurges.storageKey, entry.storageKey);
        const queued = options.apply
          ? await tx.delete(captureImagePurges).where(queuedKey).returning({ id: captureImagePurges.id })
          : await tx.select({ id: captureImagePurges.id }).from(captureImagePurges).where(queuedKey);
        result.queueCleared += queued.length;
      });
    }
  }

  const verb = options.apply ? "" : "would be ";
  report(
    `${result.entries} entries read. ${result.journalRestored} ${verb}put back in the Erasure Journal, ` +
      `${result.capturesMarked} captures ${verb}marked as no longer having an image, ` +
      `${result.queueCleared} keys ${verb}taken out of the purge queue. ` +
      `${result.objectsPresent} erased objects are in storage again: ${result.requeued} ${verb}queued for the next ` +
      `purge pass, ${result.objectsPresent - result.requeued} left alone.` +
      (options.apply ? "" : " Dry run: run again with --apply.")
  );
  return result;
}

if (isEntryPoint(import.meta.url)) {
  const { db, close } = openDb();
  replayErasureJournal(db, { apply: process.argv.includes("--apply") }, (message) => console.log(message))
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
