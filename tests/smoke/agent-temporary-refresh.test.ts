import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as realSleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { userData } = vi.hoisted(() => ({ userData: { dir: "" } }));
// AgentStore imports `electron`: see agent-blocked-captures.test.ts.
vi.mock("electron", () => ({ app: { getPath: () => userData.dir } }));
vi.mock("../../desktop-agent/node_modules/electron/index.js", () => ({ app: { getPath: () => userData.dir } }));

import { ApiClient } from "../../desktop-agent/src/lib/ApiClient";
import { AgentStore } from "../../desktop-agent/src/lib/AgentStore";
import { SqliteQueue } from "../../desktop-agent/src/lib/SqliteQueue";
import { SyncWorker } from "../../desktop-agent/src/workers/SyncWorker";
import { timerCommandFailure } from "../../desktop-agent/src/lib/timerCommandFailure";

/**
 * #426 c): a Timer start whose token refresh meets a host that cannot answer
 * (asleep, deploying) stays queued. Failing it took every later command on its
 * placeholder down with it, and removed its captures.
 */

const CYCLE_MS = 30_000;
const REAL = "99999999-9999-4999-8999-999999999999";

let store: AgentStore;
let queue: SqliteQueue;
let queueDir: string;
let filesDir: string;
let worker: SyncWorker | null;
let logs: string[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 21, 10, 0, 0));
  userData.dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-refresh-"));
  queueDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-refresh-queue-"));
  filesDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-refresh-files-"));
  store = new AgentStore();
  store.setSession("device-1", "device-token", "Workstation", "member@example.com");
  queue = new SqliteQueue(queueDir);
  worker = null;
  logs = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args.join(" ")));
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  worker?.stop();
  queue.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of [userData.dir, queueDir, filesDir]) fs.rmSync(dir, { recursive: true, force: true });
});

/** A server whose token refresh answers from a sleeping host's page until `awake`. */
function stubServer() {
  const state = { awake: false, json500: false, startFails: false, starts: 0, stops: [] as string[], presigned: [] as string[] };
  const fetchMock = vi.fn(async (input: unknown) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname.endsWith("/api/agent/auth/refresh")) {
      if (state.json500) return Response.json({ message: "Internal error" }, { status: 500 });
      if (!state.awake) return new Response("<html>Not found</html>", { status: 404, headers: { "content-type": "text/html" } });
      return Response.json({ accessToken: "t", expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    }
    if (pathname.endsWith("/api/agent/timer/start")) {
      if (state.startFails) return Response.json({ message: "Internal error" }, { status: 500 });
      state.starts++;
      return Response.json({ id: REAL });
    }
    const stop = pathname.match(/\/api\/agent\/timer\/([^/]+)\/stop$/);
    if (stop) {
      state.stops.push(stop[1]);
      return Response.json({ id: stop[1], status: "stopped" });
    }
    if (pathname.endsWith("/screenshots/presign")) {
      state.presigned.push((JSON.parse(String((fetchMock.mock.calls.at(-1)![1] as RequestInit).body)) as { timeEntryId: string }).timeEntryId);
      return Response.json({ screenshotId: "slot-1", uploadURL: "/upload/1" });
    }
    if (pathname.startsWith("/upload/")) return new Response(null, { status: 200 });
    if (pathname.endsWith("/screenshots/confirm")) return Response.json({ ok: true });
    throw new Error(`unexpected ${pathname}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return state;
}

async function settle() {
  for (let i = 0; i < 6; i++) {
    await realSleep(2);
    await vi.advanceTimersByTimeAsync(0);
  }
}

async function cycles(count: number) {
  worker ??= new SyncWorker(new ApiClient(store), queue, store);
  for (let i = 0; i < count; i++) {
    worker.triggerSync();
    await vi.advanceTimersByTimeAsync(CYCLE_MS);
    await settle();
  }
}

describe("a Timer start whose token refresh fails for a while", () => {
  it("stays queued with the stop behind it, then both sync in order", async () => {
    const server = stubServer();
    queue.enqueueTimerCommand({ clientCommandId: "c1", type: "start", entryId: "local-a", crmProjectId: "project-a", taskId: null });
    queue.enqueueTimerCommand({ clientCommandId: "c2", type: "stop", entryId: "local-a" });

    await cycles(4);
    expect(server.starts).toBe(0);
    expect(queue.pendingTimerCommandCount()).toBe(2);
    expect(logs).toContain("[SyncWorker] timer.start not sent, kept for retry (2 queued): Token refresh failed");

    server.awake = true;
    await cycles(2);
    expect(server.starts).toBe(1);
    expect(server.stops).toEqual([REAL]);
    expect(queue.pendingTimerCommandCount()).toBe(0);
  });

  // The Timer still runs when the server is back: the server takes captures
  // from before its start then (a start takes effect at receipt). Once stopped,
  // it would refuse them; that loss #426 leaves open.
  it("keeps its captures, then sends them under the real id", async () => {
    const server = stubServer();
    queue.enqueueTimerCommand({ clientCommandId: "c1", type: "start", entryId: "local-a", crmProjectId: "project-a", taskId: null });
    const shot = path.join(filesDir, "shot.png");
    fs.writeFileSync(shot, "png");
    queue.enqueueScreenshot(shot, { timeEntryId: "local-a", capturedAt: new Date().toISOString() });

    await cycles(4);
    expect(queue.pendingScreenshotCount()).toBe(1);

    server.awake = true;
    await cycles(3);
    expect(server.presigned).toEqual([REAL]);
    expect(queue.pendingScreenshotCount()).toBe(0);
    expect(fs.existsSync(shot)).toBe(true);
  });
});

describe("a JSON 500 from the server (#426)", () => {
  it("keeps a start whose token refresh answers a JSON 500, and syncs it later", async () => {
    const server = stubServer();
    server.json500 = true;
    queue.enqueueTimerCommand({ clientCommandId: "c1", type: "start", entryId: "local-a", crmProjectId: "project-a", taskId: null });
    await cycles(3);
    expect(server.starts).toBe(0);
    expect(queue.pendingTimerCommandCount()).toBe(1);
    server.json500 = false;
    server.awake = true;
    await cycles(2);
    expect(server.starts).toBe(1);
    expect(queue.pendingTimerCommandCount()).toBe(0);
  });

  it("keeps a start the server answers with a JSON 500, and syncs it later", async () => {
    const server = stubServer();
    server.awake = true;
    server.startFails = true;
    queue.enqueueTimerCommand({ clientCommandId: "c1", type: "start", entryId: "local-a", crmProjectId: "project-a", taskId: null });
    await cycles(3);
    expect(queue.pendingTimerCommandCount()).toBe(1);
    server.startFails = false;
    await cycles(2);
    expect(server.starts).toBe(1);
    expect(queue.pendingTimerCommandCount()).toBe(0);
  });

  it("treats a capture whose token refresh answers a JSON 500 as a server error, not a failed attempt", async () => {
    const server = stubServer();
    server.json500 = true;
    const shot = path.join(filesDir, "shot.png");
    fs.writeFileSync(shot, "png");
    queue.enqueueScreenshot(shot, { timeEntryId: "11111111-1111-4111-8111-111111111111", capturedAt: new Date().toISOString() });
    await cycles(1);
    const [kept] = queue.getAllScreenshots();
    expect(kept.attemptCount).toBe(0);
    expect(kept.serverErrorCount).toBe(1);
  });
});

describe("timerCommandFailure", () => {
  it("keeps a command whose failure is tagged temporary, whatever its text says", () => {
    expect(timerCommandFailure(Object.assign(new Error("Token refresh failed"), { temporary: true }))).toBe("retry");
    // A host's page text means nothing: "not found" there is not the entry's conflict.
    expect(timerCommandFailure(Object.assign(new Error("Server error: not found"), { status: 404, temporary: true }))).toBe("retry");
  });

  it("keeps a command the server answered with a 5xx", () => {
    expect(timerCommandFailure(Object.assign(new Error("Internal error"), { status: 500 }))).toBe("retry");
  });

  it("still marks an app refusal as failed, and an app conflict as a conflict", () => {
    expect(timerCommandFailure(Object.assign(new Error("Invalid task for this project"), { status: 400 }))).toBe("fail");
    expect(timerCommandFailure(Object.assign(new Error("Timer is not running"), { status: 409 }))).toBe("conflict");
  });
});
