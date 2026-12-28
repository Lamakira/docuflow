import express from "express";
import { BACKGROUND_SCAN_MS } from "../shared/idlePolling";
import type { Express, Request } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { setupAuth, isAuthenticated, isIdentified, getUserId } from "./auth";
import {
  canManageAdministration,
  canViewDailyUpdates,
  dailyUpdatesAccessOf,
  requireAdministration,
} from "./workspaceRole";
import { config } from "./config";
import { z } from "zod";
import {
  ObjectStorageService,
  ObjectNotFoundError,
  assertObjectInActiveWorkspace,
  isObjectInActiveWorkspace,
  storagePort,
  verifyUploadGrant,
} from "./objectStorage";
import { ObjectPermission, workspaceDocumentOf } from "./objectAcl";
import { contextFromUser, runWithWorkspaceContext } from "./workspaceContext";
import { registerAgentRoutes } from "./agentRoutes";
import { registerDownloadRoutes } from "./downloadRoutes";
import { registerServiceAccountRoutes } from "./modules/identity/http";
import { registerOperatorRoutes, requirePlatformStaff } from "./modules/identity/operatorHttp";
import { registerBackOfficeRoutes } from "./modules/identity/backOfficeHttp";
import {
  accountProfileSyncRoute,
  webAuthConfigRoute,
  identityProvider,
  selfServiceRegistrationRoute,
} from "./modules/identity";
import { registerDeliveryPreferenceRoutes } from "./modules/notifications/http";
import { emailEnabledForUser } from "./modules/notifications/deliveryPreference";
import {
  registerActiveWorkspaceRoutes,
  registerInvitationRoutes,
  registerWebhookEndpointRoutes,
  registerWorkspaceLifecycleRoutes,
} from "./modules/workspace/http";
import { registerBillingRoutes } from "./modules/billing/http";
import { canAccessCrmProject, canAccessProject, visibleProjectScope } from "./modules/projects/access";
import { LinkDocumentationError, linkDocumentation } from "./modules/projects/linkDocumentation";
import { CRM_PROJECT_SORTS } from "./modules/projects/persistence";
import { CRM_CLIENT_SORTS, type OptionRenameColumn } from "./modules/clients-sales/persistence";
import {
  OPTION_VALUE_MAX,
  builtInList,
  diffFieldOptions,
  workspaceListOptions,
  type OptionRename,
} from "@shared/pipelineLists";
import {
  ESTIMATED_VALUE_MINOR_MAX,
  LOST_REASON_DETAIL_MAX,
  OPPORTUNITY_CURRENCIES,
  opportunityFieldsIssue,
  type OpportunityFieldsState,
} from "@shared/opportunityFields";
import { isDeliveryProject, projectHasOpportunity } from "@shared/projectLifecycle";
import {
  assertScreenshotProject,
  assertScreenshotProjectCapacity,
  assertSimultaneousTimersAvailable,
  CaptureIntervalOrderError,
  deliveredTrackingPolicy,
  getRetentionSetting,
  simultaneousTimersAllowed,
  SimultaneousTimersNotLaunchedError,
} from "./modules/activity/policy";
import {
  IMAGE_NO_LONGER_KEPT,
  afterPurgeMargin,
  enforcedRetentionMonths,
  isPurgedStorageKey,
  isShorterRetention,
  retentionChangeAppliesAt,
  retentionCutoff,
} from "@shared/captureRetention";
import { simultaneousTimersLaunchAt, simultaneousTimersLaunched } from "./simultaneousTimersLaunch";
import { outdatedAgentDevicesForUser } from "./modules/identity/outdatedAgents";
import {
  PlanFeatureNotIncludedError,
  SeatExhaustedError,
  featureIncluded,
  planStanding,
  projectWriteFeature,
} from "./modules/billing";
import { registerPublicApiV1 } from "./publicApi/http";
import { getWorkSchedule, getWorkspaceTimeZone } from "./modules/time";
import { MAX_SIMULTANEOUS_TIMERS, isCaptureRetention, type CaptureRetentionMonths } from "@shared/schema";
import { readStartMode, sendStartRefusal, startModePayload } from "./timerStartHttp";
import { namedActiveTimers } from "./activeTimers";
import { FieldListChangedError, saveOrgSettings } from "./modules/postgresStorage";
import type { ScreenshotListOptions } from "./modules/activity/evidence";
import { isLowActivityThreshold } from "@shared/activityEvidence";
import { isIanaTimeZone } from "@shared/timeZone";
import { isReminderHour, isWeekday } from "@shared/workSchedule";
import { ENTRY_ALREADY_STOPPED } from "@shared/timerRefusals";
import { TASK_NAME_MAX, planTaskBatch } from "@shared/taskBatch";
import mammoth from "mammoth";
import { 
  insertProjectSchema, 
  insertDocumentSchema, 
  insertCrmClientSchema,
  insertCrmContactSchema,
  insertCrmProjectSchema,
  insertReminderSchema,
  createProjectDailyUpdateApiSchema,
  crmProjectStatusValues,
  crmProjectTypeValues,
  isTrackingPolicyClockTime,
  taskStatusValues,
  toDocumentPerson,
  toSafeUser,
  type Document,
  type InsertCrmModule,
  type InsertCrmModuleField,
} from "@shared/schema";
import OpenAI from "openai";
import {
  updateDocumentEmbeddings,
  deleteDocumentEmbeddings,
  deleteProjectEmbeddings,
  searchSimilarChunks,
  hasEmbeddings,
  rebuildAllEmbeddings,
  updateCompanyDocumentEmbeddings,
  deleteCompanyDocumentEmbeddings,
  searchCompanyDocumentChunks,
  rebuildAllCompanyDocumentEmbeddings,
} from "./embeddings";
import { uniqueChatCitations, workspaceDocumentVisible, type ChatCitation } from "./askCitations";
import {
  accessViewer,
  annotateDocument,
  annotateFolder,
  canSeeDocument,
  canSeeFolder,
  loadAccessGraph,
  visibleWorkspaceDocuments,
} from "./modules/knowledge/documentAccess";
import { canChangeAccess, keepsClosedFolders } from "@shared/documentAccess";
import { registerKnowledgeRoutes } from "./modules/knowledge/http";
import { searchWorkspace } from "./modules/workspaceSearch";
import {
  syncDocumentVideoTranscripts,
  getTranscriptStatus,
  retryTranscript,
} from "./transcripts";
import { sendProjectAssignmentEmail } from "./email";
import { deliverPendingDueReminders } from "./dueReminders";
import {
  NotAWorkingDayError,
  nudgeMembersMissingDailyUpdate,
  remindMissingDailyUpdates,
  todayDailyUpdateStatus,
} from "./dailyUpdateNudge";
import { notifyDailyUpdateReaders } from "./dailyUpdateReaders";
import { STALE_CHECK_WINDOW_MS, flagStaleRunningEntries, stopExpiredPausedEntries } from "./staleTimer";
import { companyDocumentEmbeddingContent } from "./companyDocumentContent";
import { createKnowledgeObjectStorage } from "./modules/knowledge/objectStorage";
import { rebuildIndexArtifacts } from "./modules/intelligence/indexArtifacts";
import {
  createDocumentJobsPort,
  createDocumentWithDerivedJobs,
  updateDocumentWithDerivedJobs,
} from "./documentJobs";
import { claimWebCaptureUpload, countStoredImagesTakenBefore, isStoredObjectNamed } from "./modules/activity/evidence";
import { CAPTURE_IMAGE_PURGE_INTERVAL_MS, runScheduledCaptureImagePurge } from "./modules/activity/imagePurge";
import { randomUUID } from "crypto";
import {
  createActivityJobsPort,
  ingestActivityScreenshot,
} from "./modules/activity/evidenceJobs";
import {
  applyTimerCommand,
  inTimeEntryWorkspace,
  loadTimeEntryById,
  nextTimerSequence,
} from "./modules/time/commands";
import { dayCalendar } from "./modules/time/dayCalendar";
import { serverDayWindow } from "./modules/time/dayWindow";
import type { AnalyticsOptions } from "./modules/time/persistence";
import { timeExportCsv } from "./modules/time/timeExport";
import { logTimeEvent, logError, logInfo } from "./logger";
import { HELP_SCREENSHOT_SLOT_IDS, isHelpScreenshotSlotId } from "@shared/helpCenterScreenshotSlots";

// Helper to get OpenAI client lazily (only when needed, not at import time)
function getOpenAIClient(): OpenAI {
  const apiKey = config.openaiApiKey;
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY environment variable is not set");
  }
  return new OpenAI({ apiKey });
}

/** Fail-closed: stream/download only when the File is `available`. */
async function knowledgeFileIsReadable(id: string): Promise<boolean> {
  const file = await storage.getFile(id);
  return file?.scanStatus === "available";
}

// Helper to extract text content from TipTap JSON
function extractTextFromContent(content: any): string {
  if (!content) return "";
  
  let text = "";
  
  function traverse(node: any) {
    if (!node) return;
    
    if (node.type === "text" && node.text) {
      text += node.text + " ";
    }
    
    if (node.content && Array.isArray(node.content)) {
      node.content.forEach(traverse);
    }
  }
  
  traverse(content);
  return text.trim();
}

const folderNameProblem = "Folder name must be 1 to 255 characters";
const folderNameSchema = z
  .string({ required_error: folderNameProblem, invalid_type_error: folderNameProblem })
  .trim()
  .min(1, folderNameProblem)
  .max(255, folderNameProblem);

const documentNameProblem = "Document name must be 1 to 500 characters";
const documentNameSchema = z
  .string({ required_error: documentNameProblem, invalid_type_error: documentNameProblem })
  .trim()
  .min(1, documentNameProblem)
  .max(500, documentNameProblem);

/** A refused library write, in the words of its name when that is what is wrong. */
function invalidName(error: z.ZodError) {
  const name = error.errors.find((issue) => issue.path[0] === "name");
  return { message: name?.message ?? "Invalid data", errors: error.errors };
}

const pageTitleProblem = "Document title must be 1 to 500 characters";
const pageTitleSchema = z
  .string({ required_error: pageTitleProblem, invalid_type_error: pageTitleProblem })
  .trim()
  .min(1, pageTitleProblem)
  .max(500, pageTitleProblem);

/** A saved title may be empty: v1 saves one while it is retyped. */
const savedPageTitleSchema = z.string().trim().max(500, "Document title must be 500 characters or fewer");

/** A refused Project Document write, in the words of its title when that is what is wrong. */
function invalidTitle(error: z.ZodError) {
  const title = error.errors.find((issue) => issue.path[0] === "title");
  return { message: title?.message ?? "Invalid data", errors: error.errors };
}

/** The `updatedAt` a save was made from (F52). */
const expectedUpdatedAtSchema = z
  .string()
  .datetime({ precision: 3 })
  .transform((value) => new Date(value))
  .optional();

/** 409: someone saved since the reader opened it; nothing of theirs was written. */
function documentChanged<T>(current: T) {
  return { message: "This Document changed since you opened it", code: "document_changed", current };
}

/** Identifies web Timer Commands now that cookie `sessionID` is gone (#162). */
function webTimerOrigin(userId: string): string {
  return `web:${userId}`;
}

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<{ httpServer: Server; stopBackgroundJobs: () => void }> {
  await setupAuth(app);

  /**
   * Public readiness endpoint — used by the Desktop Agent's waitForBackend().
   * No auth required. Returns JSON immediately.
   * Registered first, before all other routes and the static catch-all.
   */
  app.get("/api/ping", (_req, res) => {
    res.json({ ok: true, server: "DocuFlow", agentAuth: "pairing-v1" });
  });

  // Desktop Agent routes (pairing, auth, ingestion)
  registerAgentRoutes(app);

  // Desktop installer download + CI publish endpoints
  registerDownloadRoutes(app);

  // Service Accounts (Identity & Access). Session BFF; not /api/v1.
  registerServiceAccountRoutes(app);
  registerOperatorRoutes(app);
  registerBackOfficeRoutes(app);

  // Billing recovery (Billing). Session BFF; not /api/v1.
  registerBillingRoutes(app);

  // Webhook Endpoints (Workspace). Session BFF; not /api/v1.
  registerWebhookEndpointRoutes(app);
  registerActiveWorkspaceRoutes(app);
  registerInvitationRoutes(app);
  registerWorkspaceLifecycleRoutes(app);
  registerDeliveryPreferenceRoutes(app);

  // Public `/api/v1` kernel. Service Account keys only (ADR-0011).
  registerPublicApiV1(app);

  // Auth user endpoint - returns current user info or null if not authenticated
  app.get("/api/auth/user", async (req: Request, res) => {
    try {
      const userId = getUserId(req);
      if (!userId) {
        return res.json(null);
      }
      
      const user = await storage.getUser(userId);
      if (!user) {
        return res.json(null);
      }

      // Return user without the IdentityProvider subject. Platform Staff is a
      // property of this session, not of `users.role` (#300).
      res.json({
        ...toSafeUser(user),
        canViewDailyUpdates: await dailyUpdatesAccessOf(user.id),
        platformStaff: (req as { platformStaffSession?: boolean }).platformStaffSession === true,
      });
    } catch (error) {
      console.error("Error fetching auth user:", error);
      res.json(null);
    }
  });

  // Flow 1, step 2 (#230). The visitor returns from Clerk's sign-up holding a
  // session for a subject no `users` row names; this is where DocuFlow links or
  // creates its own User and takes over. Outside `isAuthenticated` on purpose —
  // there is no User yet, and no Membership to enter a Workspace with.
  app.post("/api/auth/user", selfServiceRegistrationRoute);
  // #316: the browser changed the profile at Clerk and asks DocuFlow to follow.
  // Identified, not authenticated: no Workspace is entered, so a Workspace that
  // requires a second factor cannot lock a User out of their own account.
  app.post("/api/account/profile/sync", isIdentified, accountProfileSyncRoute);

  // What the SPA needs before it can offer a sign-in box: Clerk's publishable
  // key, read at runtime because one image serves every environment (ADR-0018).
  app.get("/api/auth/config", webAuthConfigRoute);

  app.get("/api/projects", isAuthenticated, async (req: Request, res) => {
    try {
      const userId = getUserId(req)!;
      const projects = await storage.getProjects(userId, await visibleProjectScope(userId));
      res.json(projects);
    } catch (error) {
      console.error("Error fetching projects:", error);
      res.status(500).json({ message: "Failed to fetch projects" });
    }
  });

  // Get documentation-enabled projects only (for documentation sidebar)
  // NOTE: This must come BEFORE /api/projects/:id to avoid "documentable" matching :id
  app.get("/api/projects/documentable", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      // A Member lists only the Projects they may see; Owners and Administrators
      // see every one. `scope=visible` is the same rule (#310).
      const scope = await visibleProjectScope(userId);
      // Without `page` the route answers every documentation-enabled Project in that scope.
      if (req.query.page === undefined) {
        const projects = await storage.getDocumentationEnabledProjects(userId, scope);
        return res.json(projects);
      }
      const text = (name: string) => {
        const value = req.query[name];
        return typeof value === "string" && value.trim() ? value.trim() : undefined;
      };
      const documentation = text("documentation");
      const result = await storage.getProjectDocumentationPage({
        page: Math.max(1, parseInt(text("page") ?? "", 10) || 1),
        pageSize: Math.min(200, Math.max(1, parseInt(text("pageSize") ?? "", 10) || 50)),
        search: text("search"),
        projectId: text("projectId"),
        clientId: text("clientId"),
        documentation: documentation === "disabled" || documentation === "all" ? documentation : "enabled",
        visibleToUserId: scope.visibleToUserId,
      });
      res.json(result);
    } catch (error) {
      console.error("Error fetching documentable projects:", error);
      res.status(500).json({ message: "Failed to fetch documentable projects" });
    }
  });

  app.get("/api/projects/:id", isAuthenticated, async (req: any, res) => {
    try {
      const project = await storage.getProject(req.params.id);

      if (!project || !(await canAccessProject(getUserId(req)!, project.id))) {
        return res.status(404).json({ message: "Project not found" });
      }

      res.json(project);
    } catch (error) {
      console.error("Error fetching project:", error);
      res.status(500).json({ message: "Failed to fetch project" });
    }
  });

  // NOTE: This endpoint is deprecated - projects must be created through CRM
  // This endpoint now redirects to CRM project creation for backwards compatibility
  app.post("/api/projects", isAuthenticated, async (req: any, res) => {
    // Return error indicating projects must be created through CRM
    return res.status(400).json({ 
      message: "Projects must be created through Project Management. Use POST /api/crm/projects instead.",
      redirectTo: "/api/crm/projects"
    });
  });

  // NOTE: Project updates should go through CRM for metadata consistency
  // This endpoint is restricted to only allow name updates (for sidebar rename functionality)
  app.patch("/api/projects/:id", isAuthenticated, async (req: any, res) => {
    try {
      const project = await storage.getProject(req.params.id);

      if (!project || !(await canAccessProject(getUserId(req)!, project.id))) {
        return res.status(404).json({ message: "Project not found" });
      }

      // Only allow name updates from this endpoint - other fields should go through CRM
      const updateSchema = z.object({
        name: z.string().min(1).optional(),
      });
      const parsed = updateSchema.safeParse(req.body);

      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid data", errors: parsed.error.errors });
      }

      const updated = await storage.updateProject(req.params.id, parsed.data);
      res.json(updated);
    } catch (error) {
      console.error("Error updating project:", error);
      res.status(500).json({ message: "Failed to update project" });
    }
  });

  // NOTE: Project deletion should go through CRM to maintain business rules
  // This endpoint is deprecated - use DELETE /api/crm/projects/:id instead
  app.delete("/api/projects/:id", isAuthenticated, async (req: any, res) => {
    // Return error indicating projects must be deleted through CRM
    return res.status(400).json({ 
      message: "Projects must be deleted through Project Management. Use DELETE /api/crm/projects/:id instead.",
      redirectTo: "/api/crm/projects"
    });
  });

  // GLOSSARY.md: a Project Document is "visible exactly to members who can access
  // that project" (#307). The same Project Assignment decides every project route (#310).
  const accessibleProject = async (userId: string, projectId: string) => {
    const project = await storage.getProject(projectId);
    return project && (await canAccessProject(userId, project.id)) ? project : undefined;
  };

  const accessibleDocument = async (userId: string, documentId: string) => {
    const document = await storage.getDocument(documentId);
    return document && (await canAccessProject(userId, document.projectId)) ? document : undefined;
  };

  /** A Project Document as GET /api/documents/:id answers it. */
  const documentWithCreator = async (document: Document) => {
    const creator = document.createdById ? await storage.getUser(document.createdById) : null;
    return { ...document, createdBy: creator && toDocumentPerson(creator) };
  };

  app.get("/api/projects/:projectId/documents", isAuthenticated, async (req: any, res) => {
    try {
      const project = await accessibleProject(getUserId(req)!, req.params.projectId);

      if (!project) {
        return res.status(404).json({ message: "Project not found" });
      }

      const documents = await storage.getDocuments(req.params.projectId);
      res.json(documents);
    } catch (error) {
      console.error("Error fetching documents:", error);
      res.status(500).json({ message: "Failed to fetch documents" });
    }
  });

  app.post("/api/projects/:projectId/documents", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const project = await accessibleProject(userId, req.params.projectId);

      if (!project) {
        return res.status(404).json({ message: "Project not found" });
      }

      const createSchema = z.object({
        title: pageTitleSchema,
        parentId: z.string().nullable().optional(),
        content: z.any().optional(),
        icon: z.string().optional(),
      });

      const parsed = createSchema.safeParse(req.body);

      if (!parsed.success) {
        return res.status(400).json(invalidTitle(parsed.error));
      }

      const document = await createDocumentWithDerivedJobs({
        jobs: createDocumentJobsPort(),
        title: parsed.data.title,
        parentId: parsed.data.parentId || null,
        content: parsed.data.content || null,
        icon: parsed.data.icon || null,
        projectId: req.params.projectId,
        position: 0,
        createdById: userId,
      });

      res.status(201).json(document);
    } catch (error) {
      console.error("Error creating document:", error);
      res.status(500).json({ message: "Failed to create document" });
    }
  });

  app.get("/api/documents/recent", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const documents = await storage.getRecentDocuments(userId, 10, await visibleProjectScope(userId));
      res.json(documents);
    } catch (error) {
      console.error("Error fetching recent documents:", error);
      res.status(500).json({ message: "Failed to fetch recent documents" });
    }
  });

  app.get("/api/documents/:id", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const document = await accessibleDocument(userId, req.params.id);

      if (!document) {
        return res.status(404).json({ message: "Document not found" });
      }

      const project = await storage.getProject(document.projectId);
      if (!project) {
        return res.status(404).json({ message: "Project not found" });
      }

      res.json(await documentWithCreator(document));
    } catch (error) {
      console.error("Error fetching document:", error);
      res.status(500).json({ message: "Failed to fetch document" });
    }
  });

  app.get("/api/documents/:id/ancestors", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const document = await accessibleDocument(userId, req.params.id);

      if (!document) {
        return res.status(404).json({ message: "Document not found" });
      }

      const project = await storage.getProject(document.projectId);
      if (!project) {
        return res.status(404).json({ message: "Project not found" });
      }

      const ancestors = await storage.getDocumentAncestors(req.params.id);
      res.json(ancestors);
    } catch (error) {
      console.error("Error fetching ancestors:", error);
      res.status(500).json({ message: "Failed to fetch ancestors" });
    }
  });

  app.patch("/api/documents/:id", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const document = await accessibleDocument(userId, req.params.id);

      if (!document) {
        return res.status(404).json({ message: "Document not found" });
      }

      const project = await storage.getProject(document.projectId);
      if (!project) {
        return res.status(404).json({ message: "Project not found" });
      }

      const updateSchema = z.object({
        title: savedPageTitleSchema.optional(),
        content: z.any().optional(),
        icon: z.string().nullable().optional(),
        parentId: z.string().nullable().optional(),
        position: z.number().optional(),
        expectedUpdatedAt: expectedUpdatedAtSchema,
      });

      const parsed = updateSchema.safeParse(req.body);

      if (!parsed.success) {
        return res.status(400).json(invalidTitle(parsed.error));
      }

      const { expectedUpdatedAt, ...data } = parsed.data;
      const updated = await updateDocumentWithDerivedJobs({
        jobs: createDocumentJobsPort(),
        id: req.params.id,
        ownerId: userId,
        data,
        expectedUpdatedAt,
      });
      if (!updated) {
        const current = expectedUpdatedAt && (await accessibleDocument(userId, req.params.id));
        if (!current) return res.status(404).json({ message: "Document not found" });
        return res.status(409).json(documentChanged(await documentWithCreator(current)));
      }

      res.json(updated);
    } catch (error) {
      console.error("Error updating document:", error);
      res.status(500).json({ message: "Failed to update document" });
    }
  });

  app.delete("/api/documents/:id", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const document = await accessibleDocument(userId, req.params.id);

      if (!document) {
        return res.status(404).json({ message: "Document not found" });
      }

      const project = await storage.getProject(document.projectId);
      if (!project) {
        return res.status(404).json({ message: "Project not found" });
      }

      // Delete embeddings first (cascade should handle this, but be explicit)
      try {
        await deleteDocumentEmbeddings(req.params.id);
      } catch (err) {
        console.error("Error deleting embeddings:", err);
      }
      
      // Delete video transcripts and their embeddings
      try {
        const { deleteDocumentTranscripts } = await import("./transcripts");
        await deleteDocumentTranscripts(req.params.id);
      } catch (err) {
        console.error("Error deleting video transcripts:", err);
      }
      
      await storage.deleteDocument(req.params.id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting document:", error);
      res.status(500).json({ message: "Failed to delete document" });
    }
  });

  app.post("/api/documents/:id/duplicate", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const document = await accessibleDocument(userId, req.params.id);

      if (!document) {
        return res.status(404).json({ message: "Document not found" });
      }

      const project = await storage.getProject(document.projectId);
      if (!project) {
        return res.status(404).json({ message: "Project not found" });
      }

      const newDoc = await storage.duplicateDocument(req.params.id);
      res.status(201).json(newDoc);
    } catch (error) {
      console.error("Error duplicating document:", error);
      res.status(500).json({ message: "Failed to duplicate document" });
    }
  });

  // Reorder documents within a project
  app.post("/api/projects/:projectId/documents/reorder", isAuthenticated, async (req: any, res) => {
    try {
      const { projectId } = req.params;
      const { documentId, newParentId, newPosition } = req.body;

      if (!documentId || typeof newPosition !== "number") {
        return res.status(400).json({ message: "documentId and newPosition are required" });
      }

      const document = await accessibleDocument(getUserId(req)!, documentId);
      if (!document) {
        return res.status(404).json({ message: "Document not found" });
      }

      if (document.projectId !== projectId) {
        return res.status(400).json({ message: "Document does not belong to this project" });
      }

      // Update the document's parent and position
      await storage.reorderDocument(documentId, newParentId, newPosition);
      res.json({ success: true });
    } catch (error) {
      console.error("Error reordering document:", error);
      res.status(500).json({ message: "Failed to reorder document" });
    }
  });

  app.get("/api/search", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const query = (req.query.q as string) || "";

      if (!query || query.length < 1) {
        return res.json([]);
      }

      const results = await storage.search(userId, query, await visibleProjectScope(userId));
      res.json(results);
    } catch (error) {
      console.error("Error searching:", error);
      res.status(500).json({ message: "Failed to search" });
    }
  });

  // v2 search (F125): every kind the reader may see, grouped, in one request.
  app.get("/api/workspace-search", isAuthenticated, async (req: any, res) => {
    try {
      const query = typeof req.query.q === "string" ? req.query.q : "";
      res.json(await searchWorkspace(getUserId(req)!, query));
    } catch (error) {
      console.error("Error searching the Workspace:", error);
      res.status(500).json({ message: "Search failed" });
    }
  });

  app.get("/public-objects/:filePath(*)", async (req, res) => {
    const filePath = req.params.filePath;
    const forceDownload = req.query.download === 'true';
    const originalFilename = req.query.filename as string | undefined;
    const objectStorageService = new ObjectStorageService();
    try {
      const file = await objectStorageService.searchPublicObject(filePath);
      if (!file) {
        return res.status(404).json({ error: "File not found" });
      }
      
      // Set Content-Disposition header for forced downloads
      if (forceDownload) {
        // Use original filename if provided, otherwise fall back to path
        const filename = originalFilename || filePath.split('/').pop() || 'download';
        res.set('Content-Disposition', `attachment; filename="${filename}"`);
      }
      
      objectStorageService.downloadObject(file, res);
    } catch (error) {
      console.error("Error searching for public object:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/objects/:objectPath(*)", async (req: any, res) => {
    // Optional authentication - allows public files to be accessed without login
    const userId = getUserId(req);
    const objectStorageService = new ObjectStorageService();
    try {
      const objectFile = await objectStorageService.getObjectEntityFile(req.path);
      const isPublic = await objectStorageService.canAccessObjectEntity({ objectFile });
      const decide = () =>
        objectStorageService.canAccessObjectEntity({
          objectFile,
          userId: userId,
          requestedPermission: ObjectPermission.READ,
        });
      let canAccess = isPublic;
      if (!isPublic && userId) {
        // Another Workspace's object is answered as absent, not as forbidden.
        const ctx = await contextFromUser(userId).catch(() => null);
        const owned = ctx && (await runWithWorkspaceContext(ctx, () => isObjectInActiveWorkspace(req.path)));
        if (!owned) return res.sendStatus(404);
        // A Document's object is decided by Document Access, which reads the Active Workspace.
        canAccess = await runWithWorkspaceContext(ctx, decide);
      }
      if (!canAccess) {
        return res.sendStatus(401);
      }
      objectStorageService.downloadObject(objectFile, res);
    } catch (error) {
      console.error("Error checking object access:", error);
      if (error instanceof ObjectNotFoundError) {
        return res.sendStatus(404);
      }
      return res.sendStatus(500);
    }
  });

  app.post("/api/objects/upload", isAuthenticated, async (req, res) => {
    const objectStorageService = new ObjectStorageService();
    try {
      const { uploadURL, objectPath } = await objectStorageService.getObjectEntityUpload();
      res.json({ uploadURL, objectPath });
    } catch (error) {
      console.error("Error getting upload URL:", error);
      res.status(500).json({ error: "Failed to get upload URL" });
    }
  });

  /**
   * Receives the bytes for one object when the configured provider cannot mint
   * signed URLs (ADR-0023: Replit App Storage has no signing). On a provider
   * that can sign, `getObjectEntityUpload` hands the client a storage URL
   * instead and this endpoint is never called — the two paths differ only in
   * where the URL points, which is what keeps the browser uploader identical.
   *
   * The destination comes from the signed grant in the path and never from the
   * request, so a client cannot pick where its bytes land. Authentication is
   * still required: the grant proves *which object*, the session proves *who*.
   */
  app.put(
    "/api/objects/upload/:grant",
    isAuthenticated,
    express.raw({ type: () => true, limit: "50mb" }),
    async (req, res) => {
      const ref = verifyUploadGrant(req.params.grant);
      if (!ref) {
        return res.status(403).json({ error: "Upload grant is invalid or expired" });
      }

      const body: Buffer = req.body;
      if (!body || body.length === 0) {
        return res.status(400).json({ error: "Empty body" });
      }

      try {
        await storagePort.writeBytes(ref, body, {
          contentType: req.headers["content-type"],
        });
        res.status(200).json({ ok: true });
      } catch (error) {
        console.error("Error receiving upload:", error);
        res.status(500).json({ error: "Failed to store object" });
      }
    }
  );

  app.post("/api/objects/upload-public", isAuthenticated, async (req, res) => {
    const objectStorageService = new ObjectStorageService();
    try {
      const { uploadURL, publicPath } = await objectStorageService.getPublicUpload();
      res.json({ uploadURL, publicPath });
    } catch (error) {
      console.error("Error getting public upload URL:", error);
      res.status(500).json({ error: "Failed to get upload URL" });
    }
  });

  app.put("/api/document-images", isAuthenticated, async (req: Request, res) => {
    if (!req.body.imageURL) {
      return res.status(400).json({ error: "imageURL is required" });
    }

    const userId = getUserId(req)!;

    try {
      const objectStorageService = new ObjectStorageService();
      const objectPath = await objectStorageService.trySetObjectEntityAclPolicy(
        req.body.imageURL,
        {
          owner: userId,
          visibility: "public",
        }
      );

      res.status(200).json({
        objectPath: objectPath,
      });
    } catch (error) {
      console.error("Error setting image:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.put("/api/document-attachments", isAuthenticated, async (req: Request, res) => {
    if (!req.body.fileURL) {
      return res.status(400).json({ error: "fileURL is required" });
    }

    const userId = getUserId(req)!;

    try {
      const objectStorageService = new ObjectStorageService();
      const objectPath = await objectStorageService.trySetObjectEntityAclPolicy(
        req.body.fileURL,
        {
          owner: userId,
          visibility: "public",
        }
      );

      res.status(200).json({
        objectPath: objectPath,
      });
    } catch (error) {
      console.error("Error setting document attachment:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Audio recording upload and transcription endpoints
  app.post("/api/audio/upload", isAuthenticated, async (req: Request, res) => {
    const userId = getUserId(req)!;
    const { audioUrl, documentId, companyDocumentId } = req.body;

    if (!audioUrl) {
      return res.status(400).json({ error: "audioUrl is required" });
    }

    try {
      const objectStorageService = new ObjectStorageService();
      const objectPath = await objectStorageService.trySetObjectEntityAclPolicy(
        audioUrl,
        {
          owner: userId,
          visibility: "public",
        }
      );

      // Create audio recording record
      const recording = await storage.createAudioRecording({
        documentId: documentId || null,
        companyDocumentId: companyDocumentId || null,
        ownerId: userId,
        audioUrl: objectPath,
        transcriptStatus: "pending",
      });

      // Start transcription in background
      transcribeAudioInBackground(recording.id, objectPath);

      res.status(200).json({
        id: recording.id,
        audioUrl: objectPath,
        transcriptStatus: "pending",
      });
    } catch (error) {
      console.error("Error uploading audio:", error);
      res.status(500).json({ error: "Failed to upload audio" });
    }
  });

  // Get audio recording by ID (for polling transcript status)
  app.get("/api/audio/:id", isAuthenticated, async (req: Request, res) => {
    const userId = getUserId(req)!;
    const { id } = req.params;

    try {
      const recording = await storage.getAudioRecording(id);
      if (!recording) {
        return res.status(404).json({ error: "Audio recording not found" });
      }

      if (recording.ownerId !== userId) {
        return res.status(403).json({ error: "Access denied" });
      }

      res.json(recording);
    } catch (error) {
      console.error("Error fetching audio recording:", error);
      res.status(500).json({ error: "Failed to fetch audio recording" });
    }
  });

  // Helper function to transcribe audio in background
  async function transcribeAudioInBackground(recordingId: string, audioUrl: string) {
    try {
      await storage.updateAudioRecording(recordingId, { transcriptStatus: "processing" });

      const objectStorageService = new ObjectStorageService();
      
      // Get the audio file from storage
      const normalizedPath = objectStorageService.normalizeObjectEntityPath(audioUrl);
      const file = await objectStorageService.getObjectEntityFile(normalizedPath);
      
      if (!file) {
        throw new Error("Audio file not found");
      }

      // Download the audio file to a buffer
      const buffer = await objectStorageService.readObjectBytes(file);

      // Create a File object for OpenAI
      const audioFile = new File([buffer], "audio.webm", { type: "audio/webm" });

      // Transcribe using OpenAI Whisper
      const openai = getOpenAIClient();
      const transcription = await openai.audio.transcriptions.create({
        file: audioFile,
        model: "whisper-1",
      });

      await storage.updateAudioRecording(recordingId, {
        transcript: transcription.text,
        transcriptStatus: "completed",
      });

      console.log(`Transcription completed for recording ${recordingId}`);
    } catch (error) {
      console.error(`Error transcribing audio ${recordingId}:`, error);
      await storage.updateAudioRecording(recordingId, { transcriptStatus: "error" });
    }
  }

  // Rebuild embeddings for all user documents
  // This is useful for initial setup or after bulk imports
  app.post("/api/embeddings/rebuild", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      
      // Get all user's projects and documents
      const projects = await storage.getProjects(userId);
      const projectMap = new Map(projects.map(p => [p.id, p]));
      const allDocuments = await storage.getAllUserDocuments(userId);
      
      // Rebuild embeddings for each document
      const results = { processed: 0, errors: 0 };
      
      for (const doc of allDocuments) {
        try {
          const project = projectMap.get(doc.projectId);
          if (!project) continue;
          
          const ancestors = await storage.getDocumentAncestors(doc.id);
          const breadcrumbs = ancestors.map(a => a.title);
          
          await updateDocumentEmbeddings(
            doc.id,
            doc.projectId,
            userId,
            doc.title,
            doc.content,
            project.name,
            breadcrumbs
          );
          
          results.processed++;
        } catch (error) {
          console.error(`Error rebuilding embeddings for document ${doc.id}:`, error);
          results.errors++;
        }
      }
      
      // Company documents too, and company-wide rather than per user: they are
      // one shared library, and the uploaded half of it is the only text in the
      // system produced by a parser rather than typed. That makes this the
      // repair path for a parser change (#43), and until now it rebuilt project
      // documents only while the imported company-side rebuild was never called.
      const companyResults = await rebuildAllCompanyDocumentEmbeddings();
      for (const error of companyResults.errors) {
        console.error("Error rebuilding company document embeddings:", error);
      }

      await rebuildIndexArtifacts();

      res.json({
        message: "Embeddings rebuild complete",
        ...results,
        total: allDocuments.length,
        companyDocuments: {
          processed: companyResults.processed,
          errors: companyResults.errors.length,
        },
      });
    } catch (error: any) {
      console.error("Error rebuilding embeddings:", error);
      res.status(500).json({ message: "Failed to rebuild embeddings", error: error.message });
    }
  });

  // Get transcript status for a document
  app.get("/api/documents/:id/transcripts", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const document = await accessibleDocument(userId, req.params.id);

      if (!document) {
        return res.status(404).json({ message: "Document not found" });
      }

      const project = await storage.getProject(document.projectId);
      if (!project) {
        return res.status(404).json({ message: "Project not found" });
      }

      const status = await getTranscriptStatus(req.params.id);
      res.json(status);
    } catch (error) {
      console.error("Error fetching transcript status:", error);
      res.status(500).json({ message: "Failed to fetch transcript status" });
    }
  });

  // Retry a failed transcript extraction
  app.post("/api/transcripts/:id/retry", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      
      // Get transcript and verify ownership
      const { db } = await import("./db");
      const { videoTranscripts } = await import("@shared/schema");
      const { eq } = await import("drizzle-orm");
      
      const [transcript] = await db
        .select()
        .from(videoTranscripts)
        .where(eq(videoTranscripts.id, req.params.id));

      if (!transcript || !(await canAccessProject(userId, transcript.projectId))) {
        return res.status(404).json({ message: "Transcript not found" });
      }

      const document = await storage.getDocument(transcript.documentId);
      const project = await storage.getProject(transcript.projectId);
      
      if (!document || !project) {
        return res.status(404).json({ message: "Document or project not found" });
      }

      // Get ancestors for breadcrumbs
      const ancestors = await storage.getDocumentAncestors(document.id);
      const breadcrumbs = ancestors.map(a => a.title);

      const result = await retryTranscript(
        transcript.id,
        project.name,
        document.title,
        breadcrumbs
      );

      if (result.success) {
        res.json({ message: "Transcript retry initiated" });
      } else {
        res.status(500).json({ message: result.error || "Failed to retry transcript" });
      }
    } catch (error) {
      console.error("Error retrying transcript:", error);
      res.status(500).json({ message: "Failed to retry transcript" });
    }
  });

  // Manually trigger transcript sync for a document
  app.post("/api/documents/:id/sync-transcripts", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const document = await accessibleDocument(userId, req.params.id);

      if (!document) {
        return res.status(404).json({ message: "Document not found" });
      }

      const project = await storage.getProject(document.projectId);
      if (!project) {
        return res.status(404).json({ message: "Project not found" });
      }

      if (!document.content) {
        return res.json({ message: "No content to sync", added: 0, removed: 0 });
      }

      // Get ancestors for breadcrumbs
      const ancestors = await storage.getDocumentAncestors(document.id);
      const breadcrumbs = ancestors.map(a => a.title);

      const result = await syncDocumentVideoTranscripts(
        document.id,
        document.projectId,
        userId,
        document.content,
        project.name,
        document.title,
        breadcrumbs
      );

      res.json({
        message: "Transcript sync initiated",
        ...result
      });
    } catch (error) {
      console.error("Error syncing transcripts:", error);
      res.status(500).json({ message: "Failed to sync transcripts" });
    }
  });

  // Chat API endpoint - uses projects and pages as knowledge base
  // Knowledge base is dynamic: always fetches fresh data from database
  // Supports dual-mode: projects, company, or both
  app.post("/api/chat", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      
      const chatSchema = z.object({
        message: z.string().min(1),
        conversationHistory: z.array(z.object({
          role: z.enum(["user", "assistant"]),
          content: z.string()
        })).optional(),
        mode: z.enum(["projects", "company", "both"]).optional().default("both")
      });
      
      const parsed = chatSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid request", errors: parsed.error.errors });
      }
      
      const { message, conversationHistory = [], mode } = parsed.data;
      
      // Lazily get OpenAI client - handles missing API key gracefully
      let openai: OpenAI;
      try {
        openai = getOpenAIClient();
      } catch (error: any) {
        console.error("OpenAI API key not configured:", error.message);
        return res.status(500).json({ message: "Chat service is not configured. Please add your OpenAI API key." });
      }
      
      let projectOverview = "";
      let companyDocsOverview = "";
      let relevantContext = "";
      let searchResults: { documentId: string; chunkText: string; title: string; projectName: string; breadcrumbs: string[]; similarity: number }[] = [];
      let usedFallback = false;
      const citations: ChatCitation[] = [];
      
      // Get project overview and docs if mode includes projects. A Member reads
      // only the Projects they may see (#307), in the overview, the search and
      // the fallback alike.
      const scope = await visibleProjectScope(userId);
      if (mode === "projects" || mode === "both") {
        const projects = await storage.getProjects(userId, scope);
        projectOverview = "# Available Projects\n\n";
        for (const project of projects) {
          projectOverview += `- **${project.name}**`;
          if (project.description) {
            projectOverview += `: ${project.description}`;
          }
          projectOverview += "\n";
        }
        
        // Use vector search to find relevant documentation chunks
        try {
          searchResults = await searchSimilarChunks(
            projects.map((project) => project.id),
            message,
            mode === "both" ? 10 : 15,
          );
          
          if (searchResults.length > 0) {
            for (const result of searchResults) {
              citations.push({ id: result.documentId, title: result.title, kind: "project-document" });
            }
            relevantContext = "# Relevant Project Documentation\n\n";
            
            const byDocument = new Map<string, typeof searchResults>();
            for (const result of searchResults) {
              const key = `${result.projectName}/${result.title}`;
              const existing = byDocument.get(key) || [];
              existing.push(result);
              byDocument.set(key, existing);
            }
            
            Array.from(byDocument.entries()).forEach(([docKey, chunks]) => {
              const first = chunks[0];
              const breadcrumbPath = first.breadcrumbs.length > 0 
                ? first.breadcrumbs.join(" > ") + " > " + first.title
                : first.title;
              
              relevantContext += `## ${first.projectName} / ${breadcrumbPath}\n\n`;
              
              for (const chunk of chunks) {
                relevantContext += chunk.chunkText + "\n\n";
              }
            });
          }
        } catch (error) {
          console.error("Error searching embeddings:", error);
        }
        
        // Fallback for project docs
        if (searchResults.length === 0) {
          usedFallback = true;
          const allDocuments = await storage.getAllUserDocuments(userId, scope);
          const projects = await storage.getProjects(userId, scope);
          const projectMap = new Map(projects.map(p => [p.id, p]));
          
          if (allDocuments.length > 0) {
            relevantContext = "# Project Documentation Content\n\n";
            const MAX_FALLBACK_CHARS = mode === "both" ? 25000 : 50000;
            
            for (const doc of allDocuments) {
              if (relevantContext.length >= MAX_FALLBACK_CHARS) {
                relevantContext += "\n[Additional content available via semantic search...]\n";
                break;
              }
              citations.push({ id: doc.id, title: doc.title, kind: "project-document" });
            
            const project = projectMap.get(doc.projectId);
            const projectName = project?.name || "Unknown Project";
            
              relevantContext += `## ${projectName} / ${doc.title}\n`;
              const textContent = extractTextFromContent(doc.content);
              if (textContent) {
                relevantContext += textContent + "\n\n";
              } else {
                relevantContext += "(Empty page)\n\n";
              }
            }
          }
        }
      }
      
      // Get company documents if mode includes company
      if (mode === "company" || mode === "both") {
        // Document Access decides what the answer may read and cite (#278).
        const viewer = await accessViewer(userId);
        const accessGraph = await loadAccessGraph();
        const visibleDocs = await visibleWorkspaceDocuments(viewer, accessGraph);
        const allCompanyDocs = await storage.getCompanyDocuments();
        const companyDocs = allCompanyDocs.filter((doc) => visibleDocs.has(doc.id));
        const folders = (await storage.getCompanyDocumentFolders()).filter((folder) =>
          canSeeFolder(accessGraph, viewer, folder.id),
        );
        const folderMap = new Map(folders.map(f => [f.id, f]));
        
        // Always build company docs overview when in company or both mode
        companyDocsOverview = "# Company Documents\n\n";
        if (companyDocs.length > 0) {
          for (const doc of companyDocs) {
            const folder = doc.folderId ? folderMap.get(doc.folderId) : null;
            companyDocsOverview += `- **${doc.name}**`;
            if (folder) {
              companyDocsOverview += ` (in ${folder.name})`;
            }
            if (doc.fileName) {
              companyDocsOverview += ` [File: ${doc.fileName}]`;
            }
            if (doc.description) {
              companyDocsOverview += `: ${doc.description}`;
            }
            companyDocsOverview += "\n";
          }
          
          // Use vector search for company documents
          try {
            const wanted = mode === "both" ? 8 : 12;
            const companySearchResults = (await searchCompanyDocumentChunks(message, wanted * 4))
              .filter((result) => workspaceDocumentVisible(result.companyDocumentId, visibleDocs))
              .slice(0, wanted);
            
            if (companySearchResults.length > 0) {
              relevantContext += "\n\n# Relevant Company Documents\n\n";
              
              const byCompanyDoc = new Map<string, typeof companySearchResults>();
              for (const result of companySearchResults) {
                citations.push({
                  id: result.companyDocumentId,
                  title: result.title,
                  kind: "document",
                  effectiveAccess: visibleDocs.get(result.companyDocumentId),
                });
                const key = `${result.folderName}/${result.title}`;
                const existing = byCompanyDoc.get(key) || [];
                existing.push(result);
                byCompanyDoc.set(key, existing);
              }
              
              Array.from(byCompanyDoc.entries()).forEach(([docKey, chunks]) => {
                const first = chunks[0];
                const docPath = first.folderName !== "Root" 
                  ? `${first.folderName} / ${first.title}`
                  : first.title;
                
                relevantContext += `## Company: ${docPath}\n\n`;
                
                for (const chunk of chunks) {
                  relevantContext += chunk.chunkText + "\n\n";
                }
              });
            }
          } catch (companySearchError) {
            console.error("Error searching company document embeddings:", companySearchError);
          }
          
          // Fallback: If no embeddings found, include company docs directly
          if (!relevantContext.includes("# Relevant Company Documents")) {
            const companyContent: string[] = [];
            const MAX_COMPANY_CHARS = mode === "both" ? 15000 : 30000;
            let companyCharsUsed = 0;
            
            for (const doc of companyDocs) {
              if (companyCharsUsed >= MAX_COMPANY_CHARS) break;
              
              const folder = doc.folderId ? folderMap.get(doc.folderId) : null;
              const folderPath = folder ? `${folder.name} / ` : "";
              
              let docContent = `## Company: ${folderPath}${doc.name}\n`;
              
              if (doc.description) {
                docContent += `**Description:** ${doc.description}\n\n`;
              }
              
              if (doc.content) {
                const textContent = extractTextFromContent(doc.content);
                if (textContent) {
                  docContent += textContent + "\n\n";
                }
              }
              
              if (docContent.length + companyCharsUsed <= MAX_COMPANY_CHARS) {
                companyContent.push(docContent);
                companyCharsUsed += docContent.length;
                citations.push({
                  id: doc.id,
                  title: doc.name,
                  kind: "document",
                  access: doc.access,
                  effectiveAccess: visibleDocs.get(doc.id),
                });
              }
            }
            
            if (companyContent.length > 0) {
              relevantContext += "\n\n# Company Document Content\n\n" + companyContent.join("");
            }
          }
        } else {
          companyDocsOverview += "(No company documents available)\n";
        }
      }
      
      // Build system message based on mode
      const modeDescription = mode === "projects" 
        ? "project documentation" 
        : mode === "company" 
          ? "company documents" 
          : "both project documentation and company documents";
      
      const systemMessage = `You are DocuFlow Assistant, a helpful AI that assists users with their documentation. You currently have access to ${modeDescription}. When documents are created, updated, or deleted, the knowledge base is automatically updated.

${projectOverview}

${companyDocsOverview}

${relevantContext || "No specific documentation found related to this query. The documentation may be empty or the question may not relate to existing content."}

Instructions:
- Answer questions based on the documentation when the relevant content is shown above
- You can reference specific pages, projects, folders, and their content
- Help with documentation-related tasks like organizing content, suggesting improvements, or finding information
- Be concise and helpful
- If the relevant documentation section is empty or doesn't contain what was asked about, you can still help but clarify that the specific information wasn't found
- When referencing documentation, be specific about which source (project page or company document) the information comes from
- For questions about project documentation, reference the project and page names
- For questions about company documents, reference the folder and document names`;

      const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
        { role: "system", content: systemMessage },
        ...conversationHistory.map(msg => ({
          role: msg.role as "user" | "assistant",
          content: msg.content
        })),
        { role: "user", content: message }
      ];
      
      // Call OpenAI with gpt-4.1-nano as requested by user
      const response = await openai.chat.completions.create({
        model: "gpt-4.1-nano",
        messages,
        max_completion_tokens: 1024,
      });
      
      const assistantMessage = response.choices[0]?.message?.content || "I'm sorry, I couldn't generate a response.";
      
      res.json({ 
        message: assistantMessage,
        model: "gpt-4.1-nano",
        relevantDocs: searchResults.length,
        usedFallback,
        citations: uniqueChatCitations(citations),
      });
    } catch (error: any) {
      console.error("Error in chat:", error);
      res.status(500).json({ message: "Failed to process chat request", error: error.message });
    }
  });

  // ========== CRM Routes ==========

  // Get all CRM clients for the user
  app.get("/api/crm/clients", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      // Without `page` the route answers the whole list, as every picker reads it.
      if (req.query.page === undefined) {
        const clients = await storage.getCrmClients(userId);
        return res.json(clients);
      }
      const text = (name: string) => {
        const value = req.query[name];
        return typeof value === "string" && value.trim() ? value.trim() : undefined;
      };
      const open = text("openProjects");
      const result = await storage.getCrmClientPage({
        page: Math.max(1, parseInt(text("page") ?? "", 10) || 1),
        pageSize: Math.min(200, Math.max(1, parseInt(text("pageSize") ?? "", 10) || 50)),
        search: text("search"),
        status: text("status"),
        source: text("source"),
        openProjects: open === "yes" ? true : open === "no" ? false : undefined,
        sort: CRM_CLIENT_SORTS.find((sort) => sort === text("sort")),
        dir: text("dir") === "desc" ? "desc" : "asc",
      });
      res.json(result);
    } catch (error) {
      console.error("Error fetching CRM clients:", error);
      res.status(500).json({ message: "Failed to fetch clients" });
    }
  });

  // Get single CRM client with contacts
  app.get("/api/crm/clients/:id", isAuthenticated, async (req: any, res) => {
    try {
      const client = await storage.getCrmClient(req.params.id);
      
      if (!client) {
        return res.status(404).json({ message: "Client not found" });
      }
      
      // Company-wide visibility - all authenticated users can view clients
      const contacts = await storage.getCrmContacts(client.id);
      res.json({ ...client, contacts });
    } catch (error) {
      console.error("Error fetching CRM client:", error);
      res.status(500).json({ message: "Failed to fetch client" });
    }
  });

  // Create CRM client
  app.post("/api/crm/clients", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const parsed = insertCrmClientSchema.safeParse(req.body);
      
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid data", errors: parsed.error.errors });
      }
      
      const sourceIssue = await clientSourceIssue(parsed.data.source);
      if (sourceIssue) return res.status(400).json({ message: sourceIssue });
      
      const client = await storage.createCrmClient({ ...parsed.data, ownerId: userId });
      res.status(201).json(client);
    } catch (error) {
      console.error("Error creating CRM client:", error);
      res.status(500).json({ message: "Failed to create client" });
    }
  });

  // Update CRM client
  app.patch("/api/crm/clients/:id", isAuthenticated, async (req: any, res) => {
    try {
      const client = await storage.getCrmClient(req.params.id);
      
      if (!client) {
        return res.status(404).json({ message: "Client not found" });
      }
      
      // Company-wide access - all authenticated users can update clients
      const updateSchema = insertCrmClientSchema.partial();
      const parsed = updateSchema.safeParse(req.body);
      
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid data", errors: parsed.error.errors });
      }
      
      const sourceIssue = await clientSourceIssue(parsed.data.source, client.source);
      if (sourceIssue) return res.status(400).json({ message: sourceIssue });
      
      const updated = await storage.updateCrmClient(req.params.id, parsed.data);
      res.json(updated);
    } catch (error) {
      console.error("Error updating CRM client:", error);
      res.status(500).json({ message: "Failed to update client" });
    }
  });

  // Delete CRM client
  app.delete("/api/crm/clients/:id", isAuthenticated, async (req: any, res) => {
    try {
      const client = await storage.getCrmClient(req.params.id);
      
      if (!client) {
        return res.status(404).json({ message: "Client not found" });
      }
      
      // Company-wide access - all authenticated users can delete clients
      await storage.deleteCrmClient(req.params.id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting CRM client:", error);
      res.status(500).json({ message: "Failed to delete client" });
    }
  });

  // Create CRM contact for a client
  app.post("/api/crm/clients/:clientId/contacts", isAuthenticated, async (req: any, res) => {
    try {
      const client = await storage.getCrmClient(req.params.clientId);
      
      if (!client) {
        return res.status(404).json({ message: "Client not found" });
      }
      
      // Company-wide access - all authenticated users can create contacts
      const parsed = insertCrmContactSchema.safeParse({ ...req.body, clientId: req.params.clientId });
      
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid data", errors: parsed.error.errors });
      }
      
      const contact = await storage.createCrmContact(parsed.data);
      res.status(201).json(contact);
    } catch (error) {
      console.error("Error creating CRM contact:", error);
      res.status(500).json({ message: "Failed to create contact" });
    }
  });

  // Update CRM contact
  app.patch("/api/crm/contacts/:id", isAuthenticated, async (req: any, res) => {
    try {
      const contact = await storage.getCrmContact(req.params.id);
      
      if (!contact) {
        return res.status(404).json({ message: "Contact not found" });
      }
      
      // Company-wide access - all authenticated users can update contacts
      const updateSchema = insertCrmContactSchema.partial().omit({ clientId: true });
      const parsed = updateSchema.safeParse(req.body);
      
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid data", errors: parsed.error.errors });
      }
      
      const updated = await storage.updateCrmContact(req.params.id, parsed.data);
      res.json(updated);
    } catch (error) {
      console.error("Error updating CRM contact:", error);
      res.status(500).json({ message: "Failed to update contact" });
    }
  });

  // Delete CRM contact
  app.delete("/api/crm/contacts/:id", isAuthenticated, async (req: any, res) => {
    try {
      const contact = await storage.getCrmContact(req.params.id);
      
      if (!contact) {
        return res.status(404).json({ message: "Contact not found" });
      }
      
      // Company-wide access - all authenticated users can delete contacts
      await storage.deleteCrmContact(req.params.id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting CRM contact:", error);
      res.status(500).json({ message: "Failed to delete contact" });
    }
  });

  // The Opportunity fields a create or an edit may send (#276).
  const opportunityFieldsSchema = {
    opportunityOwnerId: z.string().nullable().optional(),
    source: z.string().max(OPTION_VALUE_MAX).nullable().optional(),
    estimatedValueMinor: z.number().int().min(0).max(ESTIMATED_VALUE_MINOR_MAX).nullable().optional(),
    estimatedValueCurrency: z.enum(OPPORTUNITY_CURRENCIES).nullable().optional(),
    lostReason: z.string().max(OPTION_VALUE_MAX).nullable().optional(),
    lostReasonDetail: z.string().max(LOST_REASON_DETAIL_MAX).nullable().optional(),
  };

  type OpportunityFieldsWrite = {
    status?: string;
    source?: string | null;
    lostReason?: string | null;
    lostReasonDetail?: string | null;
  };

  /** The values the Workspace's list for a module field offers. */
  async function offeredValues(moduleSlug: string, fieldSlug: string): Promise<string[]> {
    const modules = await storage.getCrmModules();
    const list = builtInList(moduleSlug, fieldSlug);
    const saved = modules.find((mod) => mod.slug === moduleSlug)?.fields?.find((field) => field.slug === fieldSlug)?.options;
    return list ? workspaceListOptions(list, saved).map((option) => option.value) : [];
  }

  /** A Client's Source is one the Workspace's list offers, or the one it already holds. */
  async function clientSourceIssue(source: string | null | undefined, held?: string | null): Promise<string | null> {
    if (!source || source === held) return null;
    return (await offeredValues("contacts", "source")).includes(source)
      ? null
      : `“${source}” is not in this Workspace's Source list.`;
  }

  /**
   * A Source or Lost reason is one the Workspace's list offers; a value already
   * held may stay. Only v2's Mark as lost requires a Lost reason: v1 still moves
   * a row to Lost without one.
   */
  async function opportunityWriteIssue(
    previous: OpportunityFieldsState & { source: string | null } | null,
    next: OpportunityFieldsState,
    data: OpportunityFieldsWrite,
    requireLostReason = false,
  ): Promise<string | null> {
    const issue = opportunityFieldsIssue(previous, next, {
      status: data.status !== undefined && data.status !== previous?.status,
      lostReason: data.lostReason !== undefined || data.lostReasonDetail !== undefined,
      requireLostReason,
    });
    if (issue) return issue;
    const source = data.source && data.source !== previous?.source ? data.source : null;
    const lostReason = data.lostReason && data.lostReason !== previous?.lostReason ? data.lostReason : null;
    if (!source && !lostReason) return null;
    if (source && !(await offeredValues("contacts", "source")).includes(source)) {
      return `“${source}” is not in this Workspace's Source list.`;
    }
    if (lostReason && !(await offeredValues("projects", "lost_reason")).includes(lostReason)) {
      return `“${lostReason}” is not in this Workspace's Lost reasons.`;
    }
    return null;
  }

  function blankToNull(value: string | null | undefined): string | null | undefined {
    return value === undefined ? undefined : value?.trim() || null;
  }

  // Get all CRM projects for Kanban view (no pagination)
  app.get("/api/crm/projects/all", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const result = await storage.getCrmProjects(userId, { page: 1, pageSize: 10000, ...(await visibleProjectScope(userId)), withTrackedTime: await canManageAdministration() });
      res.json(result);
    } catch (error) {
      console.error("Error fetching Projects:", error);
      res.status(500).json({ message: "Failed to fetch Projects" });
    }
  });

  app.get("/api/crm/projects/all-kanban", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      
      // Fetch all projects without pagination for kanban view
      const result = await storage.getCrmProjects(userId, { page: 1, pageSize: 10000, ...(await visibleProjectScope(userId)), withTrackedTime: await canManageAdministration() });
      res.json(result);
    } catch (error) {
      console.error("Error fetching CRM projects for kanban:", error);
      res.status(500).json({ message: "Failed to fetch CRM projects" });
    }
  });

  // Get paginated CRM projects
  app.get("/api/crm/projects", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      
      const page = parseInt(req.query.page as string) || 1;
      const pageSize = parseInt(req.query.pageSize as string) || 10;
      const text = (name: string) => {
        const value = req.query[name];
        return typeof value === "string" && value.trim() ? value.trim() : undefined;
      };
      const date = (name: string) => {
        const value = text(name);
        const parsed = value ? new Date(value) : null;
        return parsed && !Number.isNaN(parsed.getTime()) ? parsed : undefined;
      };
      // A Member's page holds only the Projects they may see. Owners and
      // Administrators see every one. `scope=visible` is the same rule (#310).
      const { visibleToUserId } = await visibleProjectScope(userId);

      const result = await storage.getCrmProjects(userId, {
        page,
        pageSize,
        deliveryOnly: text("kind") === "delivery",
        status: text("status"),
        projectStatus: text("projectStatus"),
        search: text("search"),
        clientId: text("clientId"),
        leadId: text("leadId"),
        tagId: text("tagId"),
        projectType: text("projectType"),
        dueFrom: date("dueFrom"),
        dueTo: date("dueTo"),
        dueNone: text("due") === "none",
        visibleToUserId,
        withTrackedTime: await canManageAdministration(),
        sort: CRM_PROJECT_SORTS.find((sort) => sort === text("sort")),
        dir: text("dir") === "desc" ? "desc" : "asc",
      });
      res.json(result);
    } catch (error) {
      console.error("Error fetching CRM projects:", error);
      res.status(500).json({ message: "Failed to fetch CRM projects" });
    }
  });

  // Get single CRM project with details
  app.get("/api/crm/projects/:id", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const crmProject = await storage.getCrmProject(req.params.id);
      
      if (!crmProject || !(await canAccessProject(userId, crmProject.projectId))) {
        return res.status(404).json({ message: "CRM Project not found" });
      }
      
      // Every user's tracked time is for Owners and Administrators only.
      if (await canManageAdministration()) {
        return res.json({ ...crmProject, trackedSeconds: await storage.getCrmProjectTrackedSeconds(crmProject.id) });
      }
      res.json(crmProject);
    } catch (error) {
      console.error("Error fetching CRM project:", error);
      res.status(500).json({ message: "Failed to fetch CRM project" });
    }
  });

  // Create CRM project with base project atomically (new flow: CRM is source of truth)
  app.post("/api/crm/projects", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      
      const createSchema = z.object({
        name: z.string().min(1, "Project name is required"),
        description: z.string().nullable().optional(),
        icon: z.string().optional(),
        clientId: z.string().nullable().optional(),
        status: z.string().optional(),
        projectType: z.string().optional(),
        assigneeId: z.string().nullable().optional(),
        startDate: z.string().nullable().optional(),
        dueDate: z.string().nullable().optional(),
        actualFinishDate: z.string().nullable().optional(),
        comments: z.string().nullable().optional(),
        budgetedHours: z.number().nullable().optional(),
        budgetedMinutes: z.number().int().min(0).max(59).nullable().optional(),
        actualHours: z.number().nullable().optional(),
        documentationEnabled: z.boolean().optional(),
        isDocumentationOnly: z.boolean().optional(),
        memberIds: z.array(z.string()).optional(),
        ...opportunityFieldsSchema,
      });
      
      const parsed = createSchema.safeParse(req.body);
      
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid data", errors: parsed.error.errors });
      }

      // A Plan without Clients and Opportunities creates light Projects: Internal,
      // Active unless a status is given. v2's New Project names Internal itself.
      const { projection: planPin, entitlements } = await planStanding();
      const lightProject =
        !entitlements.features.crm &&
        (parsed.data.projectType === undefined || parsed.data.projectType === "internal") &&
        !parsed.data.clientId;
      if (lightProject) {
        parsed.data.projectType = "internal";
        parsed.data.status ??= "won_in_progress";
      }

      // v1 names only an assignee; while the row is an Opportunity, that is its Owner too.
      const hasOpportunity = projectHasOpportunity({
        isDocumentationOnly: parsed.data.isDocumentationOnly ? 1 : 0,
        projectType: parsed.data.projectType || "one_time",
        status: parsed.data.status || "lead",
      });
      const opportunityFields = {
        opportunityOwnerId:
          parsed.data.opportunityOwnerId !== undefined
            ? parsed.data.opportunityOwnerId || null
            : hasOpportunity
              ? parsed.data.assigneeId || null
              : null,
        source: blankToNull(parsed.data.source) ?? null,
        estimatedValueMinor: parsed.data.estimatedValueMinor ?? null,
        estimatedValueCurrency: parsed.data.estimatedValueCurrency ?? null,
        lostReason: blankToNull(parsed.data.lostReason) ?? null,
        lostReasonDetail: blankToNull(parsed.data.lostReasonDetail) ?? null,
      };
      const opportunityIssue = await opportunityWriteIssue(
        null,
        {
          ...opportunityFields,
          status: parsed.data.status || "lead",
          projectType: parsed.data.projectType || "one_time",
          isDocumentationOnly: parsed.data.isDocumentationOnly ? 1 : 0,
        },
        { ...parsed.data, ...opportunityFields, status: parsed.data.status || "lead" },
      );
      if (opportunityIssue) {
        return res.status(400).json({ message: opportunityIssue });
      }
      const refusedFeature = projectWriteFeature(entitlements, parsed.data, { opportunity: hasOpportunity });
      if (refusedFeature) {
        return res
          .status(403)
          .json(new PlanFeatureNotIncludedError(refusedFeature, planPin.planKey, "write").body());
      }
      
      // Enforce unique project name per user
      const existing = await storage.getCrmProjects(userId, { pageSize: 1000 });
      const nameConflict = existing.data.some(
        (p: any) => (p.project?.name || p.name || '').trim().toLowerCase() === parsed.data.name.trim().toLowerCase()
      );
      if (nameConflict) {
        return res.status(409).json({ message: `A project named "${parsed.data.name}" already exists` });
      }

      const { project, crmProject: created } = await storage.createCrmProjectWithBase(
        {
          name: parsed.data.name,
          description: parsed.data.description || null,
          icon: parsed.data.icon || "folder",
          ownerId: userId,
        },
        {
          clientId: parsed.data.clientId || null,
          status: parsed.data.status || "lead",
          projectType: parsed.data.projectType || "one_time",
          assigneeId: parsed.data.assigneeId || null,
          startDate: parsed.data.startDate ? new Date(parsed.data.startDate) : null,
          dueDate: parsed.data.dueDate ? new Date(parsed.data.dueDate) : null,
          actualFinishDate: parsed.data.actualFinishDate ? new Date(parsed.data.actualFinishDate) : null,
          comments: parsed.data.comments || null,
          budgetedHours: parsed.data.budgetedHours ?? null,
          budgetedMinutes: parsed.data.budgetedMinutes ?? 0,
          actualHours: parsed.data.actualHours ?? null,
          documentationEnabled: parsed.data.documentationEnabled ? 1 : 0,
          isDocumentationOnly: parsed.data.isDocumentationOnly ? 1 : 0,
          ...opportunityFields,
        }
      );
      // Creation keeps its default Project type; a light Project, or one asked
      // for as Internal (v2's New Project), is Internal, and the update drops the
      // Opportunity creation made for the default type.
      const crmProject =
        lightProject || parsed.data.projectType === "internal"
          ? ((await storage.updateCrmProject(created.id, { projectType: "internal" })) ?? created)
          : created;

      // Handle memberIds provided at creation time
      // createCrmProjectWithBase always auto-adds the creator; honour the caller's explicit selection
      if (parsed.data.memberIds !== undefined) {
        const requestedIds = new Set(parsed.data.memberIds);
        // If creator was explicitly excluded, remove them
        if (!requestedIds.has(userId)) {
          await storage.removeProjectMember(crmProject.id, userId);
        }
        // Add any additional members (skip creator to avoid duplicate-insert errors)
        for (const memberId of requestedIds) {
          if (memberId !== userId) {
            await storage.addProjectMember(crmProject.id, memberId);
          }
        }
      }

      // Auto-sync: if an assignee was set, ensure they are also a member
      if (parsed.data.assigneeId) {
        await storage.addProjectMember(crmProject.id, parsed.data.assigneeId);
      }

      res.status(201).json({ project, crmProject });
    } catch (error) {
      console.error("Error creating CRM project:", error);
      res.status(500).json({ message: "Failed to create CRM project" });
    }
  });

  // Clone a CRM project
  app.post("/api/crm/projects/:id/clone", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const sourceProject = await storage.getCrmProject(req.params.id);
      
      if (!sourceProject || !(await canAccessProject(userId, sourceProject.projectId))) {
        return res.status(404).json({ message: "Source project not found" });
      }
      
      // Create a new project with same settings but new name
      const newName = `${sourceProject.project?.name || "Project"} (Copy)`;
      
      // Delivery work copies to a Planned Project; a sale starts over at `lead`.
      const sourceType = sourceProject.projectType || "one_time";
      const copyIsDelivery = isDeliveryProject(sourceProject);

      const { project, crmProject: created } = await storage.createCrmProjectWithBase(
        {
          name: newName,
          description: sourceProject.project?.description || null,
          icon: sourceProject.project?.icon || "folder",
          ownerId: userId,
        },
        {
          clientId: sourceProject.clientId || null,
          status: copyIsDelivery ? "won_not_started" : "lead",
          projectType: sourceType,
          assigneeId: sourceProject.assigneeId || null,
          startDate: null, // Reset dates
          dueDate: null,
          actualFinishDate: null,
          comments: sourceProject.comments || null,
          budgetedHours: sourceProject.budgetedHours ?? null,
          budgetedMinutes: sourceProject.budgetedMinutes ?? 0,
          actualHours: null, // Reset actual hours
          documentationEnabled: sourceProject.documentationEnabled || 0,
          isDocumentationOnly: sourceProject.isDocumentationOnly || 0,
        }
      );
      
      // Creation drops the type; set it as New Project does. Internal drops the Opportunity.
      const crmProject = (await storage.updateCrmProject(created.id, { projectType: sourceType })) ?? created;

      // Copy custom field values if they exist
      const customFieldValues = await storage.getCrmProjectCustomFields(req.params.id);
      if (customFieldValues && customFieldValues.length > 0) {
        for (const fieldValue of customFieldValues) {
          await storage.setCrmProjectCustomField(
            crmProject.id,
            fieldValue.fieldId,
            fieldValue.value
          );
        }
      }
      
      res.status(201).json({ project, crmProject });
    } catch (error) {
      console.error("Error cloning CRM project:", error);
      res.status(500).json({ message: "Failed to clone CRM project" });
    }
  });

  // Toggle documentation enabled for a CRM project
  app.patch("/api/crm/projects/:id/documentation", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const crmProject = await storage.getCrmProject(req.params.id);
      
      if (!crmProject || !(await canAccessProject(userId, crmProject.projectId))) {
        return res.status(404).json({ message: "CRM Project not found" });
      }
      
      const toggleSchema = z.object({
        enabled: z.boolean(),
      });
      
      const parsed = toggleSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid data", errors: parsed.error.errors });
      }
      
      const updated = await storage.toggleDocumentation(req.params.id, parsed.data.enabled, userId);
      res.json(updated);
    } catch (error) {
      console.error("Error toggling documentation:", error);
      res.status(500).json({ message: "Failed to toggle documentation" });
    }
  });

  // Move a documentation-only Project's Documents and Files to the Project they belong to.
  app.post("/api/crm/projects/:id/link-documentation", isAuthenticated, async (req: any, res) => {
    try {
      if (!(await canManageAdministration())) {
        return res.status(403).json({ message: "Only an Owner or an Administrator can link a Project's documentation" });
      }
      const parsed = z.object({ targetId: z.string().min(1) }).safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid data", errors: parsed.error.errors });
      }
      res.json(await linkDocumentation(req.params.id, parsed.data.targetId, getUserId(req)!));
    } catch (error) {
      if (error instanceof LinkDocumentationError) {
        return res.status(error.statusCode).json({ message: error.message });
      }
      console.error("Error linking documentation:", error);
      res.status(500).json({ message: "Failed to link documentation" });
    }
  });

  // Mark an Opportunity Lost from v2, or change the reason it was lost for.
  // v2 must say why; v1's PATCH below still moves a row to Lost without one.
  app.post("/api/crm/projects/:id/lost", isAuthenticated, async (req: any, res) => {
    try {
      const crmProject = await storage.getCrmProject(req.params.id);
      if (!crmProject || !(await canAccessProject(getUserId(req)!, crmProject.projectId))) {
        return res.status(404).json({ message: "CRM Project not found" });
      }
      if (!projectHasOpportunity(crmProject)) {
        return res.status(400).json({ message: "Only an Opportunity can be marked Lost." });
      }
      if (crmProject.status.startsWith("won")) {
        return res.status(400).json({ message: "A won Opportunity cannot be marked Lost." });
      }
      const parsed = z
        .object({
          lostReason: z.string().max(OPTION_VALUE_MAX).nullable().optional(),
          lostReasonDetail: z.string().max(LOST_REASON_DETAIL_MAX).nullable().optional(),
        })
        .safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid data", errors: parsed.error.errors });
      }
      await updateCrmProjectFromRequest(
        req,
        res,
        {
          ...(crmProject.status === "lost" ? {} : { status: "lost" }),
          lostReason: parsed.data.lostReason ?? null,
          lostReasonDetail: parsed.data.lostReasonDetail ?? null,
        },
        { requireLostReason: true },
      );
    } catch (error) {
      console.error("Error marking Opportunity Lost:", error);
      res.status(500).json({ message: "Failed to update CRM project" });
    }
  });

  // Update CRM project
  app.patch("/api/crm/projects/:id", isAuthenticated, async (req: any, res) => {
    await updateCrmProjectFromRequest(req, res, req.body, { requireLostReason: false });
  });

  async function updateCrmProjectFromRequest(
    req: any,
    res: any,
    body: unknown,
    options: { requireLostReason: boolean },
  ) {
    try {
      const userId = getUserId(req)!;
      const crmProject = await storage.getCrmProject(req.params.id);
      
      if (!crmProject || !(await canAccessProject(userId, crmProject.projectId))) {
        return res.status(404).json({ message: "CRM Project not found" });
      }
      
      const updateSchema = z.object({
        projectName: z.string().optional(),
        clientId: z.string().nullable().optional(),
        status: z.string().optional(),
        projectType: z.string().optional(),
        assigneeId: z.string().nullable().optional(),
        startDate: z.string().nullable().optional(),
        dueDate: z.string().nullable().optional(),
        actualFinishDate: z.string().nullable().optional(),
        comments: z.string().nullable().optional(),
        budgetedHours: z.number().nullable().optional(),
        budgetedMinutes: z.number().int().min(0).max(59).nullable().optional(),
        actualHours: z.number().nullable().optional(),
        projectDescription: z.string().nullable().optional(),
        ...opportunityFieldsSchema,
      }).partial();
      
      const parsed = updateSchema.safeParse(body);
      
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid data", errors: parsed.error.errors });
      }

      for (const key of ["source", "lostReason", "lostReasonDetail"] as const) {
        if (parsed.data[key] !== undefined) parsed.data[key] = blankToNull(parsed.data[key]);
      }
      // A Lost reason belongs to a Lost Opportunity: leaving Lost clears it.
      const leavingLost =
        parsed.data.status !== undefined && parsed.data.status !== "lost" && crmProject.status === "lost";
      if (leavingLost) {
        parsed.data.lostReason ??= null;
        parsed.data.lostReasonDetail ??= null;
      }
      const pick = <K extends keyof OpportunityFieldsState>(key: K) =>
        (parsed.data[key as keyof typeof parsed.data] !== undefined
          ? parsed.data[key as keyof typeof parsed.data]
          : crmProject[key]) as OpportunityFieldsState[K];
      const opportunityIssue = await opportunityWriteIssue(
        crmProject,
        {
          status: pick("status"),
          projectType: pick("projectType"),
          isDocumentationOnly: crmProject.isDocumentationOnly,
          estimatedValueMinor: pick("estimatedValueMinor"),
          estimatedValueCurrency: pick("estimatedValueCurrency"),
          lostReason: pick("lostReason"),
          lostReasonDetail: pick("lostReasonDetail"),
        },
        leavingLost ? { ...parsed.data, lostReason: undefined, lostReasonDetail: undefined } : parsed.data,
        options.requireLostReason,
      );
      if (opportunityIssue) {
        return res.status(400).json({ message: opportunityIssue });
      }
      // An open or Lost Opportunity is pipeline work; a won Client Project stays a Project.
      const { projection: planPin, entitlements } = await planStanding();
      const nextRow = { status: pick("status"), projectType: pick("projectType"), isDocumentationOnly: crmProject.isDocumentationOnly };
      const pipeline =
        projectHasOpportunity(nextRow) &&
        (!nextRow.status.startsWith("won") || !projectHasOpportunity(crmProject));
      const refusedFeature = projectWriteFeature(entitlements, parsed.data, {
        opportunity: pipeline,
        current: crmProject,
      });
      if (refusedFeature) {
        return res
          .status(403)
          .json(new PlanFeatureNotIncludedError(refusedFeature, planPin.planKey, "write").body());
      }
      
      // Update base project name and/or description if provided
      if (crmProject.projectId) {
        const projectUpdates: { name?: string; description?: string | null } = {};
        if (parsed.data.projectName !== undefined) {
          projectUpdates.name = parsed.data.projectName;
        }
        if (parsed.data.projectDescription !== undefined) {
          projectUpdates.description = parsed.data.projectDescription;
        }
        if (Object.keys(projectUpdates).length > 0) {
          await storage.updateProject(crmProject.projectId, projectUpdates);
        }
      }
      
      // Convert date strings to Date objects (exclude projectName/projectDescription from CRM update)
      const { projectName, projectDescription, ...crmFields } = parsed.data;
      const updateData: any = { ...crmFields };
      if (parsed.data.startDate !== undefined) {
        updateData.startDate = parsed.data.startDate ? new Date(parsed.data.startDate) : null;
      }
      if (parsed.data.dueDate !== undefined) {
        updateData.dueDate = parsed.data.dueDate ? new Date(parsed.data.dueDate) : null;
      }
      if (parsed.data.actualFinishDate !== undefined) {
        updateData.actualFinishDate = parsed.data.actualFinishDate ? new Date(parsed.data.actualFinishDate) : null;
      }
      
      // Check if assignee is changing to a new person
      const oldAssigneeId = crmProject.assigneeId;
      const newAssigneeId = parsed.data.assigneeId;
      const isNewAssignment = newAssigneeId && newAssigneeId !== oldAssigneeId && newAssigneeId !== userId;
      
      // Check if status is changing for stage history
      const oldStatus = crmProject.status;
      const newStatus = parsed.data.status;
      const isStatusChange = newStatus !== undefined && newStatus !== oldStatus;
      
      // Handle review time tracking - pause/resume timeline when entering/exiting review status
      const isReviewStatus = (status: string) => status.toLowerCase().includes('review');
      const wasInReview = isReviewStatus(oldStatus);
      const isNowInReview = newStatus ? isReviewStatus(newStatus) : wasInReview;
      
      if (isStatusChange) {
        if (!wasInReview && isNowInReview) {
          // Entering review status - start tracking review time
          updateData.reviewStartedAt = new Date();
        } else if (wasInReview && !isNowInReview && crmProject.reviewStartedAt) {
          // Exiting review status - calculate time spent in review and extend due date
          const reviewStartTime = new Date(crmProject.reviewStartedAt).getTime();
          const reviewEndTime = Date.now();
          const reviewDurationMs = reviewEndTime - reviewStartTime;
          const currentTotalReviewMs = crmProject.totalReviewMs || 0;
          
          updateData.totalReviewMs = currentTotalReviewMs + reviewDurationMs;
          updateData.reviewStartedAt = null;
          
          // Extend due date by the review duration if there's a due date
          if (crmProject.dueDate) {
            const currentDueDate = new Date(crmProject.dueDate);
            const newDueDate = new Date(currentDueDate.getTime() + reviewDurationMs);
            updateData.dueDate = newDueDate;
          }
        }
      }
      
      const updated = await storage.updateCrmProject(req.params.id, updateData);

      // Auto-sync: if a (new or unchanged) assignee is set, ensure they are also a member
      const effectiveAssigneeId = parsed.data.assigneeId !== undefined
        ? parsed.data.assigneeId
        : crmProject.assigneeId;
      if (effectiveAssigneeId) {
        await storage.addProjectMember(req.params.id, effectiveAssigneeId);
      }
      
      // Record stage history if status changed
      if (isStatusChange && updated) {
        try {
          await storage.createCrmProjectStageHistory({
            crmProjectId: req.params.id,
            fromStatus: oldStatus,
            toStatus: newStatus,
            changedById: userId,
          });
        } catch (historyError) {
          console.error("Error recording stage history:", historyError);
          // Don't fail the update if history recording fails
        }
      }
      
      // Send notification and email if assignee changed
      if (isNewAssignment && updated) {
        try {
          // Get assignee and assigner info
          const assignee = await storage.getUser(newAssigneeId);
          const assigner = await storage.getUser(userId);
          const projectName = crmProject.project?.name || "Untitled Project";
          
          if (assignee && assigner) {
            // Create in-app notification
            await storage.createNotification({
              userId: newAssigneeId,
              type: "assignment",
              crmProjectId: req.params.id,
              fromUserId: userId,
              message: `${assigner.firstName || 'Someone'} assigned you to "${projectName}"`,
            });
            
            // Send email notification
            const appUrl = `${req.protocol}://${req.get('host')}`;
            if (await emailEnabledForUser(newAssigneeId, "work-assignments")) {
              await sendProjectAssignmentEmail(
                assignee.email,
                assignee.firstName || 'Team Member',
                projectName,
                `${assigner.firstName || ''} ${assigner.lastName || ''}`.trim() || 'A team member',
                appUrl,
                req.params.id
              );
            }
          }
        } catch (notifError) {
          console.error("Error sending assignment notification:", notifError);
          // Don't fail the update if notification fails
        }
      }
      
      res.json(updated);
    } catch (error) {
      console.error("Error updating CRM project:", error);
      res.status(500).json({ message: "Failed to update CRM project" });
    }
  }

  // Get CRM project by documentation project ID
  // NOTE: This route MUST come before /api/crm/projects/:id to avoid matching "by-project" as :id
  app.get("/api/crm/projects/by-project/:projectId", isAuthenticated, async (req: any, res) => {
    try {
      const crmProject = await storage.getCrmProjectByProjectId(req.params.projectId);
      
      if (!crmProject || !(await canAccessProject(getUserId(req)!, req.params.projectId))) {
        return res.status(404).json({ message: "Project not found in CRM" });
      }
      
      res.json(crmProject);
    } catch (error) {
      console.error("Error fetching CRM project by project ID:", error);
      res.status(500).json({ message: "Failed to fetch project" });
    }
  });

  // Delete CRM project by project ID (for Documentation page)
  // NOTE: This route MUST come before /api/crm/projects/:id to avoid matching "by-project" as :id
  // Deleting a Project takes everything filed under it, so it is the Owner's
  // and Administrators' to do, on either route.
  app.delete("/api/crm/projects/by-project/:projectId", isAuthenticated, requireAdministration, async (req: any, res) => {
    try {
      const crmProject = await storage.getCrmProjectByProjectId(req.params.projectId);
      
      if (!crmProject) {
        return res.status(404).json({ message: "Project not found in CRM" });
      }
      
      await storage.deleteCrmProject(crmProject.id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting CRM project by project ID:", error);
      res.status(500).json({ message: "Failed to delete project" });
    }
  });

  // Delete CRM project by CRM project ID
  app.delete("/api/crm/projects/:id", isAuthenticated, requireAdministration, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const crmProject = await storage.getCrmProject(req.params.id);
      
      if (!crmProject) {
        return res.status(404).json({ message: "CRM Project not found" });
      }
      
      await storage.deleteCrmProject(req.params.id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting CRM project:", error);
      res.status(500).json({ message: "Failed to delete CRM project" });
    }
  });

  // ==================== CRM Tags ====================

  // Get all tags
  app.get("/api/crm/tags", isAuthenticated, async (req: any, res) => {
    try {
      const tags = await storage.getAllCrmTags();
      res.json(tags);
    } catch (error) {
      console.error("Error fetching CRM tags:", error);
      res.status(500).json({ message: "Failed to fetch tags" });
    }
  });

  // Create a new tag
  app.post("/api/crm/tags", isAuthenticated, async (req: any, res) => {
    try {
      const createSchema = z.object({
        name: z.string().min(1, "Tag name is required"),
        color: z.string().optional(),
      });
      
      const parsed = createSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid data", errors: parsed.error.errors });
      }
      
      const tag = await storage.createCrmTag(parsed.data);
      res.status(201).json(tag);
    } catch (error) {
      console.error("Error creating CRM tag:", error);
      res.status(500).json({ message: "Failed to create tag" });
    }
  });

  // Update a tag
  app.patch("/api/crm/tags/:id", isAuthenticated, async (req: any, res) => {
    try {
      const updateSchema = z.object({
        name: z.string().min(1).optional(),
        color: z.string().optional(),
      });
      
      const parsed = updateSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid data", errors: parsed.error.errors });
      }
      
      const tag = await storage.updateCrmTag(req.params.id, parsed.data);
      if (!tag) {
        return res.status(404).json({ message: "Tag not found" });
      }
      res.json(tag);
    } catch (error) {
      console.error("Error updating CRM tag:", error);
      res.status(500).json({ message: "Failed to update tag" });
    }
  });

  // Delete a tag
  app.delete("/api/crm/tags/:id", isAuthenticated, async (req: any, res) => {
    try {
      await storage.deleteCrmTag(req.params.id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting CRM tag:", error);
      res.status(500).json({ message: "Failed to delete tag" });
    }
  });

  // Get tags for a specific project
  app.get("/api/crm/projects/:id/tags", isAuthenticated, async (req: any, res) => {
    try {
      if (!(await canAccessCrmProject(getUserId(req)!, req.params.id))) {
        return res.status(404).json({ message: "Project not found" });
      }
      const tags = await storage.getCrmProjectTags(req.params.id);
      res.json(tags);
    } catch (error) {
      console.error("Error fetching project tags:", error);
      res.status(500).json({ message: "Failed to fetch project tags" });
    }
  });

  // Add tag to project
  app.post("/api/crm/projects/:id/tags/:tagId", isAuthenticated, async (req: any, res) => {
    try {
      if (!(await canAccessCrmProject(getUserId(req)!, req.params.id))) {
        return res.status(404).json({ message: "Project not found" });
      }
      const projectTag = await storage.addTagToProject(req.params.id, req.params.tagId);
      res.status(201).json(projectTag);
    } catch (error) {
      console.error("Error adding tag to project:", error);
      res.status(500).json({ message: "Failed to add tag to project" });
    }
  });

  // Remove tag from project
  app.delete("/api/crm/projects/:id/tags/:tagId", isAuthenticated, async (req: any, res) => {
    try {
      if (!(await canAccessCrmProject(getUserId(req)!, req.params.id))) {
        return res.status(404).json({ message: "Project not found" });
      }
      await storage.removeTagFromProject(req.params.id, req.params.tagId);
      res.status(204).send();
    } catch (error) {
      console.error("Error removing tag from project:", error);
      res.status(500).json({ message: "Failed to remove tag from project" });
    }
  });

  // ==================== CRM Project Stage History ====================

  // Get stage history for a CRM project
  app.get("/api/crm/projects/:id/stage-history", isAuthenticated, async (req: any, res) => {
    try {
      if (!(await canAccessCrmProject(getUserId(req)!, req.params.id))) {
        return res.status(404).json({ message: "Project not found" });
      }
      const history = await storage.getCrmProjectStageHistory(req.params.id);
      res.json(history);
    } catch (error) {
      console.error("Error fetching CRM project stage history:", error);
      res.status(500).json({ message: "Failed to fetch stage history" });
    }
  });

  // ==================== CRM Project Notes ====================

  // Get notes for a CRM project
  app.get("/api/crm/projects/:id/notes", isAuthenticated, async (req: any, res) => {
    try {
      if (!(await canAccessCrmProject(getUserId(req)!, req.params.id))) {
        return res.status(404).json({ message: "Project not found" });
      }
      const notes = await storage.getCrmProjectNotes(req.params.id);
      res.json(notes);
    } catch (error) {
      console.error("Error fetching CRM project notes:", error);
      res.status(500).json({ message: "Failed to fetch notes" });
    }
  });

  // Create a note for a CRM project
  app.post("/api/crm/projects/:id/notes", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      if (!(await canAccessCrmProject(userId, req.params.id))) {
        return res.status(404).json({ message: "Project not found" });
      }
      const createSchema = z.object({
        content: z.string().min(1, "Note content is required"),
        mentionedUserIds: z.array(z.string()).optional(),
        audioUrl: z.string().optional(),
        audioRecordingId: z.string().optional(),
        transcriptStatus: z.string().optional(),
        attachments: z.array(z.object({
          url: z.string(),
          filename: z.string(),
          filesize: z.number(),
          filetype: z.string(),
        })).optional(),
      });
      
      const parsed = createSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid data", errors: parsed.error.errors });
      }
      
      const note = await storage.createCrmProjectNote({
        crmProjectId: req.params.id,
        content: parsed.data.content,
        createdById: userId,
        mentionedUserIds: parsed.data.mentionedUserIds || null,
        audioUrl: parsed.data.audioUrl || null,
        audioRecordingId: parsed.data.audioRecordingId || null,
        transcriptStatus: parsed.data.transcriptStatus || null,
        attachments: parsed.data.attachments ? JSON.stringify(parsed.data.attachments) : null,
      });
      
      // Create notifications for mentioned users (excluding the note author)
      const mentionedUserIds = parsed.data.mentionedUserIds || [];
      for (const mentionedUserId of mentionedUserIds) {
        if (mentionedUserId !== userId) {
          await storage.createNotification({
            userId: mentionedUserId,
            type: "mention",
            noteId: note.id,
            crmProjectId: req.params.id,
            fromUserId: userId,
          });
        }
      }
      
      res.status(201).json(note);
    } catch (error) {
      console.error("Error creating CRM project note:", error);
      res.status(500).json({ message: "Failed to create note" });
    }
  });

  // Update a note
  app.patch("/api/crm/projects/:projectId/notes/:noteId", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      if (!(await canAccessCrmProject(userId, req.params.projectId))) {
        return res.status(404).json({ message: "Project not found" });
      }
      const updateSchema = z.object({
        content: z.string().min(1, "Note content is required").optional(),
        mentionedUserIds: z.array(z.string()).optional().nullable(),
        attachments: z.array(z.object({
          url: z.string(),
          filename: z.string(),
          filesize: z.number(),
          filetype: z.string(),
        })).optional().nullable(),
      });
      
      const parsed = updateSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid data", errors: parsed.error.errors });
      }
      
      // Get existing note to compare mentions
      const existingNotes = await storage.getCrmProjectNotes(req.params.projectId);
      const existingNote = existingNotes.find(n => n.id === req.params.noteId);
      if (!existingNote) {
        return res.status(404).json({ message: "Note not found" });
      }
      // Only its author edits a note, the Owner and Administrators included (#310).
      if (existingNote.createdById !== userId) {
        return res.status(403).json({ message: "Only the author of a note can edit it" });
      }
      const oldMentions = existingNote.mentionedUserIds || [];
      
      const updateData: { content?: string; mentionedUserIds?: string[] | null; attachments?: string | null } = {};
      if (parsed.data.content !== undefined) {
        updateData.content = parsed.data.content;
      }
      if (parsed.data.mentionedUserIds !== undefined) {
        updateData.mentionedUserIds = parsed.data.mentionedUserIds;
      }
      if (parsed.data.attachments !== undefined) {
        updateData.attachments = parsed.data.attachments ? JSON.stringify(parsed.data.attachments) : null;
      }
      const note = await storage.updateCrmProjectNote(req.params.noteId, updateData);
      if (!note) {
        return res.status(404).json({ message: "Note not found" });
      }
      
      // Create notifications only for newly mentioned users
      if (parsed.data.mentionedUserIds) {
        const newMentions = parsed.data.mentionedUserIds.filter(id => !oldMentions.includes(id));
        for (const mentionedUserId of newMentions) {
          if (mentionedUserId !== userId) {
            await storage.createNotification({
              userId: mentionedUserId,
              type: "mention",
              noteId: note.id,
              crmProjectId: req.params.projectId,
              fromUserId: userId,
            });
          }
        }
      }
      
      res.json(note);
    } catch (error) {
      console.error("Error updating CRM project note:", error);
      res.status(500).json({ message: "Failed to update note" });
    }
  });

  // Delete a note
  app.delete("/api/crm/projects/:projectId/notes/:noteId", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      if (!(await canAccessCrmProject(userId, req.params.projectId))) {
        return res.status(404).json({ message: "Project not found" });
      }
      const notes = await storage.getCrmProjectNotes(req.params.projectId);
      const note = notes.find((row) => row.id === req.params.noteId);
      // Only its author deletes a note, the Owner and Administrators included (#310).
      if (note && note.createdById !== userId) {
        return res.status(403).json({ message: "Only the author of a note can delete it" });
      }
      if (note) {
        await storage.deleteCrmProjectNote(note.id);
      }
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting CRM project note:", error);
      res.status(500).json({ message: "Failed to delete note" });
    }
  });

  // Get all users for assignee dropdown / screenshots filter
  app.get("/api/users", isAuthenticated, async (req: any, res) => {
    try {
      const includeArchived = req.query.includeArchived === "true" && (await canManageAdministration());
      const users = await storage.getWorkspaceUsers({ includeArchived });
      res.json(users);
    } catch (error) {
      console.error("Error fetching users:", error);
      res.status(500).json({ message: "Failed to fetch users" });
    }
  });

  // ==================== Company Document Folders ====================
  //
  // Every read below answers only what the reader's Document Access lets them
  // see (#278). A Folder or item they cannot see is answered exactly as one
  // that does not exist, so its name and its existence stay out of reach.

  /** The reader and the Workspace's access graph, loaded once for one request. */
  async function documentAccessFor(req: any) {
    const [viewer, graph] = await Promise.all([accessViewer(getUserId(req)!), loadAccessGraph()]);
    return { viewer, graph };
  }

  /** A Workspace Document or File this reader may see, or undefined as if it were not there. */
  async function visibleCompanyDocument(req: any, id: string) {
    const document = await storage.getCompanyDocument(id);
    if (!document) return undefined;
    const { viewer, graph } = await documentAccessFor(req);
    if (!canSeeDocument(graph, viewer, document)) return undefined;
    return annotateDocument(graph, viewer, document);
  }

  // List all folders
  app.get("/api/company-document-folders", isAuthenticated, async (req: any, res) => {
    try {
      const { viewer, graph } = await documentAccessFor(req);
      const folders = await storage.getCompanyDocumentFolders();
      res.json(
        folders
          .filter((folder) => canSeeFolder(graph, viewer, folder.id))
          .map((folder) => annotateFolder(graph, viewer, folder)),
      );
    } catch (error) {
      console.error("Error fetching company document folders:", error);
      res.status(500).json({ message: "Failed to fetch folders" });
    }
  });

  // Get single folder
  app.get("/api/company-document-folders/:id", isAuthenticated, async (req: any, res) => {
    try {
      const folder = await storage.getCompanyDocumentFolder(req.params.id);
      const { viewer, graph } = await documentAccessFor(req);
      if (!folder || !canSeeFolder(graph, viewer, folder.id)) {
        return res.status(404).json({ message: "Folder not found" });
      }
      res.json(annotateFolder(graph, viewer, folder));
    } catch (error) {
      console.error("Error fetching folder:", error);
      res.status(500).json({ message: "Failed to fetch folder" });
    }
  });

  // Create folder
  app.post("/api/company-document-folders", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const createSchema = z.object({
        name: folderNameSchema,
        description: z.string().optional(),
        parentId: z.string().min(1).nullable().optional(),
      });
      
      const parsed = createSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json(invalidName(parsed.error));
      }

      const parentId = parsed.data.parentId ?? null;
      if (parentId) {
        const { viewer, graph } = await documentAccessFor(req);
        if (!canSeeFolder(graph, viewer, parentId)) {
          return res.status(400).json({ message: "The parent Folder does not exist in this Workspace" });
        }
      }
      
      const folder = await storage.createCompanyDocumentFolder({
        name: parsed.data.name,
        description: parsed.data.description || null,
        parentId,
        createdById: userId,
      });
      
      res.status(201).json(folder);
    } catch (error) {
      console.error("Error creating folder:", error);
      res.status(500).json({ message: "Failed to create folder" });
    }
  });

  // Update folder (rename/update)
  app.patch("/api/company-document-folders/:id", isAuthenticated, async (req: any, res) => {
    try {
      const updateSchema = z.object({
        name: folderNameSchema.optional(),
        description: z.string().optional().nullable(),
      });
      
      const parsed = updateSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json(invalidName(parsed.error));
      }

      const { viewer, graph } = await documentAccessFor(req);
      if (!canSeeFolder(graph, viewer, req.params.id)) {
        return res.status(404).json({ message: "Folder not found" });
      }
      
      const folder = await storage.updateCompanyDocumentFolder(req.params.id, parsed.data);
      if (!folder) {
        return res.status(404).json({ message: "Folder not found" });
      }
      
      res.json(folder);
    } catch (error) {
      console.error("Error updating folder:", error);
      res.status(500).json({ message: "Failed to update folder" });
    }
  });

  // Delete folder
  app.delete("/api/company-document-folders/:id", isAuthenticated, async (req: any, res) => {
    try {
      const { viewer, graph } = await documentAccessFor(req);
      if (!canSeeFolder(graph, viewer, req.params.id)) {
        return res.status(404).json({ message: "Folder not found" });
      }
      if (!viewer.administrator) {
        return res.status(403).json({ message: "Only an Owner or an Administrator can delete folders" });
      }
      
      const folder = await storage.deleteCompanyDocumentFolder(req.params.id);
      if (!folder) {
        return res.status(404).json({ message: "Folder not found" });
      }
      
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting folder:", error);
      res.status(500).json({ message: "Failed to delete folder" });
    }
  });

  // ==================== Company Documents ====================
  
  // List company documents (optionally by folder)
  app.get("/api/company-documents", isAuthenticated, async (req: any, res) => {
    try {
      const folderId = req.query.folderId as string | undefined;
      const { viewer, graph } = await documentAccessFor(req);
      if (folderId && !canSeeFolder(graph, viewer, folderId)) {
        return res.json([]);
      }
      const documents = await storage.getCompanyDocuments(folderId);
      res.json(
        documents
          .filter((document) => canSeeDocument(graph, viewer, document))
          .map((document) => annotateDocument(graph, viewer, document)),
      );
    } catch (error) {
      console.error("Error fetching company documents:", error);
      res.status(500).json({ message: "Failed to fetch company documents" });
    }
  });
  
  // Every visible folder and document at once, without their text
  app.get("/api/company-documents/register", isAuthenticated, async (req: any, res) => {
    try {
      const [{ viewer, graph }, folders, documents] = await Promise.all([
        documentAccessFor(req),
        storage.getCompanyDocumentFolders(),
        storage.getCompanyDocumentRegister(),
      ]);
      res.json({
        folders: folders
          .filter((folder) => canSeeFolder(graph, viewer, folder.id))
          .map((folder) => annotateFolder(graph, viewer, folder)),
        documents: documents
          .filter((document) => canSeeDocument(graph, viewer, document))
          .map((document) => annotateDocument(graph, viewer, document)),
      });
    } catch (error) {
      console.error("Error fetching the company document register:", error);
      res.status(500).json({ message: "Failed to fetch company documents" });
    }
  });

  // Search company documents and folders
  app.get("/api/company-documents/search", isAuthenticated, async (req: any, res) => {
    try {
      const query = req.query.q as string;
      if (!query || query.trim().length === 0) {
        return res.json({ documents: [], folders: [] });
      }
      // No count of what was left out: a count per query would let a Member
      // probe for the names of items they cannot see.
      const { viewer, graph } = await documentAccessFor(req);
      const documents = (await storage.searchCompanyDocuments(query))
        .filter((document) => canSeeDocument(graph, viewer, document))
        .map((document) => annotateDocument(graph, viewer, document));
      const folders = (await storage.searchCompanyDocumentFolders(query))
        .filter((folder) => canSeeFolder(graph, viewer, folder.id))
        .map((folder) => annotateFolder(graph, viewer, folder));
      res.json({ documents, folders });
    } catch (error) {
      console.error("Error searching company documents:", error);
      res.status(500).json({ message: "Failed to search documents" });
    }
  });

  // Get upload URL for company document
  app.post("/api/company-documents/upload-url", isAuthenticated, async (req: any, res) => {
    try {
      const port = createKnowledgeObjectStorage();
      const slot = await port.createUploadSlot(getUserId(req)!);
      res.json({ uploadURL: slot.uploadURL, objectPath: slot.objectPath });
    } catch (error) {
      console.error("Error getting upload URL:", error);
      res.status(500).json({ message: "Failed to get upload URL" });
    }
  });

  // Get single company document
  app.get("/api/company-documents/:id", isAuthenticated, async (req: any, res) => {
    try {
      const document = await visibleCompanyDocument(req, req.params.id);
      if (!document) {
        return res.status(404).json({ message: "Document not found" });
      }
      res.json(document);
    } catch (error) {
      console.error("Error fetching company document:", error);
      res.status(500).json({ message: "Failed to fetch document" });
    }
  });

  // Create company document record after upload (or create a text document)
  app.post("/api/company-documents", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      
      const createSchema = z.object({
        name: documentNameSchema,
        description: z.string().optional(),
        content: z.any().optional(),
        fileName: z.string().optional(),
        fileSize: z.number().optional(),
        mimeType: z.string().optional(),
        storagePath: z.string().optional(),
        folderId: z.string().optional(),
      });
      
      const parsed = createSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json(invalidName(parsed.error));
      }

      if (parsed.data.folderId) {
        const { viewer, graph } = await documentAccessFor(req);
        if (!canSeeFolder(graph, viewer, parsed.data.folderId)) {
          return res.status(400).json({ message: "The Folder does not exist in this Workspace" });
        }
      }
      
      // If it's an uploaded file, set ACL policy and land it through the
      // Knowledge object-storage port (two-phase finalize + scan).
      let fileId: string | undefined;
      if (parsed.data.storagePath) {
        const objectStorageService = new ObjectStorageService();
        await objectStorageService.trySetObjectEntityAclPolicy(
          parsed.data.storagePath,
          {
            owner: userId,
            visibility: "private",
          }
        );
        const port = createKnowledgeObjectStorage();
        const objectPath = objectStorageService.normalizeObjectEntityPath(parsed.data.storagePath);
        const file = await port.finalizeUpload({
          objectPath,
          name: parsed.data.name,
          fileName: parsed.data.fileName || parsed.data.name,
          mimeType: parsed.data.mimeType || "application/octet-stream",
          fileSize: parsed.data.fileSize,
          uploadedById: userId,
          folderId: parsed.data.folderId,
          description: parsed.data.description,
        });
        await port.scan(file.id);
        fileId = file.id;
      }
      
      const document = await storage.createCompanyDocument({
        ...(fileId ? { id: fileId } : {}),
        name: parsed.data.name,
        description: parsed.data.description || null,
        content: parsed.data.content || null,
        fileName: parsed.data.fileName || null,
        fileSize: parsed.data.fileSize || null,
        mimeType: parsed.data.mimeType || null,
        storagePath: parsed.data.storagePath || null,
        folderId: parsed.data.folderId || null,
        uploadedById: userId,
      });
      
      // Generate embeddings asynchronously (don't block response)
      const generateEmbeddingsAsync = async () => {
        try {
          const folder = parsed.data.folderId 
            ? await storage.getCompanyDocumentFolder(parsed.data.folderId)
            : null;
          const folderName = folder?.name || "Root";
          
          const embeddingContent = await companyDocumentEmbeddingContent(document);

          if (embeddingContent) {
            await updateCompanyDocumentEmbeddings(
              document.id,
              parsed.data.folderId || null,
              parsed.data.name,
              embeddingContent,
              folderName,
              parsed.data.mimeType
            );
            console.log(`[Embeddings] Successfully generated embeddings for document: ${document.id}`);
          }
        } catch (embeddingError) {
          console.error("Failed to generate company document embeddings:", embeddingError);
        }
      };
      
      // Run async without blocking
      generateEmbeddingsAsync();
      
      res.status(201).json(document);
    } catch (error) {
      console.error("Error creating company document:", error);
      res.status(500).json({ message: "Failed to create company document" });
    }
  });

  // Update company document
  app.patch("/api/company-documents/:id", isAuthenticated, async (req: any, res) => {
    try {
      const updateSchema = z.object({
        name: documentNameSchema.optional(),
        description: z.string().optional(),
        content: z.any().optional(),
        folderId: z.string().min(1).nullable().optional(),
        expectedUpdatedAt: expectedUpdatedAtSchema,
      });
      
      const parsed = updateSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json(invalidName(parsed.error));
      }

      const existing = await storage.getCompanyDocument(req.params.id);
      const { viewer, graph } = await documentAccessFor(req);
      if (!existing || !canSeeDocument(graph, viewer, existing)) {
        return res.status(404).json({ message: "Document not found" });
      }

      const { expectedUpdatedAt, folderId, ...data } = parsed.data;
      const moving = folderId !== undefined && folderId !== existing.folderId;
      if (moving) {
        // A move can widen who reads the item, so it takes the right to change its access.
        if (!canChangeAccess(viewer, existing.uploadedById)) {
          return res.status(403).json({ message: "Only the owner of this item or an Administrator can move it" });
        }
        if (folderId && !canSeeFolder(graph, viewer, folderId)) {
          return res.status(400).json({ message: "The Folder does not exist in this Workspace" });
        }
        // An owner may change the item's own level, never what its Folders demand.
        if (!viewer.administrator && !keepsClosedFolders(graph.folders, existing.folderId, folderId)) {
          return res.status(403).json({ message: "Only an Administrator can move this item out of a Folder with limited access" });
        }
      }
      
      const document = await storage.updateCompanyDocument(
        req.params.id,
        moving ? { ...data, folderId } : data,
        { expectedUpdatedAt, actorId: viewer.userId },
      );
      if (!document) {
        const current = expectedUpdatedAt && (await visibleCompanyDocument(req, req.params.id));
        if (!current) return res.status(404).json({ message: "Document not found" });
        return res.status(409).json(documentChanged(current));
      }
      
      // Both edits reach the index: the title is part of every chunk's text, so
      // a rename re-shapes what the document is searched by just as an edit does.
      if (parsed.data.content || parsed.data.name) {
        try {
          const folder = document.folderId
            ? await storage.getCompanyDocumentFolder(document.folderId)
            : null;
          // Re-extracted from storage for an uploaded file, whose text was never
          // in `content`. A null answer leaves the existing chunks alone — it
          // used to reach `updateCompanyDocumentEmbeddings` as empty content and
          // replace them with an "(Empty page)" placeholder (#43).
          const embeddingContent = await companyDocumentEmbeddingContent(document);
          if (embeddingContent) {
            await updateCompanyDocumentEmbeddings(
              document.id,
              document.folderId || null,
              document.name,
              embeddingContent,
              folder?.name || "Root",
              document.mimeType || undefined
            );
          }
        } catch (embeddingError) {
          console.error("Failed to update company document embeddings:", embeddingError);
        }
      }
      
      res.json(annotateDocument(graph, viewer, document));
    } catch (error) {
      console.error("Error updating company document:", error);
      res.status(500).json({ message: "Failed to update document" });
    }
  });

  // Stream company document (for inline viewing)
  app.get("/api/company-documents/:id/stream", isAuthenticated, async (req: any, res) => {
    try {
      const document = await visibleCompanyDocument(req, req.params.id);
      
      if (!document) {
        return res.status(404).json({ message: "Document not found" });
      }
      
      if (!document.storagePath || !document.fileName || !document.mimeType) {
        return res.status(400).json({ message: "This document is not a streamable file" });
      }

      if (!(await knowledgeFileIsReadable(document.id))) {
        return res.status(404).json({ message: "File not found in storage" });
      }
      
      const objectStorageService = new ObjectStorageService();
      
      try {
        const normalizedPath = objectStorageService.normalizeObjectEntityPath(document.storagePath);
        const objectFile = await objectStorageService.getObjectEntityFile(normalizedPath);
        
        // Set content disposition for inline viewing (not download)
        res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(document.fileName)}"`);
        res.setHeader('Content-Type', document.mimeType);
        
        objectStorageService.downloadObject(objectFile, res);
      } catch (error) {
        if (error instanceof ObjectNotFoundError) {
          return res.status(404).json({ message: "File not found in storage" });
        }
        throw error;
      }
    } catch (error) {
      console.error("Error streaming company document:", error);
      res.status(500).json({ message: "Failed to stream document" });
    }
  });

  // Convert Word document to HTML for preview
  app.get("/api/company-documents/:id/word-html", isAuthenticated, async (req: any, res) => {
    try {
      const document = await visibleCompanyDocument(req, req.params.id);
      
      if (!document) {
        return res.status(404).json({ message: "Document not found" });
      }
      
      if (!document.storagePath || !document.fileName || !document.mimeType) {
        return res.status(400).json({ message: "This document is not a file" });
      }

      if (!(await knowledgeFileIsReadable(document.id))) {
        return res.status(404).json({ message: "File not found in storage" });
      }
      
      // Check if it's a Word document
      const isWordDoc = document.mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
                        document.mimeType === 'application/msword' ||
                        document.fileName?.endsWith('.docx') ||
                        document.fileName?.endsWith('.doc');
      
      if (!isWordDoc) {
        return res.status(400).json({ message: "Not a Word document" });
      }
      
      const objectStorageService = new ObjectStorageService();
      
      try {
        const normalizedPath = objectStorageService.normalizeObjectEntityPath(document.storagePath);
        const objectFile = await objectStorageService.getObjectEntityFile(normalizedPath);
        
        // Download file to buffer
        const buffer = await objectStorageService.readObjectBytes(objectFile);

        // Convert to HTML using mammoth
        const result = await mammoth.convertToHtml({ buffer });
        
        res.json({ 
          html: result.value,
          messages: result.messages 
        });
      } catch (error) {
        if (error instanceof ObjectNotFoundError) {
          return res.status(404).json({ message: "File not found in storage" });
        }
        throw error;
      }
    } catch (error) {
      console.error("Error converting Word document:", error);
      res.status(500).json({ message: "Failed to convert document" });
    }
  });

  // Download company document
  app.get("/api/company-documents/:id/download", isAuthenticated, async (req: any, res) => {
    try {
      const document = await visibleCompanyDocument(req, req.params.id);
      
      if (!document) {
        return res.status(404).json({ message: "Document not found" });
      }
      
      // Only uploaded files (not text documents) have storage paths
      if (!document.storagePath || !document.fileName || !document.mimeType) {
        return res.status(400).json({ message: "This document is not a downloadable file" });
      }

      if (!(await knowledgeFileIsReadable(document.id))) {
        return res.status(404).json({ message: "File not found in storage" });
      }
      
      const objectStorageService = new ObjectStorageService();
      
      try {
        // Normalize the storage path (converts full GCS URL to /objects/ path)
        const normalizedPath = objectStorageService.normalizeObjectEntityPath(document.storagePath);
        const objectFile = await objectStorageService.getObjectEntityFile(normalizedPath);
        
        // Set content disposition for download with original filename
        res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(document.fileName)}"`);
        res.setHeader('Content-Type', document.mimeType);
        
        objectStorageService.downloadObject(objectFile, res);
      } catch (error) {
        if (error instanceof ObjectNotFoundError) {
          return res.status(404).json({ message: "File not found in storage" });
        }
        throw error;
      }
    } catch (error) {
      console.error("Error downloading company document:", error);
      res.status(500).json({ message: "Failed to download document" });
    }
  });

  // Delete company document
  app.delete("/api/company-documents/:id", isAuthenticated, async (req: any, res) => {
    try {
      const document = await visibleCompanyDocument(req, req.params.id);
      
      if (!document) {
        return res.status(404).json({ message: "Document not found" });
      }
      if (!(await canManageAdministration())) {
        return res.status(403).json({ message: "Only an Owner or an Administrator can delete documents" });
      }

      // Delete embeddings first
      try {
        await deleteCompanyDocumentEmbeddings(req.params.id);
      } catch (embeddingError) {
        console.error("Failed to delete company document embeddings:", embeddingError);
      }

      // Combined HTTP still deletes the row here. Object purge (bytes, Index
      // Artifacts, hold) is the Knowledge port — Trash-then-purge is later.
      await storage.deleteCompanyDocument(req.params.id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting company document:", error);
      res.status(500).json({ message: "Failed to delete document" });
    }
  });

  // Manage access on Workspace Documents and Folders, and Project Files (#278).
  registerKnowledgeRoutes(app);

  // ==================== Admin Routes ====================
  // Administration is governed by the Workspace Role (#238). The routes below
  // once read the global `users.role` column, which no Workspace created
  // through #217 ever sets — its Owner was refused their own Workspace.
  //
  // `/api/admin/users*` is the platform directory, not a Workspace surface.
  // It is an operator route: Platform Staff only. `users.role` grants nothing
  // here (#300, ADR-0015). A customer User with `role = "admin"` is refused.

  // Administration reaches the daily-updates dashboard, and so does any
  // Membership granted the "view daily updates" Capability.
  const requireDailyUpdates = async (_req: any, res: any, next: any) => {
    if (!(await canViewDailyUpdates())) {
      return res.status(403).json({ message: "Access denied" });
    }
    next();
  };

  /** The Work Schedule, read-only (#439): Members see when the Daily Update reminder goes out. */
  app.get("/api/work-schedule", isAuthenticated, async (_req, res) => {
    try {
      res.json(await getWorkSchedule());
    } catch (error) {
      console.error("Error fetching the Work Schedule:", error);
      res.status(500).json({ message: "Failed to fetch the Work Schedule" });
    }
  });

  // Org settings — screenshot policy, timezone allow-list, Workspace time zone, Work Schedule
  app.get("/api/admin/org-settings", isAuthenticated, requireAdministration, async (_req, res) => {
    try {
      const [screenshotPolicy, allowedTimezones, helpCenterScreenshots, workSchedule, retention] = await Promise.all([
        storage.getScreenshotPolicy(),
        storage.getAllowedTimezones(),
        storage.getHelpCenterScreenshots(),
        getWorkSchedule(),
        getRetentionSetting(),
      ]);
      // A shortened retention period waits 7 days (#68): until then the previous one is in force.
      const now = new Date();
      const captureRetention = {
        appliesAt: retentionChangeAppliesAt(retention, now)?.toISOString() ?? null,
        inForceMonths: enforcedRetentionMonths(retention, now),
      };
      // Whether the Simultaneous Timers option can be turned on here, and from when (ADR-0031).
      const simultaneousTimers = {
        launched: simultaneousTimersLaunched(),
        launchAt: simultaneousTimersLaunchAt()?.toISOString() ?? null,
        includedInPlan: await featureIncluded("projectManagement"),
      };
      res.json({
        screenshotPolicy,
        allowedTimezones,
        helpCenterScreenshots,
        timeZone: workSchedule.timeZone,
        workSchedule,
        simultaneousTimers,
        captureRetention,
      });
    } catch (error) {
      console.error("Error fetching org settings:", error);
      res.status(500).json({ message: "Failed to fetch org settings" });
    }
  });

  /**
   * What choosing a retention period would remove (#68): the captures whose
   * image is in storage today and would be older than the period. Read before
   * a shorter period is confirmed; nothing is changed here.
   */
  app.get("/api/admin/capture-retention/impact", isAuthenticated, requireAdministration, async (req, res) => {
    const months = Number(req.query.months);
    if (!isCaptureRetention(months)) {
      return res.status(400).json({ message: "Images are kept for 3, 6 or 12 months, or for ever" });
    }
    try {
      const now = new Date();
      const inForce = enforcedRetentionMonths(await getRetentionSetting(), now);
      const shorter = isShorterRetention(months, inForce);
      const images = shorter
        ? await countStoredImagesTakenBefore(
            retentionCutoff(months, now),
            inForce === null ? null : retentionCutoff(inForce, now),
          )
        : 0;
      res.json({ months, images, firstPurgeAt: shorter ? afterPurgeMargin(now).toISOString() : null });
    } catch (error) {
      console.error("Error reading capture retention impact:", error);
      res.status(500).json({ message: "Failed to read what this period would remove" });
    }
  });

  // One schema for the whole body, checked before anything is written (F108).
  // Unknown policy keys are dropped; a key sent with a bad value refuses the
  // whole save.
  const wholeMinutes = (message: string, min: number, max: number) =>
    z.number({ invalid_type_error: message }).int(message).min(min, message).max(max, message);
  const onOff = z.boolean({ invalid_type_error: "Each Tracking Policy switch must be on or off" });
  const clockTime = z.custom<string>(isTrackingPolicyClockTime, "Active hours must be 24-hour HH:mm times, for example 08:00");
  const trackingPolicyChange = z.object(
    {
      screenshotsEnabled: onOff.optional(),
      activeHoursEnabled: onOff.optional(),
      idlePromptEnabled: onOff.optional(),
      simultaneousTimersEnabled: onOff.optional(),
      captureIntervalMinMin: z
        .number({ invalid_type_error: "Minimum capture interval must be a whole number of minutes" })
        .int("Minimum capture interval must be a whole number of minutes")
        .min(3, "Minimum capture interval must be at least 3 minutes (1 minute is not allowed)")
        .max(15, "Minimum capture interval cannot exceed 15 minutes")
        .optional(),
      captureIntervalMaxMin: z
        .number({ invalid_type_error: "Maximum capture interval must be a whole number of minutes" })
        .int("Maximum capture interval must be a whole number of minutes")
        .min(3, "Maximum capture interval must be at least 3 minutes")
        .max(15, "Maximum capture interval cannot exceed 15 minutes")
        .optional(),
      idleTimeoutMinutes: wholeMinutes("Idle timeout must be between 1 and 60 minutes", 1, 60).optional(),
      idleCountdownSeconds: wholeMinutes("Idle countdown must be between 15 and 120 seconds", 15, 120).optional(),
      lowActivityThresholdPercent: z
        .custom<number>(isLowActivityThreshold, "Low-activity threshold must be a whole percentage from 0 to 100")
        .optional(),
      activeHoursStart: clockTime.optional(),
      activeHoursEnd: clockTime.optional(),
      screenshotProjectIds: z
        .custom<string[] | null>(
          (ids) => ids === null || (Array.isArray(ids) && ids.every((id) => typeof id === "string" && id)),
          "Screenshot Projects must be a list of Project ids",
        )
        .optional(),
      retentionMonths: z
        .custom<CaptureRetentionMonths | null>(isCaptureRetention, "Images are kept for 3, 6 or 12 months, or for ever")
        .optional(),
    },
    { invalid_type_error: "The Tracking Policy must be a set of settings" },
  );
  const workScheduleChange = z.object(
    {
      workingDays: z
        .custom<number[]>(
          (days) => Array.isArray(days) && days.every(isWeekday),
          "Working days must be a list of days from 1 (Monday) to 7 (Sunday)",
        )
        .optional(),
      reminderHour: z
        .custom<number>(isReminderHour, "The reminder time must be on the hour, from 12:00 to 23:00")
        .optional(),
    },
    { invalid_type_error: "The Work Schedule must be a set of settings" },
  );
  const helpScreenshotPath = (p: string) => /^\/public-objects\/[a-zA-Z0-9_\/.-]+$/.test(p);
  const orgSettingsChange = z.object({
    timeZone: z.custom<string>(isIanaTimeZone, "Time zone must be an IANA time zone, for example Europe/Paris").optional(),
    allowedTimezones: z
      .array(z.custom<string>(isIanaTimeZone, "Each time zone in the list must be an IANA time zone, for example Europe/Paris"), {
        invalid_type_error: "The time zones must be a list",
      })
      .optional(),
    workSchedule: workScheduleChange.optional(),
    screenshotPolicy: trackingPolicyChange.optional(),
    helpCenterScreenshots: z
      .record(z.unknown(), { invalid_type_error: "helpCenterScreenshots must map slots to paths" })
      .superRefine((slots, ctx) => {
        for (const [k, v] of Object.entries(slots)) {
          if (!isHelpScreenshotSlotId(k)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Invalid help screenshot slot: ${k}` });
            return;
          }
          if (v !== null && !(typeof v === "string" && helpScreenshotPath(v))) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Invalid public object path for slot ${k}` });
            return;
          }
        }
        if (Object.keys(slots).length === 0) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: "helpCenterScreenshots must contain at least one slot" });
        }
      })
      .transform((slots) => slots as Record<string, string | null>)
      .optional(),
  });

  app.patch("/api/admin/org-settings", isAuthenticated, requireAdministration, async (req: any, res) => {
    const parsed = orgSettingsChange.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Invalid request" });
    }
    const { timeZone, allowedTimezones, helpCenterScreenshots } = parsed.data;
    const policy = parsed.data.screenshotPolicy;
    const policyChange = policy && Object.keys(policy).length > 0 ? policy : undefined;
    const schedule = parsed.data.workSchedule;
    const scheduleChange = schedule && Object.keys(schedule).length > 0 ? schedule : undefined;
    if (timeZone === undefined && allowedTimezones === undefined && !scheduleChange && !policyChange && !helpCenterScreenshots) {
      return res.status(400).json({ message: "Nothing to update" });
    }
    try {
      if (policyChange?.screenshotProjectIds !== undefined) {
        try {
          await assertScreenshotProjectCapacity(policyChange.screenshotProjectIds);
        } catch (error) {
          if (error instanceof PlanFeatureNotIncludedError) return res.status(403).json(error.body());
          throw error;
        }
      }
      if (policyChange?.simultaneousTimersEnabled === true) {
        try {
          await assertSimultaneousTimersAvailable();
        } catch (error) {
          if (error instanceof PlanFeatureNotIncludedError) return res.status(403).json(error.body());
          if (error instanceof SimultaneousTimersNotLaunchedError) {
            return res.status(409).json({ code: error.code, message: error.message });
          }
          throw error;
        }
      }
      await saveOrgSettings(
        { timeZone, workSchedule: scheduleChange, screenshotPolicy: policyChange, allowedTimezones, helpCenterScreenshots },
        { userId: getUserId(req)! },
      );
      res.json({ ok: true });
    } catch (error) {
      if (error instanceof CaptureIntervalOrderError) return res.status(400).json({ message: error.message });
      console.error("Error updating org settings:", error);
      res.status(500).json({ message: "Failed to update org settings" });
    }
  });

  // Public (any authenticated user) — Screencasts page reads this to populate timezone dropdown
  app.get("/api/screencasts/timezones", isAuthenticated, async (_req, res) => {
    try {
      const allowedTimezones = await storage.getAllowedTimezones();
      res.json({ allowedTimezones });
    } catch (error) {
      console.error("Error fetching timezone options:", error);
      res.status(500).json({ message: "Failed to fetch timezone options" });
    }
  });

  /** Help Center article images — allowlisted slot ids → `/public-objects/…` path or null. */
  app.get("/api/help-center/screenshot-map", isAuthenticated, async (_req, res) => {
    try {
      const stored = await storage.getHelpCenterScreenshots();
      const out: Record<string, string | null> = {};
      for (const id of HELP_SCREENSHOT_SLOT_IDS) {
        const v = stored[id];
        out[id] = typeof v === "string" && v.length > 0 ? v : null;
      }
      res.json(out);
    } catch (error) {
      console.error("Error fetching help screenshot map:", error);
      res.status(500).json({ message: "Failed to fetch help screenshots" });
    }
  });

  // Get all users (admin only)
  app.get("/api/admin/users", requirePlatformStaff, async (req: any, res) => {
    try {
      // The platform console lists archived accounts on request, so it can restore them (#266).
      const users = await storage.getAllUsers({ includeArchived: req.query.includeArchived === "true" });
      res.json(users);
    } catch (error) {
      console.error("Error fetching users:", error);
      res.status(500).json({ message: "Failed to fetch users" });
    }
  });

  // Get single user details (admin only)
  app.get("/api/admin/users/:id", requirePlatformStaff, async (req: any, res) => {
    try {
      const user = await storage.getAdminUserDetails(req.params.id);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      
      // Block non-SuperAdmins from viewing SuperAdmin details
      const requesterId = getUserId(req);
      const requester = await storage.getUser(requesterId!);
      if (user.isMainAdmin && !requester?.isMainAdmin) {
        return res.status(403).json({ message: "Cannot view SuperAdmin details" });
      }
      
      // Return user without the IdentityProvider subject
      res.json(toSafeUser(user));
    } catch (error) {
      console.error("Error fetching user details:", error);
      res.status(500).json({ message: "Failed to fetch user details" });
    }
  });

  // Update user role (admin only)
  app.patch("/api/admin/users/:id/role", requirePlatformStaff, async (req: any, res) => {
    try {
      // Check if target user is SuperAdmin
      const targetUser = await storage.getUser(req.params.id);
      if (targetUser?.isMainAdmin && targetUser.id !== getUserId(req)) {
        return res.status(403).json({ message: "Cannot modify the SuperAdmin" });
      }
      
      const roleSchema = z.object({
        role: z.enum(["user", "admin"]),
      });
      
      const parsed = roleSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid role", errors: parsed.error.errors });
      }
      
      const user = await storage.updateUserRole(req.params.id, parsed.data.role);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      // The global role writes nothing else: a Workspace Role is People's to change (ADR-0026).
      res.json(user);
    } catch (error) {
      console.error("Error updating user role:", error);
      res.status(500).json({ message: "Failed to update user role" });
    }
  });

  // Create new user (admin only)
  app.post("/api/admin/users", requirePlatformStaff, async (req: any, res) => {
    try {
      const createUserSchema = z.object({
        email: z.string().email(),
        firstName: z.string().min(1),
        lastName: z.string().min(1),
        role: z.enum(["user", "admin"]).default("user"),
      });
      
      const parsed = createUserSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid user data", errors: parsed.error.errors });
      }
      
      // Check if user already exists
      const existingUser = await storage.getUserByEmail(parsed.data.email);
      if (existingUser) {
        return res.status(409).json({ message: "User with this email already exists" });
      }

      const newUser = await storage.createUser({
        email: parsed.data.email,
        firstName: parsed.data.firstName,
        lastName: parsed.data.lastName,
      });

      if (parsed.data.role !== "user") {
        await storage.updateUserRole(newUser.id, parsed.data.role);
      }

      await identityProvider.sendPasswordSetInvite({ email: parsed.data.email });

      res.status(201).json({
        user: toSafeUser(newUser),
        inviteSent: true,
      });
    } catch (error) {
      if (error instanceof SeatExhaustedError) {
        return res.status(error.statusCode).json({ message: error.message });
      }
      console.error("Error creating user:", error);
      res.status(500).json({ message: "Failed to create user" });
    }
  });

  // Update user info (admin only)
  // Archive / unarchive a user (soft delete — data is preserved)
  app.patch("/api/admin/users/:id/archive", requirePlatformStaff, async (req: any, res) => {
    try {
      const targetUser = await storage.getUser(req.params.id);
      if (!targetUser) return res.status(404).json({ message: "User not found" });
      if (targetUser.isMainAdmin) return res.status(403).json({ message: "Cannot archive the SuperAdmin" });
      if (targetUser.id === getUserId(req)) return res.status(400).json({ message: "Cannot archive yourself" });

      const { isArchived } = z.object({ isArchived: z.boolean() }).parse(req.body);
      const updated = await storage.archiveUser(req.params.id, isArchived);
      res.json(updated);
    } catch (error) {
      if (error instanceof SeatExhaustedError) {
        return res.status(error.statusCode).json({ message: error.message });
      }
      console.error("Error archiving user:", error);
      res.status(500).json({ message: "Failed to archive user" });
    }
  });

  app.patch("/api/admin/users/:id", requirePlatformStaff, async (req: any, res) => {
    try {
      // Check if target user is SuperAdmin
      const targetUser = await storage.getUser(req.params.id);
      if (targetUser?.isMainAdmin && targetUser.id !== getUserId(req)) {
        return res.status(403).json({ message: "Cannot modify the SuperAdmin" });
      }

      const updateUserSchema = z.object({
        email: z.string().email().optional(),
        firstName: z.string().min(1).optional(),
        lastName: z.string().min(1).optional(),
        hoursPerDay: z.number().min(1).max(24).optional(),
        canViewDailyUpdates: z.union([z.literal(0), z.literal(1)]).optional(),
      });
      
      const parsed = updateUserSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid user data", errors: parsed.error.errors });
      }
      
      // If email is being changed, check it's not taken
      if (parsed.data.email) {
        const existingUser = await storage.getUserByEmail(parsed.data.email);
        if (existingUser && existingUser.id !== req.params.id) {
          return res.status(409).json({ message: "Email is already in use" });
        }
      }
      
      const user = await storage.updateUser(req.params.id, parsed.data);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      
      res.json(user);
    } catch (error) {
      console.error("Error updating user:", error);
      res.status(500).json({ message: "Failed to update user" });
    }
  });

  // Reset user password (admin only)
  app.post("/api/admin/users/:id/reset-password", requirePlatformStaff, async (req: any, res) => {
    try {
      const user = await storage.getUser(req.params.id);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      if (user.isMainAdmin && user.id !== getUserId(req)) {
        return res.status(403).json({ message: "Cannot modify the SuperAdmin" });
      }

      await identityProvider.sendPasswordSetInvite({ email: user.email });

      res.json({ success: true, inviteSent: true });
    } catch (error) {
      console.error("Error resetting password:", error);
      res.status(500).json({ message: "Failed to reset password" });
    }
  });

  // Delete user (admin only)
  app.delete("/api/admin/users/:id", requirePlatformStaff, async (req: any, res) => {
    try {
      const userId = req.params.id;
      
      // Don't allow deleting yourself
      if (userId === getUserId(req)) {
        return res.status(400).json({ message: "Cannot delete your own account" });
      }
      
      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      
      // Don't allow deleting the SuperAdmin
      if (user.isMainAdmin) {
        return res.status(403).json({ message: "Cannot delete the SuperAdmin" });
      }
      
      await storage.deleteUser(userId);
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting user:", error);
      res.status(500).json({ message: "Failed to delete user" });
    }
  });

  // ==================== Public Module Fields (for frontend consumption) ====================
  
  // Get module fields by slug (public endpoint for authenticated users)
  app.get("/api/modules/:slug/fields", isAuthenticated, async (req: any, res) => {
    try {
      const modules = await storage.getCrmModules();
      const mod = modules.find(m => m.slug === req.params.slug);
      if (!mod) {
        return res.status(404).json({ message: "Module not found" });
      }
      res.json(mod.fields || []);
    } catch (error) {
      console.error("Error fetching module fields:", error);
      res.status(500).json({ message: "Failed to fetch module fields" });
    }
  });

  // ==================== Admin Modules & Fields ====================

  // Get all CRM modules with their fields
  app.get("/api/admin/modules", isAuthenticated, requireAdministration, async (req: any, res) => {
    try {
      const modules = await storage.getCrmModules();
      res.json(modules);
    } catch (error) {
      console.error("Error fetching modules:", error);
      res.status(500).json({ message: "Failed to fetch modules" });
    }
  });

  // Get a single module with fields
  app.get("/api/admin/modules/:id", isAuthenticated, requireAdministration, async (req: any, res) => {
    try {
      const mod = await storage.getCrmModule(req.params.id);
      if (!mod) {
        return res.status(404).json({ message: "Module not found" });
      }
      res.json(mod);
    } catch (error) {
      console.error("Error fetching module:", error);
      res.status(500).json({ message: "Failed to fetch module" });
    }
  });

  // Create a new module
  const createModuleSchema = z.object({
    name: z.string().min(1, "Name is required"),
    slug: z.string().min(1, "Slug is required"),
    description: z.string().optional(),
    icon: z.string().optional(),
    isEnabled: z.number().optional(),
    displayOrder: z.number().optional(),
  });

  app.post("/api/admin/modules", isAuthenticated, requireAdministration, async (req: any, res) => {
    try {
      const parsed = createModuleSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: parsed.error.errors[0].message });
      }
      
      const newModule = await storage.createCrmModule({
        ...parsed.data,
        isSystem: 0,
      });
      res.status(201).json(newModule);
    } catch (error) {
      console.error("Error creating module:", error);
      res.status(500).json({ message: "Failed to create module" });
    }
  });

  // Only these reach an update; `isSystem` is set by the server alone.
  const EDITABLE_MODULE_KEYS = ["name", "slug", "description", "icon", "isEnabled", "displayOrder"] as const;
  const EDITABLE_FIELD_KEYS = [
    "name", "slug", "fieldType", "description", "placeholder", "defaultValue",
    "options", "isRequired", "isEnabled", "displayOrder",
  ] as const;
  const pickEditable = (body: unknown, keys: readonly string[]): Record<string, unknown> => {
    const source = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    return Object.fromEntries(keys.filter((key) => key in source).map((key) => [key, source[key]]));
  };
  const changes = (current: Record<string, unknown>, data: Record<string, unknown>, keys: string[]) =>
    keys.some((key) => key in data && data[key] !== current[key]);

  // Update a module
  app.patch("/api/admin/modules/:id", isAuthenticated, requireAdministration, async (req: any, res) => {
    try {
      const mod = await storage.getCrmModule(req.params.id);
      if (!mod) {
        return res.status(404).json({ message: "Module not found" });
      }
      
      const data = pickEditable(req.body, EDITABLE_MODULE_KEYS) as Partial<InsertCrmModule>;
      if (mod.isSystem === 1 && changes(mod, data, ["slug"])) {
        return res.status(403).json({ message: "Cannot change the slug of a system module" });
      }
      const updated = await storage.updateCrmModule(req.params.id, data);
      res.json(updated);
    } catch (error) {
      console.error("Error updating module:", error);
      res.status(500).json({ message: "Failed to update module" });
    }
  });

  // Delete a module
  app.delete("/api/admin/modules/:id", isAuthenticated, requireAdministration, async (req: any, res) => {
    try {
      const mod = await storage.getCrmModule(req.params.id);
      if (!mod) {
        return res.status(404).json({ message: "Module not found" });
      }
      
      if (mod.isSystem === 1) {
        return res.status(403).json({ message: "Cannot delete system module" });
      }
      
      await storage.deleteCrmModule(req.params.id);
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting module:", error);
      res.status(500).json({ message: "Failed to delete module" });
    }
  });

  // Get fields for a module
  app.get("/api/admin/modules/:moduleId/fields", isAuthenticated, requireAdministration, async (req: any, res) => {
    try {
      const fields = await storage.getCrmModuleFields(req.params.moduleId);
      res.json(fields);
    } catch (error) {
      console.error("Error fetching fields:", error);
      res.status(500).json({ message: "Failed to fetch fields" });
    }
  });

  // Create a field for a module
  const createFieldSchema = z.object({
    name: z.string().min(1, "Name is required"),
    slug: z.string().min(1, "Slug is required"),
    fieldType: z.string().default("text"),
    description: z.string().optional(),
    placeholder: z.string().optional(),
    defaultValue: z.string().optional(),
    options: z.array(z.string()).optional(),
    isRequired: z.number().optional(),
    isEnabled: z.number().optional(),
    displayOrder: z.number().optional(),
  });

  app.post("/api/admin/modules/:moduleId/fields", isAuthenticated, requireAdministration, async (req: any, res) => {
    try {
      const parsed = createFieldSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: parsed.error.errors[0].message });
      }
      
      const newField = await storage.createCrmModuleField({
        ...parsed.data,
        moduleId: req.params.moduleId,
        isSystem: 0,
      });
      res.status(201).json(newField);
    } catch (error) {
      console.error("Error creating field:", error);
      res.status(500).json({ message: "Failed to create field" });
    }
  });

  // Update a field
  app.patch("/api/admin/fields/:id", isAuthenticated, requireAdministration, async (req: any, res) => {
    try {
      const field = await storage.getCrmModuleField(req.params.id);
      if (!field) {
        return res.status(404).json({ message: "Field not found" });
      }
      // The field as the client read it (F106). v1 sends none and saves as before.
      const rawExpected = req.body?.expectedUpdatedAt;
      const expectedUpdatedAt = rawExpected == null ? undefined : new Date(rawExpected);
      if (expectedUpdatedAt && (typeof rawExpected !== "string" || Number.isNaN(expectedUpdatedAt.getTime()))) {
        return res.status(400).json({ message: "expectedUpdatedAt must be the field's updatedAt as read" });
      }
      if (expectedUpdatedAt && field.updatedAt?.getTime() !== expectedUpdatedAt.getTime()) {
        throw new FieldListChangedError();
      }
      const data = pickEditable(req.body, EDITABLE_FIELD_KEYS) as Partial<InsertCrmModuleField>;
      if (field.isSystem === 1 && changes(field, data, ["slug", "fieldType"])) {
        return res.status(403).json({ message: "Cannot change the slug or type of a system field" });
      }

      const module = await storage.getCrmModule(field.moduleId);
      const list = builtInList(module?.slug, field.slug);
      let renames: OptionRename[] = [];
      if ("options" in data) {
        const change = diffFieldOptions(field.options, data.options, list);
        if (!change.ok) {
          return res.status(400).json({ message: change.message });
        }
        data.options = change.options;
        renames = change.renames;
      }

      const columns: OptionRenameColumn[] = [];
      if (list?.key === "opportunity-stages") columns.push("projects.status");
      if (list?.key === "project-type") columns.push("projects.projectType");
      if (list?.key === "source") columns.push("clients.source", "projects.source");
      if (list?.key === "lost-reasons") columns.push("projects.lostReason");
      if (module?.slug === "contacts" && field.slug === "status") columns.push("clients.status");

      const updated = await storage.updateCrmModuleFieldOptions(req.params.id, data, renames, columns, expectedUpdatedAt);
      res.json(updated);
    } catch (error) {
      if (error instanceof FieldListChangedError) return res.status(409).json({ message: error.message });
      console.error("Error updating field:", error);
      res.status(500).json({ message: "Failed to update field" });
    }
  });

  // Create the built-in modules and lists a Workspace has not saved yet
  app.post("/api/admin/system-lists/ensure", isAuthenticated, requireAdministration, async (_req: any, res) => {
    try {
      res.json(await storage.ensureCrmSystemLists());
    } catch (error) {
      console.error("Error ensuring system lists:", error);
      res.status(500).json({ message: "Failed to prepare the built-in lists" });
    }
  });

  // Delete a field
  app.delete("/api/admin/fields/:id", isAuthenticated, requireAdministration, async (req: any, res) => {
    try {
      const field = await storage.getCrmModuleField(req.params.id);
      if (!field) {
        return res.status(404).json({ message: "Field not found" });
      }
      
      if (field.isSystem === 1) {
        return res.status(403).json({ message: "Cannot delete system field" });
      }
      
      await storage.deleteCrmModuleField(req.params.id);
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting field:", error);
      res.status(500).json({ message: "Failed to delete field" });
    }
  });

  // ─── Admin: Analytics ───

  /** The range, the zone and the filters a report takes, or what is wrong with them. */
  const analyticsOptions = async (
    query: any,
    ...filters: Array<"userId" | "crmProjectId">
  ): Promise<AnalyticsOptions | string> => {
    const instant = (value: unknown, absent: Date) =>
      !value ? absent : new Date(typeof value === "string" ? value : NaN);
    const endDate = instant(query.end, new Date());
    const startDate = instant(query.start, new Date(endDate.getTime() - 7 * 24 * 60 * 60 * 1000));
    for (const date of [startDate, endDate]) {
      const year = date.getUTCFullYear();
      // Also out: the years a Date holds and a Postgres timestamp literal does not.
      if (!(year >= 1 && year <= 9999)) return "Invalid date range";
    }
    if (startDate > endDate) return "Invalid date range";
    if (query.tz && !isIanaTimeZone(query.tz)) return "Unknown time zone";
    return {
      startDate,
      endDate,
      timeZone: query.tz || (await getWorkspaceTimeZone()),
      ...Object.fromEntries(filters.map((key) => [key, query[key] || undefined])),
    };
  };

  app.get("/api/admin/analytics/overview", isAuthenticated, requireAdministration, async (req: any, res) => {
    try {
      const opts = await analyticsOptions(req.query);
      if (typeof opts === "string") return res.status(400).json({ message: opts });
      const data = await storage.getAdminOverview(opts);
      res.json(data);
    } catch (error) {
      console.error("Error fetching admin overview:", error);
      res.status(500).json({ message: "Failed to fetch overview" });
    }
  });

  app.get("/api/admin/analytics/productivity", isAuthenticated, requireAdministration, async (req: any, res) => {
    try {
      const opts = await analyticsOptions(req.query, "userId", "crmProjectId");
      if (typeof opts === "string") return res.status(400).json({ message: opts });
      const data = await storage.getAdminProductivity(opts);
      res.json(data);
    } catch (error) {
      console.error("Error fetching admin productivity:", error);
      res.status(500).json({ message: "Failed to fetch productivity data" });
    }
  });

  app.get("/api/admin/analytics/activity", isAuthenticated, requireAdministration, async (req: any, res) => {
    try {
      const opts = await analyticsOptions(req.query, "userId");
      if (typeof opts === "string") return res.status(400).json({ message: opts });
      const data = await storage.getAdminActivityStats(opts);
      res.json(data);
    } catch (error) {
      console.error("Error fetching admin activity:", error);
      res.status(500).json({ message: "Failed to fetch activity data" });
    }
  });

  app.get("/api/admin/analytics/screenshots", isAuthenticated, requireAdministration, async (req: any, res) => {
    try {
      const opts = await analyticsOptions(req.query, "userId");
      if (typeof opts === "string") return res.status(400).json({ message: opts });
      const data = await storage.getAdminScreenshotStats(opts);
      res.json(data);
    } catch (error) {
      console.error("Error fetching admin screenshots:", error);
      res.status(500).json({ message: "Failed to fetch screenshots data" });
    }
  });

  app.get("/api/admin/analytics/alerts", isAuthenticated, requireAdministration, async (req: any, res) => {
    try {
      const opts = await analyticsOptions(req.query);
      if (typeof opts === "string") return res.status(400).json({ message: opts });
      const data = await storage.getAdminAlerts(opts);
      res.json(data);
    } catch (error) {
      console.error("Error fetching admin alerts:", error);
      res.status(500).json({ message: "Failed to fetch alerts" });
    }
  });

  // Data quality report — evidence completeness flags, never redefines tracked time
  app.get("/api/admin/analytics/data-quality", isAuthenticated, requireAdministration, async (req: any, res) => {
    try {
      const opts = await analyticsOptions(req.query, "userId");
      if (typeof opts === "string") return res.status(400).json({ message: opts });
      const data = await storage.getDataQualityReport(opts);
      res.json(data);
    } catch (error) {
      console.error("Error fetching data quality report:", error);
      res.status(500).json({ message: "Failed to fetch data quality report" });
    }
  });

  // Screenshot coverage report — evidence completeness vs tracked time
  // Coverage is purely observational. Tracked time is never modified by this endpoint.
  app.get("/api/admin/analytics/coverage", isAuthenticated, requireAdministration, async (req: any, res) => {
    try {
      const opts = await analyticsOptions(req.query, "userId", "crmProjectId");
      if (typeof opts === "string") return res.status(400).json({ message: opts });
      const data = await storage.getScreenshotCoverageReport(opts);
      res.json(data);
    } catch (error) {
      console.error("Error fetching coverage report:", error);
      res.status(500).json({ message: "Failed to fetch coverage report" });
    }
  });

  // Evidence quality score — per-user composite score (0–100).
  // NEVER modifies or replaces tracked time; purely observational.
  app.get("/api/admin/analytics/evidence-quality", isAuthenticated, requireAdministration, async (req: any, res) => {
    try {
      const opts = await analyticsOptions(req.query, "userId");
      if (typeof opts === "string") return res.status(400).json({ message: opts });
      const data = await storage.getEvidenceQualityReport(opts);
      res.json(data);
    } catch (error) {
      console.error("Error fetching evidence quality report:", error);
      res.status(500).json({ message: "Failed to fetch evidence quality report" });
    }
  });

  app.get("/api/admin/analytics/devices", isAuthenticated, requireAdministration, async (req: any, res) => {
    try {
      const opts = await analyticsOptions(req.query);
      if (typeof opts === "string") return res.status(400).json({ message: opts });
      const data = await storage.getAdminAllDevices();
      res.json(data);
    } catch (error) {
      console.error("Error fetching admin devices:", error);
      res.status(500).json({ message: "Failed to fetch devices" });
    }
  });

  app.get("/api/admin/analytics/export", isAuthenticated, requireAdministration, async (req: any, res) => {
    try {
      const opts = await analyticsOptions(req.query, "userId", "crmProjectId");
      if (typeof opts === "string") return res.status(400).json({ message: opts });
      const calendar = dayCalendar(opts.timeZone);
      const csv = timeExportCsv(await storage.getTimeExport(opts), calendar);
      const filename = `docuflow-time-${calendar.dayOf(opts.startDate)}-to-${calendar.dayOf(opts.endDate)}.csv`;
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.send(csv);
    } catch (error) {
      console.error("Error exporting:", error);
      res.status(500).json({ message: "Failed to export" });
    }
  });

  // ==================== Notifications ====================
  
  app.get("/api/notifications", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const notifications = await storage.getUserNotifications(userId);
      res.json(notifications);
    } catch (error) {
      console.error("Error fetching notifications:", error);
      res.status(500).json({ message: "Failed to fetch notifications" });
    }
  });

  app.get("/api/notifications/unread-count", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const count = await storage.getUnreadNotificationCount(userId);
      res.json({ count });
    } catch (error) {
      console.error("Error fetching unread count:", error);
      res.status(500).json({ message: "Failed to fetch unread count" });
    }
  });

  app.patch("/api/notifications/:id/read", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      await storage.markNotificationRead(req.params.id, userId);
      res.json({ success: true });
    } catch (error) {
      console.error("Error marking notification read:", error);
      res.status(500).json({ message: "Failed to mark notification read" });
    }
  });

  app.patch("/api/notifications/mark-all-read", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      await storage.markAllNotificationsRead(userId);
      res.json({ success: true });
    } catch (error) {
      console.error("Error marking all notifications read:", error);
      res.status(500).json({ message: "Failed to mark all notifications read" });
    }
  });

  // ========== TASKS ROUTES ==========

  const TASK_NAME_ISSUE = `Task name must be 1 to ${TASK_NAME_MAX} characters`;
  const TASK_DESCRIPTION_ISSUE = "Task description must be text";
  const isTaskName = (value: unknown): value is string => {
    const length = typeof value === "string" ? value.trim().length : 0;
    return length >= 1 && length <= TASK_NAME_MAX;
  };
  const isTaskDescription = (value: unknown): boolean => value == null || typeof value === "string";

  app.get("/api/tasks", isAuthenticated, async (req: any, res) => {
    try {
      const { crmProjectId, includeArchived } = req.query;
      if (!crmProjectId) return res.status(400).json({ message: "crmProjectId is required" });
      if (!(await canAccessCrmProject(getUserId(req)!, crmProjectId as string))) {
        return res.status(404).json({ message: "Project not found" });
      }
      const taskList = await storage.getTasks({
        crmProjectId: crmProjectId as string,
        includeArchived: includeArchived === "true",
      });
      res.json({ data: taskList });
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch tasks" });
    }
  });

  app.post("/api/tasks", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const { crmProjectId, name, description } = req.body;
      if (typeof crmProjectId !== "string" || !crmProjectId || !name || (typeof name === "string" && !name.trim())) {
        return res.status(400).json({ message: "crmProjectId and name are required" });
      }
      if (!isTaskName(name)) return res.status(400).json({ message: TASK_NAME_ISSUE });
      if (!isTaskDescription(description)) return res.status(400).json({ message: TASK_DESCRIPTION_ISSUE });
      if (!(await canAccessCrmProject(userId, crmProjectId))) {
        return res.status(404).json({ message: "Project not found" });
      }
      const task = await storage.createTask({
        crmProjectId,
        name: name.trim(),
        description: description?.trim() || null,
        status: "open",
      });
      logInfo("task.created", { taskId: task.id, crmProjectId, userId });
      res.json(task);
    } catch (error) {
      res.status(500).json({ message: "Failed to create task" });
    }
  });

  app.post("/api/tasks/batch", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const { crmProjectId, names } = req.body;
      if (
        typeof crmProjectId !== "string" ||
        !crmProjectId ||
        !Array.isArray(names) ||
        names.some((name) => typeof name !== "string")
      ) {
        return res.status(400).json({ message: "crmProjectId and names are required" });
      }
      const check = planTaskBatch(names);
      if (!check.ok) return res.status(400).json({ message: check.message });
      if (!(await canAccessCrmProject(userId, crmProjectId))) {
        return res.status(404).json({ message: "Project not found" });
      }
      const result = await storage.createTaskBatch(crmProjectId, (existing) => planTaskBatch(names, existing));
      if (!result.ok) return res.status(400).json({ message: result.message });
      for (const task of result.tasks) {
        logInfo("task.created", { taskId: task.id, crmProjectId, userId });
      }
      res.status(201).json({ data: result.tasks, skipped: result.skipped });
    } catch (error) {
      res.status(500).json({ message: "Failed to create tasks" });
    }
  });

  app.patch("/api/tasks/:id", isAuthenticated, async (req: any, res) => {
    try {
      const task = await storage.getTask(req.params.id);
      if (!task || !(await canAccessCrmProject(getUserId(req)!, task.crmProjectId))) {
        return res.status(404).json({ message: "Task not found" });
      }
      const { name, description, status } = req.body;
      if (name !== undefined && !isTaskName(name)) return res.status(400).json({ message: TASK_NAME_ISSUE });
      if (!isTaskDescription(description)) return res.status(400).json({ message: TASK_DESCRIPTION_ISSUE });
      if (status !== undefined && !(taskStatusValues as readonly unknown[]).includes(status)) {
        return res.status(400).json({ message: `Task status must be one of ${taskStatusValues.join(", ")}` });
      }
      const updated = await storage.updateTask(req.params.id, {
        ...(name !== undefined && { name: name.trim() }),
        ...(description !== undefined && { description: description?.trim() || null }),
        ...(status !== undefined && { status }),
      });
      res.json(updated);
    } catch (error) {
      res.status(500).json({ message: "Failed to update task" });
    }
  });

  app.delete("/api/tasks/:id", isAuthenticated, async (req: any, res) => {
    try {
      const task = await storage.getTask(req.params.id);
      if (!task || !(await canAccessCrmProject(getUserId(req)!, task.crmProjectId))) {
        return res.status(404).json({ message: "Task not found" });
      }
      await storage.deleteTask(req.params.id);
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ message: "Failed to delete task" });
    }
  });

  // ========== PROJECT MEMBERS ROUTES (self-managed) ==========

  app.get("/api/crm/projects/:id/members", isAuthenticated, async (req: any, res) => {
    try {
      const crmProject = await storage.getCrmProject(req.params.id);
      if (!crmProject || !(await canAccessProject(getUserId(req)!, crmProject.projectId))) {
        return res.status(404).json({ message: "Project not found" });
      }
      const members = await storage.getProjectMembers(req.params.id);
      res.json(members);
    } catch (error) {
      console.error("Error fetching project members:", error);
      res.status(500).json({ message: "Failed to fetch project members" });
    }
  });

  // Add member: owner/admin can add any user, others add themselves
  app.post("/api/crm/projects/:id/members", isAuthenticated, async (req: any, res) => {
    try {
      const callerId = getUserId(req)!;
      const crmProject = await storage.getCrmProject(req.params.id);
      if (!crmProject || !(await canAccessProject(callerId, crmProject.projectId))) {
        return res.status(404).json({ message: "Project not found" });
      }

      const targetUserId: string = req.body?.userId || callerId;

      // If adding someone other than themselves, caller must be owner or admin
      if (targetUserId !== callerId) {
        const isOwner = crmProject.project?.ownerId === callerId;
        const isAdmin = await canManageAdministration();
        if (!isOwner && !isAdmin) {
          return res.status(403).json({ message: "Only project owner or admin can add other members" });
        }
      }

      const member = await storage.addProjectMember(req.params.id, targetUserId);
      res.status(201).json(member);
    } catch (error) {
      console.error("Error adding project member:", error);
      res.status(500).json({ message: "Failed to add project member" });
    }
  });

  // Leave: a user can only remove themselves
  app.delete("/api/crm/projects/:id/members/me", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      if (!(await canAccessCrmProject(userId, req.params.id))) {
        return res.status(404).json({ message: "Project not found" });
      }
      await storage.removeProjectMember(req.params.id, userId);
      res.json({ ok: true });
    } catch (error) {
      console.error("Error leaving project:", error);
      res.status(500).json({ message: "Failed to leave project" });
    }
  });

  // Remove a specific member: owner/admin can remove anyone, member can remove themselves
  app.delete("/api/crm/projects/:id/members/:userId", isAuthenticated, async (req: any, res) => {
    try {
      const callerId = getUserId(req)!;
      const { id: projectId, userId: targetUserId } = req.params;
      if (!(await canAccessCrmProject(callerId, projectId))) {
        return res.status(404).json({ message: "Project not found" });
      }

      if (targetUserId !== callerId) {
        const crmProject = await storage.getCrmProject(projectId);
        if (!crmProject) return res.status(404).json({ message: "Project not found" });
        const isOwner = crmProject.project?.ownerId === callerId;
        const isAdmin = await canManageAdministration();
        if (!isOwner && !isAdmin) {
          return res.status(403).json({ message: "Only project owner or admin can remove other members" });
        }
      }

      await storage.removeProjectMember(projectId, targetUserId);
      res.json({ ok: true });
    } catch (error) {
      console.error("Error removing project member:", error);
      res.status(500).json({ message: "Failed to remove project member" });
    }
  });

  // ========== REMINDERS ROUTES (self only) ==========

  app.get("/api/crm/projects/:id/reminders", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      if (!(await canAccessCrmProject(userId, req.params.id))) {
        return res.status(404).json({ message: "Project not found" });
      }
      const list = await storage.getUserRemindersForProject(userId, req.params.id);
      res.json(list);
    } catch (error) {
      console.error("Error fetching reminders:", error);
      res.status(500).json({ message: "Failed to fetch reminders" });
    }
  });

  app.post("/api/crm/projects/:id/reminders", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const crmProject = await storage.getCrmProject(req.params.id);
      if (!crmProject || !(await canAccessProject(userId, crmProject.projectId))) {
        return res.status(404).json({ message: "Project not found" });
      }

      // userId and crmProjectId come from the session/route, never the client body.
      const bodySchema = insertReminderSchema.omit({ userId: true, crmProjectId: true }).extend({
        title: z.string().min(1, "Title is required"),
        note: z.string().nullable().optional(),
        dueAt: z.coerce.date({ invalid_type_error: "Invalid due date" }),
        taskId: z.string().nullable().optional(),
        status: z.enum(["upcoming", "due", "done"]).optional(),
      });
      const parsed = bodySchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid data", errors: parsed.error.errors });
      }

      // A linked task must belong to this same project.
      if (parsed.data.taskId) {
        const task = await storage.getTask(parsed.data.taskId);
        if (!task || task.crmProjectId !== req.params.id) {
          return res.status(400).json({ message: "Task does not belong to this project" });
        }
      }

      const reminder = await storage.createReminder({
        userId,
        crmProjectId: req.params.id,
        taskId: parsed.data.taskId || null,
        title: parsed.data.title.trim(),
        note: parsed.data.note?.trim() || null,
        dueAt: parsed.data.dueAt,
        status: parsed.data.status || "upcoming",
      });
      res.status(201).json(reminder);
    } catch (error) {
      console.error("Error creating reminder:", error);
      res.status(500).json({ message: "Failed to create reminder" });
    }
  });

  app.patch("/api/reminders/:id", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const reminder = await storage.getReminder(req.params.id);
      if (!reminder) return res.status(404).json({ message: "Reminder not found" });
      if (reminder.userId !== userId) return res.status(403).json({ message: "Not authorized" });

      const { title, note, dueAt, status, taskId } = req.body;
      const updates: any = {};
      if (title !== undefined) updates.title = String(title).trim();
      if (note !== undefined) updates.note = note ? String(note).trim() : null;
      if (taskId !== undefined) {
        if (taskId) {
          // A linked task must belong to this reminder's project.
          const task = await storage.getTask(taskId);
          if (!task || task.crmProjectId !== reminder.crmProjectId) {
            return res.status(400).json({ message: "Task does not belong to this project" });
          }
        }
        updates.taskId = taskId || null;
      }
      if (status !== undefined) {
        const allowed = ["upcoming", "due", "done"];
        if (!allowed.includes(status)) return res.status(400).json({ message: "Invalid status" });
        updates.status = status;
      }
      if (dueAt !== undefined) {
        const d = new Date(dueAt);
        if (isNaN(d.getTime())) return res.status(400).json({ message: "Invalid due date" });
        updates.dueAt = d;
      }

      const updated = await storage.updateReminder(req.params.id, updates);
      res.json(updated);
    } catch (error) {
      console.error("Error updating reminder:", error);
      res.status(500).json({ message: "Failed to update reminder" });
    }
  });

  app.delete("/api/reminders/:id", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const reminder = await storage.getReminder(req.params.id);
      if (!reminder) return res.status(404).json({ message: "Reminder not found" });
      if (reminder.userId !== userId) return res.status(403).json({ message: "Not authorized" });
      await storage.deleteReminder(req.params.id);
      res.json({ ok: true });
    } catch (error) {
      console.error("Error deleting reminder:", error);
      res.status(500).json({ message: "Failed to delete reminder" });
    }
  });

  // ========== TIME TRACKING ROUTES ==========

  /** The period a time route is asked for, or what is wrong with it. */
  const timePeriodQuery = (query: any): { startDate?: Date; endDate?: Date } | string => {
    const period: { startDate?: Date; endDate?: Date } = {};
    for (const key of ["startDate", "endDate"] as const) {
      if (!query[key]) continue;
      const date = new Date(typeof query[key] === "string" ? query[key] : NaN);
      const year = date.getUTCFullYear();
      // Also out: the years a Date holds and a Postgres timestamp literal does not.
      if (!(year >= 1 && year <= 9999)) return `${key} is not a valid date`;
      period[key] = date;
    }
    return period;
  };

  const timeEntriesPaging = (query: any): { page: number; pageSize: number } | string => {
    const page = Number(query.page);
    if (!Number.isSafeInteger(page) || page < 1) return "page must be a whole number from 1";
    const pageSize = query.pageSize === undefined ? 50 : Number(query.pageSize);
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 200) {
      return "pageSize must be a whole number from 1 to 200";
    }
    return { page, pageSize };
  };
  
  // Get time entries with filters
  app.get("/api/time-tracking/entries", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      
      // Parse query params
      const filters: {
        userId?: string;
        crmProjectId?: string;
        startDate?: Date;
        endDate?: Date;
        status?: string;
        limit?: number;
      } = {};
      
      // Non-admins can only see their own entries
      if (!(await canManageAdministration())) {
        filters.userId = userId;
      } else if (req.query.userId) {
        filters.userId = req.query.userId as string;
      }
      
      if (req.query.crmProjectId) {
        filters.crmProjectId = req.query.crmProjectId as string;
      }
      const period = timePeriodQuery(req.query);
      if (typeof period === "string") return res.status(400).json({ message: period });
      Object.assign(filters, period);
      if (req.query.status) {
        filters.status = req.query.status as string;
      }
      if (req.query.page !== undefined) {
        const paging = timeEntriesPaging(req.query);
        if (typeof paging === "string") return res.status(400).json({ message: paging });
        const result = await storage.getTimeEntriesPage({ ...filters, ...paging, includeActive: true });
        return res.json({ ...result, ...paging });
      }
      // `limit=1` answers "has the reader any Time Entry at all" without loading them all.
      const limit = parseInt(req.query.limit as string);
      if (limit > 0) filters.limit = Math.min(limit, 1000);
      
      const entries = await storage.getTimeEntries(filters);
      res.json({ data: entries });
    } catch (error) {
      console.error("Error fetching time entries:", error);
      res.status(500).json({ message: "Failed to fetch time entries" });
    }
  });
  
  // Get time stats/summary
  app.get("/api/time-tracking/stats", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const user = await storage.getUser(userId);
      
      const filters: {
        userId?: string;
        crmProjectId?: string;
        startDate?: Date;
        endDate?: Date;
        includeActive?: boolean;
      } = {};
      
      // Non-admins can only see their own stats
      if (!(await canManageAdministration())) {
        filters.userId = userId;
      } else if (req.query.userId) {
        filters.userId = req.query.userId as string;
      }
      
      if (req.query.crmProjectId) {
        filters.crmProjectId = req.query.crmProjectId as string;
      }
      const period = timePeriodQuery(req.query);
      if (typeof period === "string") return res.status(400).json({ message: period });
      Object.assign(filters, period);

      // Asked for, not the default: the agent and v1 add their live entry themselves.
      filters.includeActive = req.query.includeActive === "1";
      
      const stats = await storage.getTimeStats(filters);
      res.json(stats);
    } catch (error) {
      console.error("Error fetching time stats:", error);
      res.status(500).json({ message: "Failed to fetch time stats" });
    }
  });
  
  // Get active time entry for current user
  app.get("/api/time-tracking/active", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const entry = await storage.getActiveTimeEntry(userId);
      if (!entry) return res.json(null);
      // The Task's stopped time today, as the agent shows it; the web chip adds the live entry on top.
      let taskAccumulatedToday = 0;
      if (entry.taskId) {
        const { startOfDay, endOfDay } = serverDayWindow(new Date());
        taskAccumulatedToday = await storage.getTaskDurationToday(userId, entry.taskId, startOfDay, endOfDay);
      }
      res.json({ ...entry, taskAccumulatedToday });
    } catch (error) {
      console.error("Error fetching active time entry:", error);
      res.status(500).json({ message: "Failed to fetch active time entry" });
    }
  });

  /**
   * Every active Timer of the caller, newest first (ADR-0031), with its Project
   * and Task names and its Task's stopped time today as `/active` gives it.
   * `/active` stays the latest one.
   */
  app.get("/api/time-tracking/timers", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const entries = await namedActiveTimers(userId);
      const { startOfDay, endOfDay } = serverDayWindow(new Date());
      const timers = [];
      for (const entry of entries) {
        const taskAccumulatedToday = entry.taskId
          ? await inTimeEntryWorkspace(entry, () =>
              storage.getTaskDurationToday(userId, entry.taskId!, startOfDay, endOfDay),
            )
          : 0;
        timers.push({ ...entry, taskAccumulatedToday });
      }
      res.json({ data: timers });
    } catch (error) {
      logError("time-tracking.timers.failed", error, { userId: getUserId(req) });
      res.status(500).json({ message: "Failed to fetch Timers" });
    }
  });

  /**
   * The caller's Devices whose desktop app must be updated before Simultaneous
   * Timers launch (#400, ADR-0031). Empty until the operator sets the launch date.
   */
  app.get("/api/time-tracking/agent-update", isAuthenticated, async (req: any, res) => {
    try {
      const launchAt = simultaneousTimersLaunchAt();
      if (!launchAt) return res.json({ launchAt: null, launched: false, devices: [] });
      const outdated = await outdatedAgentDevicesForUser(getUserId(req)!);
      res.json({
        launchAt: launchAt.toISOString(),
        launched: simultaneousTimersLaunched(),
        devices: outdated.map(({ id, name, clientVersion }) => ({ id, name, clientVersion })),
      });
    } catch (error) {
      logError("time-tracking.agent-update.failed", error, { userId: getUserId(req) });
      res.status(500).json({ message: "Failed to check the desktop app version" });
    }
  });

  /** Stops every active Timer of the caller (ADR-0031): the stop-all beside each Timer's own stop. */
  app.post("/api/time-tracking/stop-all", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const stopped = [];
      for (const entry of await storage.getActiveTimeEntries(userId)) {
        const now = new Date();
        const result = await inTimeEntryWorkspace(entry, () =>
          applyTimerCommand({
            userId,
            origin: webTimerOrigin(userId),
            sequence: nextTimerSequence(),
            kind: "stop",
            claimedEffectiveAt: now,
            receivedAt: now,
            payload: { timeEntryId: entry.id },
          }),
        );
        if (result.timeEntry) {
          logTimeEvent("stop", entry.id, userId, { finalDuration: result.timeEntry.duration, stopAll: true });
          stopped.push(result.timeEntry);
        }
      }
      res.json({ data: stopped });
    } catch (error) {
      logError("time-tracking.stop-all.failed", error, { userId: getUserId(req) });
      res.status(500).json({ message: "Failed to stop the Timers" });
    }
  });

  /**
   * Whether the client must supply a task when starting the timer: a Plan
   * without Tasks tracks the Project. `simultaneousTimers`: Start while a Timer
   * runs asks whether to add this one or switch to it (ADR-0031).
   */
  app.get("/api/time-tracking/capabilities", isAuthenticated, async (_req: any, res) => {
    const [requiresTask, simultaneousTimers] = await Promise.all([
      featureIncluded("projectManagement"),
      simultaneousTimersAllowed(),
    ]);
    // Absent while one Timer at a time: the answer stays what it was before (ADR-0031).
    res.json({ requiresTask, ...(simultaneousTimers ? { simultaneousTimers, maxTimers: MAX_SIMULTANEOUS_TIMERS } : {}) });
  });

  /** Tracking Policy applied to the caller. Members may inspect it (#191). */
  app.get("/api/time-tracking/tracking-policy", isAuthenticated, async (_req: any, res) => {
    try {
      const screenshotPolicy = await deliveredTrackingPolicy();
      res.json({ screenshotPolicy });
    } catch (error) {
      console.error("Error fetching Tracking Policy:", error);
      res.status(500).json({ message: "Failed to fetch Tracking Policy" });
    }
  });
  
  // Start time tracking
  app.post("/api/time-tracking/start", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const { crmProjectId, description } = req.body;
      const taskId = req.body.taskId || null;
      const mode = readStartMode(req.body);
      
      if (!crmProjectId) {
        return res.status(400).json({ message: "Project is required" });
      }
      if (!mode) {
        return res.status(400).json({ message: "mode must be add or switch" });
      }

      if (!(await canAccessCrmProject(userId, crmProjectId))) {
        return res.status(404).json({ message: "Project not found" });
      }

      // New Timers run on Projects only (F71); one already running on a sale keeps its pause, resume and stop.
      const crmProject = await storage.getCrmProject(crmProjectId);
      if (crmProject?.isDocumentationOnly) {
        return res.status(400).json({ message: "Time is tracked on Client and Internal Projects." });
      }
      if (!crmProject || !isDeliveryProject(crmProject)) {
        return res.status(400).json({ message: "Time is tracked on Projects. Win this Opportunity first." });
      }

      if (!(taskId === null && !(await featureIncluded("projectManagement")))) {
        if (!taskId || typeof taskId !== "string") {
          return res.status(400).json({ message: "taskId is required" });
        }
        const task = await storage.getTask(taskId);
        if (!task || task.crmProjectId !== crmProjectId) {
          return res.status(400).json({ message: "Invalid task for this project" });
        }
        if (task.status === "archived") {
          return res.status(400).json({ message: "Cannot start timer on an archived task" });
        }
      }
      
      const now = new Date();
      const result = await applyTimerCommand({
        userId,
        origin: webTimerOrigin(userId),
        sequence: nextTimerSequence(),
        kind: "start",
        claimedEffectiveAt: now,
        receivedAt: now,
        payload: {
          crmProjectId,
          taskId: taskId || null,
          description: description || null,
          ...startModePayload(mode),
        },
      });
      const entry = result.timeEntry;
      if (!entry) {
        return res.status(500).json({ message: "Failed to start time tracking" });
      }

      logTimeEvent("start", entry.id, userId, { crmProjectId, taskId: taskId || null, mode });
      res.json(entry);
    } catch (error) {
      if (sendStartRefusal(res, error)) return;
      logError("time-tracking.start.failed", error, { userId: getUserId(req) });
      res.status(500).json({ message: "Failed to start time tracking" });
    }
  });
  
  // Pause time tracking
  app.post("/api/time-tracking/:id/pause", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const entry = await loadTimeEntryById(req.params.id, userId);
      
      if (!entry) {
        return res.status(404).json({ message: "Time entry not found" });
      }
      
      if (entry.userId !== userId) {
        return res.status(403).json({ message: "Not authorized" });
      } 
      if (entry.status !== "running") {
        return res.status(400).json({ message: "Entry is not running" });
      }

      const now = new Date();
      const result = await inTimeEntryWorkspace(entry, () =>
        applyTimerCommand({
          userId,
          origin: webTimerOrigin(userId),
          sequence: nextTimerSequence(),
          kind: "pause",
          claimedEffectiveAt: now,
          receivedAt: now,
          payload: { timeEntryId: entry.id },
        }),
      );
      const updated = result.timeEntry;
      if (!updated) {
        return res.status(500).json({ message: "Failed to pause time tracking" });
      }

      logTimeEvent("pause", entry.id, userId);
      res.json(updated);
    } catch (error) {
      logError("time-tracking.pause.failed", error, { entryId: req.params.id });
      res.status(500).json({ message: "Failed to pause time tracking" });
    }
  });

  // Resume time tracking
  app.post("/api/time-tracking/:id/resume", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const { discardIdleTime } = req.body;
      const entry = await loadTimeEntryById(req.params.id, userId);
      
      if (!entry) {
        return res.status(404).json({ message: "Time entry not found" });
      }
      
      if (entry.userId !== userId) {
        return res.status(403).json({ message: "Not authorized" });
      } 
      if (entry.status !== "paused") {
        return res.status(400).json({ message: "Entry is not paused" });
      }

      const now = new Date();
      const result = await inTimeEntryWorkspace(entry, () =>
        applyTimerCommand({
          userId,
          origin: webTimerOrigin(userId),
          sequence: nextTimerSequence(),
          kind: "resume",
          claimedEffectiveAt: now,
          receivedAt: now,
          payload: { timeEntryId: entry.id, discardIdleTime: !!discardIdleTime },
        }),
      );
      const updated = result.timeEntry;
      if (!updated) {
        return res.status(500).json({ message: "Failed to resume time tracking" });
      }

      logTimeEvent("resume", entry.id, userId, { discardIdleTime: !!discardIdleTime });
      res.json(updated);
    } catch (error) {
      logError("time-tracking.resume.failed", error, { entryId: req.params.id });
      res.status(500).json({ message: "Failed to resume time tracking" });
    }
  });

  // Stop time tracking
  app.post("/api/time-tracking/:id/stop", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const entry = await loadTimeEntryById(req.params.id, userId);
      
      if (!entry) {
        return res.status(404).json({ message: "Time entry not found" });
      }
      
      if (entry.userId !== userId) {
        return res.status(403).json({ message: "Not authorized" });
      } 
      if (entry.status === "stopped") {
        return res.status(400).json({ message: ENTRY_ALREADY_STOPPED });
      }

      const now = new Date();
      const result = await inTimeEntryWorkspace(entry, () =>
        applyTimerCommand({
          userId,
          origin: webTimerOrigin(userId),
          sequence: nextTimerSequence(),
          kind: "stop",
          claimedEffectiveAt: now,
          receivedAt: now,
          payload: { timeEntryId: entry.id },
        }),
      );
      const updated = result.timeEntry;
      if (!updated) {
        return res.status(500).json({ message: "Failed to stop time tracking" });
      }

      logTimeEvent("stop", entry.id, userId, { finalDuration: updated.duration });
      res.json(updated);
    } catch (error) {
      logError("time-tracking.stop.failed", error, { entryId: req.params.id });
      res.status(500).json({ message: "Failed to stop time tracking" });
    }
  });

  // Update activity (heartbeat) - for idle detection
  app.post("/api/time-tracking/:id/activity", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const entry = await loadTimeEntryById(req.params.id, userId);
      
      if (!entry) {
        return res.status(404).json({ message: "Time entry not found" });
      }
      
      if (entry.userId !== userId) {
        return res.status(403).json({ message: "Not authorized" });
      } 
      if (entry.status !== "running") {
        return res.json(entry); // Just return current state if not running
      }
      
      // Update duration and last activity
      const now = new Date();
      const lastActivity = entry.lastActivityAt || entry.startTime;
      const elapsedSeconds = Math.floor((now.getTime() - new Date(lastActivity).getTime()) / 1000);
      
      const updated = await inTimeEntryWorkspace(entry, () =>
        storage.updateTimeEntry(entry.id, {
          duration: (entry.duration || 0) + elapsedSeconds,
          lastActivityAt: now,
        }),
      );
      
      res.json(updated);
    } catch (error) {
      console.error("Error updating activity:", error);
      res.status(500).json({ message: "Failed to update activity" });
    }
  });
  
  // ─── Background dispatchers ───
  // The periodic jobs below run for the lifetime of the process. Their handles
  // are collected so the caller can stop them deterministically — the test
  // harness boots this app in-process and must not leave dispatchers firing
  // against a closed pool or reaching real providers after a run ends. unref
  // additionally keeps them from holding the event loop open on their own; in
  // production the listening socket does that, so nothing changes there.
  const backgroundJobs: NodeJS.Timeout[] = [];

  const startBackgroundJob = (task: () => void, intervalMs: number) => {
    // These scans must leave enough query-free time for PostgreSQL to sleep.
    const handle = setInterval(task, Math.max(intervalMs, BACKGROUND_SCAN_MS));
    handle.unref();
    backgroundJobs.push(handle);
  };

  const stopBackgroundJobs = () => {
    for (const handle of backgroundJobs) clearInterval(handle);
    backgroundJobs.length = 0;
  };

  // ─── Capture image purge (#68) ───
  // Hourly, in this process whatever the flag below says: there is no Worker
  // Job for it. A lease keeps it to one pass an hour across instances, and a
  // first run shortly after boot lets a server that slept catch up. Nothing
  // runs, and no lease is written, until CAPTURE_IMAGE_PURGE_FROM is set.
  const capturePurgeHolder = `http-${randomUUID()}`;
  const purgeCaptureImages = async () => {
    try {
      await runScheduledCaptureImagePurge(capturePurgeHolder);
    } catch (error) {
      logError("capture-image-purge.pass-failed", error);
    }
  };
  startBackgroundJob(purgeCaptureImages, CAPTURE_IMAGE_PURGE_INTERVAL_MS);
  const firstCapturePurge = setTimeout(purgeCaptureImages, 60_000);
  firstCapturePurge.unref();
  backgroundJobs.push(firstCapturePurge);

  // Flag default on (#83, #84): HTTP still delivers due reminders, flags stale
  // timers, and sends the Daily Update nudge until the Worker is proven.
  // #87 turns the flag off.
  if (config.httpBackgroundIntervals) {
  // ─── Server-side stale session detection ───
  // Flag-only: log running entries with no heartbeat past the threshold; do
  // not auto-stop. The Worker Job (#84) uses the same policy.
  startBackgroundJob(async () => {
    try {
      await flagStaleRunningEntries(new Date());
    } catch (error) {
      console.error("[StaleSession] Error checking stale entries:", error);
    }
  }, STALE_CHECK_WINDOW_MS);

  // ─── Paused-expiry stop (#330) ───
  // Unlike the stale flag, this stops: a Time Entry paused over 12 hours ends
  // at its pause time. HTTP interval only; no Worker Job yet.
  startBackgroundJob(async () => {
    try {
      await stopExpiredPausedEntries(new Date());
    } catch (error) {
      console.error("[PausedExpiry] Error stopping expired paused entries:", error);
    }
  }, STALE_CHECK_WINDOW_MS);

  // ─── Due-reminder dispatcher ───
  // Periodically deliver due reminders via in-app notification + email, exactly once.
  const REMINDER_CHECK_INTERVAL_MS = 60 * 1000; // every minute
  let reminderDispatchRunning = false;

  startBackgroundJob(async () => {
    if (reminderDispatchRunning) return;
    reminderDispatchRunning = true;
    try {
      await deliverPendingDueReminders(new Date());
    } catch (error) {
      console.error("[ReminderDispatcher] Error checking due reminders:", error);
    } finally {
      reminderDispatchRunning = false;
    }
  }, REMINDER_CHECK_INTERVAL_MS);

  // ─── Daily Update nudge ───
  // Once per working day, from the reminder hour of each Workspace's Work
  // Schedule (#439), in its own time zone, nudge every active member who hasn't
  // submitted a Daily Update that Workday. The Worker Job (#84) uses the same
  // function; this in-memory set of `${workspaceId}:${workday}` is the HTTP
  // fast-path, per Workspace.
  const nudgedWorkdays = new Set<string>();
  let dailyUpdateNudgeRunning = false;

  startBackgroundJob(async () => {
    if (dailyUpdateNudgeRunning) return;
    dailyUpdateNudgeRunning = true;
    try {
      const now = new Date();
      const sent = await nudgeMembersMissingDailyUpdate(now, nudgedWorkdays);
      if (sent > 0) console.log(`[DailyUpdateNudge] Sent ${sent} nudge(s)`);
    } catch (error) {
      console.error("[DailyUpdateNudge] Error dispatching Daily Update nudges:", error);
    } finally {
      dailyUpdateNudgeRunning = false;
    }
  }, 60 * 1000);
  }

  // Update time entry (description, etc.)
  app.patch("/api/time-tracking/:id", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const entry = await loadTimeEntryById(req.params.id, userId);
      
      if (!entry) {
        return res.status(404).json({ message: "Time entry not found" });
      }
      
      if (entry.userId !== userId) {
        return res.status(403).json({ message: "Not authorized" });
      } 
      const { description } = req.body;
      const now = new Date();
      const result = await inTimeEntryWorkspace(entry, () =>
        applyTimerCommand({
          userId,
          origin: webTimerOrigin(userId),
          sequence: nextTimerSequence(),
          kind: "adjust",
          claimedEffectiveAt: now,
          receivedAt: now,
          payload: {
            timeEntryId: entry.id,
            description: description !== undefined ? description : entry.description,
          },
        }),
      );
      const updated = result.timeEntry;
      if (!updated) {
        return res.status(500).json({ message: "Failed to update time entry" });
      }

      res.json(updated);
    } catch (error) {
      console.error("Error updating time entry:", error);
      res.status(500).json({ message: "Failed to update time entry" });
    }
  });
  
  // Delete time entry
  app.delete("/api/time-tracking/:id", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      // Postgres refuses a NUL in text, so no entry has one in its id.
      const entry = req.params.id.includes("\0") ? undefined : await storage.getTimeEntry(req.params.id);
      
      if (!entry) {
        return res.status(404).json({ message: "Time entry not found" });
      }
      
      // Only owner or admin can delete
      if (entry.userId !== userId && !(await canManageAdministration())) {
        return res.status(403).json({ message: "Not authorized" });
      }
      
      await storage.deleteTimeEntry(entry.id);
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting time entry:", error);
      res.status(500).json({ message: "Failed to delete time entry" });
    }
  });
  
  // Get time entries for a specific CRM project (for project page)
  app.get("/api/time-tracking/project/:crmProjectId", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      
      const filters: {
        crmProjectId: string;
        userId?: string;
      } = {
        crmProjectId: req.params.crmProjectId,
      };
      
      // Non-admins can only see their own entries
      if (!(await canManageAdministration())) {
        filters.userId = userId;
      }
      
      const entries = await storage.getTimeEntries(filters);
      res.json({ data: entries });
    } catch (error) {
      console.error("Error fetching project time entries:", error);
      res.status(500).json({ message: "Failed to fetch project time entries" });
    }
  });

  // Time Tracking Screenshots
  app.post("/api/time-tracking/screenshots/upload-url", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const { timeEntryId } = req.body;

      if (!timeEntryId) {
        return res.status(400).json({ message: "timeEntryId is required" });
      }

      const entry = await storage.getTimeEntry(timeEntryId);
      if (!entry) {
        return res.status(404).json({ message: "Time entry not found" });
      }
      if (entry.userId !== userId) {
        return res.status(403).json({ message: "Not authorized" });
      }
      try {
        await assertScreenshotProject(entry.crmProjectId);
      } catch (error) {
        if (error instanceof PlanFeatureNotIncludedError) return res.status(403).json(error.body());
        throw error;
      }

      // The slot is what the registration below claims.
      const { uploadURL, objectPath } = await createKnowledgeObjectStorage().createUploadSlot(userId);
      res.json({ uploadURL, objectPath });
    } catch (error) {
      console.error("Error getting screenshot upload URL:", error);
      res.status(500).json({ message: "Failed to get upload URL" });
    }
  });

  const CAPTURE_CLOCK_SKEW_MS = 5 * 60_000;

  /** When a web capture was taken, now unless told, or what is wrong with what was sent. */
  const captureInstant = (sent: unknown, entry: { startTime: Date; endTime: Date | null }): Date | string => {
    const at = sent === undefined || sent === null ? new Date() : new Date(typeof sent === "string" ? sent : NaN);
    const time = at.getTime();
    if (Number.isNaN(time)) return "capturedAt is not a valid date";
    if (time > Date.now() + CAPTURE_CLOCK_SKEW_MS) return "capturedAt is in the future";
    if (time < entry.startTime.getTime() - CAPTURE_CLOCK_SKEW_MS) return "capturedAt is before the Time Entry's start";
    if (entry.endTime && time > entry.endTime.getTime() + CAPTURE_CLOCK_SKEW_MS) {
      return "capturedAt is after the Time Entry's end";
    }
    return at;
  };

  app.post("/api/time-tracking/screenshots", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const { timeEntryId, storageKey, capturedAt } = req.body;

      if (typeof timeEntryId !== "string" || !timeEntryId || !storageKey) {
        return res.status(400).json({ message: "timeEntryId and storageKey are required" });
      }

      const entry = timeEntryId.includes("\0") ? undefined : await storage.getTimeEntry(timeEntryId);
      if (!entry) {
        return res.status(404).json({ message: "Time entry not found" });
      }
      if (entry.userId !== userId) {
        return res.status(403).json({ message: "Not authorized" });
      }
      try {
        await assertScreenshotProject(entry.crmProjectId);
      } catch (error) {
        if (error instanceof PlanFeatureNotIncludedError) return res.status(403).json(error.body());
        throw error;
      }

      const takenAt = captureInstant(capturedAt, entry);
      if (typeof takenAt === "string") return res.status(400).json({ message: takenAt });

      if (typeof storageKey !== "string" || storageKey.includes("\0")) {
        return res.status(400).json({ message: "Invalid storageKey" });
      }
      const objectStorageService = new ObjectStorageService();
      let normalizedPath: string;
      try {
        normalizedPath = objectStorageService.normalizeObjectEntityPath(storageKey);
        assertObjectInActiveWorkspace(normalizedPath);
      } catch {
        return res.status(400).json({ message: "Invalid storageKey" });
      }
      // A capture carries no policy. One that has a policy is a File or a
      // Document's object, which this row would open outside its own access.
      if (normalizedPath.startsWith("/objects/") && (await objectStorageService.findAclPolicy(normalizedPath))) {
        return res.status(400).json({ message: "Invalid storageKey" });
      }

      if ((await isStoredObjectNamed(normalizedPath)) || !(await claimWebCaptureUpload(normalizedPath, userId))) {
        return res.status(400).json({ message: "Invalid storageKey" });
      }

      const screenshot = await ingestActivityScreenshot({
        jobs: createActivityJobsPort(),
        screenshot: {
          timeEntryId,
          userId,
          crmProjectId: entry.crmProjectId,
          storageKey: normalizedPath,
          capturedAt: takenAt,
        },
      });

      res.json(screenshot);
    } catch (error) {
      console.error("Error saving screenshot:", error);
      res.status(500).json({ message: "Failed to save screenshot" });
    }
  });

  app.get("/api/time-tracking/screenshots", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;

      for (const key of ["limit", "offset"]) {
        const value = req.query[key];
        if (value && !(/^\d+$/.test(value) && Number.isSafeInteger(Number(value)))) {
          return res.status(400).json({ message: `${key} must be a whole number from 0` });
        }
      }
      const limit = Math.min(Number(req.query.limit ?? 0) || 50, 100);
      const offset = Number(req.query.offset ?? 0);
      for (const key of ["timeEntryId", "crmProjectId", "userId"]) {
        const value = req.query[key];
        if (value && (typeof value !== "string" || value.includes("\0"))) {
          return res.status(400).json({ message: `${key} is not a valid id` });
        }
      }
      const period = timePeriodQuery(req.query);
      if (typeof period === "string") return res.status(400).json({ message: period });

      const filters: ScreenshotListOptions = { limit, offset, ...period };

      if (req.query.timeEntryId) filters.timeEntryId = req.query.timeEntryId;
      if (req.query.crmProjectId) filters.crmProjectId = req.query.crmProjectId;

      if (!(await canManageAdministration())) {
        filters.userId = userId;
      } else if (req.query.userId) {
        filters.userId = req.query.userId;
      }

      // The two lenses run over the whole period, server-side, so paging and
      // totals agree with what the gallery shows (#341).
      const { lowActivityThresholdPercent } = await storage.getScreenshotPolicy();
      filters.lowActivityThresholdPercent = lowActivityThresholdPercent;
      if (req.query.lowActivity === "1") filters.lowActivityOnly = true;
      if (req.query.similar === "1") filters.similarOnly = true;

      const { data, total, counts } = await storage.getTimeEntryScreenshots(filters);

      res.json({ data, total, limit, offset, lowActivityThresholdPercent, counts });
    } catch (error) {
      console.error("Error fetching screenshots:", error);
      res.status(500).json({ message: "Failed to fetch screenshots" });
    }
  });

  app.get("/api/time-tracking/screenshots/:id/image", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;

      const screenshot = req.params.id.includes("\0")
        ? undefined
        : await storage.getTimeEntryScreenshotById(req.params.id);

      if (!screenshot) {
        return res.status(404).json({ message: "Screenshot not found" });
      }

      if (!(await canManageAdministration()) && screenshot.userId !== userId) {
        return res.status(403).json({ message: "Not authorized" });
      }

      // Tombstoned screenshots — evidence has been removed by an admin
      if (screenshot.deletedAt !== null) {
        return res.status(410).json({ message: "Screenshot has been removed", deletedAt: screenshot.deletedAt });
      }
      // Older than the Workspace keeps images (#68): the capture stays, its image is gone.
      if (screenshot.imagePurgedAt !== null || isPurgedStorageKey(screenshot.storageKey)) {
        return res.status(410).json({
          code: "image_no_longer_kept",
          message: IMAGE_NO_LONGER_KEPT,
          imagePurgedAt: screenshot.imagePurgedAt,
        });
      }

      const objectStorageService = new ObjectStorageService();
      assertObjectInActiveWorkspace(screenshot.storageKey);
      const objectFile = await objectStorageService.getObjectEntityFile(screenshot.storageKey);
      // Tied to a Document after the capture was registered: Document Access decides, not this row.
      if (
        workspaceDocumentOf(await objectStorageService.findAclPolicy(screenshot.storageKey)) !== null &&
        !(await objectStorageService.canAccessObjectEntity({ objectFile, userId }))
      ) {
        return res.status(404).json({ message: "Screenshot file not found" });
      }
      objectStorageService.downloadObject(objectFile, res);
    } catch (error) {
      console.error("Error serving screenshot:", error);
      if (error instanceof ObjectNotFoundError) {
        return res.status(404).json({ message: "Screenshot file not found" });
      }
      res.status(500).json({ message: "Failed to serve screenshot" });
    }
  });

  // Admin: soft-delete (tombstone) a screenshot
  // DELETE /api/time-tracking/screenshots/:id
  // Body: { reason?: string }
  app.delete("/api/time-tracking/screenshots/:id", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      if (!(await canManageAdministration())) {
        return res.status(403).json({ message: "Admin only" });
      }
      if (req.params.id.includes("\0")) {
        return res.status(404).json({ message: "Screenshot not found" });
      }

      const { reason } = req.body ?? {};
      const tombstone = await storage.softDeleteTimeEntryScreenshot(
        req.params.id,
        userId,
        typeof reason === "string" ? reason.slice(0, 500) : undefined,
      );

      if (!tombstone) {
        // Either not found or already tombstoned
        const existing = await storage.getTimeEntryScreenshotById(req.params.id);
        if (!existing) return res.status(404).json({ message: "Screenshot not found" });
        return res.status(409).json({ message: "Screenshot already deleted", deletedAt: existing.deletedAt });
      }

      return res.json({
        id: tombstone.id,
        deletedAt: tombstone.deletedAt,
        deletedBy: tombstone.deletedBy,
        deleteReason: tombstone.deleteReason,
      });
    } catch (error) {
      console.error("Error soft-deleting screenshot:", error);
      res.status(500).json({ message: "Failed to delete screenshot" });
    }
  });

  // ─── Project Daily Updates ───

  app.post("/api/daily-updates", isAuthenticated, async (req, res) => {
    try {
      const data = createProjectDailyUpdateApiSchema.parse(req.body);
      if (!(await canAccessCrmProject(getUserId(req)!, data.crmProjectId))) {
        return res.status(404).json({ message: "Project not found" });
      }
      const update = await storage.createProjectDailyUpdate({
        ...data,
        userId: getUserId(req)!,
      });
      // Neither the reminder cleanup nor a notification fails the submission;
      // both run inside this request's Workspace context.
      try {
        await storage.markNotificationsReadByType(getUserId(req)!, "daily_update_reminder");
      } catch (readError) {
        console.error("Error marking Daily Update reminders read:", readError);
      }
      try {
        await notifyDailyUpdateReaders(update);
      } catch (notifyError) {
        console.error("Error notifying Daily Update readers:", notifyError);
      }
      res.status(201).json(update);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Invalid data", errors: error.errors });
      }
      console.error("Error creating daily update:", error);
      res.status(500).json({ message: "Failed to create daily update" });
    }
  });

  app.get("/api/daily-updates", isAuthenticated, async (req, res) => {
    try {
      const userId = getUserId(req)!;
      const dateParam = req.query.date as string | undefined;
      const date = dateParam ? new Date(dateParam) : undefined;
      const updates = await storage.getProjectDailyUpdatesByUser(userId, { date });
      res.json(updates);
    } catch (error) {
      console.error("Error fetching daily updates:", error);
      res.status(500).json({ message: "Failed to fetch daily updates" });
    }
  });

  app.patch("/api/daily-updates/:id", isAuthenticated, async (req, res) => {
    try {
      const existing = await storage.getProjectDailyUpdate(req.params.id);
      if (!existing) return res.status(404).json({ message: "Not found" });
      if (existing.userId !== getUserId(req)) return res.status(403).json({ message: "Forbidden" });
      const data = createProjectDailyUpdateApiSchema.partial().parse(req.body);
      const updated = await storage.updateProjectDailyUpdate(req.params.id, data);
      res.json(updated);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Invalid data", errors: error.errors });
      }
      console.error("Error updating daily update:", error);
      res.status(500).json({ message: "Failed to update daily update" });
    }
  });

  app.delete("/api/daily-updates/:id", isAuthenticated, async (req, res) => {
    try {
      const existing = await storage.getProjectDailyUpdate(req.params.id);
      if (!existing) return res.status(404).json({ message: "Not found" });
      if (existing.userId !== getUserId(req)) return res.status(403).json({ message: "Forbidden" });
      await storage.deleteProjectDailyUpdate(req.params.id);
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting daily update:", error);
      res.status(500).json({ message: "Failed to delete daily update" });
    }
  });

  app.get("/api/admin/daily-updates", isAuthenticated, requireDailyUpdates, async (req, res) => {
    try {
      const { startDate, endDate, userId, crmProjectId } = req.query;
      const updates = await storage.getProjectDailyUpdatesForAdmin({
        startDate: startDate ? new Date(startDate as string) : undefined,
        endDate: endDate ? new Date(endDate as string) : undefined,
        userId: userId as string | undefined,
        crmProjectId: crmProjectId as string | undefined,
      });
      res.json(updates);
    } catch (error) {
      console.error("Error fetching admin daily updates:", error);
      res.status(500).json({ message: "Failed to fetch daily updates" });
    }
  });

  app.get("/api/admin/daily-updates/kpis", isAuthenticated, requireDailyUpdates, async (req, res) => {
    try {
      const { startDate, endDate } = req.query;
      const updates = await storage.getProjectDailyUpdatesForAdmin({
        startDate: startDate ? new Date(startDate as string) : undefined,
        endDate: endDate ? new Date(endDate as string) : undefined,
      });
      const total = updates.length;
      const waitingOnClient = updates.filter((u) => u.waitingOnClient).length;
      const blocked = updates.filter((u) => u.status === "blocked_client" || u.status === "blocked_internal").length;
      const activeUsers = new Set(updates.map((u) => u.userId)).size;
      const activeProjects = new Set(updates.map((u) => u.crmProjectId)).size;
      const today = new Date();
      const todayUpdates = updates.filter((u) => {
        const d = new Date(u.updateDate);
        return d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
      }).length;
      res.json({ total, waitingOnClient, blocked, activeUsers, activeProjects, todayUpdates });
    } catch (error) {
      console.error("Error fetching daily update KPIs:", error);
      res.status(500).json({ message: "Failed to fetch KPIs" });
    }
  });

  // Today's submission status: which active employees have (and have not)
  // submitted a daily update today, in the reminder timezone. Powers the
  // "Today" overview so admins/managers can see at a glance who forgot.
  app.get("/api/admin/daily-updates/today-status", isAuthenticated, requireDailyUpdates, async (_req, res) => {
    try {
      res.json(await todayDailyUpdateStatus(new Date()));
    } catch (error) {
      console.error("Error fetching today's daily update status:", error);
      res.status(500).json({ message: "Failed to fetch today's status" });
    }
  });

  app.post("/api/admin/daily-updates/remind", isAuthenticated, requireDailyUpdates, async (_req, res) => {
    try {
      res.json(await remindMissingDailyUpdates(new Date()));
    } catch (error) {
      if (error instanceof NotAWorkingDayError) return res.status(409).json({ message: error.message });
      console.error("Error reminding missing Daily Updates:", error);
      res.status(500).json({ message: "Failed to remind missing Daily Updates" });
    }
  });

  return { httpServer, stopBackgroundJobs };
}
