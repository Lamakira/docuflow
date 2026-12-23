/**
 * Capture images leave object storage (#68; ADR-0012 records the rule). A capture's image goes
 * 7 days after the capture was deleted, 7 days after its row went with a Time
 * Entry, Project, User or Workspace, or once it is older than the Workspace
 * keeps images. The capture row itself stays, with its hashes.
 *
 * One pass does three things, in this order for every image:
 *
 *   1. Detach. The row stops naming the object (`purged/…` and
 *      `image_purged_at`) and the key moves to `capture_image_purges`, in one
 *      transaction. No row ever names an object that is already gone.
 *   2. Delete. The object is removed, the Erasure Journal records it and the
 *      key leaves the queue, in one transaction. A delete storage refused
 *      stays queued and is tried again on the next pass.
 *   3. Copy. Journal entries are copied to object storage.
 *
 * Rows deleted by a cascade never go through step 1: a database trigger queues
 * their key as they are deleted (migration 0046), so no deletion path is missed.
 *
 * What stops a pass from deleting:
 *   - `CAPTURE_IMAGE_PURGE_FROM` unset, unreadable or ahead: nothing runs.
 *     For 7 days after it nothing is removed either.
 *   - A Workspace under Legal Hold: nothing of it is detached or deleted, and
 *     each blocked pass says so in the logs.
 *   - An object something else still uses (another capture, a File, a
 *     Document): the capture lets go of it and the object stays.
 *   - The queueing trigger missing: the pass refuses to run.
 */

import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { captureImagePurges, timeEntryScreenshots, workspaces } from "@shared/schema";
import {
  CAPTURE_IMAGE_RESOURCE,
  CAPTURE_PURGE_MARGIN_DAYS,
  type CaptureImagePurgeReason,
  enforcedRetentionMonths,
  purgedStorageKey,
  retentionCutoff,
} from "@shared/captureRetention";
import { captureImagePurgeFromSetting } from "../../config";
import { db } from "../../db";
import { copyErasureJournalToStorage, recordErasure } from "../../erasureJournal";
import { logError, logInfo, logWarn } from "../../logger";
import { objectRefFromEntityPath, storagePort } from "../../objectStorage";
import { tryAcquireLease } from "../../scheduler";
import type { StoragePort } from "../../storagePort";
import { inWorkspace, runWithWorkspaceContext } from "../../workspaceContext";
import { captureImageStillUsed } from "./imageInUse";
import { getRetentionSetting } from "./policy";

const MARGIN_MS = CAPTURE_PURGE_MARGIN_DAYS * 86_400_000;

/**
 * The date the purge is switched on from, or null while it is off. Nothing is
 * removed in the 7 days after it: a capture deleted before it counts its 7
 * days from it, and an image already past its retention period waits them too.
 */
export function captureImagePurgeFrom(): Date | null {
  const raw = captureImagePurgeFromSetting()?.trim();
  if (!raw) return null;
  const from = new Date(raw);
  return Number.isNaN(from.getTime()) ? null : from;
}

export interface CaptureImagePurgeOptions {
  now?: Date;
  /** Rows detached, and queued keys deleted, per transaction. */
  batchSize?: number;
  /** The most images one pass detaches for one Workspace, and the most it deletes in all. */
  maxImages?: number;
  storage?: StoragePort;
}

export interface CaptureImagePurgeReport {
  /** Rows that stopped naming their image in this pass. */
  detached: number;
  /** Images removed from storage. */
  purged: number;
  /** Objects left in storage because something else uses them. */
  keptInUse: number;
  /** Deletes storage refused; they stay queued. */
  failed: number;
  /** Rows due for a purge whose key is in no form this pass knows. Left alone. */
  unrecognised: number;
  blockedByLegalHold: { workspaceId: string; images: number }[];
  journalCopied: number;
}

const DEFAULT_BATCH = 50;
const DEFAULT_MAX_IMAGES = 1000;
const TRIGGER_NAME = "capture_image_purge_on_delete";

/**
 * One pass. Returns null when it did not run: the purge is switched off, or
 * the trigger that queues deleted rows is missing. Safe to run from several
 * processes at once: rows and queued keys are claimed with row locks.
 */
export async function runCaptureImagePurgePass(
  options: CaptureImagePurgeOptions = {}
): Promise<CaptureImagePurgeReport | null> {
  const now = options.now ?? new Date();
  const from = captureImagePurgeFrom();
  if (!from || from.getTime() > now.getTime()) return null;
  if (!(await queueingTriggerIsOn())) {
    logError("capture-image-purge.trigger-missing", new Error(`trigger ${TRIGGER_NAME} is missing or disabled`));
    return null;
  }

  const pass: Pass = {
    now,
    // Nothing leaves storage in the 7 days after the switch date.
    marginSpent: from.getTime() + MARGIN_MS <= now.getTime(),
    waitedSince: new Date(now.getTime() - MARGIN_MS),
    batchSize: Math.max(1, options.batchSize ?? DEFAULT_BATCH),
    maxImages: Math.max(1, options.maxImages ?? DEFAULT_MAX_IMAGES),
    storage: options.storage ?? storagePort,
  };
  const report: CaptureImagePurgeReport = {
    detached: 0,
    purged: 0,
    keptInUse: 0,
    failed: 0,
    unrecognised: 0,
    blockedByLegalHold: [],
    journalCopied: 0,
  };
  const blocked = new Map<string, number>();

  const everyWorkspace = await db
    .select({ id: workspaces.id, legalHoldAt: workspaces.legalHoldAt })
    .from(workspaces);
  for (const workspace of everyWorkspace) {
    await runWithWorkspaceContext({ workspaceId: workspace.id }, () =>
      detachDueImages(pass, workspace, report, blocked)
    );
  }

  await deleteQueuedImages(pass, report, blocked);

  report.blockedByLegalHold = Array.from(blocked, ([workspaceId, images]) => ({ workspaceId, images })).sort((a, b) =>
    a.workspaceId.localeCompare(b.workspaceId)
  );
  for (const { workspaceId, images } of report.blockedByLegalHold) {
    logWarn("capture-image-purge.legal-hold-blocked", { workspaceId, images });
  }

  try {
    report.journalCopied = await copyErasureJournalToStorage({ now, storage: pass.storage });
  } catch (error) {
    // The entries stay uncopied and the next pass writes them.
    logError("capture-image-purge.journal-copy-failed", error);
  }

  if (report.detached || report.purged || report.keptInUse || report.failed || report.unrecognised) {
    logInfo("capture-image-purge.pass", {
      detached: report.detached,
      purged: report.purged,
      keptInUse: report.keptInUse,
      failed: report.failed,
      unrecognised: report.unrecognised,
    });
  }
  return report;
}

interface Pass {
  now: Date;
  marginSpent: boolean;
  /** Anything that started waiting at or before this instant has waited its 7 days. */
  waitedSince: Date;
  batchSize: number;
  maxImages: number;
  storage: StoragePort;
}

async function queueingTriggerIsOn(): Promise<boolean> {
  const { rows } = await db.execute(sql`
    SELECT tgenabled::text AS enabled
      FROM pg_trigger
     WHERE tgname = ${TRIGGER_NAME}
       AND tgrelid = 'public.time_entry_screenshots'::regclass
       AND NOT tgisinternal
  `);
  const enabled = (rows[0] as { enabled?: string } | undefined)?.enabled;
  return enabled === "O" || enabled === "A";
}

/** The rows of the Active Workspace whose image is due to go, or null when none can be. */
async function dueImages(pass: Pass): Promise<SQL | null> {
  if (!pass.marginSpent) return null;
  const months = enforcedRetentionMonths(await getRetentionSetting(), pass.now);
  const deletedLongEnough = and(
    isNotNull(timeEntryScreenshots.deletedAt),
    lte(timeEntryScreenshots.deletedAt, pass.waitedSince)
  );
  const expired = months === null ? undefined : lt(timeEntryScreenshots.capturedAt, retentionCutoff(months, pass.now));
  return and(
    inWorkspace(timeEntryScreenshots),
    isNull(timeEntryScreenshots.imagePurgedAt),
    sql`${timeEntryScreenshots.storageKey} NOT LIKE 'pending-%'`,
    or(deletedLongEnough, expired)
  )!;
}

const NAMES_AN_OBJECT = sql`${timeEntryScreenshots.storageKey} LIKE '/objects/%'`;

async function detachDueImages(
  pass: Pass,
  workspace: { id: string; legalHoldAt: Date | null },
  report: CaptureImagePurgeReport,
  blocked: Map<string, number>
): Promise<void> {
  const due = await dueImages(pass);
  if (!due) return;

  if (workspace.legalHoldAt) {
    const images = await countRows(and(due, NAMES_AN_OBJECT)!);
    if (images > 0) blocked.set(workspace.id, (blocked.get(workspace.id) ?? 0) + images);
    return;
  }

  const unrecognised = await countRows(and(due, sql`${timeEntryScreenshots.storageKey} NOT LIKE '/objects/%'`)!);
  if (unrecognised > 0) {
    report.unrecognised += unrecognised;
    logWarn("capture-image-purge.unrecognised-keys", { workspaceId: workspace.id, images: unrecognised });
  }

  // Counted per Workspace: one with a long backlog does not keep the others waiting.
  let detachedHere = 0;
  while (detachedHere < pass.maxImages) {
    const limit = Math.min(pass.batchSize, pass.maxImages - detachedHere);
    const detached = await db.transaction(async (tx) => {
      // Shared lock: a Legal Hold being set waits for this batch, and a batch
      // that starts after it is set sees it.
      const [current] = await tx
        .select({ legalHoldAt: workspaces.legalHoldAt })
        .from(workspaces)
        .where(eq(workspaces.id, workspace.id))
        .for("share");
      if (!current || current.legalHoldAt) return 0;

      const rows = await tx
        .select({
          id: timeEntryScreenshots.id,
          storageKey: timeEntryScreenshots.storageKey,
          deletedAt: timeEntryScreenshots.deletedAt,
        })
        .from(timeEntryScreenshots)
        .where(and(due, NAMES_AN_OBJECT))
        .orderBy(asc(timeEntryScreenshots.capturedAt), asc(timeEntryScreenshots.id))
        .limit(limit)
        .for("update", { skipLocked: true });

      for (const row of rows) {
        const reason: CaptureImagePurgeReason =
          row.deletedAt && row.deletedAt.getTime() <= pass.waitedSince.getTime() ? "deleted" : "expired";
        // A key another row already queued stays queued once; the delete step
        // then finds the object still named and leaves it.
        await tx
          .insert(captureImagePurges)
          .values({
            storageKey: row.storageKey,
            workspaceId: workspace.id,
            screenshotId: row.id,
            reason,
            createdAt: pass.now,
          })
          .onConflictDoNothing({ target: captureImagePurges.storageKey });
        await tx
          .update(timeEntryScreenshots)
          .set({ storageKey: purgedStorageKey(row.storageKey, row.id), imagePurgedAt: pass.now })
          .where(and(inWorkspace(timeEntryScreenshots), eq(timeEntryScreenshots.id, row.id)));
      }
      return rows.length;
    });
    report.detached += detached;
    detachedHere += detached;
    if (detached < limit) return;
  }
}

async function countRows(where: SQL): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(timeEntryScreenshots)
    .where(where);
  return row?.count ?? 0;
}

/**
 * Queued keys whose wait is over. A row deleted by a cascade waits 7 days from
 * its deletion; a detached row already waited before it was detached.
 */
function dueQueueItems(pass: Pass): SQL {
  const detached = ne(captureImagePurges.reason, "row-deleted" satisfies CaptureImagePurgeReason);
  return pass.marginSpent ? or(detached, lte(captureImagePurges.createdAt, pass.waitedSince))! : detached;
}

async function deleteQueuedImages(
  pass: Pass,
  report: CaptureImagePurgeReport,
  blocked: Map<string, number>
): Promise<void> {
  // Keys of a Workspace under Legal Hold are counted and never claimed: they
  // would otherwise head every pass and spend the budget of the other Workspaces.
  const heldAtStart = (
    await db.select({ id: workspaces.id }).from(workspaces).where(isNotNull(workspaces.legalHoldAt))
  ).map((workspace) => workspace.id);
  if (heldAtStart.length > 0) {
    const waiting = await db
      .select({ workspaceId: captureImagePurges.workspaceId, images: sql<number>`count(*)::int` })
      .from(captureImagePurges)
      .where(and(dueQueueItems(pass), inArray(captureImagePurges.workspaceId, heldAtStart)))
      .groupBy(captureImagePurges.workspaceId);
    for (const { workspaceId, images } of waiting) {
      blocked.set(workspaceId, (blocked.get(workspaceId) ?? 0) + images);
    }
  }

  // Seen once per pass: a key storage refused, or one whose Workspace was put
  // under Legal Hold since the pass began, is not picked again until the next.
  const seen: string[] = [];
  let handled = 0;

  while (handled < pass.maxImages) {
    const limit = Math.min(pass.batchSize, pass.maxImages - handled);
    const claimed = await db.transaction(async (tx) => {
      const items = await tx
        .select()
        .from(captureImagePurges)
        .where(
          and(
            dueQueueItems(pass),
            heldAtStart.length > 0 ? notInArray(captureImagePurges.workspaceId, heldAtStart) : undefined,
            seen.length > 0 ? notInArray(captureImagePurges.id, seen) : undefined
          )
        )
        .orderBy(asc(captureImagePurges.attempts), asc(captureImagePurges.createdAt), asc(captureImagePurges.id))
        .limit(limit)
        .for("update", { skipLocked: true });
      if (items.length === 0) return 0;

      // Shared lock, as in the detach step. A deleted Workspace has no row and no Legal Hold.
      const held = new Set(
        (
          await tx
            .select({ id: workspaces.id, legalHoldAt: workspaces.legalHoldAt })
            .from(workspaces)
            .where(inArray(workspaces.id, Array.from(new Set(items.map((item) => item.workspaceId)))))
            .for("share")
        )
          .filter((workspace) => workspace.legalHoldAt !== null)
          .map((workspace) => workspace.id)
      );

      for (const item of items) {
        seen.push(item.id);
        if (held.has(item.workspaceId)) {
          blocked.set(item.workspaceId, (blocked.get(item.workspaceId) ?? 0) + 1);
          continue;
        }
        try {
          const inUse = await captureImageStillUsed(item.storageKey, pass.storage, db);
          if (!inUse) await pass.storage.delete(objectRefFromEntityPath(item.storageKey));
          // A savepoint: a write the database refuses is undone alone, and the
          // rest of the batch, whose objects are already gone, still commits.
          // The item stays queued; the next pass finds the object gone, which
          // storage counts as deleted, and records it then.
          await tx.transaction(async (savepoint) => {
            if (!inUse) {
              await recordErasure(
                {
                  workspaceId: item.workspaceId,
                  resourceType: CAPTURE_IMAGE_RESOURCE,
                  resourceId: item.screenshotId,
                  storageKey: item.storageKey,
                  reason: item.reason,
                  erasedAt: pass.now,
                },
                savepoint
              );
            }
            await savepoint.delete(captureImagePurges).where(eq(captureImagePurges.id, item.id));
          });
          if (inUse) {
            report.keptInUse += 1;
            logInfo("capture-image-purge.kept-in-use", {
              workspaceId: item.workspaceId,
              screenshotId: item.screenshotId,
            });
          } else {
            report.purged += 1;
          }
        } catch (error) {
          report.failed += 1;
          logError("capture-image-purge.delete-failed", error, {
            workspaceId: item.workspaceId,
            screenshotId: item.screenshotId,
          });
          await tx
            .update(captureImagePurges)
            .set({
              attempts: sql`${captureImagePurges.attempts} + 1`,
              lastError: (error instanceof Error ? error.message : String(error)).slice(0, 500),
            })
            .where(eq(captureImagePurges.id, item.id));
        }
      }
      return items.length;
    });
    handled += claimed;
    if (claimed < limit) return;
  }
}

/** The lease that keeps one pass an hour across every instance of the server. */
export const CAPTURE_IMAGE_PURGE_LEASE = "capture-image-purge";
export const CAPTURE_IMAGE_PURGE_INTERVAL_MS = 60 * 60_000;
const LEASE_TTL_MS = 55 * 60_000;

/**
 * The hourly tick of the HTTP process. The switch is read before the lease is
 * taken, so a deployment with the purge off writes nothing at all.
 */
export async function runScheduledCaptureImagePurge(
  holderId: string,
  now: Date = new Date()
): Promise<CaptureImagePurgeReport | null> {
  const from = captureImagePurgeFrom();
  if (!from || from.getTime() > now.getTime()) return null;
  if (!(await tryAcquireLease(CAPTURE_IMAGE_PURGE_LEASE, holderId, LEASE_TTL_MS, now))) return null;
  return runCaptureImagePurgePass({ now });
}
