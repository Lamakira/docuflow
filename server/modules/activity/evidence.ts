/**
 * Activity Evidence — screenshots and agent activity events (#118).
 * Stored and queried here. Project and task provenance come from the Time
 * Entry the evidence is attached to. Evidence is not turned into scores.
 */

import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, or, sql, type SQL } from "drizzle-orm";
import {
  agentActivityEvents,
  agentProcessedBatches,
  auditEvents,
  companyDocuments,
  crmClients,
  crmProjects,
  files,
  objectUploadSlots,
  projects,
  tasks,
  timeEntries,
  timeEntryScreenshots,
  timeEntryScreenshotTimers,
  timerCommands,
  users,
  type DocumentPerson,
  type InsertTimeEntryScreenshot,
  type TimeEntryScreenshot,
} from "@shared/schema";
import { DEFAULT_LOW_ACTIVITY_THRESHOLD_PERCENT, SIMILAR_MAX_HAMMING_DISTANCE } from "@shared/activityEvidence";
import { db, type Db } from "../../db";
import { inWorkspace, stampWorkspace } from "../../workspaceContext";
import { timeEntrySpan } from "@shared/timePortion";
import { runningIntervals } from "../time/workedTime";

export type ActivityWriter = Pick<Db, "insert" | "select" | "update" | "delete">;

export interface ActivityEvidence {
  id: string;
  crmProjectId: string;
  timeEntryId: string;
  taskId: string | null;
  storageKey: string;
}

export async function createTimeEntryScreenshot(
  screenshot: InsertTimeEntryScreenshot,
  writer: Pick<Db, "insert"> = db
): Promise<TimeEntryScreenshot> {
  const [result] = await writer
    .insert(timeEntryScreenshots)
    .values(stampWorkspace(screenshot))
    .returning();
  return result;
}

/**
 * A capture is on a Time Entry, or a Project, when it was taken under it:
 * first, or beside other Timers (ADR-0031). The row names one; the others are
 * in `time_entry_screenshot_timers`.
 */
export function captureOnTimeEntry(timeEntryId: string): SQL {
  return sql`(${timeEntryScreenshots.timeEntryId} = ${timeEntryId} OR EXISTS (SELECT 1 FROM "time_entry_screenshot_timers" st WHERE st."screenshot_id" = ${timeEntryScreenshots.id} AND st."time_entry_id" = ${timeEntryId}))`;
}

export function captureOnProject(crmProjectId: string): SQL {
  return sql`(${timeEntryScreenshots.crmProjectId} = ${crmProjectId} OR EXISTS (SELECT 1 FROM "time_entry_screenshot_timers" st WHERE st."screenshot_id" = ${timeEntryScreenshots.id} AND st."crm_project_id" = ${crmProjectId}))`;
}

type AttachWriter = Pick<Db, "insert" | "select">;

/**
 * Attaches a new capture to every other Timer of the Member running when it
 * was taken (ADR-0031), so it shows in each Project's activity. Read from
 * `capturedAt`, not from what runs now: a queued upload arrives late. A Timer
 * paused at that moment is not running.
 */
export async function attachOtherRunningTimers(capture: TimeEntryScreenshot, writer: AttachWriter = db): Promise<void> {
  const takenAt = capture.capturedAt;
  const candidates = await writer
    .select()
    .from(timeEntries)
    .where(and(
      eq(timeEntries.userId, capture.userId),
      ne(timeEntries.id, capture.timeEntryId),
      eq(timeEntries.provenance, "command"),
      lte(timeEntries.startTime, takenAt),
      or(isNull(timeEntries.endTime), gte(timeEntries.endTime, takenAt)),
      inWorkspace(timeEntries),
    ));
  if (candidates.length === 0) return;
  const commands = await writer
    .select({ timeEntryId: timerCommands.timeEntryId, kind: timerCommands.kind, at: timerCommands.claimedEffectiveAt })
    .from(timerCommands)
    .where(and(inArray(timerCommands.timeEntryId, candidates.map((entry) => entry.id)), inWorkspace(timerCommands)))
    .orderBy(asc(timerCommands.claimedEffectiveAt), asc(timerCommands.receivedAt), asc(timerCommands.sequence));
  const now = new Date();
  const running = candidates.filter((entry) => {
    const own = commands.filter((command) => command.timeEntryId === entry.id);
    return runningIntervals(timeEntrySpan(entry, now), own).some(
      ({ start, end }) => start <= takenAt.getTime() && takenAt.getTime() <= end,
    );
  });
  if (running.length === 0) return;
  await writer
    .insert(timeEntryScreenshotTimers)
    .values(running.map((entry) => stampWorkspace({
      screenshotId: capture.id,
      timeEntryId: entry.id,
      crmProjectId: entry.crmProjectId,
    })))
    .onConflictDoNothing();
}

export async function getTimeEntryScreenshotById(
  id: string
): Promise<TimeEntryScreenshot | undefined> {
  const [screenshot] = await db
    .select()
    .from(timeEntryScreenshots)
    .where(and(eq(timeEntryScreenshots.id, id), inWorkspace(timeEntryScreenshots)));
  return screenshot;
}

export type ScreenshotListOptions = {
  timeEntryId?: string;
  userId?: string;
  crmProjectId?: string;
  startDate?: Date;
  endDate?: Date;
  limit?: number;
  offset?: number;
  /** Keep low-activity captures only (#341), judged against `lowActivityThresholdPercent`. */
  lowActivityOnly?: boolean;
  /** The Workspace's Tracking Policy threshold; the default when absent. */
  lowActivityThresholdPercent?: number;
  /** Keep captures Similar to the previous capture of the same Member only (#341). */
  similarOnly?: boolean;
};

export type ListedScreenshot = Pick<
  TimeEntryScreenshot,
  | "id"
  | "userId"
  | "timeEntryId"
  | "crmProjectId"
  | "capturedAt"
  | "keyboardActivityPercent"
  | "mouseActivityPercent"
  | "keyboardCount"
  | "mouseCount"
  /** v1's Identical filter reads it. */
  | "contentHash"
  /** Set once the image has left storage (#68): there is nothing to request. */
  | "imagePurgedAt"
> & {
  /** Within SIMILAR_MAX_HAMMING_DISTANCE of the same Member's previous live capture. */
  similarToPrevious: boolean;
  entryDuration: number;
  entryIdleTime: number;
  source: "device" | "web";
  user: DocumentPerson | null;
  projectName: string | null;
  clientName: string | null;
  /** The Task's name, else the Time Entry's description. */
  taskName: string | null;
};

export type ScreenshotList = {
  data: ListedScreenshot[];
  /** Captures matching every filter, the two lenses included: what paging walks. */
  total: number;
  /** Over the same period and facets, before the two lenses apply. */
  counts: { lowActivity: number; similar: number };
};

/**
 * SQL twin of `isLowActivityCapture` (shared/activityEvidence.ts): both metrics
 * recorded and both strictly below the threshold; a capture without metrics is
 * never low. A test holds the two to the same answers.
 */
export function lowActivityPredicate(thresholdPercent: number): SQL {
  return sql`(${timeEntryScreenshots.keyboardActivityPercent} IS NOT NULL
    AND ${timeEntryScreenshots.mouseActivityPercent} IS NOT NULL
    AND ${timeEntryScreenshots.keyboardActivityPercent} < ${thresholdPercent}
    AND ${timeEntryScreenshots.mouseActivityPercent} < ${thresholdPercent})`;
}

/**
 * SQL twin of `isSimilarFingerprint` against the same Member's previous live
 * capture: same Workspace and user, strictly earlier, not deleted, uploaded —
 * whatever its project, and even before the requested period. The Hamming
 * distance is the bit count of the XOR of the two 64-bit fingerprints. A missing
 * fingerprint on either side is never Similar.
 */
export function similarToPreviousPredicate(): SQL {
  const hex = "^[0-9a-f]{16}$";
  return sql`COALESCE((
    SELECT bit_count(('x' || ${timeEntryScreenshots.perceptualHash})::bit(64) # ('x' || prev.perceptual_hash)::bit(64))
      <= ${SIMILAR_MAX_HAMMING_DISTANCE}
    FROM time_entry_screenshots prev
    WHERE prev.workspace_id = ${timeEntryScreenshots.workspaceId}
      AND prev.user_id = ${timeEntryScreenshots.userId}
      AND prev.captured_at < ${timeEntryScreenshots.capturedAt}
      AND prev.deleted_at IS NULL
      AND prev.storage_key NOT LIKE 'pending-%'
    ORDER BY prev.captured_at DESC
    LIMIT 1
  ), false) AND ${timeEntryScreenshots.perceptualHash} ~ ${hex}`;
}

/** Whether a capture, a File or a Document of this Workspace already names the object. */
export async function isStoredObjectNamed(objectPath: string): Promise<boolean> {
  const [named] = await db
    .select({ id: timeEntryScreenshots.id })
    .from(timeEntryScreenshots)
    .where(and(inWorkspace(timeEntryScreenshots), eq(timeEntryScreenshots.storageKey, objectPath)))
    .union(
      db.select({ id: files.id }).from(files).where(and(inWorkspace(files), eq(files.storagePath, objectPath)))
    )
    .union(
      db
        .select({ id: companyDocuments.id })
        .from(companyDocuments)
        .where(and(inWorkspace(companyDocuments), eq(companyDocuments.storagePath, objectPath)))
    )
    .limit(1);
  return named !== undefined;
}

/**
 * Uses up the upload this User was handed for a web capture: only a key minted
 * for them, not expired and not used yet, can become a capture, and once. A key
 * learned elsewhere never opens someone else's object, in any Workspace.
 */
export async function claimWebCaptureUpload(objectPath: string, userId: string): Promise<boolean> {
  const claimed = await db
    .update(objectUploadSlots)
    .set({ finalizedAt: new Date() })
    .where(
      and(
        inWorkspace(objectUploadSlots),
        eq(objectUploadSlots.objectPath, objectPath),
        eq(objectUploadSlots.createdById, userId),
        isNull(objectUploadSlots.finalizedAt),
        gt(objectUploadSlots.expiresAt, new Date())
      )
    )
    .returning({ id: objectUploadSlots.id });
  return claimed.length > 0;
}

export async function getTimeEntryScreenshots(options: ScreenshotListOptions): Promise<ScreenshotList> {
  const conditions = [inWorkspace(timeEntryScreenshots)];
  if (options.timeEntryId) conditions.push(captureOnTimeEntry(options.timeEntryId));
  if (options.userId) conditions.push(eq(timeEntryScreenshots.userId, options.userId));
  if (options.crmProjectId) conditions.push(captureOnProject(options.crmProjectId));
  if (options.startDate) conditions.push(gte(timeEntryScreenshots.capturedAt, options.startDate));
  if (options.endDate) conditions.push(lte(timeEntryScreenshots.capturedAt, options.endDate));
  conditions.push(sql`${timeEntryScreenshots.storageKey} NOT LIKE 'pending-%'`);
  conditions.push(isNull(timeEntryScreenshots.deletedAt));

  const low = lowActivityPredicate(options.lowActivityThresholdPercent ?? DEFAULT_LOW_ACTIVITY_THRESHOLD_PERCENT);
  const similar = similarToPreviousPredicate();

  const base = and(...conditions);
  const lensConditions = [...conditions];
  if (options.lowActivityOnly) lensConditions.push(low);
  if (options.similarOnly) lensConditions.push(similar);
  const where = and(...lensConditions);
  const limit = options.limit ?? 50;
  const offset = options.offset ?? 0;

  const [data, totalResult, countsResult] = await Promise.all([
    db
      .select({
        id: timeEntryScreenshots.id,
        userId: timeEntryScreenshots.userId,
        timeEntryId: timeEntryScreenshots.timeEntryId,
        crmProjectId: timeEntryScreenshots.crmProjectId,
        capturedAt: timeEntryScreenshots.capturedAt,
        keyboardActivityPercent: timeEntryScreenshots.keyboardActivityPercent,
        mouseActivityPercent: timeEntryScreenshots.mouseActivityPercent,
        keyboardCount: timeEntryScreenshots.keyboardCount,
        mouseCount: timeEntryScreenshots.mouseCount,
        contentHash: timeEntryScreenshots.contentHash,
        // Set once the image has left storage (#68): the tile stays, without its image.
        imagePurgedAt: timeEntryScreenshots.imagePurgedAt,
        similarToPrevious: sql<boolean>`(${similar})`,
        entryDuration: sql<number>`coalesce(${timeEntries.duration}, 0)`,
        entryIdleTime: sql<number>`coalesce(${timeEntries.idleTime}, 0)`,
        source: sql<"device" | "web">`case when ${timeEntryScreenshots.storageKey} like '%agent-screenshots%' then 'device' else 'web' end`,
        user: {
          id: users.id,
          email: users.email,
          firstName: users.firstName,
          lastName: users.lastName,
          profileImageUrl: users.profileImageUrl,
        },
        projectName: projects.name,
        clientName: crmClients.name,
        taskName: sql<string | null>`coalesce(${tasks.name}, nullif(btrim(${timeEntries.description}), ''))`,
      })
      .from(timeEntryScreenshots)
      .leftJoin(timeEntries, and(eq(timeEntries.id, timeEntryScreenshots.timeEntryId), inWorkspace(timeEntries)))
      .leftJoin(tasks, and(eq(tasks.id, timeEntries.taskId), inWorkspace(tasks)))
      .leftJoin(crmProjects, and(eq(crmProjects.id, timeEntryScreenshots.crmProjectId), inWorkspace(crmProjects)))
      .leftJoin(projects, and(eq(projects.id, crmProjects.projectId), inWorkspace(projects)))
      .leftJoin(crmClients, and(eq(crmClients.id, crmProjects.clientId), inWorkspace(crmClients)))
      .leftJoin(users, eq(users.id, timeEntryScreenshots.userId))
      .where(where)
      .orderBy(desc(timeEntryScreenshots.capturedAt), desc(timeEntryScreenshots.id))
      .limit(limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(timeEntryScreenshots)
      .where(where),
    db
      .select({
        lowActivity: sql<number>`(count(*) FILTER (WHERE ${low}))::int`,
        similar: sql<number>`(count(*) FILTER (WHERE ${similar}))::int`,
      })
      .from(timeEntryScreenshots)
      .where(base),
  ]);

  return {
    data: data.map((row) => ({ ...row, similarToPrevious: row.similarToPrevious === true })),
    total: totalResult[0]?.count ?? 0,
    counts: {
      lowActivity: countsResult[0]?.lowActivity ?? 0,
      similar: countsResult[0]?.similar ?? 0,
    },
  };
}

export async function updateTimeEntryScreenshot(
  id: string,
  data: { storageKey: string; contentHash?: string; perceptualHash?: string | null },
  writer: Pick<Db, "update"> = db
): Promise<TimeEntryScreenshot | undefined> {
  const [result] = await writer
    .update(timeEntryScreenshots)
    .set({ storageKey: data.storageKey, ...(data.contentHash ? { contentHash: data.contentHash } : {}),
      ...(data.perceptualHash ? { perceptualHash: data.perceptualHash } : {}),
    })
    // Never a row whose image has left storage (#68): an upload retried while
    // the purge runs must not make the row name an object again.
    .where(
      and(
        eq(timeEntryScreenshots.id, id),
        inWorkspace(timeEntryScreenshots),
        isNull(timeEntryScreenshots.imagePurgedAt)
      )
    )
    .returning();
  return result;
}

export async function deleteTimeEntryScreenshot(id: string): Promise<void> {
  await db
    .delete(timeEntryScreenshots)
    .where(and(eq(timeEntryScreenshots.id, id), inWorkspace(timeEntryScreenshots)));
}

export async function softDeleteTimeEntryScreenshot(
  id: string,
  deletedBy: string,
  reason?: string
): Promise<TimeEntryScreenshot | undefined> {
  const [existing] = await db
    .select({ deletedAt: timeEntryScreenshots.deletedAt })
    .from(timeEntryScreenshots)
    .where(and(eq(timeEntryScreenshots.id, id), inWorkspace(timeEntryScreenshots)));
  if (!existing || existing.deletedAt !== null) return undefined;

  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(timeEntryScreenshots)
      .set({
        deletedAt: new Date(),
        deletedBy,
        deleteReason: reason ?? null,
      })
      .where(and(eq(timeEntryScreenshots.id, id), inWorkspace(timeEntryScreenshots), isNull(timeEntryScreenshots.deletedAt)))
      .returning();
    if (!updated) return undefined;
    // The image leaves storage 7 days later (#68), so the deletion names its
    // author. Identifiers only: the typed reason stays on the row.
    await tx.insert(auditEvents).values(
      stampWorkspace({
        actorKind: "user" as const,
        actorId: deletedBy,
        action: "capture.deleted",
        resourceType: "time_entry_screenshots",
        resourceId: id,
        payload: { timeEntryId: updated.timeEntryId, capturedByUserId: updated.userId },
      }),
    );
    return updated;
  });
}

/**
 * Captures whose image is still in storage and was taken before `olderThan`,
 * and on or after `keptFrom` when given (#68). Deleted captures are left out:
 * their image goes whatever the retention period is.
 */
export async function countStoredImagesTakenBefore(olderThan: Date, keptFrom?: Date | null): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(timeEntryScreenshots)
    .where(
      and(
        inWorkspace(timeEntryScreenshots),
        isNull(timeEntryScreenshots.deletedAt),
        isNull(timeEntryScreenshots.imagePurgedAt),
        sql`${timeEntryScreenshots.storageKey} LIKE '/objects/%'`,
        lt(timeEntryScreenshots.capturedAt, olderThan),
        keptFrom ? gte(timeEntryScreenshots.capturedAt, keptFrom) : undefined,
      ),
    );
  return row?.count ?? 0;
}

/** A Member's tombstoned captures since a date: the agent drops its local copies of them. */
export async function listDeletedScreenshotsForUser(
  userId: string,
  since: Date,
  limit = 1000
): Promise<{ id: string; capturedAt: Date }[]> {
  return db
    .select({ id: timeEntryScreenshots.id, capturedAt: timeEntryScreenshots.capturedAt })
    .from(timeEntryScreenshots)
    .where(and(
      eq(timeEntryScreenshots.userId, userId),
      isNotNull(timeEntryScreenshots.deletedAt),
      gte(timeEntryScreenshots.capturedAt, since),
      inWorkspace(timeEntryScreenshots)
    ))
    .orderBy(desc(timeEntryScreenshots.capturedAt))
    .limit(limit);
}

export async function getActivityEvidence(id: string): Promise<ActivityEvidence | undefined> {
  const [row] = await db
    .select({
      id: timeEntryScreenshots.id,
      crmProjectId: timeEntryScreenshots.crmProjectId,
      timeEntryId: timeEntryScreenshots.timeEntryId,
      taskId: timeEntries.taskId,
      storageKey: timeEntryScreenshots.storageKey,
    })
    .from(timeEntryScreenshots)
    .innerJoin(timeEntries, eq(timeEntryScreenshots.timeEntryId, timeEntries.id))
    .where(and(eq(timeEntryScreenshots.id, id), inWorkspace(timeEntryScreenshots)));
  return row;
}

export async function isAgentBatchProcessed(batchId: string): Promise<boolean> {
  const [result] = await db
    .select()
    .from(agentProcessedBatches)
    .where(and(eq(agentProcessedBatches.batchId, batchId), inWorkspace(agentProcessedBatches)));
  return !!result;
}

export async function markAgentBatchProcessed(
  batchId: string,
  deviceId: string,
  eventCount: number,
  writer: Pick<Db, "insert"> = db
): Promise<void> {
  await writer
    .insert(agentProcessedBatches)
    .values(stampWorkspace({ batchId, deviceId, eventCount }));
}

export async function createAgentActivityEvents(
  events: Array<{
    deviceId: string;
    userId: string;
    timeEntryId: string | null;
    batchId: string;
    eventType: string;
    timestamp: Date;
    data?: Record<string, unknown>;
  }>,
  writer: Pick<Db, "insert"> = db
): Promise<void> {
  if (events.length === 0) return;
  await writer.insert(agentActivityEvents).values(events.map((event) => stampWorkspace(event)));
}
