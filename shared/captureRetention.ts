/**
 * Capture image retention (#68): the rules both the server and the screens
 * read. A capture's image leaves storage when the capture was deleted or is
 * older than the Workspace keeps images; the capture itself stays.
 */

import type { CaptureRetentionMonths } from "./schema";

/**
 * The safety margin before anything is removed from storage: after a deletion,
 * after the row's parent is deleted, and after the retention period is
 * shortened. It is not shown to Members and there is no restore button.
 */
export const CAPTURE_PURGE_MARGIN_DAYS = 7;

/** Said wherever a capture's image has left storage: the tile, the viewer, the image route's answer. */
export const IMAGE_NO_LONGER_KEPT = "Image no longer kept";

/** What the Erasure Journal calls a capture's image. */
export const CAPTURE_IMAGE_RESOURCE = "capture_image";

/**
 * Why an image left storage, as the purge queue and the Erasure Journal record
 * it. `no-row` is an image no capture row named (the operator script).
 */
export type CaptureImagePurgeReason = "deleted" | "expired" | "row-deleted" | "no-row";

const DAY_MS = 86_400_000;

export function afterPurgeMargin(from: Date): Date {
  return new Date(from.getTime() + CAPTURE_PURGE_MARGIN_DAYS * DAY_MS);
}

/** What `org_settings` records about the retention period. `null` months is "never". */
export interface RetentionSetting {
  months: CaptureRetentionMonths | null;
  shortenedAt: Date | null;
  previousMonths: number | null;
}

/** The first instant the chosen period applies; null when it already does. */
export function retentionChangeAppliesAt(setting: RetentionSetting, now: Date): Date | null {
  if (!setting.shortenedAt) return null;
  const appliesAt = afterPurgeMargin(setting.shortenedAt);
  return now.getTime() < appliesAt.getTime() ? appliesAt : null;
}

/**
 * The period images are purged under right now. A shortened period waits out
 * the margin: until then the previous one stays in force.
 */
export function enforcedRetentionMonths(setting: RetentionSetting, now: Date): number | null {
  return retentionChangeAppliesAt(setting, now) ? setting.previousMonths : setting.months;
}

/** Whether `a` keeps images for less time than `b`. "Never" is the longest. */
export function isShorterRetention(a: number | null, b: number | null): boolean {
  return a !== null && (b === null || a < b);
}

/**
 * The setting after someone chooses `next`. Shorter than what is in force:
 * the margin starts now. The same or longer: it applies at once, which also
 * takes back a shortening that was still waiting.
 */
export function retentionAfterChange(
  setting: RetentionSetting,
  next: CaptureRetentionMonths | null,
  now: Date
): RetentionSetting {
  const inForce = enforcedRetentionMonths(setting, now);
  if (isShorterRetention(next, inForce)) {
    return { months: next, shortenedAt: now, previousMonths: inForce };
  }
  return { months: next, shortenedAt: null, previousMonths: null };
}

/** Captures taken before this instant are older than `months`. Calendar months, in UTC. */
export function retentionCutoff(months: number, now: Date): Date {
  const cutoff = new Date(now.getTime());
  const day = cutoff.getUTCDate();
  cutoff.setUTCDate(1);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - months);
  const lastDay = new Date(Date.UTC(cutoff.getUTCFullYear(), cutoff.getUTCMonth() + 1, 0)).getUTCDate();
  cutoff.setUTCDate(Math.min(day, lastDay));
  return cutoff;
}

const PURGED_PREFIX = "purged/";

/**
 * What a capture row's `storage_key` becomes once its image is gone. It names
 * no object and is not `pending-…`, so the capture still counts as uploaded.
 * A Device capture keeps `agent-screenshots` in it: the Activity list tells
 * Device captures from web ones by that word.
 */
export function purgedStorageKey(storageKey: string, screenshotId: string): string {
  const source = storageKey.includes("agent-screenshots") ? "agent-screenshots" : "web";
  return `${PURGED_PREFIX}${source}/${screenshotId}`;
}

export function isPurgedStorageKey(storageKey: string): boolean {
  return storageKey.startsWith(PURGED_PREFIX);
}
