import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as realSleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { userData } = vi.hoisted(() => ({ userData: { dir: "" } }));
// AgentStore imports `electron`: it resolves to desktop-agent's own package when
// installed (local), and stays a bare, unresolved id when not (CI installs the root only).
vi.mock("electron", () => ({ app: { getPath: () => userData.dir } }));
vi.mock("../../desktop-agent/node_modules/electron/index.js", () => ({ app: { getPath: () => userData.dir } }));

import { ApiClient, PLAN_UPGRADE_REQUIRED } from "../../desktop-agent/src/lib/ApiClient";
import { AgentStore } from "../../desktop-agent/src/lib/AgentStore";
import { SqliteQueue } from "../../desktop-agent/src/lib/SqliteQueue";
import { SyncWorker } from "../../desktop-agent/src/workers/SyncWorker";
import { NETWORK_UNAVAILABLE } from "../../desktop-agent/src/lib/timerCommandFailure";

/**
 * #421: a capture holding a Timer's local placeholder id must not block the
 * captures behind it, whatever became of that Timer.
 */

const CYCLE_MS = 30_000;
const E1 = "11111111-1111-4111-8111-111111111111";
const REAL = "99999999-9999-4999-8999-999999999999";

let store: AgentStore;
let queue: SqliteQueue;
let queueDir: string;
let filesDir: string;
let workers: SyncWorker[];
let logs: string[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 27, 10, 0, 0));
  userData.dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-blocked-"));
  queueDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-blocked-queue-"));
  filesDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-blocked-files-"));
  store = new AgentStore();
  store.setSession("device-1", "device-token", "Workstation", "member@example.com");
  queue = new SqliteQueue(queueDir);
  workers = [];
  logs = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args.join(" ")));
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const w of workers) w.stop();
  queue.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of [userData.dir, queueDir, filesDir]) fs.rmSync(dir, { recursive: true, force: true });
});

let fileCount = 0;
/** Queue a capture whose PNG exists on disk. Each one is a millisecond newer than the last. */
function capture(timeEntryId: string, opts: { file?: boolean } = {}): string {
  vi.advanceTimersByTime(1);
  const filePath = path.join(filesDir, `shot-${fileCount++}.png`);
  if (opts.file !== false) fs.writeFileSync(filePath, "png");
  return queue.enqueueScreenshot(filePath, { timeEntryId, capturedAt: new Date().toISOString() });
}

function startCommand(clientCommandId: string, entryId: string): void {
  queue.enqueueTimerCommand({ clientCommandId, type: "start", entryId, crmProjectId: "project-a", taskId: null });
}

function makeApi(overrides: Record<string, unknown> = {}) {
  let slot = 0;
  return {
    startTimer: vi.fn(async () => ({ id: REAL })),
    presignScreenshot: vi.fn(async () => ({ screenshotId: `slot-${++slot}`, uploadURL: `/upload/${slot}`, expiresAt: "" })),
    uploadScreenshot: vi.fn(async () => undefined),
    confirmScreenshot: vi.fn(async () => ({ ok: true })),
    ...overrides,
  };
}

/** The worker's file reads run on real I/O, which fake timers do not advance: wait until nothing moves. */
async function settle(api: object) {
  const snapshot = () =>
    JSON.stringify([
      Object.values(api).map((f) => (f as { mock?: { calls: unknown[] } } | null)?.mock?.calls.length),
      (globalThis.fetch as unknown as { mock?: { calls: unknown[] } }).mock?.calls.length,
      queue.pendingScreenshotCount(),
    ]);
  let last = "";
  for (let stable = 0; stable < 4; ) {
    await realSleep(2);
    await vi.advanceTimersByTimeAsync(0);
    const now = snapshot();
    stable = now === last ? stable + 1 : 0;
    last = now;
  }
}

/** Run `count` sync cycles on one worker. */
async function cycles(api: object, count = 1, worker?: SyncWorker) {
  const sync = worker ?? new SyncWorker(api as never, queue, store);
  if (!worker) workers.push(sync);
  for (let i = 0; i < count; i++) {
    sync.triggerSync();
    await vi.advanceTimersByTimeAsync(CYCLE_MS);
    await settle(api);
  }
  return sync;
}

const presigned = (api: ReturnType<typeof makeApi>) =>
  api.presignScreenshot.mock.calls.map((c) => (c as unknown as [{ timeEntryId: string }])[0].timeEntryId);

const offline = () => Object.assign(new Error("fetch failed"), { code: NETWORK_UNAVAILABLE });

describe("a capture on a placeholder id", () => {
  it("is sent with the real id once its start reaches the server, and no longer blocks the later captures", async () => {
    startCommand("c1", "local-a");
    capture("local-a");
    capture(E1);
    capture(E1);

    const down = makeApi({ startTimer: vi.fn(async () => { throw offline(); }) });
    const first = await cycles(down, 2);
    expect(presigned(down)).toEqual([E1, E1]);
    expect(queue.pendingScreenshotCount()).toBe(1);
    first.stop();

    const up = makeApi();
    await cycles(up, 2);
    expect(presigned(up)).toEqual([REAL]);
    expect(queue.pendingScreenshotCount()).toBe(0);
  });

  it("is sent with the real id when it was queued after its start synced, also after a restart", async () => {
    startCommand("c1", "local-a");
    const api = makeApi();
    const first = await cycles(api);
    capture("local-a");

    first.stop();
    queue.close();
    queue = new SqliteQueue(queueDir);
    await cycles(api);
    expect(presigned(api)).toEqual([REAL]);
    expect(queue.pendingScreenshotCount()).toBe(0);
  });

  it("stays queued while its start is pending, and the captures on known Time Entries go out", async () => {
    startCommand("c1", "local-a");
    capture(E1);
    capture("local-a"); // the newest, so the pass meets it first
    const api = makeApi({ startTimer: vi.fn(async () => { throw offline(); }) });
    await cycles(api, 3);
    expect(presigned(api)).toEqual([E1]);
    expect(queue.pendingScreenshotCount()).toBe(1);
  });

  it("is removed when its start was refused, and the others go out", async () => {
    startCommand("c1", "local-a");
    capture("local-a");
    capture(E1);
    const api = makeApi({
      startTimer: vi.fn(async () => { throw Object.assign(new Error("You already run 3 Timers."), { status: 409 }); }),
    });
    await cycles(api, 2);
    expect(presigned(api)).toEqual([E1]);
    expect(queue.pendingScreenshotCount()).toBe(0);
  });

  it("is removed when no start in the queue stands behind it (queues from before the fix)", async () => {
    capture("local-orphan");
    capture(E1);
    const api = makeApi();
    await cycles(api, 2);
    expect(presigned(api)).toEqual([E1]);
    expect(queue.pendingScreenshotCount()).toBe(0);
  });
});

const E2 = "22222222-2222-4222-8222-222222222222";
const refusal = (status: number, message: string, entryStatus?: string, reason?: string) =>
  Object.assign(new Error(message), { status, ...(entryStatus ? { entryStatus } : {}), ...(reason ? { reason } : {}) });
const OUTSIDE = "captured_outside_running_time";
const HOUR_MS = 3_600_000;

describe("a capture the server can never take", () => {
  it.each([
    ["its Time Entry is stopped", { error: refusal(409, "Screenshot rejected: time entry is stopped, not running", "stopped") }],
    ["its Time Entry does not exist", { error: refusal(404, "Time entry not found") }],
    ["its local file is gone", { fileGone: true }],
  ] as const)("is removed on the first try when %s, and the next capture goes out", async (_why, how) => {
    capture(E2);
    capture(E1, { file: !("fileGone" in how) });
    const presignScreenshot = vi.fn(async (data: { timeEntryId: string }) => {
      if (data.timeEntryId === E1 && "error" in how) throw how.error;
      return { screenshotId: "slot", uploadURL: "/upload", expiresAt: "" };
    });
    const api = makeApi({ presignScreenshot });
    await cycles(api);
    expect(presigned(api)).toEqual("fileGone" in how ? [E2] : [E1, E2]);
    expect(queue.getAllScreenshots().map((c) => c.id)).toEqual([]);
  });

  it("takes the other captures of a stopped Time Entry with it on one presign, except one holding a slot", async () => {
    const slotted = capture(E1);
    queue.recordScreenshotSlot(slotted, "slot-kept", "/upload/kept");
    queue.failScreenshot(slotted, 1e9); // not due, so only the sibling sweep could touch it
    capture(E1);
    capture(E1);
    const presignScreenshot = vi.fn(async () => { throw refusal(409, "stopped", "stopped"); });
    const api = makeApi({ presignScreenshot });
    await cycles(api);
    expect(presignScreenshot).toHaveBeenCalledTimes(1);
    expect(queue.getAllScreenshots().map((c) => c.id)).toEqual([slotted]);
  });
});

describe("a capture the server may take later", () => {
  it("stays queued after a JSON 500, without counting it as a failed attempt (#426)", async () => {
    capture(E1);
    const api = makeApi({ presignScreenshot: vi.fn(async () => { throw refusal(500, "Internal error"); }) });
    await cycles(api);
    expect(api.presignScreenshot).toHaveBeenCalledTimes(1);
    const [kept] = queue.getAllScreenshots();
    expect(kept.attemptCount).toBe(0);
    expect(kept.serverErrorCount).toBe(1);
    expect(kept.firstServerErrorAt).toBeTypeOf("number");
  });

  it("stays queued when its local file cannot be read for now", async () => {
    capture(E1);
    vi.spyOn(fs.promises, "access").mockRejectedValue(Object.assign(new Error("EBUSY"), { code: "EBUSY" }));
    vi.spyOn(fs.promises, "readFile").mockRejectedValue(Object.assign(new Error("EBUSY"), { code: "EBUSY" }));
    const api = makeApi();
    await cycles(api);
    expect(api.uploadScreenshot).not.toHaveBeenCalled();
    expect(queue.pendingScreenshotCount()).toBe(1);
  });
});

describe("the Screenshots page", () => {
  it("keeps the local files of captures sent and removed", async () => {
    capture(E1);
    capture("local-orphan");
    await cycles(makeApi(), 2);
    expect(queue.pendingScreenshotCount()).toBe(0);
    expect(fs.readdirSync(filesDir)).toHaveLength(2);
  });
});

describe("a capture taken outside its Time Entry's running time (#426)", () => {
  const sibling = () => ({ screenshotId: "slot-sibling", uploadURL: "/upload/sibling", expiresAt: "" });

  it("removes only the refused capture of a stopped entry, and sends its sibling", async () => {
    const older = capture(E1);
    const refused = capture(E1);
    const presignScreenshot = vi.fn(async (d: { capturedAt: string }) => {
      if (d.capturedAt === refusedAt) throw refusal(409, "outside", "stopped", OUTSIDE);
      return sibling();
    });
    const refusedAt = JSON.parse(queue.getAllScreenshots().find((c) => c.id === refused)!.metaJson).capturedAt;
    const api = makeApi({ presignScreenshot });
    await cycles(api);
    expect(presignScreenshot).toHaveBeenCalledTimes(2);
    expect(api.uploadScreenshot).toHaveBeenCalledTimes(1);
    expect(queue.getAllScreenshots().map((c) => c.id)).not.toContain(refused);
    expect(queue.getAllScreenshots().map((c) => c.id)).not.toContain(older); // sent
    expect(queue.pendingScreenshotCount()).toBe(0);
    expect(logs).toContain("[SyncWorker] Captures removed from the queue: 1 (taken outside its Time Entry's running time)");
  });

  it("does the same through the real ApiClient, which forwards the reason", async () => {
    const older = capture(E1);
    capture(E1);
    let presigns = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname.endsWith("/auth/refresh")) {
        return Response.json({ accessToken: "t", expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
      }
      if (pathname.endsWith("/screenshots/presign")) {
        if (presigns++ === 0) return Response.json({ message: "outside", entryStatus: "stopped", reason: OUTSIDE }, { status: 409 });
        return Response.json({ screenshotId: "slot-1", uploadURL: "/upload/1" });
      }
      if (pathname.startsWith("/upload/")) return new Response(null, { status: 200 });
      return Response.json({ ok: true });
    }));
    await cycles(new ApiClient(store));
    expect(presigns).toBe(2);
    expect(queue.pendingScreenshotCount()).toBe(0);
    expect(queue.getAllScreenshots().map((c) => c.id)).not.toContain(older);
  });

  it("postpones only the refused capture of a paused entry, and still presigns its sibling in the same cycle", async () => {
    const older = capture(E1);
    const refused = capture(E1);
    const presignScreenshot = vi.fn()
      .mockRejectedValueOnce(refusal(409, "outside", "paused", OUTSIDE))
      .mockResolvedValue(sibling());
    const api = makeApi({ presignScreenshot });
    await cycles(api);
    expect(presignScreenshot).toHaveBeenCalledTimes(2);
    expect(queue.getAllScreenshots().map((c) => c.id)).toEqual([refused]);
    expect(queue.getAllScreenshots()[0].nextRetryAt).toBeGreaterThan(Date.now());
    expect(queue.getAllScreenshots().map((c) => c.id)).not.toContain(older);
  });

  it("removes only the refused capture of a running entry (taken during a pause), and sends its sibling", async () => {
    const older = capture(E1);
    const refused = capture(E1);
    const presignScreenshot = vi.fn()
      .mockRejectedValueOnce(refusal(409, "outside", "running", OUTSIDE))
      .mockResolvedValue(sibling());
    const api = makeApi({ presignScreenshot });
    await cycles(api);
    expect(presignScreenshot).toHaveBeenCalledTimes(2);
    expect(api.uploadScreenshot).toHaveBeenCalledTimes(1);
    expect(queue.pendingScreenshotCount()).toBe(0);
    expect(queue.getAllScreenshots().map((c) => c.id)).not.toContain(refused);
    expect(queue.getAllScreenshots().map((c) => c.id)).not.toContain(older);
  });

  it("keeps a capture dated in the future without counting it, sends its sibling, and sends it once accepted", async () => {
    const older = capture(E1);
    const early = capture(E1);
    let accept = false;
    const presignScreenshot = vi.fn(async (d: { capturedAt: string }) => {
      if (!accept && d.capturedAt === earlyAt) throw refusal(409, "future", "running", "captured_in_future");
      return sibling();
    });
    const earlyAt = JSON.parse(queue.getAllScreenshots().find((c) => c.id === early)!.metaJson).capturedAt;
    const api = makeApi({ presignScreenshot });
    const sync = await cycles(api);
    expect(presignScreenshot).toHaveBeenCalledTimes(2);
    expect(queue.getAllScreenshots().map((c) => c.id)).toEqual([early]);
    expect(queue.getAllScreenshots()[0].attemptCount).toBe(0);
    expect(queue.getAllScreenshots().map((c) => c.id)).not.toContain(older);
    accept = true;
    await cycles(api, 3, sync);
    expect(queue.pendingScreenshotCount()).toBe(0);
  });

  it("carries the reason of a future capture through the real ApiClient, which keeps the capture", async () => {
    capture(E1);
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      if (new URL(String(input)).pathname.endsWith("/auth/refresh")) {
        return Response.json({ accessToken: "t", expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
      }
      return Response.json({ message: "future", entryStatus: "stopped", reason: "captured_in_future" }, { status: 409 });
    }));
    await cycles(new ApiClient(store), 2);
    expect(queue.pendingScreenshotCount()).toBe(1);
    expect(queue.getAllScreenshots()[0].attemptCount).toBe(0);
  });

  it("keeps sweeping the siblings when an older server answers 409 stopped without a reason", async () => {
    capture(E1);
    capture(E1);
    capture(E1);
    const presignScreenshot = vi.fn(async () => { throw refusal(409, "stopped", "stopped"); });
    await cycles(makeApi({ presignScreenshot }));
    expect(presignScreenshot).toHaveBeenCalledTimes(1);
    expect(queue.pendingScreenshotCount()).toBe(0);
  });
});

describe("a capture the Plan leaves out", () => {
  it("is removed with its reason, and the next capture goes out", async () => {
    capture(E2);
    capture(E1);
    const presignScreenshot = vi.fn(async (data: { timeEntryId: string }) => {
      if (data.timeEntryId === E1) throw Object.assign(new Error("Upgrade to capture this Project"), { code: PLAN_UPGRADE_REQUIRED });
      return { screenshotId: "slot", uploadURL: "/upload", expiresAt: "" };
    });
    const api = makeApi({ presignScreenshot });
    await cycles(api);
    expect(presigned(api)).toEqual([E1, E2]);
    expect(queue.pendingScreenshotCount()).toBe(0);
    expect(logs).toContain("[SyncWorker] Captures removed from the queue: 1 (not in the Plan: Upgrade to capture this Project)");
  });
});

describe("through the real ApiClient", () => {
  function stubServer(presign: () => Response) {
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname.endsWith("/api/agent/auth/refresh")) {
        return Response.json({ accessToken: "t", expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
      }
      return presign();
    }));
  }

  it("carries the Time Entry status of a 409 to the worker, which removes the capture", async () => {
    capture(E1);
    stubServer(() => Response.json(
      { message: "Screenshot rejected: time entry is stopped, not running", entryStatus: "stopped" },
      { status: 409 },
    ));
    await cycles(new ApiClient(store));
    expect(queue.pendingScreenshotCount()).toBe(0);
  });

  it("keeps the capture when a sleeping host answers 404 with an HTML page", async () => {
    capture(E1);
    stubServer(() => new Response("<html>Not found</html>", { status: 404, headers: { "content-type": "text/html" } }));
    await cycles(new ApiClient(store));
    expect(queue.pendingScreenshotCount()).toBe(1);
  });
});

describe("a backlog", () => {
  it("never delays the live Timer, never asks for more than 2 slots a cycle, and empties", async () => {
    const shared = path.join(filesDir, "shared.png");
    fs.writeFileSync(shared, "png");
    const stopped = new Set<string>();
    for (let e = 0; e < 60; e++) {
      const entryId = `00000000-0000-4000-8000-${String(e).padStart(12, "0")}`;
      stopped.add(entryId);
      for (let i = 0; i < 100; i++) queue.enqueueScreenshot(shared, { timeEntryId: entryId, capturedAt: "2026-11-27T10:00:00Z" });
    }
    vi.advanceTimersByTime(1);
    capture(E1);
    expect(queue.pendingScreenshotCount()).toBe(6001);

    const presignScreenshot = vi.fn(async (data: { timeEntryId: string }) => {
      if (stopped.has(data.timeEntryId)) throw refusal(409, "stopped", "stopped");
      return { screenshotId: "slot", uploadURL: "/upload", expiresAt: "" };
    });
    const api = makeApi({ presignScreenshot });
    const sync = await cycles(api);
    expect(presigned(api)).toEqual([E1]);

    let most = 0;
    for (let i = 0; i < 40 && queue.pendingScreenshotCount() > 0; i++) {
      const before = presignScreenshot.mock.calls.length;
      await cycles(api, 1, sync);
      most = Math.max(most, presignScreenshot.mock.calls.length - before);
    }
    expect(most).toBe(2);
    expect(queue.pendingScreenshotCount()).toBe(0);
  });
});

describe("what the worker says", () => {
  it("names how many captures it removed and why", async () => {
    capture(E1, { file: false });
    capture(E1, { file: false });
    capture(E1, { file: false });
    await cycles(makeApi());
    expect(logs).toContain("[SyncWorker] Captures removed from the queue: 3 (local file gone)");
  });

  it("says once, not every cycle, that captures wait for their Timer", async () => {
    startCommand("c1", "local-a");
    capture("local-a");
    capture("local-a");
    const api = makeApi({ startTimer: vi.fn(async () => { throw offline(); }) });
    const sync = await cycles(api, 4);
    const waiting = () => logs.filter((l) => l.includes("waiting for their Timer"));
    expect(waiting()).toEqual(["[SyncWorker] 2 capture(s) waiting for their Timer to reach the server"]);
    capture("local-a");
    await cycles(api, 2, sync);
    expect(waiting()).toHaveLength(2);
    expect(waiting()[1]).toContain("3 capture(s)");
  });
});

describe("the queue while a send is awaited", () => {
  it("keeps a capture enqueued during the upload, and still removes the ones found unsendable", async () => {
    capture(E1);
    capture(E1, { file: false });
    let during = "";
    const api = makeApi({
      uploadScreenshot: vi.fn(async () => { during = capture(E2); }),
    });
    await cycles(api);
    expect(queue.getAllScreenshots().map((c) => c.id)).toEqual([during]);
  });
});

describe("an outage, a pause or an unavailable server", () => {
  it("keeps a capture through 30 minutes without network, and sends it when the network is back", async () => {
    capture(E1);
    let down = true;
    const api = makeApi({
      presignScreenshot: vi.fn(async () => {
        if (down) throw offline();
        return { screenshotId: "slot", uploadURL: "/upload", expiresAt: "" };
      }),
    });
    const sync = await cycles(api, 60);
    expect(queue.pendingScreenshotCount()).toBe(1);
    down = false;
    await cycles(api, 3, sync);
    expect(queue.pendingScreenshotCount()).toBe(0);
  });

  it("keeps a capture while its Timer is paused for an hour, sends it when resumed, and does not hold up another Timer's older capture", async () => {
    capture(E1);
    capture(E2); // the paused Timer's capture is the newest
    let paused = true;
    const presignScreenshot = vi.fn(async (data: { timeEntryId: string }) => {
      if (paused && data.timeEntryId === E2) throw refusal(409, "time entry is paused", "paused");
      return { screenshotId: `slot-${data.timeEntryId}`, uploadURL: "/upload", expiresAt: "" };
    });
    const api = makeApi({ presignScreenshot });
    const sync = await cycles(api);
    expect(presigned(api)).toEqual([E2, E1]); // the older one went out in the same cycle
    expect(queue.pendingScreenshotCount()).toBe(1);

    await cycles(api, 119, sync);
    expect(queue.pendingScreenshotCount()).toBe(1);
    paused = false;
    await cycles(api, 3, sync);
    expect(queue.pendingScreenshotCount()).toBe(0);
  });

  it("costs one presign a minute for a paused Timer with several captures", async () => {
    for (let i = 0; i < 4; i++) capture(E2);
    const at: number[] = [];
    const api = makeApi({
      presignScreenshot: vi.fn(async () => {
        at.push(Date.now());
        throw refusal(409, "time entry is paused", "paused");
      }),
    });
    await cycles(api, 10);
    expect(at.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1]).toBeGreaterThanOrEqual(60_000);
    expect(queue.pendingScreenshotCount()).toBe(4);
  });
});

describe("a host that cannot answer, through the real ApiClient", () => {
  const html = (status: number) => () =>
    new Response("<html>Starting up</html>", { status, headers: { "content-type": "text/html" } });
  const okSlot = () => Response.json({ screenshotId: "slot-1", uploadURL: "/upload/1" });

  function stubHost(over: { refresh?: () => Response; presign?: () => Response; upload?: () => Response; confirm?: () => Response }) {
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname.endsWith("/auth/refresh")) {
        return (over.refresh ?? (() => Response.json({ accessToken: "t", expiresAt: new Date(Date.now() + 3_600_000).toISOString() })))();
      }
      if (pathname.endsWith("/screenshots/presign")) return (over.presign ?? okSlot)();
      if (pathname.startsWith("/upload/")) return (over.upload ?? (() => new Response(null, { status: 200 })))();
      if (pathname.endsWith("/screenshots/confirm")) return (over.confirm ?? (() => Response.json({ ok: true })))();
      throw new Error(`unexpected ${pathname}`);
    }));
  }

  it.each([
    ["the server answers 429", { presign: () => Response.json({ message: "Too many requests" }, { status: 429 }) }],
    ["the server answers 502", { presign: () => Response.json({ message: "Bad gateway" }, { status: 502 }) }],
    ["the server answers 503", { presign: () => Response.json({ message: "Unavailable" }, { status: 503 }) }],
    ["a sleeping host answers 404 with a page", { presign: html(404) }],
    ["the upload cannot reach the server", { upload: () => { throw new TypeError("fetch failed"); } }],
    ["the upload answers 502", { upload: () => Response.json({ message: "Bad gateway" }, { status: 502 }) }],
    ["the presign answers 200 with a page", { presign: html(200) }],
    ["the confirm answers 200 with a page", { confirm: html(200) }],
    ["the token refresh answers 503 with a page", { refresh: html(503) }],
    ["the token refresh answers 200 with a page", { refresh: html(200) }],
  ])("keeps the capture through 14 cycles when %s", async (_why, over) => {
    capture(E1);
    stubHost(over);
    await cycles(new ApiClient(store), 14);
    expect(queue.pendingScreenshotCount()).toBe(1);
    expect(queue.getAllScreenshots()[0].attemptCount).toBe(0);
  });
});

/** A host through the real ApiClient: `broken` answers wrong until `fix()`. */
function makeHost(broken: { presign?: () => Response; upload?: () => Response; confirm?: () => Response }) {
  let fixed = false;
  const pick = <T,>(f: T | undefined, ok: T) => (fixed || !f ? ok : f);
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname.endsWith("/auth/refresh")) {
      return Response.json({ accessToken: "t", expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    }
    if (pathname.endsWith("/screenshots/presign")) return pick(broken.presign, () => Response.json({ screenshotId: "slot-1", uploadURL: "/upload/1" }))();
    if (pathname.startsWith("/upload/")) return pick(broken.upload, () => new Response(null, { status: 200 }))();
    if (pathname.endsWith("/screenshots/confirm")) return pick(broken.confirm, () => Response.json({ ok: true }))();
    throw new Error(`unexpected ${pathname}`);
  }));
  return { fix: () => { fixed = true; } };
}

describe("a capture that keeps failing", () => {
  it("is sent, not removed, when the server answers again after 73 hours of silence from the agent", async () => {
    capture(E1);
    let down = true;
    const api = makeApi({
      presignScreenshot: vi.fn(async () => {
        if (down) throw refusal(500, "Internal error");
        return { screenshotId: "slot", uploadURL: "/upload", expiresAt: "" };
      }),
    });
    const sync = await cycles(api);
    expect(queue.getAllScreenshots()[0].serverErrorCount).toBe(1);
    vi.advanceTimersByTime(73 * HOUR_MS); // the agent was off: no pass ran
    down = false;
    await cycles(api, 2, sync);
    expect(queue.pendingScreenshotCount()).toBe(0);
    expect(logs.some((l) => l.includes("failing with server errors"))).toBe(false);
  });

  it("is kept past 5 server errors, and removed on the 500 that crosses 72 hours, its file kept (#426)", async () => {
    capture(E1);
    const api = makeApi({ presignScreenshot: vi.fn(async () => { throw refusal(500, "Internal error"); }) });
    const sync = await cycles(api, 30);
    expect(api.presignScreenshot.mock.calls.length).toBeGreaterThan(5);
    expect(queue.pendingScreenshotCount()).toBe(1);

    vi.advanceTimersByTime(40 * HOUR_MS);
    await cycles(api, 1, sync);
    expect(queue.pendingScreenshotCount()).toBe(1);
    vi.advanceTimersByTime(40 * HOUR_MS);
    await cycles(api, 1, sync);
    expect(queue.pendingScreenshotCount()).toBe(0);
    expect(logs).toContain("[SyncWorker] Captures removed from the queue: 1 (failing with server errors for over 72 hours)");
    expect(fs.readdirSync(filesDir)).toHaveLength(1);
  });

  it("counts 500s interleaved with 502s and outages as one run: removed after 72 hours", async () => {
    capture(E1);
    const outcomes = ["500", "502", "500", "offline", "500"];
    const api = makeApi({
      presignScreenshot: vi.fn(async () => {
        const o = outcomes.shift();
        if (o === "502") throw refusal(502, "Bad gateway");
        if (o === "offline") throw offline();
        throw refusal(500, "Internal error");
      }),
    });
    const sync = await cycles(api);
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(20 * HOUR_MS);
      await cycles(api, 1, sync);
    }
    expect(outcomes).toEqual([]);
    expect(queue.pendingScreenshotCount()).toBe(0);
    expect(logs).toContain("[SyncWorker] Captures removed from the queue: 1 (failing with server errors for over 72 hours)");
  });

  it("restarts the 72 hours when the server answers about the capture (a pause) between 500s", async () => {
    capture(E1);
    let mode: "500" | "paused" = "500";
    const api = makeApi({
      presignScreenshot: vi.fn(async () => { throw mode === "500" ? refusal(500, "Internal error") : refusal(409, "paused", "paused"); }),
    });
    const sync = await cycles(api);
    vi.advanceTimersByTime(71 * HOUR_MS);
    mode = "paused";
    await cycles(api, 1, sync);
    expect(queue.getAllScreenshots()[0].serverErrorCount ?? 0).toBe(0);
    mode = "500";
    vi.advanceTimersByTime(2 * HOUR_MS); // 73 h after the first 500, 2 h after the pause
    await cycles(api, 2, sync);
    expect(queue.pendingScreenshotCount()).toBe(1);
  });

  it.each([
    ["presign", { presign: () => Response.json({ message: "Internal error" }, { status: 500 }) }],
    ["upload", { upload: () => Response.json({ message: "Internal error" }, { status: 500 }) }],
    ["confirm", { confirm: () => Response.json({ message: "Internal error" }, { status: 500 }) }],
  ] as const)("keeps a capture whose %s answers a JSON 500 and sends it once the server answers", async (_step, broken) => {
    capture(E1);
    const host = makeHost(broken);
    const sync = await cycles(new ApiClient(store), 3);
    expect(queue.pendingScreenshotCount()).toBe(1);
    expect(queue.getAllScreenshots()[0].attemptCount).toBe(0);
    host.fix();
    await cycles(new ApiClient(store), 6, sync);
    expect(queue.pendingScreenshotCount()).toBe(0);
  });

  it("does not hold back an older capture when the newest always answers a server error", async () => {
    const older = capture(E2);
    const newest = capture(E1);
    const api = makeApi({
      presignScreenshot: vi.fn(async (d: { timeEntryId: string }) => {
        if (d.timeEntryId === E1) throw refusal(500, "Internal error");
        return { screenshotId: "slot-old", uploadURL: "/upload/old", expiresAt: "" };
      }),
    });
    await cycles(api);
    expect(presigned(api)).toEqual([E1, E2]);
    expect(queue.getAllScreenshots().map((c) => c.id)).toEqual([newest]);
    expect(queue.getAllScreenshots().map((c) => c.id)).not.toContain(older);
  });

  it("makes at most 4 uploads a cycle when the uploads of 5 slotted captures answer a server error", async () => {
    for (let i = 0; i < 5; i++) {
      const id = capture(E1);
      queue.recordScreenshotSlot(id, `slot-${i}`, `/upload/${i}`);
    }
    const api = makeApi({ uploadScreenshot: vi.fn(async () => { throw refusal(500, "Internal error"); }) });
    await cycles(api);
    expect(api.uploadScreenshot.mock.calls.length).toBeLessThanOrEqual(4);
    expect(api.uploadScreenshot.mock.calls.length).toBeGreaterThan(1);
    expect(queue.pendingScreenshotCount()).toBe(5);
    expect(logs.some((l) => l.startsWith("[SyncWorker] Captures kept for retry after a server error"))).toBe(true);
  });

  it("sends at most 4 requests a cycle, and 8 a minute, when two captures fail at the confirm with a JSON 500", async () => {
    capture(E1);
    capture(E2);
    makeHost({ confirm: () => Response.json({ message: "Internal error" }, { status: 500 }) });
    const screenshotRequests = () =>
      (globalThis.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls
        .filter((c) => !String(c[0]).endsWith("/auth/refresh")).length;
    const api = new ApiClient(store);
    const sync = new SyncWorker(api, queue, store);
    workers.push(sync);
    const perCycle: number[] = [];
    for (let i = 0; i < 6; i++) {
      const before = screenshotRequests();
      await cycles(api, 1, sync);
      perCycle.push(screenshotRequests() - before);
    }
    for (const n of perCycle) expect(n).toBeLessThanOrEqual(4);
    for (let i = 1; i < perCycle.length; i++) expect(perCycle[i] + perCycle[i - 1]).toBeLessThanOrEqual(8);
    expect(queue.pendingScreenshotCount()).toBe(2);
  });

  it("does not let captures waiting on a future date starve an older capture, and costs few presigns", async () => {
    const older = capture(E2);
    for (let i = 0; i < 4; i++) capture(E1);
    const presignScreenshot = vi.fn(async (d: { timeEntryId: string }) => {
      if (d.timeEntryId === E1) throw refusal(409, "future", "running", "captured_in_future");
      return { screenshotId: "slot-old", uploadURL: "/upload/old", expiresAt: "" };
    });
    const api = makeApi({ presignScreenshot });
    const sync = await cycles(api, 4);
    expect(queue.getAllScreenshots().map((c) => c.id)).not.toContain(older);
    await cycles(api, 16, sync);
    const early = presigned(api).filter((id) => id === E1).length;
    expect(early).toBeLessThan(20); // 2 a cycle would be 40
    expect(queue.getAllScreenshots().every((c) => c.attemptCount === 0)).toBe(true);
  });

  it("still counts a 4xx refusal as a failed attempt, and drops it at the 5th", async () => {
    capture(E1);
    const api = makeApi({ presignScreenshot: vi.fn(async () => { throw refusal(400, "Bad request"); }) });
    await cycles(api, 30);
    expect(api.presignScreenshot).toHaveBeenCalledTimes(5);
    expect(queue.pendingScreenshotCount()).toBe(0);
  });

  it("does not starve an older capture when the host always fails on it", async () => {
    const older = capture(E2);
    capture(E1);
    const api = makeApi({
      uploadScreenshot: vi.fn(async (url: string) => {
        if (url === "/upload/1") throw refusal(502, "Bad gateway");
      }),
    });
    await cycles(api, 6);
    expect(queue.getAllScreenshots().map((c) => c.id)).not.toContain(older);
    expect(queue.pendingScreenshotCount()).toBe(1);
  });
});

describe("a placeholder resolved through its start", () => {
  it("takes the siblings of a stopped Time Entry, whichever id they were queued with", async () => {
    startCommand("c1", "local-a");
    const first = await cycles(makeApi({ startTimer: vi.fn(async () => ({ id: E1 })) }));
    first.stop();
    capture("local-a");
    capture(E1);
    const presignScreenshot = vi.fn(async () => { throw refusal(409, "stopped", "stopped"); });
    await cycles(makeApi({ presignScreenshot }));
    expect(presignScreenshot).toHaveBeenCalledTimes(1);
    expect(queue.pendingScreenshotCount()).toBe(0);
  });

  it("is removed when its start synced under an older agent, which did not keep the real id", async () => {
    startCommand("c1", "local-a");
    queue.markTimerCommandSynced("c1"); // no resolved id
    capture("local-a");
    capture(E1);
    const api = makeApi();
    await cycles(api, 2);
    expect(presigned(api)).toEqual([E1]);
    expect(queue.pendingScreenshotCount()).toBe(0);
  });
});

describe("a token that expires between tries, through the real ApiClient", () => {
  it("still tells a stopped Time Entry from the 401 retry", async () => {
    capture(E1);
    let first = true;
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname.endsWith("/auth/refresh")) {
        return Response.json({ accessToken: "t", expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
      }
      if (first) {
        first = false;
        return Response.json({ message: "Token expired" }, { status: 401 });
      }
      return Response.json({ message: "stopped", entryStatus: "stopped" }, { status: 409 });
    }));
    await cycles(new ApiClient(store));
    expect(queue.pendingScreenshotCount()).toBe(0);
  });
});
