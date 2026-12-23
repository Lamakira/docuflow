import type { Express, RequestHandler } from "express";
import { z } from "zod";
import { isAuthenticated, isIdentified, getUserId } from "../../auth";
import {
  contextFromUser,
  runWithWorkspaceContext,
  ArchivedMembershipError,
  NoActiveMembershipError,
} from "../../workspaceContext";
import {
  AccountDeletionPendingError,
  AccountDeletionScheduledError,
  NoAccountDeletionError,
  OwnedWorkspaceRemainsError,
  accountDeletionState,
  cancelAccountDeletion,
  requestAccountDeletion,
} from "./accountDeletion";
import {
  InvalidWorkspaceNameError,
  WorkspaceConfirmationError,
  WorkspaceUnderLegalHoldError,
  WorkspaceHasMembersError,
  WorkspaceNotOwnedError,
  WorkspaceSuccessorError,
  createWorkspace,
  deleteWorkspace,
  transferWorkspaceOwnership,
} from "./firstWorkspace";
import {
  createWebhookEndpoint,
  disableWebhookEndpoint,
  enableWebhookEndpoint,
  getWebhookEndpoint,
  listWebhookEndpoints,
  rotateWebhookEndpointSecret,
  UnknownWebhookEventTypeError,
  WebhookAddressError,
  WebhookEndpointNotFoundError,
} from "./webhookEndpoints";
import {
  InvalidActiveWorkspaceError,
  listMemberships,
  listWorkspaceMemberships,
  setActiveWorkspace,
} from "./activeWorkspace";
import {
  InvitationAlreadyAcceptedError,
  InvitationAlreadyPendingError,
  InvitationCannotBringBackError,
  InvitationDuplicateMembershipError,
  InvitationEmailMismatchError,
  InvitationExpiredError,
  InvitationJustSentError,
  InvitationNotFoundError,
  InvitationRoleError,
  InvitationRevokedError,
  InvitationUnauthorizedError,
  InvitationUnverifiedEmailError,
  acceptInvitation,
  listInvitationsForUser,
  listWorkspaceInvitations,
  lookupInvitation,
  resendInvitation,
  revokeInvitation,
  sendInvitation,
} from "./invitations";
import {
  AccountArchivedError,
  MembershipNotFoundError,
  archiveMembership,
  restoreMembership,
  updateMembership,
} from "./membershipManagement";
import { renameWorkspace, WorkspaceRenameRefusedError } from "./rename";
import { SeatExhaustedError } from "../billing/writeClassification";
import { MembershipManagementError, requireAdministration } from "../../workspaceRole";

// The address is checked by the module, so every caller gets the same refusal.
const createBody = z.object({
  url: z.string({ required_error: "Use a public https address" }),
  eventTypes: z.array(z.string()).min(1),
});

function notFound(res: { status: (code: number) => { json: (body: unknown) => void } }, error: unknown) {
  if (error instanceof WebhookEndpointNotFoundError) {
    res.status(404).json({ message: error.message });
    return true;
  }
  return false;
}

/**
 * Web BFF for Webhook Endpoints. Session cookies only. Owner or Administrator
 * Workspace Role. `{ message }` errors, matching today's `/api/*`.
 */
export function registerWebhookEndpointRoutes(app: Express): void {
  app.post("/api/webhook-endpoints", isAuthenticated, requireAdministration, async (req, res) => {
    try {
      const body = createBody.parse(req.body);
      const created = await createWebhookEndpoint(body);
      res.status(201).json(created);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: error.errors[0]?.message ?? "Invalid request" });
      }
      if (error instanceof UnknownWebhookEventTypeError || error instanceof WebhookAddressError) {
        return res.status(400).json({ message: error.message });
      }
      throw error;
    }
  });

  app.get("/api/webhook-endpoints", isAuthenticated, requireAdministration, async (_req, res) => {
    res.json(await listWebhookEndpoints());
  });

  app.get("/api/webhook-endpoints/:id", isAuthenticated, requireAdministration, async (req, res) => {
    try {
      res.json(await getWebhookEndpoint(req.params.id));
    } catch (error) {
      if (!notFound(res, error)) throw error;
    }
  });

  app.post("/api/webhook-endpoints/:id/disable", isAuthenticated, requireAdministration, async (req, res) => {
    try {
      await disableWebhookEndpoint(req.params.id);
      res.json({ ok: true });
    } catch (error) {
      if (!notFound(res, error)) throw error;
    }
  });

  app.post("/api/webhook-endpoints/:id/enable", isAuthenticated, requireAdministration, async (req, res) => {
    try {
      await enableWebhookEndpoint(req.params.id);
      res.json({ ok: true });
    } catch (error) {
      if (!notFound(res, error)) throw error;
    }
  });

  app.post("/api/webhook-endpoints/:id/rotate", isAuthenticated, requireAdministration, async (req, res) => {
    try {
      res.json(await rotateWebhookEndpointSecret(req.params.id));
    } catch (error) {
      if (!notFound(res, error)) throw error;
    }
  });
}

/**
 * User-global Membership list and Active Workspace preference (#183).
 * Session cookies only. Errors stay `{ message }`.
 */
export function registerActiveWorkspaceRoutes(app: Express): void {
  // Identity-session only: a User with no Membership cannot enter a Workspace,
  // and "you belong nowhere yet" is the answer Flow 1 and Flow 2 both need.
  app.get("/api/memberships", isIdentified, async (req, res) => {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    try {
      const ctx = await contextFromUser(userId);
      return res.json(await runWithWorkspaceContext(ctx, () => listMemberships(userId)));
    } catch (error) {
      // Flow 2 branches on *why* there is no active Membership: a User whose
      // every Membership was archived belongs nowhere but their account is
      // fine, and the surface has to be able to say so.
      if (error instanceof ArchivedMembershipError) {
        return res.json({
          activeWorkspaceId: null,
          preferredWorkspaceId: null,
          memberships: [],
          hasArchivedMemberships: true,
        });
      }
      if (error instanceof NoActiveMembershipError) {
        return res.json({
          activeWorkspaceId: null,
          preferredWorkspaceId: null,
          memberships: [],
          hasArchivedMemberships: false,
        });
      }
      throw error;
    }
  });

  app.get("/api/workspace/memberships", isAuthenticated, async (req, res) => {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    res.json(await listWorkspaceMemberships(userId, req.query.includeArchived === "true"));
  });

  app.put("/api/memberships/active", isAuthenticated, async (req, res) => {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    const parsed = z.object({ workspaceId: z.string().min(1) }).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid request" });
    }
    try {
      res.json(await setActiveWorkspace(userId, parsed.data.workspaceId));
    } catch (error) {
      if (error instanceof InvalidActiveWorkspaceError) {
        return res.status(error.statusCode).json({ message: error.message });
      }
      throw error;
    }
  });
}

const sendBody = z.object({
  email: z.string().max(254).email(),
  workspaceRole: z.string().min(1),
});

const membershipBody = z
  .object({
    workspaceRole: z.enum(["MEMBER", "ADMINISTRATOR"]).optional(),
    canViewDailyUpdates: z.union([z.literal(0), z.literal(1)]).optional(),
  })
  .strict()
  .refine((body) => body.workspaceRole !== undefined || body.canViewDailyUpdates !== undefined, {
    message: "Nothing to change",
  });

const tokenBody = z.object({ token: z.string().min(1) });

type Responder = { status: (code: number) => { json: (body: unknown) => void } };

type Refusal = Error & { readonly statusCode: number };

type RefusalType = abstract new (...args: never[]) => Refusal;

/**
 * Answer a refusal this route knows how to make as `{ message }`, matching
 * today's `/api/*`. The list is an allowlist on purpose: an error that merely
 * happens to carry a `statusCode` is a fault, and its message is not the
 * caller's to read.
 */
function refuse(res: Responder, error: unknown, known: readonly RefusalType[]): boolean {
  if (!known.some((type) => error instanceof type)) return false;
  const refusal = error as Refusal;
  res.status(refusal.statusCode).json({ message: refusal.message });
  return true;
}

const INVITATION_REFUSALS = [
  InvitationNotFoundError,
  InvitationRoleError,
  InvitationDuplicateMembershipError,
  InvitationAlreadyPendingError,
  InvitationRevokedError,
  InvitationExpiredError,
  InvitationAlreadyAcceptedError,
  InvitationEmailMismatchError,
  InvitationUnauthorizedError,
  InvitationUnverifiedEmailError,
  InvitationCannotBringBackError,
  InvitationJustSentError,
  MembershipNotFoundError,
  MembershipManagementError,
  AccountArchivedError,
  SeatExhaustedError,
] as const;

function invitationError(res: Responder, error: unknown): boolean {
  return refuse(res, error, INVITATION_REFUSALS);
}

/**
 * Invitation and Membership BFF (#211). Session cookies. Every Workspace route
 * here: Owner or Administrator. Accept is identity-session only — an invitee may
 * have no Membership yet — and lookup needs no session, only the link's token.
 * Errors stay `{ message }`.
 */
export function registerInvitationRoutes(app: Express): void {
  app.get("/api/workspace/invitations", isAuthenticated, requireAdministration, async (_req, res) => {
    res.json(await listWorkspaceInvitations());
  });

  /**
   * The Invitations waiting for *this* address, across Workspaces. Read on the
   * identity session rather than `isAuthenticated` (#230): since self-service
   * registration reopened, an invitee can hold a User and no Membership at all,
   * and they are exactly who needs this list — it is what puts acceptance ahead
   * of creating a Workspace of their own (Flow 6, step 4).
   */
  app.get("/api/invitations", isIdentified, async (req, res) => {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    res.json(await listInvitationsForUser(userId));
  });

  app.post("/api/workspace/invitations", isAuthenticated, requireAdministration, async (req, res) => {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    const parsed = sendBody.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid request" });
    }
    try {
      const created = await sendInvitation(userId, parsed.data);
      res.status(201).json(created);
    } catch (error) {
      if (!invitationError(res, error)) throw error;
    }
  });

  const onOne = (act: (actorUserId: string, id: string) => Promise<unknown>): RequestHandler => {
    return async (req, res) => {
      const userId = getUserId(req);
      if (!userId) return res.status(401).json({ message: "Unauthorized" });
      try {
        res.json(await act(userId, req.params.id));
      } catch (error) {
        if (!invitationError(res, error)) throw error;
      }
    };
  };
  const managed = [isAuthenticated, requireAdministration];
  app.post("/api/workspace/invitations/:id/resend", managed, onOne(resendInvitation));
  app.post("/api/workspace/invitations/:id/revoke", managed, onOne(revokeInvitation));
  app.post("/api/workspace/memberships/:id/archive", managed, onOne(archiveMembership));
  app.post("/api/workspace/memberships/:id/restore", managed, onOne(restoreMembership));

  app.patch("/api/workspace/memberships/:id", isAuthenticated, requireAdministration, async (req, res) => {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    const parsed = membershipBody.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid request" });
    }
    try {
      res.json(await updateMembership(userId, req.params.id, parsed.data));
    } catch (error) {
      if (!invitationError(res, error)) throw error;
    }
  });

  app.post("/api/invitations/lookup", async (req, res) => {
    const parsed = tokenBody.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid request" });
    }
    try {
      res.json(await lookupInvitation(parsed.data.token));
    } catch (error) {
      if (!invitationError(res, error)) throw error;
    }
  });

  app.post("/api/invitations/accept", async (req, res) => {
    const parsed = tokenBody.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid request" });
    }
    try {
      res.json(await acceptInvitation({ token: parsed.data.token, authorization: req.headers.authorization }));
    } catch (error) {
      if (!invitationError(res, error)) throw error;
    }
  });
}

const LIFECYCLE_REFUSALS = [
  InvalidWorkspaceNameError,
  WorkspaceNotOwnedError,
  WorkspaceSuccessorError,
  WorkspaceHasMembersError,
  WorkspaceConfirmationError,
  WorkspaceUnderLegalHoldError,
  OwnedWorkspaceRemainsError,
  AccountDeletionPendingError,
  AccountDeletionScheduledError,
  NoAccountDeletionError,
] as const;

function lifecycleError(res: Responder, error: unknown): boolean {
  return refuse(res, error, LIFECYCLE_REFUSALS);
}

const createWorkspaceBody = z.object({
  name: z.string(),
  intendedPlan: z.unknown().optional(),
  intendedInterval: z.unknown().optional(),
  timeZone: z.unknown().optional(),
});
const successorBody = z.object({ userId: z.string().min(1) });
const renameBody = z.object({
  name: z
    .string({ required_error: "Give the Workspace a name" })
    .trim()
    .min(1, "Give the Workspace a name")
    .max(100, "A Workspace name is at most 100 characters"),
});
const deleteWorkspaceBody = z.object({ confirmName: z.string() });

function badRequest(res: Responder, error: z.ZodError): void {
  res.status(400).json({ message: error.errors[0]?.message ?? "Invalid request" });
}

/**
 * Workspace lifecycle BFF (#217, Flows 1 and 10). Identity session only, not
 * `isAuthenticated`: a User creating their first Workspace holds no Membership
 * to enter, and one deleting their account may hold none either. Authorization
 * is still DocuFlow's — each route below checks the Owner Membership itself.
 * Errors stay `{ message }`.
 */
export function registerWorkspaceLifecycleRoutes(app: Express): void {
  app.post("/api/workspaces", isIdentified, async (req, res) => {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    const parsed = createWorkspaceBody.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    try {
      res.status(201).json(await createWorkspace(userId, parsed.data));
    } catch (error) {
      if (!lifecycleError(res, error)) throw error;
    }
  });

  // The Workspace this session entered, not one named in the path: renaming
  // needs the Owner Membership in it.
  app.patch("/api/workspace", isAuthenticated, async (req, res) => {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    const parsed = renameBody.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    try {
      res.json(await renameWorkspace(userId, parsed.data.name));
    } catch (error) {
      if (!refuse(res, error, [WorkspaceRenameRefusedError])) throw error;
    }
  });

  app.post("/api/workspaces/:id/owner", isIdentified, async (req, res) => {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    const parsed = successorBody.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    try {
      res.json(await transferWorkspaceOwnership(userId, req.params.id, parsed.data.userId));
    } catch (error) {
      if (!lifecycleError(res, error)) throw error;
    }
  });

  app.delete("/api/workspaces/:id", isIdentified, async (req, res) => {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    const parsed = deleteWorkspaceBody.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    try {
      res.json(await deleteWorkspace(userId, req.params.id, { confirmName: parsed.data.confirmName }));
    } catch (error) {
      if (!lifecycleError(res, error)) throw error;
    }
  });

  app.get("/api/account/deletion", isIdentified, async (req, res) => {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    res.json(await accountDeletionState(userId));
  });

  app.post("/api/account/deletion", isIdentified, async (req, res) => {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    try {
      res.status(201).json(await requestAccountDeletion(userId));
    } catch (error) {
      if (!lifecycleError(res, error)) throw error;
    }
  });

  app.delete("/api/account/deletion", isIdentified, async (req, res) => {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    try {
      res.json(await cancelAccountDeletion(userId));
    } catch (error) {
      if (!lifecycleError(res, error)) throw error;
    }
  });
}
