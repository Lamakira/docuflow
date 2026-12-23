/**
 * Asked before a capture's image is deleted (#68), by the purge pass and by
 * the script for images no row names. Kept apart from the pass so the script
 * loads it without loading the scheduler.
 */

import { sql } from "drizzle-orm";
import type { db } from "../../db";
import { objectRefFromEntityPath } from "../../objectStorage";
import type { StoragePort } from "../../storagePort";

/**
 * Whether anything besides the capture that let go of it still uses the
 * object: a row in any Workspace naming the key, or an access policy on the
 * object itself. A capture's image carries no policy; an object that has one
 * is a File's or a Document's.
 */
export async function captureImageStillUsed(
  storageKey: string,
  storage: StoragePort,
  executor: Pick<typeof db, "execute">
): Promise<boolean> {
  const { rows } = await executor.execute(sql`SELECT app_storage_key_in_use(${storageKey}) AS in_use`);
  if ((rows[0] as { in_use?: boolean } | undefined)?.in_use) return true;
  const ref = objectRefFromEntityPath(storageKey);
  return (await storage.exists(ref)) && (await storage.getAclPolicy(ref)) !== null;
}
