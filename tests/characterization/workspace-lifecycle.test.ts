import { beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  accountDeletions,
  auditEvents,
  memberships,
  SEEDED_WORKSPACE_ID,
  notifications,
  users,
  workspaceBilling,
  workspaceRoles,
  workspaces,
} from "../../shared/schema";
import { FakeIdentityProvider } from "../fakes/identityProvider";
import { makeApp } from "../helpers/app";
import { newAgent, promoteToAdmin, registerPlatformStaff, registerUser, setWorkspaceRole } from "../helpers/auth";
import { resetDb, ownerDb } from "../helpers/db";
import { addWorkspaceMembership, plantParallelWorkspace, removeAllMemberships } from "../helpers/workspace";

/**
 * Workspace lifecycle HTTP (#217, Flows 1, 5, 10).
 * Seam: `/api/workspaces`, `/api/workspaces/:id/owner` and `/api/account/deletion`.
 * A User with no Membership cannot enter a Workspace, so these routes read the
 * identity session and never `isAuthenticated`. Errors stay `{ message }`.
 */

async function ownedWorkspaceCount(userId: string): Promise<number> {
  const rows = await ownerDb
    .select({ id: memberships.id })
    .from(memberships)
    .innerJoin(workspaceRoles, eq(workspaceRoles.id, memberships.workspaceRoleId))
    .where(and(eq(memberships.userId, userId), eq(workspaceRoles.slug, "owner")));
  return rows.length;
}

describe("first Workspace creation (#217, Flow 1)", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("lets a User with no Membership create one and become its Owner on a Trial", async () => {
    const app = await makeApp();
    const user = await registerUser(app, { firstName: "Sam" });
    await removeAllMemberships(user.id);

    const empty = await user.agent.get("/api/memberships");
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({
      activeWorkspaceId: null,
      preferredWorkspaceId: null,
      memberships: [],
      // Never held one, as opposed to every Membership archived (Flow 2).
      hasArchivedMemberships: false,
    });

    const created = await user.agent.post("/api/workspaces").send({ name: "  Keystone Studio  " });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      workspaceName: "Keystone Studio",
      workspaceRole: "OWNER",
      condition: "Trial",
    });
    expect(typeof created.body.workspaceId).toBe("string");
    expect(created.body.trialEndsAt).toBeTruthy();

    const [billing] = await ownerDb
      .select()
      .from(workspaceBilling)
      .where(eq(workspaceBilling.workspaceId, created.body.workspaceId));
    expect(billing.billingState).toBe("Trialing");
    expect(billing.planKey).toBe("trial");
    expect(billing.stripeCustomerId).toBeNull();
    expect(billing.stripeSubscriptionId).toBeNull();

    const listed = await user.agent.get("/api/memberships");
    expect(listed.status).toBe(200);
    expect(listed.body.activeWorkspaceId).toBe(created.body.workspaceId);
    expect(listed.body.memberships).toEqual([
      expect.objectContaining({
        workspaceId: created.body.workspaceId,
        workspaceName: "Keystone Studio",
        workspaceRole: "OWNER",
        condition: "Trial",
      }),
    ]);

    // The Workspace is usable at once: the three built-in Roles exist.
    const roles = await ownerDb
      .select({ slug: workspaceRoles.slug })
      .from(workspaceRoles)
      .where(eq(workspaceRoles.workspaceId, created.body.workspaceId));
    expect(roles.map((row) => row.slug).sort()).toEqual(["administrator", "member", "owner"]);

    // And an ordinary Workspace read now works, which it could not before.
    const today = await user.agent.get("/api/crm/projects?pageSize=1");
    expect(today.status).toBe(200);
  });

  it("refuses an anonymous caller and an empty name with { message }", async () => {
    const app = await makeApp();
    const user = await registerUser(app);
    await removeAllMemberships(user.id);

    const anonymous = await newAgent(app).post("/api/workspaces").send({ name: "Keystone" });
    expect(anonymous.status).toBe(401);
    expect(anonymous.body).toEqual({ message: "Unauthorized" });

    const blank = await user.agent.post("/api/workspaces").send({ name: "   " });
    expect(blank.status).toBe(400);
    expect(blank.body.message).toMatch(/name/i);
    expect(blank.body).not.toHaveProperty("type");
  });

  it("says whether the User belongs nowhere or has been archived out of everywhere", async () => {
    const app = await makeApp();
    const archived = await registerUser(app);
    await ownerDb
      .update(memberships)
      .set({ archivedAt: new Date() })
      .where(eq(memberships.userId, archived.id));

    const listed = await archived.agent.get("/api/memberships");
    expect(listed.status).toBe(200);
    expect(listed.body).toEqual({
      activeWorkspaceId: null,
      preferredWorkspaceId: null,
      memberships: [],
      hasArchivedMemberships: true,
    });

    // The account is fine — creating a Workspace is still open to them.
    expect((await archived.agent.post("/api/workspaces").send({ name: "Fresh Start" })).status).toBe(201);
  });

  it("does not force a User who already holds a Membership through creation", async () => {
    const app = await makeApp();
    const user = await registerUser(app);

    const listed = await user.agent.get("/api/memberships");
    expect(listed.body.memberships.length).toBeGreaterThan(0);
    expect(listed.body.activeWorkspaceId).not.toBeNull();

    // Creating another is still allowed — it is a choice, not a gate.
    const created = await user.agent.post("/api/workspaces").send({ name: "Second" });
    expect(created.status).toBe(201);
  });
});

describe("account deletion is guided and reversible (#217, Flow 10)", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("states the precondition and refuses to start while a Workspace is owned", async () => {
    const app = await makeApp();
    const owner = await registerUser(app, { firstName: "Sam" });
    await setWorkspaceRole(owner.id, "owner");
    const colleague = await registerUser(app, { firstName: "Dana" });

    const state = await owner.agent.get("/api/account/deletion");
    expect(state.status).toBe(200);
    expect(state.body.gracePeriodDays).toBeGreaterThan(0);
    expect(state.body.scheduled).toBeNull();
    expect(state.body.ownedWorkspaces).toHaveLength(1);
    expect(state.body.ownedWorkspaces[0]).toMatchObject({ otherActiveMembers: 1 });
    expect(state.body.ownedWorkspaces[0].members).toEqual([
      expect.objectContaining({ userId: colleague.id }),
    ]);

    const refused = await owner.agent.post("/api/account/deletion");
    expect(refused.status).toBe(409);
    expect(refused.body.message).toMatch(/transfer|delete/i);
    expect(refused.body).not.toHaveProperty("type");
  });

  it("transfers ownership, then starts a cancelable grace window", async () => {
    const app = await makeApp();
    const owner = await registerUser(app, { firstName: "Sam" });
    await setWorkspaceRole(owner.id, "owner");
    const colleague = await registerUser(app, { firstName: "Dana" });
    const workspaceId = (await owner.agent.get("/api/memberships")).body.activeWorkspaceId;

    const transferred = await owner.agent
      .post(`/api/workspaces/${workspaceId}/owner`)
      .send({ userId: colleague.id });
    expect(transferred.status).toBe(200);
    expect(transferred.body).toMatchObject({ workspaceId, ownerUserId: colleague.id });
    expect(await ownedWorkspaceCount(owner.id)).toBe(0);
    expect(await ownedWorkspaceCount(colleague.id)).toBe(1);

    const started = await owner.agent.post("/api/account/deletion");
    expect(started.status).toBe(201);
    expect(new Date(started.body.completesAt).getTime()).toBeGreaterThan(
      new Date(started.body.requestedAt).getTime(),
    );

    const again = await owner.agent.post("/api/account/deletion");
    expect(again.status).toBe(409);

    const state = await owner.agent.get("/api/account/deletion");
    expect(state.body.scheduled).toMatchObject({ completesAt: started.body.completesAt });

    const canceled = await owner.agent.delete("/api/account/deletion");
    expect(canceled.status).toBe(200);
    expect(canceled.body).toEqual({ scheduled: null });

    const after = await owner.agent.get("/api/account/deletion");
    expect(after.body.scheduled).toBeNull();
    // The account itself is untouched by a canceled window.
    expect((await owner.agent.get("/api/auth/user")).body.email).toBe(owner.email);
  });

  it("deletes a Workspace only when its Owner is the last Member, and only on the typed name", async () => {
    const app = await makeApp();
    const owner = await registerUser(app, { firstName: "Sam" });
    await setWorkspaceRole(owner.id, "owner");
    const colleague = await registerUser(app);
    const workspaceId = (await owner.agent.get("/api/memberships")).body.activeWorkspaceId;

    const shared = await owner.agent
      .delete(`/api/workspaces/${workspaceId}`)
      .send({ confirmName: "DocuFlow" });
    expect(shared.status).toBe(409);
    expect(shared.body.message).toMatch(/Member/);

    await ownerDb.delete(memberships).where(eq(memberships.userId, colleague.id));

    const mistyped = await owner.agent
      .delete(`/api/workspaces/${workspaceId}`)
      .send({ confirmName: "docuflow" });
    expect(mistyped.status).toBe(400);
    expect(mistyped.body.message).toMatch(/name/i);

    const deleted = await owner.agent
      .delete(`/api/workspaces/${workspaceId}`)
      .send({ confirmName: "DocuFlow" });
    expect(deleted.status).toBe(200);

    const remaining = await ownerDb.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId));
    expect(remaining).toEqual([]);
  });

  it("refuses a Member who is not the Owner of that Workspace", async () => {
    const app = await makeApp();
    const owner = await registerUser(app);
    await setWorkspaceRole(owner.id, "owner");
    const member = await registerUser(app);
    const workspaceId = (await member.agent.get("/api/memberships")).body.activeWorkspaceId;

    const transfer = await member.agent
      .post(`/api/workspaces/${workspaceId}/owner`)
      .send({ userId: owner.id });
    expect(transfer.status).toBe(403);
    expect(transfer.body).toEqual({ message: "Access denied" });

    const remove = await member.agent
      .delete(`/api/workspaces/${workspaceId}`)
      .send({ confirmName: "DocuFlow" });
    expect(remove.status).toBe(403);
  });

  it("keeps the existing admin rule that a User cannot delete their own account", async () => {
    const app = await makeApp();
    const admin = await registerPlatformStaff(app);

    const own = await admin.agent.delete(`/api/admin/users/${admin.id}`);
    expect(own.status).toBe(400);
    expect(own.body).toEqual({ message: "Cannot delete your own account" });
  });
});

describe("the precondition holds for the whole window (#217, Flow 10)", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("refuses to create or receive a Workspace while a deletion is scheduled", async () => {
    const app = await makeApp();
    const leaving = await registerUser(app, { firstName: "Sam" });
    const owner = await registerUser(app, { firstName: "Dana" });
    await setWorkspaceRole(owner.id, "owner");
    const workspaceId = (await owner.agent.get("/api/memberships")).body.activeWorkspaceId;

    expect((await leaving.agent.post("/api/account/deletion")).status).toBe(201);

    const created = await leaving.agent.post("/api/workspaces").send({ name: "Late Arrival" });
    expect(created.status).toBe(409);
    expect(created.body.message).toMatch(/deletion/i);

    const handed = await owner.agent
      .post(`/api/workspaces/${workspaceId}/owner`)
      .send({ userId: leaving.id });
    expect(handed.status).toBe(409);
    expect(handed.body.message).toMatch(/deletion/i);

    // Cancelling reopens both.
    expect((await leaving.agent.delete("/api/account/deletion")).status).toBe(200);
    expect((await leaving.agent.post("/api/workspaces").send({ name: "Late Arrival" })).status).toBe(201);
  });

  it("does not complete while a Workspace is owned again, and leaves the request standing", async () => {
    const app = await makeApp();
    const leaving = await registerUser(app, { firstName: "Sam" });
    const owner = await registerUser(app, { firstName: "Dana" });
    await setWorkspaceRole(owner.id, "owner");
    const workspaceId = (await owner.agent.get("/api/memberships")).body.activeWorkspaceId;

    const started = await leaving.agent.post("/api/account/deletion");
    expect(started.status).toBe(201);

    // Ownership comes back by a route that does not consult the window — a
    // direct write stands in for any such path.
    await ownerDb
      .update(memberships)
      .set({ workspaceRoleId: "seeded-owner" })
      .where(and(eq(memberships.userId, leaving.id), eq(memberships.workspaceId, workspaceId)));

    const { completeDueAccountDeletions } = await import(
      "../../server/modules/workspace/accountDeletion"
    );
    const due = new Date(new Date(started.body.completesAt).getTime() + 1000);
    expect(await completeDueAccountDeletions(due, { identity: new FakeIdentityProvider() })).toBe(0);

    const [row] = await ownerDb.select().from(users).where(eq(users.id, leaving.id));
    expect(row.email).toBe(leaving.email);

    const state = await leaving.agent.get("/api/account/deletion");
    expect(state.body.scheduled).not.toBeNull();
    expect(state.body.ownedWorkspaces).toHaveLength(1);
  });
});

describe("erasure completes without purging another controller's records (#217, ADR-0015)", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("pseudonymizes the Membership in place and notifies each affected Workspace", async () => {
    const app = await makeApp();
    const leaving = await registerUser(app, { firstName: "Sam", lastName: "Reyes" });
    const owner = await registerUser(app, { firstName: "Dana" });
    await setWorkspaceRole(owner.id, "owner");
    const parallelId = await plantParallelWorkspace();
    await addWorkspaceMembership(leaving.id, parallelId, "member");

    const started = await leaving.agent.post("/api/account/deletion");
    expect(started.status).toBe(201);

    const { completeDueAccountDeletions } = await import(
      "../../server/modules/workspace/accountDeletion"
    );

    const identity = new FakeIdentityProvider();
    const [before] = await ownerDb.select().from(users).where(eq(users.id, leaving.id));
    expect(before.identityProviderSubjectId).not.toBeNull();

    const early = await completeDueAccountDeletions(new Date(started.body.requestedAt), { identity });
    expect(early).toBe(0);
    expect(identity.deletedSubjects).toEqual([]);

    const due = new Date(new Date(started.body.completesAt).getTime() + 1000);
    expect(await completeDueAccountDeletions(due, { identity })).toBe(1);
    // Idempotent: a second pass over the same window completes nothing.
    expect(await completeDueAccountDeletions(due, { identity })).toBe(0);
    // The sign-in account goes with the DocuFlow identity, once (F130).
    expect(identity.deletedSubjects).toEqual([before.identityProviderSubjectId]);

    const [row] = await ownerDb.select().from(users).where(eq(users.id, leaving.id));
    expect(row.email).not.toBe(leaving.email);
    expect(row.email).toContain(leaving.id);
    expect(row.firstName).toBeNull();
    expect(row.lastName).toBeNull();
    expect(row.identityProviderSubjectId).toBeNull();
    expect(row.isArchived).toBe(true);

    // Memberships stay so operational and audit records keep their references.
    const kept = await ownerDb
      .select({ workspaceId: memberships.workspaceId, archivedAt: memberships.archivedAt })
      .from(memberships)
      .where(eq(memberships.userId, leaving.id));
    expect(kept).toHaveLength(2);
    expect(kept.every((membership) => membership.archivedAt !== null)).toBe(true);

    const [deletion] = await ownerDb
      .select()
      .from(accountDeletions)
      .where(eq(accountDeletions.userId, leaving.id));
    expect(deletion.status).toBe("completed");

    const told = await ownerDb
      .select({ userId: notifications.userId, message: notifications.message })
      .from(notifications)
      .where(eq(notifications.userId, owner.id));
    expect(told).toHaveLength(1);
    expect(told[0].message).toMatch(/account/i);
  });

  it("leaves the request pending and the User untouched when the provider fails, then completes on retry (F130)", async () => {
    const app = await makeApp();
    const leaving = await registerUser(app, { firstName: "Sam" });
    const owner = await registerUser(app, { firstName: "Dana" });
    await setWorkspaceRole(owner.id, "owner");
    const started = await leaving.agent.post("/api/account/deletion");
    expect(started.status).toBe(201);

    const { completeDueAccountDeletions } = await import(
      "../../server/modules/workspace/accountDeletion"
    );
    const identity = new FakeIdentityProvider();
    identity.failDeletes = true;
    const due = new Date(new Date(started.body.completesAt).getTime() + 1000);
    expect(await completeDueAccountDeletions(due, { identity })).toBe(0);

    const [kept] = await ownerDb.select().from(users).where(eq(users.id, leaving.id));
    expect(kept.email).toBe(leaving.email);
    expect(kept.identityProviderSubjectId).not.toBeNull();
    const [pending] = await ownerDb
      .select()
      .from(accountDeletions)
      .where(eq(accountDeletions.userId, leaving.id));
    expect(pending.status).toBe("pending");

    identity.failDeletes = false;
    expect(await completeDueAccountDeletions(due, { identity })).toBe(1);
    expect(identity.deletedSubjects).toEqual([kept.identityProviderSubjectId]);
  });

  it("completes without calling the provider for a User who was never linked (F130)", async () => {
    const app = await makeApp();
    const leaving = await registerUser(app, { firstName: "Sam" });
    const owner = await registerUser(app, { firstName: "Dana" });
    await setWorkspaceRole(owner.id, "owner");
    const started = await leaving.agent.post("/api/account/deletion");
    expect(started.status).toBe(201);
    await ownerDb
      .update(users)
      .set({ identityProviderSubjectId: null })
      .where(eq(users.id, leaving.id));

    const { completeDueAccountDeletions } = await import(
      "../../server/modules/workspace/accountDeletion"
    );
    const identity = new FakeIdentityProvider();
    const due = new Date(new Date(started.body.completesAt).getTime() + 1000);
    expect(await completeDueAccountDeletions(due, { identity })).toBe(1);
    expect(identity.deletedSubjects).toEqual([]);
  });

  it("tells only the Workspaces the User still belonged to", async () => {
    const app = await makeApp();
    const leaving = await registerUser(app, { firstName: "Sam" });
    const owner = await registerUser(app, { firstName: "Dana" });
    await setWorkspaceRole(owner.id, "owner");
    const parallelId = await plantParallelWorkspace();
    await addWorkspaceMembership(leaving.id, parallelId, "member");
    const parallelOwner = await registerUser(app);
    await addWorkspaceMembership(parallelOwner.id, parallelId, "owner");

    // A Workspace they left long ago is not told, and collects no evidence.
    await ownerDb
      .update(memberships)
      .set({ archivedAt: new Date() })
      .where(and(eq(memberships.userId, leaving.id), eq(memberships.workspaceId, parallelId)));

    const started = await leaving.agent.post("/api/account/deletion");
    expect(started.status).toBe(201);

    const { completeDueAccountDeletions } = await import(
      "../../server/modules/workspace/accountDeletion"
    );
    const due = new Date(new Date(started.body.completesAt).getTime() + 1000);
    expect(await completeDueAccountDeletions(due, { identity: new FakeIdentityProvider() })).toBe(1);

    const told = await ownerDb
      .select({ userId: notifications.userId, workspaceId: notifications.workspaceId })
      .from(notifications);
    expect(told.map((row) => row.workspaceId)).toEqual([SEEDED_WORKSPACE_ID]);

    const evidence = await ownerDb
      .select({ workspaceId: auditEvents.workspaceId })
      .from(auditEvents)
      .where(eq(auditEvents.resourceId, leaving.id));
    expect([...new Set(evidence.map((row) => row.workspaceId))]).toEqual([SEEDED_WORKSPACE_ID]);
  });
});
