/**
 * Agent routes — Desktop Agent pairing, auth, and ingestion endpoints.
 *
 * Separated from main routes.ts for clean architectural boundary.
 * Phase 2 D2
 */

import express from "express";
import type { Express, Request, Response, NextFunction } from "express";
import { randomBytes, createHash } from "crypto";
import { z } from "zod";
import { storage } from "./storage";
import { differenceHash, loadSharp } from "./modules/activity/fingerprint";
import { RAW_CAPTURE_STORAGE, detectCaptureFormat } from "./modules/activity/captureFormat";
import { canAccessCrmProject, visibleProjectScope } from "./modules/projects/access";
import { isAuthenticated, getUserId } from "./auth";
import { config } from "./config";
import { agentProtocolHandshake, allowAgentProtocol, declaredAgentProtocolVersion } from "./agentProtocol";
import { MAX_SIMULTANEOUS_TIMERS } from "@shared/schema";
import { ENTRY_ALREADY_STOPPED } from "@shared/timerRefusals";
import { readStartMode, sendStartRefusal, startModePayload } from "./timerStartHttp";
import { namedActiveTimers } from "./activeTimers";
import { issueAccessToken, verifyAccessToken } from "./desktopTokens";
import { logInfo, logError, logTimeEvent } from "./logger";
import { parseObjectPath, storagePort, workspaceScreenshotKey } from "./objectStorage";
import {
  commitActivityScreenshot,
  createActivityJobsPort,
  ingestActivityEvents,
  ingestActivityScreenshot,
} from "./modules/activity/evidenceJobs";
import { applyTimerCommand, nextTimerSequence } from "./modules/time/commands";
import { serverDayWindow } from "./modules/time/dayWindow";
import { CAPTURE_CLOCK_SKEW_MS, CAPTURED_IN_FUTURE, captureRefusal, loadCaptureCommands } from "./modules/time/captureWindow";
import { gateSessionWrite } from "./modules/billing/sessionWriteGate";
import { PlanFeatureNotIncludedError, featureIncluded } from "./modules/billing";
import { assertScreenshotProject, deliveredTrackingPolicy } from "./modules/activity/policy";
import {
  ArchivedMembershipError,
  NoActiveMembershipError,
  contextFromDevice,
  contextFromUser,
  runWithWorkspaceContext,
} from "./workspaceContext";

// ─── Constants ───

const PAIRING_CODE_LENGTH = 6;
const PAIRING_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const DEVICE_TOKEN_LENGTH = 48; // bytes -> 96 hex chars

// ─── Helpers ───

function generatePairingCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no I/O/0/1 for readability
  let code = "";
  const bytes = randomBytes(PAIRING_CODE_LENGTH);
  for (let i = 0; i < PAIRING_CODE_LENGTH; i++) {
    code += chars[bytes[i] % chars.length];
  }
  return code;
}

function generateToken(lengthBytes: number): string {
  return randomBytes(lengthBytes).toString("hex");
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

// ─── Project access policy ───
//
// The desktop uses the same Project Assignment as the browser (ADR-0028, #310).
// The picker lists the Projects this Member may see, and the task and timer
// routes answer any other Project as if it were not there.

// ─── Agent auth middleware ───

interface AgentAuthRequest extends Request {
  agentDeviceId?: string;
  agentUserId?: string;
}

async function isAgentAuthenticated(req: AgentAuthRequest, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) {
    res.status(401).json({ message: "Missing or invalid Authorization header" });
    return;
  }

  const token = authHeader.slice(7);
  const claims = verifyAccessToken(token);

  if (!claims) {
    res.status(401).json({ message: "Invalid access token" });
    return;
  }

  if (Math.floor(Date.now() / 1000) > claims.expiresAt) {
    res.status(401).json({ message: "Access token expired" });
    return;
  }

  // Verify device is not revoked. JWT signature alone cannot detect revocation
  // since a valid token can live up to 1h after an admin revokes the device.
  // Checking here applies uniformly to all agent routes, not just heartbeat.
  try {
    const device = await storage.getDevice(claims.deviceId);
    if (!device || device.revokedAt) {
      res.status(403).json({ code: "device_revoked", message: "Device has been revoked" });
      return;
    }
  } catch {
    res.status(500).json({ message: "Authentication check failed" });
    return;
  }

  req.agentDeviceId = claims.deviceId;
  req.agentUserId = claims.userId;
  try {
    const ctx = await contextFromDevice(claims.deviceId, claims.userId);
    if (!allowAgentProtocol(req, res)) return;
    return runWithWorkspaceContext(ctx, () => gateSessionWrite(req, res, next));
  } catch (error) {
    if (error instanceof ArchivedMembershipError || error instanceof NoActiveMembershipError) {
      res.status(401).json({ message: "Unauthorized" });
      return;
    }
    throw error;
  }
}

// ─── Validation schemas ───

const deviceMetaSchema = z.object({
  deviceName: z.string().min(1).max(255),
  os: z.string().max(100).optional(),
  clientVersion: z.string().max(50).optional(),
});

const pairingCompleteSchema = z.object({
  pairingCode: z.string().length(PAIRING_CODE_LENGTH),
  deviceMeta: deviceMetaSchema,
});

type DeviceMeta = z.infer<typeof deviceMetaSchema>;

/** Mint a Device + Device Enrollment the way pairing complete does. */
async function enrollDeviceForUser(userId: string, deviceMeta: DeviceMeta) {
  const deviceToken = generateToken(DEVICE_TOKEN_LENGTH);
  const deviceTokenHash = hashToken(deviceToken);
  const ctx = await contextFromUser(userId);
  const device = await runWithWorkspaceContext(ctx, () =>
    storage.createDevice({
      userId,
      name: deviceMeta.deviceName,
      os: deviceMeta.os ?? null,
      clientVersion: deviceMeta.clientVersion ?? null,
      deviceTokenHash,
      lastSeenAt: new Date(),
    })
  );
  const { accessToken, expiresAt } = issueAccessToken(device.id, userId);
  return { device, deviceToken, accessToken, expiresAt };
}

const refreshSchema = z.object({
  deviceId: z.string().uuid(),
  deviceToken: z.string().min(1),
});

const revokeSchema = z.object({
  deviceId: z.string().uuid(),
});

const heartbeatSchema = z.object({
  deviceId: z.string().uuid(),
  timeEntryId: z.string().uuid().nullable().optional(),
  /** Every Timer the Device runs (ADR-0031); `timeEntryId` alone from older agents. */
  timeEntryIds: z.array(z.string().uuid()).max(MAX_SIMULTANEOUS_TIMERS).optional(),
  timestamp: z.string(),
  activeApp: z.string().optional(),
  activeWindow: z.string().optional(),
  clientType: z.string(),
  clientVersion: z.string(),
});

/**
 * When a device says its pause or stop took effect (#333, ADR-0030): the moment
 * the Member left, which can be well before receipt after a sleep. Older agents
 * send none, and the command then takes effect at receipt as before.
 */
const claimedTimeSchema = z.object({
  effectiveAt: z.string().datetime({ offset: true }).optional(),
});

/** The claim for an agent pause or stop: the device's time, floored and clamped by the ingest; else receipt. */
function agentClaim(body: unknown, now: Date): { claimedEffectiveAt: Date; floorAtLastCommand: boolean } | null {
  const parsed = claimedTimeSchema.safeParse(body ?? {});
  if (!parsed.success) return null;
  const { effectiveAt } = parsed.data;
  return effectiveAt
    ? { claimedEffectiveAt: new Date(effectiveAt), floorAtLastCommand: true }
    : { claimedEffectiveAt: now, floorAtLastCommand: false };
}

const activityEventSchema = z.object({
  type: z.enum(["input_activity", "active_window", "idle_start", "idle_end"]),
  timestamp: z.string(),
  data: z.record(z.unknown()).optional().default({}),
});

const eventsBatchSchema = z.object({
  deviceId: z.string().uuid(),
  batchId: z.string().uuid(),
  clientType: z.string(),
  clientVersion: z.string(),
  events: z.array(activityEventSchema).min(1).max(100),
});

const presignSchema = z.object({
  deviceId: z.string().uuid(),
  timeEntryId: z.string().uuid(),
  // An ISO date: presign judges the capture by it (#426); Date.parse would take "1".
  capturedAt: z.string().datetime({ offset: true }),
  clientType: z.string(),
  clientVersion: z.string(),
  keyboardActivityPercent: z.number().int().min(0).max(100).nullish(),
  mouseActivityPercent: z.number().int().min(0).max(100).nullish(),
  keyboardCount: z.number().int().min(0).nullish(),
  mouseCount: z.number().int().min(0).nullish(),
});

const confirmSchema = z.object({
  screenshotId: z.string().uuid(),
  deviceId: z.string().uuid(),
});

/** The User's active Timers as a Device resyncs them, newest first, with their names. */
async function syncedTimers(userId: string) {
  return (await namedActiveTimers(userId)).map((entry) => ({
    entryId: entry.id,
    status: entry.status,
    duration: entry.duration ?? 0,
    crmProjectId: entry.crmProjectId,
    taskId: entry.taskId ?? null,
    lastActivityAt: entry.lastActivityAt ?? null,
    projectName: entry.projectName,
    taskName: entry.taskName,
    startTime: new Date(entry.startTime).toISOString(),
  }));
}

// ─── Route registration ───

export const AGENT_PASSWORD_AUTH_RETIRED =
  "This sign-in path has moved to pairing. Pair a Device from a signed-in DocuFlow web session.";

export function registerAgentRoutes(app: Express): void {

  /**
   * Ping endpoint — confirms agent routes are loaded and pairing is the enrollment path.
   * Desktop app calls this before pairing to distinguish "server down" from "wrong server version".
   * No auth required.
   */
  app.get("/api/agent/ping", (_req, res) => {
    res.json({ ok: true, server: "DocuFlow", agentAuth: "pairing-v1" });
  });

  // ═══════════════════════════════════════
  // PAIRING
  // ═══════════════════════════════════════

  /** Web: mint a pairing code from a Clerk-mapped session (#158). */
  app.post("/api/agent/pairing/start", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const code = generatePairingCode();
      const expiresAt = new Date(Date.now() + PAIRING_CODE_TTL_MS);

      // A new code replaces the person's unused ones (F114): every code left
      // valid is one more to guess. Expired rather than marked used, so `usedAt`
      // still means a Device enrolled with it.
      await storage.retireUnusedPairingCodes(userId);
      await storage.createAgentPairingCode({ userId, code, expiresAt });

      logInfo("agent.pairing.start", { userId });
      res.json({ pairingCode: code, expiresAt: expiresAt.toISOString() });
    } catch (error) {
      logError("agent.pairing.start.failed", error);
      res.status(500).json({ message: "Failed to generate pairing code" });
    }
  });

  /** Agent: consume a pairing code and enroll a Device. */
  app.post("/api/agent/pairing/complete", async (req, res) => {
    try {
      const body = pairingCompleteSchema.parse(req.body);

      const pairingRecord = await storage.getAgentPairingCode(body.pairingCode);
      if (!pairingRecord) {
        return res.status(400).json({ message: "Invalid pairing code" });
      }
      if (pairingRecord.usedAt) {
        return res.status(400).json({ message: "Pairing code already used" });
      }
      if (new Date() > new Date(pairingRecord.expiresAt)) {
        return res.status(400).json({ message: "Pairing code expired" });
      }

      const user = await storage.getUser(pairingRecord.userId);
      if (!user) {
        return res.status(400).json({ message: "Invalid pairing code" });
      }

      const claimed = await runWithWorkspaceContext({ workspaceId: pairingRecord.workspaceId }, () =>
        storage.markPairingCodeUsed(pairingRecord.id)
      );
      if (!claimed) {
        return res.status(400).json({ message: "Pairing code already used" });
      }

      const { device, deviceToken, accessToken, expiresAt } = await enrollDeviceForUser(
        pairingRecord.userId,
        body.deviceMeta
      );

      const now = new Date();
      logInfo("agent.pairing.complete", { deviceId: device.id, userId: pairingRecord.userId });
      res.json({
        deviceId: device.id,
        deviceToken,
        accessToken,
        expiresAt: expiresAt.toISOString(),
        user: {
          id: user.id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
        },
        ...agentProtocolHandshake(now),
      });
    } catch (error) {
      if (error instanceof ArchivedMembershipError || error instanceof NoActiveMembershipError) {
        return res.status(401).json({ message: "Unauthorized" });
      }
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Invalid request", errors: error.errors });
      }
      logError("agent.pairing.complete.failed", error);
      res.status(500).json({ message: "Failed to complete pairing" });
    }
  });

  // ═══════════════════════════════════════
  // AUTH
  // ═══════════════════════════════════════

  /**
   * Retired (#159). Pairing is the only enrollment path. Answered before the
   * body is read so a leftover agent cannot tell a known address from an
   * unknown one, and nothing posted can mint a Device.
   */
  app.post("/api/agent/auth/login", (_req, res) => {
    res.status(410).json({ message: AGENT_PASSWORD_AUTH_RETIRED });
  });

  /** Agent: refresh access token using device token */
  app.post("/api/agent/auth/refresh", async (req, res) => {
    try {
      const body = refreshSchema.parse(req.body);
      const tokenHash = hashToken(body.deviceToken);

      const device = await storage.getDeviceByTokenHash(body.deviceId, tokenHash);
      if (!device) {
        return res.status(401).json({ message: "Invalid device credentials" });
      }
      if (device.revokedAt) {
        return res.status(401).json({ code: "device_revoked", message: "Device has been revoked" });
      }

      // Update lastSeenAt
      await storage.updateDeviceLastSeen(device.id);

      const { accessToken, expiresAt } = issueAccessToken(device.id, device.userId);

      logInfo("agent.auth.refresh", { deviceId: device.id });
      res.json({ accessToken, expiresAt: expiresAt.toISOString() });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Invalid request", errors: error.errors });
      }
      logError("agent.auth.refresh.failed", error);
      res.status(500).json({ message: "Failed to refresh token" });
    }
  });

  /** Web: revoke a device */
  app.post("/api/agent/device/revoke", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const body = revokeSchema.parse(req.body);

      const device = await storage.getDevice(body.deviceId);
      if (!device || device.userId !== userId) {
        return res.status(404).json({ message: "Device not found" });
      }

      await storage.revokeDevice(body.deviceId);

      logInfo("agent.device.revoke", { deviceId: body.deviceId, userId });
      res.json({ ok: true });
    } catch (error) {
      logError("agent.device.revoke.failed", error);
      res.status(500).json({ message: "Failed to revoke device" });
    }
  });

  /** Web: revoke all tokens for a logical machine (identified by name+os) */
  app.post("/api/agent/devices/revoke-machine", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const { name, os } = req.body;
      if (!name || typeof name !== "string") {
        return res.status(400).json({ message: "name is required" });
      }
      await storage.revokeDevicesByMachine(userId, name, os ?? null);
      // The machine's name is whatever its owner called it, so it stays out of
      // the record (#26, ADR-0016); the user and the platform are what identify
      // which device lost its tokens.
      logInfo("agent.device.revoke-machine", { userId, os });
      res.json({ ok: true });
    } catch (error) {
      logError("agent.device.revoke-machine.failed", error);
      res.status(500).json({ message: "Failed to revoke machine devices" });
    }
  });

  /** Web: list user's devices */
  app.get("/api/agent/devices", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req)!;
      const devicesList = await storage.getUserDevices(userId);
      // Only what the screen shows: the row also holds `deviceTokenHash` (F113).
      res.json({
        data: devicesList.map(({ id, name, os, clientVersion, lastSeenAt, revokedAt }) => ({
          id,
          name,
          os,
          clientVersion,
          lastSeenAt,
          revokedAt,
        })),
      });
    } catch (error) {
      logError("agent.devices.list.failed", error);
      res.status(500).json({ message: "Failed to list devices" });
    }
  });

  // ═══════════════════════════════════════
  // INGESTION
  // ═══════════════════════════════════════

  /** Agent: heartbeat */
  app.post("/api/agent/heartbeat", isAgentAuthenticated as any, async (req: AgentAuthRequest, res) => {
    try {
      const body = heartbeatSchema.parse(req.body);

      // Check device revocation before doing anything else.
      // isAgentAuthenticated only verifies JWT signature + expiry — it does NOT hit the DB.
      // A valid JWT can survive up to 1h after an admin revokes the device.
      // Returning 403 here makes the desktop detect revocation within one heartbeat cycle (≤30s)
      // instead of waiting for JWT expiry. ApiClient handles 403 → onRevoke() → clearSession.
      const device = await storage.getDevice(body.deviceId);
      if (!device || device.revokedAt) {
        return res.status(403).json({ code: "device_revoked", message: "Device has been revoked" });
      }

      // Update device lastSeenAt
      await storage.updateDeviceLastSeen(body.deviceId);
      await storage.recordDeviceAgent(body.deviceId, {
        clientVersion: body.clientVersion,
        protocolVersion: declaredAgentProtocolVersion(req),
      });

      // If there's an active time entry, accumulate duration + update lastActivityAt.
      // This is critical: without accumulating duration here, the web UI resets the
      // elapsed counter to near-0 on every heartbeat (because it computes
      // duration + (now - lastActivityAt) and lastActivityAt just jumped forward).
      // Every Timer the Device runs beats at once (ADR-0031).
      const beating = new Set([...(body.timeEntryIds ?? []), ...(body.timeEntryId ? [body.timeEntryId] : [])]);
      for (const timeEntryId of Array.from(beating)) {
        const hbEntry = await storage.getTimeEntry(timeEntryId);
        if (hbEntry && hbEntry.status === "running" && hbEntry.lastActivityAt) {
          const now = new Date(body.timestamp);
          const elapsed = Math.floor(
            (now.getTime() - new Date(hbEntry.lastActivityAt).getTime()) / 1000
          );
          await storage.updateTimeEntry(timeEntryId, {
            lastActivityAt: now,
            duration: (hbEntry.duration || 0) + Math.max(0, elapsed),
          });
        }
        // Non-running entries (paused/stopped): do NOT update lastActivityAt.
        // Updating it would corrupt the elapsed calculation at resume time.
      }

      // Get server-authoritative timer state for desktop resync (enriched with names
      // so the desktop can hydrate project/task display without a separate request).
      // `timerSync` is the latest Timer, for agents before v2; `timers` is every one.
      const timers = await syncedTimers(req.agentUserId!);
      const timerSync = timers[0] ?? null;

      // The Tracking Policy for the running Project, narrowed by the Plan. The
      // low-activity threshold is how the gallery reads captures, not a capture
      // rule, so the Device does not receive it (#341). Neither is how long
      // the server keeps images (#68).
      const { lowActivityThresholdPercent: _readByGallery, retentionMonths: _keptByServer, ...screenshotPolicy } =
        await deliveredTrackingPolicy(timerSync ? timerSync.crmProjectId : null);

      logInfo("agent.heartbeat", {
        deviceId: body.deviceId,
        timeEntryId: body.timeEntryId ?? null,
        clientType: body.clientType,
        clientVersion: body.clientVersion,
        timerSyncStatus: timerSync?.status ?? "none",
      });

      const now = new Date();
      res.json({
        ok: true,
        serverTime: now.toISOString(),
        timerSync,
        timers,
        screenshotPolicy,
        ...agentProtocolHandshake(now),
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Invalid request", errors: error.errors });
      }
      logError("agent.heartbeat.failed", error);
      res.status(500).json({ message: "Failed to process heartbeat" });
    }
  });

  /** Agent: batch events (idempotent) */
  app.post("/api/agent/events/batch", isAgentAuthenticated as any, async (req: AgentAuthRequest, res) => {
    try {
      const body = eventsBatchSchema.parse(req.body);

      // Idempotency check
      const isDuplicate = await storage.isAgentBatchProcessed(body.batchId);
      if (isDuplicate) {
        return res.json({ ok: true, accepted: 0, duplicate: true });
      }

      // Get active time entry for this user (best-effort association)
      const activeEntry = await storage.getActiveTimeEntry(req.agentUserId!);
      const timeEntryId = activeEntry?.id ?? null;

      // Store events. Attribution Jobs enqueue when a real handler exists.
      await ingestActivityEvents({
        jobs: createActivityJobsPort(),
        batchId: body.batchId,
        deviceId: body.deviceId,
        events: body.events.map((event) => ({
          deviceId: body.deviceId,
          userId: req.agentUserId!,
          timeEntryId,
          batchId: body.batchId,
          eventType: event.type,
          timestamp: new Date(event.timestamp),
          data: event.data,
        })),
      });

      // Update device lastSeenAt
      await storage.updateDeviceLastSeen(body.deviceId);

      logInfo("agent.events.batch", {
        deviceId: body.deviceId,
        batchId: body.batchId,
        eventCount: body.events.length,
        clientType: body.clientType,
      });

      res.json({ ok: true, accepted: body.events.length });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Invalid request", errors: error.errors });
      }
      logError("agent.events.batch.failed", error);
      res.status(500).json({ message: "Failed to process events batch" });
    }
  });

  /** Agent: presign screenshot upload URL */
  app.post("/api/agent/screenshots/presign", isAgentAuthenticated as any, async (req: AgentAuthRequest, res) => {
    try {
      const body = presignSchema.parse(req.body);

      // Fetch time entry to get crmProjectId
      const timeEntry = await storage.getTimeEntry(body.timeEntryId);
      if (!timeEntry) {
        return res.status(404).json({ message: "Time entry not found" });
      }

      // Ownership: a device only opens slots against its own Member's entries.
      if (timeEntry.userId !== req.agentUserId) {
        logInfo("agent.screenshots.presign.rejected", {
          reason: "not_owner",
          timeEntryId: body.timeEntryId,
          deviceId: body.deviceId,
        });
        return res.status(404).json({ message: "Time entry not found" });
      }

      // #426: a capture is judged by when it was taken, so captures queued
      // offline survive a stop or pause.
      const commands = await loadCaptureCommands(timeEntry.id, timeEntry.userId);
      const capturedAt = new Date(body.capturedAt);
      const now = new Date();
      const refusal = captureRefusal(timeEntry, commands, capturedAt, now);
      if (refusal) {
        logInfo("agent.screenshots.presign.rejected", {
          reason: refusal,
          entryStatus: timeEntry.status,
          timeEntryId: body.timeEntryId,
          capturedAt: body.capturedAt,
          deviceId: body.deviceId,
        });
        return res.status(409).json({
          message:
            refusal === CAPTURED_IN_FUTURE
              ? "Screenshot rejected: taken in the future"
              : "Screenshot rejected: taken while its time entry was not running",
          entryStatus: timeEntry.status,
          reason: refusal,
        });
      }

      if (timeEntry.status === "running" && capturedAt.getTime() > now.getTime() + CAPTURE_CLOCK_SKEW_MS) {
        // Device times are flagged, not rejected (ADR-0009).
        logInfo("agent.screenshots.presign.future_accepted", {
          timeEntryId: body.timeEntryId,
          capturedAt: body.capturedAt,
          aheadMs: capturedAt.getTime() - now.getTime(),
        });
      }

      // Guard: verify the requesting device is not revoked
      const presignDevice = await storage.getDevice(req.agentDeviceId!);
      if (!presignDevice || presignDevice.revokedAt) {
        return res.status(403).json({ code: "device_revoked", message: "Device has been revoked" });
      }

      try {
        await assertScreenshotProject(timeEntry.crmProjectId);
      } catch (error) {
        if (error instanceof PlanFeatureNotIncludedError) return res.status(403).json(error.body());
        throw error;
      }
      const activity = await featureIncluded("activityCapture");

      // Create a screenshot record with pending status
      const screenshot = await ingestActivityScreenshot({
        jobs: createActivityJobsPort(),
        screenshot: {
          timeEntryId: body.timeEntryId,
          userId: req.agentUserId!,
          crmProjectId: timeEntry.crmProjectId,
          storageKey: `pending-${Date.now()}`, // Replaced on upload
          capturedAt: new Date(body.capturedAt),
          keyboardActivityPercent: activity ? body.keyboardActivityPercent ?? null : null,
          mouseActivityPercent: activity ? body.mouseActivityPercent ?? null : null,
          keyboardCount: activity ? body.keyboardCount ?? null : null,
          mouseCount: activity ? body.mouseCount ?? null : null,
        },
      });

      if (timeEntry.status !== "running") {
        logInfo("agent.screenshots.presign.late_accepted", {
          timeEntryId: body.timeEntryId,
          entryStatus: timeEntry.status,
          capturedAt: body.capturedAt,
        });
      }

      // Upload URL points to our server endpoint (server-side relay to GCS)
      const uploadURL = `/api/agent/screenshots/upload/${screenshot.id}`;

      logInfo("agent.screenshots.presign", {
        screenshotId: screenshot.id,
        timeEntryId: body.timeEntryId,
        deviceId: body.deviceId,
        clientType: body.clientType,
      });

      res.json({
        screenshotId: screenshot.id,
        uploadURL,
        expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Invalid request", errors: error.errors });
      }
      logError("agent.screenshots.presign.failed", error);
      res.status(500).json({ message: "Failed to presign screenshot" });
    }
  });

  /** Agent: upload screenshot binary (server-side relay to GCS) */
  app.put(
    "/api/agent/screenshots/upload/:id",
    isAgentAuthenticated as any,
    express.raw({ type: ["image/png", "image/jpeg", "application/octet-stream"], limit: "6mb" }),
    async (req: AgentAuthRequest, res) => {
      try {
        const { id } = req.params;
        const MAX_SIZE = 5 * 1024 * 1024; // 5 MB

        // Validate Content-Type
        const contentType = req.headers["content-type"] || "";
        if (
          !contentType.startsWith("image/png") &&
          !contentType.startsWith("image/jpeg") &&
          !contentType.startsWith("application/octet-stream")
        ) {
          return res.status(415).json({ message: "Content-Type must be image/png or image/jpeg" });
        }

        const rawBuffer: Buffer = req.body;
        if (!rawBuffer || rawBuffer.length === 0) {
          return res.status(400).json({ message: "Empty body" });
        }
        if (rawBuffer.length > MAX_SIZE) {
          return res.status(413).json({ message: `Screenshot exceeds 5 MB limit (${(rawBuffer.length / 1024 / 1024).toFixed(1)} MB)` });
        }

        // The bytes decide the format: PNG (89 50 4E 47) or JPEG (FF D8 FF)
        const format = detectCaptureFormat(rawBuffer);
        if (!format) {
          return res.status(415).json({ message: "Not a valid PNG or JPEG file" });
        }

        // Verify screenshot record exists and belongs to this user
        const screenshot = await storage.getTimeEntryScreenshotById(id);
        if (!screenshot) {
          return res.status(404).json({ message: "Screenshot record not found" });
        }
        if (screenshot.userId !== req.agentUserId) {
          return res.status(403).json({ message: "Forbidden" });
        }
        // The image was stored once and has since left storage (#68). A retry
        // must not bring it back: answered as done, and nothing is written.
        if (screenshot.imagePurgedAt !== null) {
          logInfo("agent.screenshots.upload.image_no_longer_kept", { screenshotId: id });
          return res.json({ ok: true });
        }

        // Compress: resize to max 1920px wide + WebP 75% (falls back to the raw bytes if sharp unavailable)
        let imageBuffer: Buffer;
        let imageExt: string;
        let imageMime: string;

        const sharpLib = await loadSharp();
        if (sharpLib) {
          imageBuffer = await sharpLib(rawBuffer)
            .resize({ width: 1920, withoutEnlargement: true })
            .webp({ quality: 75 })
            .toBuffer();
          imageExt = "webp";
          imageMime = "image/webp";
          logInfo("agent.screenshots.compress", {
            screenshotId: id,
            originalBytes: rawBuffer.length,
            compressedBytes: imageBuffer.length,
            ratio: `${Math.round((1 - imageBuffer.length / rawBuffer.length) * 100)}%`,
          });
        } else {
          imageBuffer = rawBuffer;
          ({ ext: imageExt, mime: imageMime } = RAW_CAPTURE_STORAGE[format]);
          logInfo("agent.screenshots.compress.skipped", { screenshotId: id, reason: "sharp unavailable" });
        }

        // The bytes are already here — the agent sent them and this process
        // compressed them — so they go straight to storage. This used to mint a
        // signed URL and PUT to it, which was a network round trip out and back
        // for an object already in memory, and which no provider without signing
        // can do at all.
        const privateDir = config.objectStorage.privateDir;
        const objectSubPath = workspaceScreenshotKey(screenshot.workspaceId, id, imageExt);
        const ref = parseObjectPath(`${privateDir}/${objectSubPath}`);

        await storagePort.writeBytes(ref, imageBuffer, { contentType: imageMime });

        // DB storageKey uses /objects/ prefix so getObjectEntityFile() can resolve it
        const storageKey = `/objects/${objectSubPath}`;
        const contentHash = createHash("sha256").update(rawBuffer).digest("hex");
        // From the bytes the agent sent (PNG or JPEG), not the WebP: what the Member saw. Never fails the upload.
        const perceptualHash = await differenceHash(sharpLib, rawBuffer);
        await commitActivityScreenshot({
          jobs: createActivityJobsPort(),
          id,
          storageKey,
          contentHash,
          perceptualHash,
        });

        logInfo("agent.screenshots.upload", {
          screenshotId: id,
          sizeBytes: imageBuffer.length,
          userId: req.agentUserId,
        });

        res.json({ ok: true });
      } catch (error: any) {
        logError("agent.screenshots.upload.failed", error);
        res.status(500).json({ message: `Upload failed: ${error.message}` });
      }
    }
  );

  /** Agent: confirm screenshot upload complete */
  app.post("/api/agent/screenshots/confirm", isAgentAuthenticated as any, async (req: AgentAuthRequest, res) => {
    try {
      const body = confirmSchema.parse(req.body);

      // Verify the screenshot was actually uploaded (storageKey no longer starts with "pending-")
      const screenshot = await storage.getTimeEntryScreenshotById(body.screenshotId);
      if (!screenshot) {
        return res.status(404).json({ message: "Screenshot not found" });
      }
      if (screenshot.storageKey.startsWith("pending-")) {
        return res.status(409).json({ message: "Screenshot upload not yet received" });
      }

      logInfo("agent.screenshots.confirm", {
        screenshotId: body.screenshotId,
        deviceId: body.deviceId,
        userId: req.agentUserId,
      });

      res.json({ ok: true });
    } catch (error) {
      logError("agent.screenshots.confirm.failed", error);
      res.status(500).json({ message: "Failed to confirm screenshot" });
    }
  });

  // ═══════════════════════════════════════
  // TIMER CONTROL (Agent-authenticated)
  // ═══════════════════════════════════════

  /** Helper: check device is valid and not revoked.
   *  Always uses the device ID from the verified JWT (req.agentDeviceId) —
   *  the body's deviceId is intentionally ignored to prevent a caller from
   *  passing a different device ID to bypass revocation of their own device.
   */
  async function requireActiveDevice(req: AgentAuthRequest, res: Response): Promise<boolean> {
    const deviceId = req.agentDeviceId;
    if (!deviceId) {
      res.status(401).json({ message: "Device identity missing from token" });
      return false;
    }
    const device = await storage.getDevice(deviceId);
    if (!device) {
      res.status(404).json({ message: "Device not found" });
      return false;
    }
    if (device.revokedAt) {
      res.status(403).json({ code: "device_revoked", message: "Device has been revoked" });
      return false;
    }
    return true;
  }

  function agentTimerOrigin(req: AgentAuthRequest): string {
    return `desktop:${req.agentDeviceId ?? req.agentUserId}`;
  }

  /** Agent: get active time entry (enriched with project and task names) */
  app.get("/api/agent/timer/active", isAgentAuthenticated as any, async (req: AgentAuthRequest, res) => {
    try {
      const userId = req.agentUserId!;
      const entry = await storage.getActiveTimeEntry(userId);
      if (!entry) return res.json(null);

      let projectName: string | null = null;
      let taskName: string | null = null;
      try {
        const crmProject = await storage.getCrmProject(entry.crmProjectId);
        projectName = (crmProject as any)?.project?.name ?? null;
      } catch { /* non-fatal */ }
      if (entry.taskId) {
        try {
          const task = await storage.getTask(entry.taskId);
          taskName = task?.name ?? null;
        } catch { /* non-fatal */ }
      }

      res.json({ ...entry, projectName, taskName });
    } catch (error) {
      logError("agent.timer.active.failed", error);
      res.status(500).json({ message: "Failed to fetch active entry" });
    }
  });

  /** Agent: every active Timer of the User, newest first (ADR-0031). */
  app.get("/api/agent/timers", isAgentAuthenticated as any, async (req: AgentAuthRequest, res) => {
    try {
      res.json({ data: await syncedTimers(req.agentUserId!) });
    } catch (error) {
      logError("agent.timers.failed", error);
      res.status(500).json({ message: "Failed to fetch Timers" });
    }
  });

  /** Agent: total seconds worked today (stopped entries only — client adds live elapsed for running entry).
   *  `includeActive=1` (agent v2): the running Timers too, Worked Time counted once (ADR-0031),
   *  with `simultaneous` beside it; the client then adds its live seconds once, however many run.
   *  Client passes ?start=ISO&end=ISO using local midnight so the window matches the user's clock. */
  app.get("/api/agent/worked-today", isAgentAuthenticated as any, async (req: AgentAuthRequest, res) => {
    try {
      const userId = req.agentUserId!;
      // Prefer client-supplied local-day window; fall back to server UTC day
      const startDate = req.query.start ? new Date(req.query.start as string) : (() => { const d = new Date(); d.setHours(0,0,0,0); return d; })();
      const endDate   = req.query.end   ? new Date(req.query.end   as string) : (() => { const d = new Date(); d.setHours(23,59,59,999); return d; })();
      const includeActive = req.query.includeActive === "1";
      const stats = await storage.getTimeStats({ userId, startDate, endDate, includeActive });
      // The answer agents before v2 read stays as it was; v2 asks for the running Timers and gets both counts.
      res.json(includeActive ? { total: stats.totalDuration, simultaneous: stats.simultaneousDuration } : { total: stats.totalDuration });
    } catch (error) {
      logError("agent.worked-today.failed", error);
      res.status(500).json({ message: "Failed to fetch worked today" });
    }
  });

  /** Agent: captures an admin deleted on the web, so the desktop can drop its local copies.
   *  `since` (ISO) defaults to 30 days ago and is clamped to 31 days. */
  app.get("/api/agent/screenshots/deleted", isAgentAuthenticated as any, async (req: AgentAuthRequest, res) => {
    try {
      const userId = req.agentUserId!;
      const DAY_MS = 24 * 60 * 60 * 1000;
      const now = Date.now();
      const parsed = typeof req.query.since === "string" ? new Date(req.query.since) : null;
      const requested = parsed && !Number.isNaN(parsed.getTime()) ? parsed.getTime() : now - 30 * DAY_MS;
      const since = new Date(Math.max(requested, now - 31 * DAY_MS));
      const rows = await storage.listDeletedScreenshotsForUser(userId, since);
      res.json({ data: rows.map((r) => ({ id: r.id, capturedAt: r.capturedAt.toISOString() })) });
    } catch (error) {
      logError("agent.screenshots.deleted.failed", error);
      res.status(500).json({ message: "Failed to list deleted screenshots" });
    }
  });

  /**
   * Agent: today's time breakdown grouped by (project, task).
   * Returns stopped-entry totals only; the client overlays the active entry's live elapsed.
   * Same day-window logic as /api/agent/worked-today (client-supplied local midnight).
   */
  app.get("/api/agent/today-breakdown", isAgentAuthenticated as any, async (req: AgentAuthRequest, res) => {
    try {
      const userId = req.agentUserId!;
      const startDate = req.query.start ? new Date(req.query.start as string) : (() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; })();
      const endDate   = req.query.end   ? new Date(req.query.end   as string) : (() => { const d = new Date(); d.setHours(23, 59, 59, 999); return d; })();

      const entries = await storage.getTimePortions({ userId, startDate, endDate });

      // Group by (crmProjectId, taskId)
      type Row = { projectName: string; taskId: string | null; taskName: string | null; stoppedSeconds: number };
      const map = new Map<string, Row>();
      for (const { crmProjectId, projectName, taskId, taskName, seconds } of entries) {
        const key = `${crmProjectId}::${taskId ?? ""}`;
        const existing = map.get(key) ?? { projectName, taskId, taskName, stoppedSeconds: 0 };
        existing.stoppedSeconds += seconds;
        map.set(key, existing);
      }

      res.json({ rows: Array.from(map.values()) });
    } catch (error) {
      logError("agent.today-breakdown.failed", error);
      res.status(500).json({ message: "Failed to fetch today breakdown" });
    }
  });

  /** Agent: list tasks for a CRM project (for timer start dropdown) */
  app.get("/api/agent/tasks", isAgentAuthenticated as any, async (req: AgentAuthRequest, res) => {
    try {
      const userId = req.agentUserId!;
      const { crmProjectId } = req.query as { crmProjectId?: string };
      if (!crmProjectId) return res.status(400).json({ message: "crmProjectId is required" });
      if (!(await canAccessCrmProject(userId, crmProjectId))) {
        return res.status(404).json({ message: "Project not found" });
      }
      const taskList = await storage.getTasks({ crmProjectId });
      const { startOfDay, endOfDay } = serverDayWindow(new Date());
      const taskIds = taskList.map((t) => t.id).filter(Boolean) as string[];
      const durations = await storage.getTasksDurationToday(userId, taskIds, startOfDay, endOfDay);
      // `crmProjectId` travels with the Task because the agent starts a timer
      // from a listed one and `POST /api/agent/timer/start` demands it. The
      // create response has always carried it; the list had not, so the v2
      // timer panel sent `undefined` for every Task it had not just created.
      res.json({
        data: taskList.map((t) => ({
          id: t.id,
          name: t.name,
          status: t.status,
          durationToday: durations[t.id] ?? 0,
          crmProjectId: t.crmProjectId,
        })),
      });
    } catch (error) {
      logError("agent.tasks.list.failed", error);
      res.status(500).json({ message: "Failed to list tasks" });
    }
  });

  /** Agent: create a task under a CRM project (mirrors web POST /api/tasks, Bearer auth). */
  app.post("/api/agent/tasks", isAgentAuthenticated as any, async (req: AgentAuthRequest, res) => {
    try {
      const userId = req.agentUserId!;
      const { crmProjectId, name, description } = req.body as {
        crmProjectId?: string;
        name?: string;
        description?: string;
      };
      if (!crmProjectId || !name?.trim()) {
        return res.status(400).json({ message: "crmProjectId and name are required" });
      }
      if (!(await canAccessCrmProject(userId, crmProjectId))) {
        return res.status(404).json({ message: "Project not found" });
      }
      const task = await storage.createTask({
        crmProjectId,
        name: name.trim(),
        description: description?.trim() || null,
        status: "open",
      });
      logInfo("agent.tasks.create", { taskId: task.id, crmProjectId, userId });
      res.status(201).json({ id: task.id, name: task.name, status: task.status, crmProjectId: task.crmProjectId });
    } catch (error: any) {
      logError("agent.tasks.create.failed", error);
      const detail = error?.message ?? "Unknown error";
      res.status(500).json({ message: `Failed to create task: ${detail}` });
    }
  });

  /** Agent: timer / task policy flags. */
  app.get("/api/agent/capabilities", isAgentAuthenticated as any, async (_req: AgentAuthRequest, res) => {
    res.json({ requiresTask: await featureIncluded("projectManagement") });
  });

  /** Agent: list the Projects a Timer may start on (for timer start dropdown): no open or lost sale (F71) */
  app.get("/api/agent/projects", isAgentAuthenticated as any, async (req: AgentAuthRequest, res) => {
    try {
      const userId = req.agentUserId!;
      const result = await storage.getCrmProjects(userId, { pageSize: 100, deliveryOnly: true, ...(await visibleProjectScope(userId)) });
      // Return simplified list for agent UI
      const projects = result.data.map((p: any) => ({
        id: p.id,
        name: p.project?.name || p.name || "Untitled",
        status: p.status,
      }));
      res.json({ data: projects });
    } catch (error) {
      logError("agent.projects.list.failed", error);
      res.status(500).json({ message: "Failed to list projects" });
    }
  });

  /** Agent: create a new CRM project */
  app.post("/api/agent/projects", isAgentAuthenticated as any, async (req: AgentAuthRequest, res) => {
    try {
      const userId = req.agentUserId!;
      const { name } = req.body;
      if (!name || typeof name !== "string" || !name.trim()) {
        return res.status(400).json({ message: "Project name is required" });
      }
      // Timers run on Projects only (F71), so this is never a sale. Creation keeps
      // its default Project type; the update makes it Internal and drops the
      // Opportunity creation made for the default type.
      const { crmProject: created } = await storage.createCrmProjectWithBase(
        { name: name.trim(), description: null, icon: null, ownerId: userId },
        { status: "won_in_progress" },
      );
      const crmProject = (await storage.updateCrmProject(created.id, { projectType: "internal" })) ?? created;
      res.status(201).json({
        id: crmProject.id,
        name: name.trim(),
        status: crmProject.status ?? "active",
      });
    } catch (error: any) {
      logError("agent.projects.create.failed", error);
      const detail = error?.message ?? "Unknown error";
      res.status(500).json({ message: `Failed to create project: ${detail}` });
    }
  });

  /** Agent: start timer */
  app.post("/api/agent/timer/start", isAgentAuthenticated as any, async (req: AgentAuthRequest, res) => {
    try {
      if (!(await requireActiveDevice(req, res))) return;

      const userId = req.agentUserId!;
      const { crmProjectId, description, deviceId, clientCommandId } = req.body;
      const taskId = req.body.taskId || null;
      const mode = readStartMode(req.body);

      if (!crmProjectId) {
        return res.status(400).json({ message: "crmProjectId is required" });
      }
      if (!mode) {
        return res.status(400).json({ message: "mode must be add or switch" });
      }

      if (!(await canAccessCrmProject(userId, crmProjectId))) {
        return res.status(404).json({ message: "Project not found" });
      }

      // Not refused on a sale, unlike the web (F71): a start made offline before
      // the rule must not lose its time.
      if (taskId || (await featureIncluded("projectManagement"))) {
        if (!taskId) {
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

      // Idempotency: if we've already processed this command, return the existing entry
      const origin = agentTimerOrigin(req);
      const sequence = nextTimerSequence(clientCommandId);
      if (clientCommandId) {
        const existing = await storage.getTimeEntryByClientCommandId(clientCommandId);
        if (existing) {
          logInfo("agent.timer.start.idempotent", { userId, clientCommandId, entryId: existing.id });
          return res.json({ ...existing, taskAccumulatedToday: 0 });
        }
      }

      const now = new Date();
      const result = await applyTimerCommand({
        userId,
        origin,
        sequence,
        kind: "start",
        claimedEffectiveAt: now,
        receivedAt: now,
        payload: {
          crmProjectId,
          taskId: taskId || null,
          description: description || null,
          clientCommandId: clientCommandId || undefined,
          ...startModePayload(mode),
        },
      });
      if (result.duplicate && result.timeEntry) {
        logInfo("agent.timer.start.idempotent", { userId, clientCommandId, entryId: result.timeEntry.id });
        return res.json({ ...result.timeEntry, taskAccumulatedToday: 0 });
      }
      const entry = result.timeEntry;
      if (!entry) {
        return res.status(500).json({ message: "Failed to start timer" });
      }

      logTimeEvent("start", entry.id, userId, { crmProjectId, taskId: taskId || null, deviceId, clientType: "desktop" });
      logInfo("agent.timer.start", { userId, deviceId, entryId: entry.id, crmProjectId });

      // Return accumulated duration for this task today so the client can resume display from the right offset
      let taskAccumulatedToday = 0;
      if (taskId) {
        const { startOfDay, endOfDay } = serverDayWindow(new Date());
        taskAccumulatedToday = await storage.getTaskDurationToday(userId, taskId, startOfDay, endOfDay);
      }
      res.json({ ...entry, taskAccumulatedToday });
    } catch (error) {
      if (sendStartRefusal(res, error)) return;
      logError("agent.timer.start.failed", error);
      res.status(500).json({ message: "Failed to start timer" });
    }
  });

  /** Agent: pause timer */
  app.post("/api/agent/timer/:id/pause", isAgentAuthenticated as any, async (req: AgentAuthRequest, res) => {
    try {
      if (!(await requireActiveDevice(req, res))) return;

      const userId = req.agentUserId!;
      const entry = await storage.getTimeEntry(req.params.id);

      if (!entry) return res.status(404).json({ message: "Time entry not found" });
      if (entry.userId !== userId) return res.status(403).json({ message: "Not authorized" });
      if (entry.status !== "running") return res.status(400).json({ message: "Entry is not running" });

      const now = new Date();
      const claim = agentClaim(req.body, now);
      if (!claim) return res.status(400).json({ message: "Invalid effectiveAt" });
      const result = await applyTimerCommand({
        userId,
        origin: agentTimerOrigin(req),
        sequence: nextTimerSequence(),
        kind: "pause",
        ...claim,
        receivedAt: now,
        payload: { timeEntryId: entry.id },
      });
      const updated = result.timeEntry;
      if (!updated) return res.status(500).json({ message: "Failed to pause timer" });

      logTimeEvent("pause", entry.id, userId);
      logInfo("agent.timer.pause", { userId, deviceId: req.agentDeviceId, entryId: entry.id });
      res.json(updated);
    } catch (error) {
      logError("agent.timer.pause.failed", error);
      res.status(500).json({ message: "Failed to pause timer" });
    }
  });

  /** Agent: resume timer */
  app.post("/api/agent/timer/:id/resume", isAgentAuthenticated as any, async (req: AgentAuthRequest, res) => {
    try {
      if (!(await requireActiveDevice(req, res))) return;

      const userId = req.agentUserId!;
      const entry = await storage.getTimeEntry(req.params.id);

      if (!entry) return res.status(404).json({ message: "Time entry not found" });
      if (entry.userId !== userId) return res.status(403).json({ message: "Not authorized" });
      if (entry.status !== "paused") return res.status(400).json({ message: "Entry is not paused" });

      const now = new Date();
      const result = await applyTimerCommand({
        userId,
        origin: agentTimerOrigin(req),
        sequence: nextTimerSequence(),
        kind: "resume",
        claimedEffectiveAt: now,
        receivedAt: now,
        payload: { timeEntryId: entry.id, discardIdleTime: true },
      });
      const updated = result.timeEntry;
      if (!updated) return res.status(500).json({ message: "Failed to resume timer" });

      logTimeEvent("resume", entry.id, userId);
      logInfo("agent.timer.resume", { userId, deviceId: req.agentDeviceId, entryId: entry.id });
      res.json(updated);
    } catch (error) {
      logError("agent.timer.resume.failed", error);
      res.status(500).json({ message: "Failed to resume timer" });
    }
  });

  /** Agent: stop timer */
  app.post("/api/agent/timer/:id/stop", isAgentAuthenticated as any, async (req: AgentAuthRequest, res) => {
    try {
      if (!(await requireActiveDevice(req, res))) return;

      const userId = req.agentUserId!;
      const entry = await storage.getTimeEntry(req.params.id);

      if (!entry) return res.status(404).json({ message: "Time entry not found" });
      if (entry.userId !== userId) return res.status(403).json({ message: "Not authorized" });
      if (entry.status === "stopped") return res.status(400).json({ message: ENTRY_ALREADY_STOPPED });

      const now = new Date();
      const claim = agentClaim(req.body, now);
      if (!claim) return res.status(400).json({ message: "Invalid effectiveAt" });
      const result = await applyTimerCommand({
        userId,
        origin: agentTimerOrigin(req),
        sequence: nextTimerSequence(),
        kind: "stop",
        ...claim,
        receivedAt: now,
        payload: { timeEntryId: entry.id },
      });
      const updated = result.timeEntry;
      if (!updated) return res.status(500).json({ message: "Failed to stop timer" });

      logTimeEvent("stop", entry.id, userId, { finalDuration: updated.duration });
      logInfo("agent.timer.stop", { userId, deviceId: req.agentDeviceId, entryId: entry.id, finalDuration: updated.duration });
      res.json(updated);
    } catch (error) {
      logError("agent.timer.stop.failed", error);
      res.status(500).json({ message: "Failed to stop timer" });
    }
  });
}
