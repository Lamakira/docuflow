/**
 * legal-hold.ts - put a Workspace under Legal Hold, or lift it (#68).
 *
 *   npm run workspace:legal-hold -- --list
 *   npm run workspace:legal-hold -- --set <workspace id> --by <email>
 *   npm run workspace:legal-hold -- --lift <workspace id> --by <email>
 *
 * While a Workspace is under Legal Hold no capture image of it leaves storage:
 * not a deleted one, not an expired one, not one whose Time Entry or Project
 * was deleted. Each blocked purge pass says so in the logs
 * (`capture-image-purge.legal-hold-blocked`). The Workspace cannot be deleted
 * either. There is no screen for this; the Workspace is not told.
 *
 * `--by` names who decided: the email of a Platform Staff member, or else of a
 * User. The Audit Event of the Workspace carries them as its author. An email
 * nobody has is refused.
 *
 * Setting waits for a purge batch that is already running on that Workspace to
 * finish; once this command returns, nothing more of it is removed.
 *
 * Runs as the database owner (`DATABASE_MIGRATE_URL`, else `DATABASE_URL`).
 * Idempotent: setting a hold that is set, or lifting one that is not, changes
 * nothing and writes no Audit Event.
 */

import { eq, isNotNull, sql } from "drizzle-orm";
import { auditEvents, platformStaff, users, workspaces } from "../shared/schema";
import { flagValue } from "./lib/args";
import { openDb, type Report, type ScriptDb } from "./lib/db";
import { isEntryPoint } from "./lib/entrypoint";

export interface LegalHoldChange {
  workspaceId: string;
  /** Email of the Platform Staff member, or User, who decided. */
  by: string;
  now?: Date;
}

type Author = { actorKind: "platform_staff" | "user"; actorId: string };

async function authorOf(db: ScriptDb, email: string): Promise<Author> {
  const wanted = email.trim().toLowerCase();
  if (!wanted) throw new Error("--by needs the email of who decided");
  const [staff] = await db
    .select({ id: platformStaff.id })
    .from(platformStaff)
    .where(sql`lower(${platformStaff.email}) = ${wanted}`)
    .limit(1);
  if (staff) return { actorKind: "platform_staff", actorId: staff.id };
  const [user] = await db
    .select({ id: users.id })
    .from(users)
    .where(sql`lower(${users.email}) = ${wanted}`)
    .limit(1);
  if (user) return { actorKind: "user", actorId: user.id };
  throw new Error("--by names no Platform Staff member and no User. Nothing was changed.");
}

async function change(
  db: ScriptDb,
  { workspaceId, by, now = new Date() }: LegalHoldChange,
  hold: boolean,
  report: Report
): Promise<boolean> {
  const author = await authorOf(db, by);
  return db.transaction(async (tx) => {
    const [workspace] = await tx
      .select({ id: workspaces.id, legalHoldAt: workspaces.legalHoldAt })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .for("update");
    if (!workspace) throw new Error(`No Workspace has the id ${workspaceId}. Nothing was changed.`);
    if ((workspace.legalHoldAt !== null) === hold) {
      report(
        hold
          ? `Workspace ${workspaceId} is already under Legal Hold since ${workspace.legalHoldAt!.toISOString()}.`
          : `Workspace ${workspaceId} is not under Legal Hold.`
      );
      return false;
    }
    await tx
      .update(workspaces)
      .set({ legalHoldAt: hold ? now : null })
      .where(eq(workspaces.id, workspaceId));
    await tx.insert(auditEvents).values({
      workspaceId,
      ...author,
      action: hold ? "workspace.legal_hold_set" : "workspace.legal_hold_lifted",
      resourceType: "workspaces",
      resourceId: workspaceId,
      payload: hold ? {} : { heldSince: workspace.legalHoldAt!.toISOString() },
    });
    report(hold ? `Workspace ${workspaceId} is under Legal Hold.` : `Legal Hold lifted from Workspace ${workspaceId}.`);
    return true;
  });
}

/** Returns whether anything changed. */
export function setLegalHold(db: ScriptDb, input: LegalHoldChange, report: Report = () => {}): Promise<boolean> {
  return change(db, input, true, report);
}

/** Returns whether anything changed. */
export function liftLegalHold(db: ScriptDb, input: LegalHoldChange, report: Report = () => {}): Promise<boolean> {
  return change(db, input, false, report);
}

export async function listLegalHolds(db: ScriptDb): Promise<{ id: string; legalHoldAt: Date }[]> {
  const rows = await db
    .select({ id: workspaces.id, legalHoldAt: workspaces.legalHoldAt })
    .from(workspaces)
    .where(isNotNull(workspaces.legalHoldAt))
    .orderBy(workspaces.legalHoldAt);
  return rows.map((row) => ({ id: row.id, legalHoldAt: row.legalHoldAt! }));
}

if (isEntryPoint(import.meta.url)) {
  const argv = process.argv.slice(2);
  const { db, close } = openDb();
  const run = async () => {
    const set = flagValue(argv, "--set", "a Workspace id");
    const lift = flagValue(argv, "--lift", "a Workspace id");
    if (argv.includes("--list")) {
      const held = await listLegalHolds(db);
      if (held.length === 0) console.log("No Workspace is under Legal Hold.");
      for (const { id, legalHoldAt } of held) console.log(`${id}  since ${legalHoldAt.toISOString()}`);
      return;
    }
    if (Boolean(set) === Boolean(lift)) throw new Error("Give one of --list, --set <workspace id>, --lift <workspace id>");
    const by = flagValue(argv, "--by", "the email of who decided");
    if (!by) throw new Error("--by is required: the email of who decided");
    const log: Report = (message) => console.log(message);
    if (set) await setLegalHold(db, { workspaceId: set, by }, log);
    else await liftLegalHold(db, { workspaceId: lift!, by }, log);
  };
  run()
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    })
    .finally(() => close());
}
