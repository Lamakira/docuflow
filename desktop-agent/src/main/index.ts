/**
 * DocuFlow Desktop Agent — Main process entry point.
 *
 * Phase 3 MVP — Pairing + Timer control + Workers.
 */

import { app, BrowserWindow, Tray, Menu, ipcMain, shell, screen, clipboard, nativeImage, powerMonitor, Notification } from "electron";
import path from "path";
import fs from "fs";
import os from "os";
import { randomUUID } from "node:crypto";
import { API_BASE, API_BASE_SOURCE, API_HOST } from "../lib/config";
import { UpdateRequiredGate } from "../lib/agentProtocol";
import { LinuxTrayIndicator, barShowsText } from "../lib/linuxTrayIndicator";
import { trayMenuRows, trayTitle, trayTooltip, type TrayRow, type TrayState } from "../lib/trayPresenter";
import {
  INSTANCE_RECORD_FILENAME,
  SHUTDOWN_SIGNALS,
  formatInstanceRecord,
  instanceAlreadyRunningMessage,
  parseInstanceRecord,
  pidIsAlive,
  shouldQuitAsOrphan,
} from "../lib/processLifetime";

// ─── Linux / Wayland ───
// Enable PipeWire-based screen capture so desktopCapturer works under Wayland
// (Ubuntu 22.04+ defaults to Wayland). Must be called before app.whenReady().
if (process.platform === "linux") {
  app.commandLine.appendSwitch("enable-features", "WebRTCPipeWireCapturer");
}

// ─── Windows notification identity ───
// Toasts show the name and icon of the Start-menu shortcut whose AppUserModelID
// matches the app's; electron-builder gives that shortcut build.appId. (The app
// keeps its package name: it locates every installed agent's userData folder.)
const APP_USER_MODEL_ID = "com.docuflow.agent";
if (process.platform === "win32") {
  app.setAppUserModelId(APP_USER_MODEL_ID);
}

// ─── File logger ───
// Writes to the platform userData dir — readable without DevTools.
//   Windows : %APPDATA%\docuflow-desktop-agent\debug.log
//   Linux   : ~/.config/docuflow-desktop-agent/debug.log
//   macOS   : ~/Library/Application Support/docuflow-desktop-agent/debug.log
let logStream: fs.WriteStream | null = null;
function initLogger() {
  try {
    const logPath = path.join(app.getPath("userData"), "debug.log");
    logStream = fs.createWriteStream(logPath, { flags: "a" });
    const orig = console.log.bind(console);
    const origWarn = console.warn.bind(console);
    const origErr = console.error.bind(console);
    const write = (level: string, args: any[]) => {
      const line = `${new Date().toISOString()} [${level}] ${args.map(String).join(" ")}\n`;
      logStream?.write(line);
    };
    console.log = (...args) => { orig(...args); write("INFO", args); };
    console.warn = (...args) => { origWarn(...args); write("WARN", args); };
    console.error = (...args) => { origErr(...args); write("ERROR", args); };
    const sourceLabel = API_BASE_SOURCE === "file" ? "~/.docuflow-url" : API_BASE_SOURCE;
    console.log(`[Main] log started — API_BASE=${API_BASE} (source: ${sourceLabel})`);
  } catch { /* non-fatal */ }
}

declare const MAIN_WINDOW_WEBPACK_ENTRY: string;
declare const MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY: string;
declare const WIDGET_WINDOW_WEBPACK_ENTRY: string;
declare const WIDGET_WINDOW_PRELOAD_WEBPACK_ENTRY: string;

import { AgentStore } from "../lib/AgentStore";
import { SqliteQueue } from "../lib/SqliteQueue";
import { ApiClient } from "../lib/ApiClient";
import { HeartbeatWorker } from "../workers/HeartbeatWorker";
import { ActivityWorker, type IdleGlobalInputPayload } from "../workers/ActivityWorker";
import { SyncWorker } from "../workers/SyncWorker";
import { ScreenCaptureWorker } from "../workers/ScreenCaptureWorker";
import { LinuxScreenLockWatcher } from "../lib/LinuxScreenLockWatcher";
import { getLocalDayKey, getTestDayRolloverSeconds } from "../lib/dayBoundary";
import {
  PAUSED_REMINDER_CHECK_MS,
  pausedFromPreviousDay,
  pausedReminderDue,
} from "../lib/pausedTimer";
import { applyOpenAtLoginDefault, linuxAutostartPath, readLinuxOpenAtLogin, writeLinuxOpenAtLogin } from "../lib/loginItem";
import { nextActiveSince, noTimerReminderDue } from "../lib/noTimerReminder";
import { isWaylandSession, shouldSkipWaylandCaptures } from "../lib/platform";
import { IdleFlow } from "../lib/idleFlow";
import { droppedIdleCommands, pauseCommandAt, pauseForSystemAway, stopCommandAt, type TimerCommandDraft } from "../lib/systemAway";
import { timerSyncApplies } from "../lib/timerResync";
import {
  awayResumeTargets,
  forgetAwayPause,
  MAX_SIMULTANEOUS_TIMERS,
  TIMER_LIMIT_MESSAGE,
  type StartMode,
} from "../lib/simultaneousTimers";
import type { ServerTimerSummary } from "../lib/ApiClient";
import { removeDeletedCaptures } from "../lib/deletedCaptures";
import { captureMimeFromName, isCaptureFileName } from "../lib/captureImage";
import {
  DEFAULT_TRACKING_POLICY,
  isWithinActiveHours,
  normalizeTrackingPolicy,
  startupTrackingPolicy,
  type TrackingPolicy,
  type TrackingPolicyStatus,
} from "../lib/trackingPolicy";
import {
  clearSavedTrackingPolicy,
  loadSavedTrackingPolicy,
  saveTrackingPolicy,
} from "../lib/trackingPolicyFile";
import {
  type ChromeMode,
  expectsV2Ui,
  TRAFFIC_LIGHT_POSITION,
  chromeModeFor,
  drawsWindowControls,
} from "../lib/windowChrome";

let mainWindow: BrowserWindow | null = null;
let widgetWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
/** Linux only: the indicator with text beside the icon. `tray` is its fallback. */
let linuxTray: LinuxTrayIndicator | null = null;
let trayTick: ReturnType<typeof setInterval> | null = null;
/** Set by the user clicking ×. Cleared when the timer stops so the next session shows the widget again. */
let widgetDismissed = false;
/**
 * Tracking Policy in force: the saved copy (or defaults) at startup, then each
 * heartbeat's. Exposed to the renderer via settings:get-org-policy.
 */
let trackingPolicy: TrackingPolicy = DEFAULT_TRACKING_POLICY;
let trackingPolicyStatus: TrackingPolicyStatus = {
  source: "default",
  receivedAt: null,
  refreshFailedAt: null,
  refreshError: null,
};

const WIDGET_WIDTH = 380;
const WIDGET_HEIGHT = 44;
const WIDGET_MARGIN = 20;

function instanceRecordPath(): string {
  return path.join(app.getPath("userData"), INSTANCE_RECORD_FILENAME);
}

function writeInstanceRecord(): void {
  try {
    fs.writeFileSync(
      instanceRecordPath(),
      formatInstanceRecord({ pid: process.pid, apiBase: API_BASE }),
    );
  } catch {
    /* non-fatal — the Chromium lock still refuses the second instance */
  }
}

function clearInstanceRecord(): void {
  try {
    fs.unlinkSync(instanceRecordPath());
  } catch {
    /* already gone */
  }
}

function readRunningApiBase(): string | null {
  try {
    return parseInstanceRecord(fs.readFileSync(instanceRecordPath(), "utf8"))?.apiBase ?? null;
  } catch {
    return null;
  }
}

// Single-instance lock MUST run before AgentStore / the queue open agent-config.json
// and agent-queue.json. A second launch used to call app.quit() and then still
// boot whenReady, so two agents wrote the same files (#237).
const gotLock = app.requestSingleInstanceLock({ apiBase: API_BASE });
if (!gotLock) {
  console.error(
    `[Main] ${instanceAlreadyRunningMessage({
      runningApiBase: readRunningApiBase(),
      thisApiBase: API_BASE,
    })}`,
  );
  app.exit(1);
  process.exit(1);
}
writeInstanceRecord();

const SESSION_STARTED_AT = Date.now(); // anchors "This session" elapsed; resets on restart
const store = new AgentStore();
store.setSessionStartedAt(SESSION_STARTED_AT);
// Pass userData path so SQLite DB survives restarts
const queue = new SqliteQueue(app.getPath("userData"));

let quitting = false;
function hardQuit(reason: string): void {
  if (quitting) return;
  quitting = true;
  console.log(`[Main] ${reason} — quitting`);
  stopWorkers();
  try {
    queue.close();
  } catch {
    /* already closed */
  }
  clearInstanceRecord();
  app.exit(0);
}

/** Called by ApiClient when the server signals this device is revoked or
 * permanently invalid (401/403 on token refresh). Cleans up all local state
 * so the renderer returns to the login screen.
 */
function handleDeviceRevoked(): void {
  console.log("[Main] device.revoked — stopping workers and clearing session");
  stopWorkers();
  store.clearSession();
  updateGate.reset();
  clearSavedTrackingPolicy(app.getPath("userData"));
  agentTimerRequiresTask = false;
  pushStateToRenderer();
}

/** The server refused this agent's protocol version (#398): capture stops, the queue keeps draining. */
const updateGate = new UpdateRequiredGate(
  {
    stopCapture: () => {
      stopCaptureWorkers();
      console.log("[Main] update-required — capture stopped, queue keeps draining");
    },
    startCapture: () => {
      console.log("[Main] update-required cleared — the server accepts this version again");
      // Workers running means paired and past startWorkers(); otherwise startWorkers() will start capture.
      if (store.isPaired() && heartbeatWorker) startCaptureWorkers();
    },
    save: (state) => store.setUpdateRequired(state),
    changed: () => pushStateToRenderer(),
  },
  store.getUpdateRequired(),
);

const apiClient = new ApiClient(store, handleDeviceRevoked, updateGate);

/** Mirrored from server `GET /api/agent/capabilities` — when true, IPC must reject timer start without taskId. */
let agentTimerRequiresTask = false;

async function refreshAgentTimerPolicy(): Promise<void> {
  if (!store.isPaired()) {
    agentTimerRequiresTask = false;
    return;
  }
  try {
    const cap = await apiClient.getAgentCapabilities();
    agentTimerRequiresTask = !!cap.requiresTask;
    console.log(`[Main] timer.policy — requiresTask=${agentTimerRequiresTask}`);
    pushStateToRenderer();
  } catch (err: any) {
    console.warn(`[Main] timer.policy refresh failed: ${err.message}`);
  }
}

// Feature flag: enabled by default in dev; set SCREENSHOTS_ENABLED=false to disable
const SCREENSHOTS_ENABLED = process.env.SCREENSHOTS_ENABLED !== "false";

let heartbeatWorker: HeartbeatWorker | null = null;
let activityWorker: ActivityWorker | null = null;
let syncWorker: SyncWorker | null = null;
let screenshotWorker: ScreenCaptureWorker | null = null;
let resyncInterval: ReturnType<typeof setInterval> | null = null;
let deletedCapturesInterval: ReturnType<typeof setInterval> | null = null;
let workedTodayInterval: ReturnType<typeof setInterval> | null = null;
let pausedReminderInterval: ReturnType<typeof setInterval> | null = null;
let lastPausedReminderAt = 0;
// No-timer reminder (#351). stoppedSince tracks the last time a timer ran (app start / sign-in
// until then); activeSince is the start of the current run of active checks.
let noTimerStoppedSince = Date.now();
let noTimerActiveSince: number | null = null;
let lastNoTimerReminderAt = 0;

// ─── Suspend / Resume handlers (registered in startWorkers, removed in stopWorkers) ───
let suspendMainHandler: (() => void) | null = null;
let resumeMainHandler: (() => void) | null = null;
let lockScreenMainHandler: (() => void) | null = null;
let unlockScreenMainHandler: (() => void) | null = null;
let linuxScreenLockWatcher: LinuxScreenLockWatcher | null = null;
/** True when timer was paused locally for a Wayland screenshot portal dialog. */
let pausedForScreenshotPortal = false;
/** The Timers the portal consent paused; resumed when it is granted (#400). */
let portalPausedEntryIds: string[] = [];
/** The Timers an idle, sleep or lock pause stopped; one resume brings back these and no others (#400). */
let idlePausedEntryIds: string[] = [];

// ─── Window ───

/**
 * The chrome the *next* window is built with.
 *
 * `frame`, `transparent` and `titleBarStyle` are construction-time options, so
 * this has to be known before the renderer that picks the UI has even loaded:
 * the env var answers immediately, and otherwise the last UI the renderer
 * reported (see "ui:set-window-layout") answers for it. Which mode a v2 window
 * gets is a per-platform decision — see lib/windowChrome.ts.
 */
function chromeModeForNextWindow(): ChromeMode {
  return chromeModeFor(process.platform, expectsV2Ui(store.getUiMode(), process.env.DOCUFLOW_UI));
}

/**
 * What the live window was actually built with.
 *
 * Not the same question as chromeModeForNextWindow(), which predicts the *next*
 * launch: the layout handler writes the reported UI to the store, so re-asking
 * it there answers for a window that does not exist yet. Reading it instead of
 * this value told a framed window it was frameless, and the renderer drew a
 * second set of controls under the native ones.
 */
let mainWindowChrome: ChromeMode = 'native';

/** Pre-paint fill for an opaque v2 window; the renderer confirms it on load. */
const V2_BACKGROUND = '#f3f5f7';

/** The app icon: the window's, and the one reminder notifications carry. */
function appIconPath(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, "assets", "icon.png")
    : path.join(__dirname, "../../assets/icon.png");
}

function createMainWindow(): BrowserWindow {
  const iconPath = appIconPath();

  const chrome = chromeModeForNextWindow();
  mainWindowChrome = chrome;
  // v2 in any of its modes: the wide window and the app's own title bar.
  const v2 = chrome !== 'native';
  const frameless = chrome === 'app' || chrome === 'app-opaque';
  console.log(`[Main] window chrome — ${chrome}`);

  const win = new BrowserWindow({
    width: v2 ? 1020 : 680,
    height: v2 ? 660 : 780,
    minWidth: v2 ? 820 : 400,
    minHeight: v2 ? 560 : 500,
    resizable: true,
    frame: !frameless,
    // hiddenInset keeps the frame — and with it the shadow, the rounded corners
    // and the zoom behaviour — while moving the traffic lights into the app's bar.
    ...(chrome === 'inset'
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: TRAFFIC_LIGHT_POSITION }
      : {}),
    // Only the mode that cuts its own corners needs them cut out of, and a
    // transparent window must not paint a background or they are filled in
    // before the page draws.
    transparent: chrome === 'app',
    backgroundColor: chrome === 'app' ? '#00000000' : v2 ? V2_BACKGROUND : '#0f172a',
    show: false,
    icon: iconPath,
    webPreferences: {
      preload: MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.loadURL(MAIN_WINDOW_WEBPACK_ENTRY);
  console.log(`[Main] window.loadURL — ${MAIN_WINDOW_WEBPACK_ENTRY}`);

  win.webContents.on("did-finish-load", () => {
    console.log("[Main] renderer did-finish-load");
  });
  win.webContents.on("did-fail-load", (_e, code, desc) => {
    console.error(`[Main] renderer did-fail-load — code=${code} desc=${desc}`);
  });
  win.webContents.on("console-message", (_e, level, msg, line, src) => {
    const lvl = ["verbose","info","warn","error"][level] ?? "info";
    console.log(`[Renderer:${lvl}] ${msg} (${src}:${line})`);
  });
  win.webContents.on("render-process-gone", (_e, details) => {
    console.error(`[Main] render-process-gone — reason=${details.reason} exitCode=${details.exitCode}`);
  });
  win.webContents.on("unresponsive", () => {
    console.warn("[Main] renderer unresponsive");
  });

  win.once("ready-to-show", () => {
    // setAlwaysOnTop bypasses Windows 11 focus-stealing prevention
    win.setAlwaysOnTop(true);
    win.show();
    win.focus();
    win.setAlwaysOnTop(false);
    console.log("[Main] window shown");
  });

  // Ctrl+Shift+I → open DevTools (useful for debugging login/connection issues)
  win.webContents.on("before-input-event", (_event, input) => {
    if (input.control && input.shift && input.key === "I") {
      win.webContents.openDevTools({ mode: "detach" });
    }
  });

  win.on("close", (e) => {
    e.preventDefault();
    win.hide();
  });

  // The app-drawn maximise control has to follow the window, which the WM can
  // also maximise on its own (double-click, keyboard, tiling).
  const pushMaximized = () => win.webContents.send("window:maximized-change", win.isMaximized());
  win.on("maximize", pushMaximized);
  win.on("unmaximize", pushMaximized);

  return win;
}

// ─── Widget window ───

function createWidgetWindow(): BrowserWindow {
  const { workArea } = screen.getPrimaryDisplay();
  const x = workArea.x + workArea.width - WIDGET_WIDTH - WIDGET_MARGIN;
  const y = workArea.y + workArea.height - WIDGET_HEIGHT - WIDGET_MARGIN;

  const win = new BrowserWindow({
    width: WIDGET_WIDTH,
    height: WIDGET_HEIGHT,
    x,
    y,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    resizable: false,
    movable: true,
    skipTaskbar: true,
    show: false,
    hasShadow: false,
    webPreferences: {
      preload: WIDGET_WINDOW_PRELOAD_WEBPACK_ENTRY,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.setMinimumSize(WIDGET_WIDTH, WIDGET_HEIGHT);
  win.setMaximumSize(WIDGET_WIDTH, WIDGET_HEIGHT);
  win.loadURL(WIDGET_WINDOW_WEBPACK_ENTRY);
  win.setAlwaysOnTop(true, "floating");

  win.webContents.on("did-finish-load", () => {
    console.log("[Widget] renderer ready");
    // Seed the freshly-loaded widget and decide its visibility.
    //
    // syncWidgetVisibility is otherwise only reached through
    // pushStateToRenderer, which is guarded by `if (widgetWindow)`. At startup
    // the session restore pushes state before this window finishes loading, so
    // a restored running/paused timer left the activity bar hidden for the
    // whole session — it only appeared once the timer was next touched.
    const timerState = store.getTimerState();
    win.webContents.send("widget:state-update", { timer: timerState });
    syncWidgetVisibility(timerState.status);
  });

  // Clamp position after drag; re-assert exact size every time (belt-and-suspenders against OS resize)
  win.on("moved", () => {
    const { x, y } = win.getBounds();
    const { workArea } = screen.getPrimaryDisplay();
    const cx = Math.max(workArea.x, Math.min(x, workArea.x + workArea.width - WIDGET_WIDTH));
    const cy = Math.max(workArea.y, Math.min(y, workArea.y + workArea.height - WIDGET_HEIGHT));
    win.setBounds({ x: cx, y: cy, width: WIDGET_WIDTH, height: WIDGET_HEIGHT });
  });

  // Snap back to exact dimensions if anything causes a resize (DPI change, compositor glitch, etc.)
  win.on("resize", () => {
    const { x, y, width, height } = win.getBounds();
    if (width !== WIDGET_WIDTH || height !== WIDGET_HEIGHT) {
      win.setBounds({ x, y, width: WIDGET_WIDTH, height: WIDGET_HEIGHT });
    }
  });

  // Prevent accidental close
  win.on("close", (e) => {
    e.preventDefault();
    win.hide();
  });

  return win;
}

/** Show or hide the widget based on timer status and dismissed flag. */
function syncWidgetVisibility(status: string): void {
  if (!widgetWindow) return;
  if (status === "stopped") {
    // Reset dismissed so the widget reappears on the next timer session
    widgetDismissed = false;
    if (widgetWindow.isVisible()) widgetWindow.hide();
  } else if (!widgetDismissed) {
    if (!widgetWindow.isVisible()) widgetWindow.show();
  }
}

// ─── Window helpers ───

/**
 * Show the main window. If the user is not yet paired (login screen),
 * reload the page first so the form is always blank on reopen.
 */
function showMainWindow(): void {
  if (!mainWindow) return;
  if (!store.isPaired()) {
    mainWindow.webContents.reload();
  }
  mainWindow.setAlwaysOnTop(true);
  mainWindow.show();
  mainWindow.focus();
  mainWindow.setAlwaysOnTop(false);
}

// ─── Tray ───

/**
 * Tray icon for a timer status. The tray is often the only visible part of the
 * app, so the icon answers "am I tracking?" on its own: the white d on a Case
 * Ink tile when idle, an ink d on an amber tile when running, a white d on a
 * slate tile when paused.
 * Generated from brand/ by `npm run brand:assets` at the repo root.
 * One 32x32 PNG per state: macOS resizes it to 16 at runtime (loadTrayImage),
 * there is no @2x, and it is not a macOS template image because the tile colour
 * carries the state.
 */
function getTrayIconPath(status?: string): string {
  const suffix = status === "running" ? "-running" : status === "paused" ? "-paused" : "";
  const file = `tray-icon${suffix}.png`;
  // In production (packaged), __dirname points inside .webpack/main
  // which is inside app.asar. Assets need to be resolved relative to the app root.
  if (app.isPackaged) {
    // Packaged: resources/app.asar/.webpack/main → go up to resources/
    return path.join(process.resourcesPath, "assets", file);
  }
  // Dev: .webpack/main → ../../assets/
  return path.join(__dirname, "../../assets", file);
}

/** Load a tray image, downscaling for the ~22pt macOS menu bar. */
function loadTrayImage(status?: string) {
  let image = nativeImage.createFromPath(getTrayIconPath(status));
  if (process.platform === "darwin" && !image.isEmpty()) {
    image = image.resize({ width: 16, height: 16 });
  }
  return image;
}

/** What the tray shows, read afresh: the time comes from the sessions, not from a counter. */
function trayState(): TrayState {
  const { status, entryId, timers } = store.getTimerState();
  return { isPaired: store.isPaired(), status, entryId, timers };
}

function selectTrayRow(key: string): void {
  switch (key) {
    case "pause": {
      const paused = store.pauseRunningTimers();
      if (paused.length === 0) return;
      for (const entryId of paused) {
        queue.enqueueTimerCommand({ clientCommandId: randomUUID(), type: "pause", entryId });
      }
      pushStateToRenderer();
      syncWorker?.triggerSync();
      return;
    }
    case "resume":
      stopPausedEntryFromPreviousDay("tray-resume");
      // Every Timer an away or idle pause stopped; otherwise the latest
      // paused Timer, as the tooltip and the widget show it.
      if (awayResumeTargets(idlePausedEntryIds, store.getTimers()).length > 0) resumeTimerAfterIdle();
      else resumeActiveTimer();
      return;
    case "quit":
      hardQuit("tray quit");
      return;
    default:
      // "Show Agent", "Start timer…" and the tracked tasks.
      showMainWindow();
  }
}

/** The same rows as an Electron menu. `&` marks a mnemonic there, so it is doubled. */
function electronTrayMenu(rows: TrayRow[]): Menu {
  return Menu.buildFromTemplate(rows.map((row) => row.kind === "separator"
    ? { type: "separator" as const }
    : { label: row.label.replace(/&/g, "&&"), enabled: row.enabled, click: () => selectTrayRow(row.key) }));
}

/** Every second while a Timer runs: the time alone, never the icon or the menu's rows. */
function updateTrayTime(): void {
  const state = trayState();
  if (linuxTray?.isAvailable) {
    linuxTray.setTitle(trayTitle(state));
    if (linuxTray.isMenuOpen) linuxTray.setMenu(trayMenuRows(state));
    return;
  }
  if (!tray) return;
  tray.setToolTip(trayTooltip(state));
  if (process.platform === "darwin") tray.setTitle(trayTitle(state), { fontType: "monospacedDigit" });
}

function rebuildTrayMenu(): void {
  const state = trayState();
  const status = state.isPaired ? state.status : undefined;

  if (linuxTray?.isAvailable) {
    linuxTray.setIcon(getTrayIconPath(status));
    linuxTray.setMenu(trayMenuRows(state));
  } else if (tray) {
    // Runs on every state push, so the icon tracks the timer without extra wiring.
    const icon = loadTrayImage(status);
    if (!icon.isEmpty()) tray.setImage(icon);
    // macOS and Windows build the menu as it opens (createTray); Linux needs it
    // set beforehand, so its rows carry no time that would go stale.
    if (process.platform === "linux") tray.setContextMenu(electronTrayMenu(trayMenuRows(state, { withTime: false })));
  }
  updateTrayTime();

  const ticking = state.isPaired && state.status === "running";
  if (ticking && !trayTick) trayTick = setInterval(updateTrayTime, 1_000);
  if (!ticking && trayTick) {
    clearInterval(trayTick);
    trayTick = null;
  }
}

function createTray(): void {
  if (process.platform !== "linux" || !barShowsText(process.env)) {
    createElectronTray();
    return;
  }
  linuxTray = new LinuxTrayIndicator({
    onSelect: selectTrayRow,
    onActivate: showMainWindow,
    onMenuOpening: () => linuxTray?.setMenu(trayMenuRows(trayState())),
    // Never both: two DocuFlow icons side by side.
    onAvailable: (available) => {
      if (available) {
        tray?.destroy();
        tray = null;
      } else if (!tray) {
        createElectronTray();
      }
      rebuildTrayMenu();
    },
  });
  linuxTray.start();
}

function createElectronTray(): void {
  try {
    // tray-icon.png is a 32×32 PNG of the DocuFlow mark on its Case Ink tile.
    // On macOS the menu bar is ~22pt tall, so resize down to 16×16 to avoid
    // the oversized icon that prompted the earlier fix; Linux (top bar
    // indicator) and Windows downscale the 32×32 cleanly on their own.
    const image = loadTrayImage(store.getTimerStatus());
    tray = new Tray(image.isEmpty() ? getTrayIconPath() : image);
  } catch (err) {
    console.warn("[Main] Tray icon not found, skipping tray:", (err as Error).message);
    return;
  }

  const popUpMenu = () => tray?.popUpContextMenu(electronTrayMenu(trayMenuRows(trayState())));
  tray.on("click", process.platform === "darwin" ? popUpMenu : showMainWindow);
  if (process.platform !== "linux") tray.on("right-click", popUpMenu);
  rebuildTrayMenu();
}

// ─── Workers ───

/** Apply the Tracking Policy in force to the workers already running. */
function applyTrackingPolicy(policy: TrackingPolicy): void {
  trackingPolicy = policy;
  screenshotWorker?.applyPolicy(policy);
  activityWorker?.applyIdleTimeout(policy.idleTimeoutMinutes);
  activityWorker?.applyActivityCapture(policy.activityCaptureEnabled);
}

/** A heartbeat answered with a policy: keep it on disk, then apply it. */
function receiveTrackingPolicy(raw: unknown): void {
  const policy = normalizeTrackingPolicy(raw, trackingPolicy);
  if (!policy) {
    trackingPolicyRefreshFailed("The heartbeat answer carried an unreadable Tracking Policy");
    return;
  }
  const receivedAt = new Date();
  if (trackingPolicyStatus.refreshFailedAt) {
    console.log("[Main] tracking-policy.refresh recovered");
  }
  saveTrackingPolicy(app.getPath("userData"), policy, receivedAt);
  trackingPolicyStatus = {
    source: "server",
    receivedAt: receivedAt.toISOString(),
    refreshFailedAt: null,
    refreshError: null,
  };
  const simultaneousChanged = policy.simultaneousTimersEnabled !== trackingPolicy.simultaneousTimersEnabled;
  applyTrackingPolicy(policy);
  // Start asks Add or Switch only while the option is on (#400): the renderer learns it now, not at the next push.
  if (simultaneousChanged) pushStateToRenderer();
}

/** Logged once per failing streak; Settings shows it until a refresh succeeds. */
function trackingPolicyRefreshFailed(message: string): void {
  if (!trackingPolicyStatus.refreshFailedAt) {
    console.warn(
      `[Main] tracking-policy.refresh failed — keeping the ${trackingPolicyStatus.source} policy: ${message}`
    );
    trackingPolicyStatus = { ...trackingPolicyStatus, refreshFailedAt: new Date().toISOString() };
  }
  trackingPolicyStatus = { ...trackingPolicyStatus, refreshError: message };
}

/**
 * Capture is the activity and screenshot workers. Split from startWorkers so an
 * agent the server refused on protocol version stops capturing while the
 * SyncWorker keeps draining what is already queued (#398).
 */
function startCaptureWorkers(): void {
  if (activityWorker || screenshotWorker) return;
  activityWorker = new ActivityWorker(queue, store);
  activityWorker.applyIdleTimeout(trackingPolicy.idleTimeoutMinutes);
  activityWorker.applyActivityCapture(trackingPolicy.activityCaptureEnabled);
  activityWorker.setIdleUxCallback((idleSeconds) => handleIdleUx(idleSeconds));
  activityWorker.start();

  screenshotWorker = new ScreenCaptureWorker(queue, store, trackingPolicy.screenshotsEnabled);
  screenshotWorker.applyPolicy(trackingPolicy);
  if (activityWorker) screenshotWorker.setActivityWorker(activityWorker);
  screenshotWorker.setCaptureLifecycleHooks({
    onBeforePortalDialog: () => {
      if (store.getTimerStatus() !== "running" || idleFlow.active) return;

      const paused = store.pauseRunningTimers();
      enqueueTimerCommands(...paused.map((entryId) => ({ type: "pause" as const, entryId })));
      syncWorker?.triggerSync();
      pausedForScreenshotPortal = true;
      portalPausedEntryIds = paused;
      pushStateToRenderer();
      console.log("[Main] Wayland screenshot portal — timer paused (waiting for screen-share consent)");
    },
    onAfterPortalDialog: (granted) => {
      if (!pausedForScreenshotPortal) return;
      pausedForScreenshotPortal = false;
      const paused = portalPausedEntryIds;
      portalPausedEntryIds = [];

      if (!granted) {
        console.log("[Main] Wayland screenshot portal — consent denied or dismissed; timer stays paused");
        pushStateToRenderer();
        return;
      }

      const resumed = idleFlow.active ? [] : store.resumeTimers(paused);
      if (resumed.length > 0) {
        enqueueTimerCommands(...resumed.map((entryId) => ({ type: "resume" as const, entryId })));
        syncWorker?.triggerSync();
        pushStateToRenderer();
        console.log("[Main] Wayland screenshot portal — consent granted, timer resumed");
      }
    },
  });
  screenshotWorker.start();
  // Prune screenshots older than 30 days at startup (non-blocking)
  screenshotWorker.pruneOldScreenshots(30).catch(() => {});
}

function stopCaptureWorkers(): void {
  if (idleFlow.active) {
    idleFlow.cancel();
    clearIdleActivityCheck();
    releaseIdleOnTop();
    mainWindow?.webContents.send("agent:idle-dismiss");
  }
  activityWorker?.stop();
  screenshotWorker?.stop();
  activityWorker = null;
  screenshotWorker = null;
}

function startWorkers(): void {
  if (!store.isPaired()) return;

  // Apply the last policy this Device received before the first heartbeat, so
  // a start without the server does not fall back to hard-coded defaults.
  const startup = startupTrackingPolicy(loadSavedTrackingPolicy(app.getPath("userData")), {
    ...DEFAULT_TRACKING_POLICY,
    screenshotsEnabled: SCREENSHOTS_ENABLED,
  });
  trackingPolicy = startup.policy;
  trackingPolicyStatus = startup.status;
  console.log(
    `[Main] tracking-policy.startup — ${startup.status.source}` +
    (startup.status.receivedAt ? ` (received ${startup.status.receivedAt})` : "")
  );

  heartbeatWorker = new HeartbeatWorker(
    apiClient,
    store,
    applyServerTimerSync,
    receiveTrackingPolicy,
    trackingPolicyRefreshFailed,
  );
  heartbeatWorker.start();

  syncWorker = new SyncWorker(apiClient, queue, store);
  syncWorker.setOnTimerCommandSynced(() => {
    // The server total includes running Timers (#400), so every command moves it:
    // a dated pause takes time back, a start or resume adds a Timer.
    refreshWorkedTodayServerBase().then(() => pushStateToRenderer()).catch(() => { /* non-fatal */ });
  });
  syncWorker.setOnTimerStartRefused((message) => {
    // The server refused a start and recorded nothing; its local Timer is already gone.
    pushStateToRenderer();
    refreshWorkedTodayServerBase().then(() => pushStateToRenderer()).catch(() => { /* non-fatal */ });
    mainWindow?.webContents.send("agent:timer-refused", { message });
  });
  syncWorker.start();

  if (!updateGate.blocksCapture) startCaptureWorkers();

  // Create floating widget if it doesn't exist yet
  if (!widgetWindow) {
    widgetWindow = createWidgetWindow();
  }

  startResyncPolling();

  // Drop local copies of captures deleted on the web (not a capture worker: runs even with capture off).
  if (deletedCapturesInterval) clearInterval(deletedCapturesInterval);
  void sweepDeletedCaptures();
  deletedCapturesInterval = setInterval(() => void sweepDeletedCaptures(), 5 * 60_000);

  // Refresh worked-today server base and detect day-boundary crossings.
  // Normal cadence: 60 s. Near calendar midnight (23:55–00:05) or in test rollover mode: 15 s.
  let _lastWorkedTodayDate = getLocalDayKey();

  function scheduleWorkedTodayTick(): void {
    const now = new Date();
    const minuteOfDay = now.getHours() * 60 + now.getMinutes();
    const testRollover = getTestDayRolloverSeconds();
    const nearMidnight = !testRollover && (minuteOfDay >= 23 * 60 + 55 || minuteOfDay <= 5);
    const interval = testRollover ? 5_000 : nearMidnight ? 15_000 : 60_000;

    workedTodayInterval = setTimeout(async () => {
      const today = getLocalDayKey();
      if (_lastWorkedTodayDate !== today) {
        console.log(`[Main] Day changed (${_lastWorkedTodayDate} → ${today}) — resetting workedTodayServerBase`);
        store.setWorkedTodayServerBase(0);
        pushStateToRenderer();
        _lastWorkedTodayDate = today;
      }
      stopPausedEntryFromPreviousDay("day-check");
      await refreshWorkedTodayServerBase();
      pushStateToRenderer();
      scheduleWorkedTodayTick();
    }, interval) as unknown as ReturnType<typeof setInterval>;
  }

  scheduleWorkedTodayTick();

  pausedReminderInterval = setInterval(() => {
    checkPausedReminder();
    checkNoTimerReminder();
  }, PAUSED_REMINDER_CHECK_MS);

  // System suspend / screen lock — pause the timer here and on the server (dated when the machine slept or locked), manual resume required.
  const onSystemAway = (reason: string) => pauseTimerForSystemAway(reason);
  const onSystemBack = (reason: string) => {
    console.log(`[Main] ${reason} — timer stays paused, syncing queued commands`);
    // Send the pause made at sleep before anything else (#333).
    syncWorker?.triggerSync();
    pushStateToRenderer();
  };

  suspendMainHandler = () => onSystemAway("system.suspend");
  resumeMainHandler = () => onSystemBack("system.resume");
  lockScreenMainHandler = () => onSystemAway("lock-screen");
  unlockScreenMainHandler = () => onSystemBack("unlock-screen");

  powerMonitor.on("suspend", suspendMainHandler);
  powerMonitor.on("resume", resumeMainHandler);
  powerMonitor.on("lock-screen", lockScreenMainHandler);
  powerMonitor.on("unlock-screen", unlockScreenMainHandler);

  // Linux: Super+L locks the screen but does not suspend; Electron lock-screen is macOS/Windows only.
  linuxScreenLockWatcher = new LinuxScreenLockWatcher(
    () => onSystemAway("linux.screen-lock"),
    () => onSystemBack("linux.screen-unlock"),
  );
  linuxScreenLockWatcher.start();

  if (isWaylandSession()) {
    const captureNote = shouldSkipWaylandCaptures()
      ? "screenshots OFF (DOCUFLOW_SKIP_WAYLAND_CAPTURES)"
      : "screenshots ON (timer pauses during portal consent)";
    console.log(`[Main] Wayland session — ${captureNote}`);
  }

  console.log(`[Main] Workers started (screenshots: ${trackingPolicy.screenshotsEnabled})`);
}

function stopWorkers(): void {
  if (suspendMainHandler) { powerMonitor.removeListener("suspend", suspendMainHandler); suspendMainHandler = null; }
  if (resumeMainHandler) { powerMonitor.removeListener("resume", resumeMainHandler); resumeMainHandler = null; }
  if (lockScreenMainHandler) { powerMonitor.removeListener("lock-screen", lockScreenMainHandler); lockScreenMainHandler = null; }
  if (unlockScreenMainHandler) { powerMonitor.removeListener("unlock-screen", unlockScreenMainHandler); unlockScreenMainHandler = null; }
  linuxScreenLockWatcher?.stop();
  linuxScreenLockWatcher = null;

  stopCaptureWorkers();
  heartbeatWorker?.stop();
  syncWorker?.stop();
  stopResyncPolling();
  if (deletedCapturesInterval) {
    clearInterval(deletedCapturesInterval);
    deletedCapturesInterval = null;
  }
  if (workedTodayInterval) {
    clearTimeout(workedTodayInterval);
    workedTodayInterval = null;
  }
  if (pausedReminderInterval) {
    clearInterval(pausedReminderInterval);
    pausedReminderInterval = null;
  }
  heartbeatWorker = null;
  syncWorker = null;

  // Destroy widget on logout/revoke
  if (widgetWindow) {
    widgetWindow.destroy();
    widgetWindow = null;
  }

  console.log("[Main] Workers stopped");
}

for (const signal of SHUTDOWN_SIGNALS) {
  try {
    process.on(signal, () => hardQuit(signal));
  } catch {
    /* Windows has no SIGHUP */
  }
}

const launchParentPid = Number.parseInt(process.env.DOCUFLOW_DEV_PARENT_PID ?? "", 10);
if (!app.isPackaged && launchParentPid > 1) {
  const orphanTimer = setInterval(() => {
    if (
      shouldQuitAsOrphan({
        packaged: app.isPackaged,
        launchParentPid,
        currentParentPid: launchParentPid,
        launchParentAlive: pidIsAlive(launchParentPid),
      })
    ) {
      clearInterval(orphanTimer);
      hardQuit("launch parent gone");
    }
  }, 1000);
  orphanTimer.unref();
}

// ─── Timer resync (backend as source of truth) ───

/**
 * Apply server-authoritative timer state to local store.
 *
 * The server is authoritative for which Timers are active and their status
 * (#400: every Timer, newest first). Elapsed is derived from local sessions,
 * seeded from server base when no local sessions exist yet.
 * Triggers a renderer push only when the Timers or their status diverged.
 */
function applyServerTimerSync(timers: ServerTimerSummary[], requestedAtMono: number): void {
  // Don't override locally-applied state while commands are waiting to sync, nor
  // with a snapshot requested before the last command synced (it predates the
  // command and would briefly undo it). The queue is the source of truth until then.
  if (!timerSyncApplies({
    requestedAtMono,
    pendingCommands: queue.pendingTimerCommandCount(),
    lastCommandSyncedMono: queue.lastTimerCommandSyncedMono(),
  })) return;

  const listed = timers.filter((t) => t.status === "running" || t.status === "paused");
  const local = store.getTimers().map((t) => `${t.entryId}/${t.status}`).join(",");
  const server = [...listed].reverse().map((t) => `${t.entryId}/${t.status}`).join(",");
  if (local === server) return;

  console.log(`[Main] Timer resync: local=${local || "none"} → server=${server || "none"}`);
  store.applyServerTimers(listed);
  pushStateToRenderer();
  // Started, paused or stopped elsewhere: the server's Worked Time moved with it.
  refreshWorkedTodayServerBase().then(() => pushStateToRenderer()).catch(() => { /* non-fatal */ });
}

/** Fetch the server's Worked Time today (running Timers included, #400) and cache it in store. Non-fatal on error. */
async function refreshWorkedTodayServerBase(): Promise<void> {
  if (!store.isPaired()) return;
  // Until a stop reaches the server its total lacks the stopped entry and would
  // knock the figure back down.
  if (queue.pendingTimerCommandCount() > 0) return;
  try {
    // A GET sent before a local stop can land after the stop folded into the base;
    // its lower total would overwrite it. Same rule as a timer snapshot.
    const requestedAtMono = performance.now();
    const { total, simultaneous } = await apiClient.getWorkedToday();
    if (!timerSyncApplies({
      requestedAtMono,
      pendingCommands: queue.pendingTimerCommandCount(),
      lastCommandSyncedMono: queue.lastTimerCommandSyncedMono(),
    })) return;
    store.setWorkedTodayServerBase(total, simultaneous);
  } catch (err: any) {
    console.warn(`[Main] worked-today refresh failed: ${err.message}`);
  }
}

/** Fetch every active Timer from the server and reconcile local state. */
async function syncTimerFromServer(): Promise<void> {
  if (!store.isPaired()) return;
  // Blocked (#398): every read is refused. The heartbeat checks once a minute and clears the state.
  if (updateGate.state) return;
  try {
    const requestedAtMono = performance.now();
    // Every Timer (#400): /timer/active answers one, which would drop the others here.
    const timers = await apiClient.getTimers();
    applyServerTimerSync(timers, requestedAtMono);
  } catch (err: any) {
    console.warn(`[Main] Timer resync failed: ${err.message}`);
  }
}

/** Remove local captures an admin deleted on the web. Never throws. */
async function sweepDeletedCaptures(): Promise<void> {
  if (!store.isPaired()) return;
  // Blocked (#398): every call is refused.
  if (updateGate.state) return;
  try {
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const deleted = await apiClient.getDeletedScreenshots(since);
    const removed = await removeDeletedCaptures(path.join(app.getPath("userData"), "screenshots"), deleted);
    if (removed > 0) console.log(`[Main] removed ${removed} capture(s) deleted on the web`);
  } catch (err: any) {
    console.warn(`[Main] Deleted-captures sweep failed: ${err?.message}`);
  }
}

function startResyncPolling(): void {
  stopResyncPolling();
  resyncInterval = setInterval(() => syncTimerFromServer(), 5_000);
  console.log("[Main] Timer resync polling started (5s)");
}

function stopResyncPolling(): void {
  if (resyncInterval) {
    clearInterval(resyncInterval);
    resyncInterval = null;
  }
}

function rendererState() {
  return {
    isPaired: store.isPaired(),
    deviceName: store.getDeviceName(),
    userEmail: store.getUserEmail(),
    apiHost: API_HOST,
    apiBase: API_BASE,
    apiBaseSource: API_BASE_SOURCE,
    timer: store.getTimerState(),
    timerRequiresTask: agentTimerRequiresTask,
    /** Start asks Add or Switch while a Timer is active (#400). */
    simultaneousTimersEnabled: trackingPolicy.simultaneousTimersEnabled === true,
    updateRequired: updateGate.state
      ? { minProtocolVersion: updateGate.state.minProtocolVersion, downloadUrl: downloadUrl() }
      : null,
  };
}

/** Notify renderer(s) of state changes */
function pushStateToRenderer(): void {
  const timerState = store.getTimerState();

  rebuildTrayMenu();

  mainWindow?.webContents.send("agent:state-update", rendererState());

  // Push timer state to widget + sync visibility
  if (widgetWindow) {
    widgetWindow.webContents.send("widget:state-update", { timer: timerState });
    syncWidgetVisibility(timerState.status);
  }
}

// ─── IPC: Pairing ───

ipcMain.handle("agent:get-state", () => rendererState());

ipcMain.handle("agent:login", async (event, { pairingCode }) => {
  const sendProgress = (message: string) => {
    try { event.sender.send("agent:login-progress", { message }); } catch { /* window may be closing */ }
  };

  try {
    store.setClientVersion(app.getVersion());
    const deviceName = os.hostname() || "Desktop";
    const code = String(pairingCode ?? "").trim().toUpperCase();

    console.log(`[Main] auth.pair.start — url=${API_BASE}`);

    sendProgress("Connecting to server…");
    await apiClient.waitForBackend(sendProgress);

    sendProgress("Pairing…");
    const result = await apiClient.completePairing(code, {
      deviceName,
      os: process.platform,
      clientVersion: app.getVersion(),
    });

    store.setSession(result.deviceId, result.deviceToken, deviceName, result.user.email);
    // Clear any timer state from a previous user session so workedTodayServerBase
    // and active entry context cannot leak to the new user.
    store.clearTimer();
    store.setWorkedTodayServerBase(0);
    noTimerStoppedSince = Date.now();
    noTimerActiveSince = null;

    console.log(`[Main] auth.pair.success — user=${result.user.email} device=${result.deviceId}`);
    startWorkers();
    await syncTimerFromServer().catch(() => { /* non-fatal */ });
    // Populate workedTodayServerBase immediately for the new user instead of
    // waiting for the 60s interval. Runs after syncTimerFromServer so the
    // active entry is known before we fetch the stopped-entries total.
    await refreshWorkedTodayServerBase().catch(() => { /* non-fatal */ });
    await refreshAgentTimerPolicy().catch(() => { /* non-fatal */ });
    pushStateToRenderer();
    return { ok: true };
  } catch (error: any) {
    console.log(`[Main] auth.pair.failed — ${error.message}`);
    return { ok: false, error: error.message };
  }
});

ipcMain.handle("agent:unpair", () => {
  stopWorkers();
  store.clearSession();
  updateGate.reset();
  clearSavedTrackingPolicy(app.getPath("userData"));
  agentTimerRequiresTask = false;
  pushStateToRenderer();
  return { ok: true };
});

ipcMain.handle("agent:open-external", (_event, url: string) => {
  shell.openExternal(url);
});

// ─── IPC: In-app update check ───
// Queries the public release endpoint for the latest installer for this OS and
// compares it to the running version. Download is a one-click open of the
// installer in the browser (.deb/.dmg/.exe can't self-apply without elevation).

function updatePlatform(): "windows" | "macos" | "linux" | null {
  switch (process.platform) {
    case "win32": return "windows";
    case "darwin": return "macos";
    case "linux": return "linux";
    default: return null;
  }
}

/** Redirect endpoint: the server resolves the signed installer URL itself. */
function downloadUrl(): string | null {
  const platform = updatePlatform();
  return platform ? `${API_BASE}/downloads/${platform}` : null;
}

/** Returns true if `latest` is a strictly higher semver than `current`. */
function isNewerVersion(latest: string, current: string): boolean {
  const parse = (v: string) => v.replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
  const a = parse(latest);
  const b = parse(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return false;
}

ipcMain.handle("agent:check-update", async () => {
  const currentVersion = app.getVersion();
  const platform = updatePlatform();
  if (!platform) {
    return { ok: false, error: "Unsupported platform", currentVersion };
  }
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8_000);
    const res = await fetch(
      `${API_BASE}/api/downloads/desktop/latest?platform=${platform}&format=json`,
      { headers: { Accept: "application/json" }, signal: controller.signal }
    ).finally(() => clearTimeout(timeoutId));

    if (!res.ok) {
      return { ok: false, error: `Update check failed (HTTP ${res.status})`, currentVersion };
    }
    const data = await res.json();
    const latestVersion: string = data.version;
    const updateAvailable = isNewerVersion(latestVersion, currentVersion);
    return {
      ok: true,
      updateAvailable,
      currentVersion,
      latestVersion,
      downloadUrl: downloadUrl(),
    };
  } catch (error: any) {
    console.warn("[Main] check-update failed:", error.message);
    return { ok: false, error: error.message, currentVersion };
  }
});

// ─── IPC: Projects & Tasks ───

ipcMain.handle("agent:get-projects", async () => {
  try {
    const projects = await apiClient.getProjects();
    return { ok: true, data: projects };
  } catch (error: any) {
    return { ok: false, error: error.message, data: [] };
  }
});

ipcMain.handle("agent:create-project", async (_event, { name }) => {
  try {
    const project = await apiClient.createProject(name);
    return { ok: true, data: project };
  } catch (error: any) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle("agent:get-tasks", async (_event, { crmProjectId }) => {
  try {
    const taskList = await apiClient.getTasks(crmProjectId);
    return { ok: true, data: taskList };
  } catch (error: any) {
    return { ok: false, error: error.message, data: [] };
  }
});

ipcMain.handle("agent:create-task", async (_event, { crmProjectId, name }) => {
  try {
    const task = await apiClient.createTask(crmProjectId, name);
    return { ok: true, data: task };
  } catch (error: any) {
    return { ok: false, error: error.message };
  }
});

// ─── IPC: Timer ───

ipcMain.handle("agent:timer-start", async (_event, { crmProjectId, taskId, taskName, projectName, description, taskDurationToday, mode }) => {
  // When the server has the tasks migration, task-less starts are invalid (matches POST /api/agent/timer/start).
  if (agentTimerRequiresTask && !taskId) {
    console.warn("[Main] timer.start rejected — taskId is required for this workspace");
    return { ok: false, error: "Select a task to start tracking." };
  }

  // Add keeps the other Timers (#400, ADR-0031); anything else switches, as with one Timer.
  const startMode: StartMode = mode === "add" ? "add" : "switch";
  if (startMode === "add" && !trackingPolicy.simultaneousTimersEnabled) {
    return { ok: false, error: "This Workspace runs one Timer at a time. Switch to this Timer instead." };
  }
  if (startMode === "add" && store.getTimers().length >= MAX_SIMULTANEOUS_TIMERS) {
    return { ok: false, error: TIMER_LIMIT_MESSAGE };
  }

  // Local-first: apply state immediately, enqueue for background sync.
  const clientCommandId = randomUUID();
  const localEntryId = `local-${randomUUID()}`;

  store.startTimer({
    entryId: localEntryId,
    crmProjectId: crmProjectId || null,
    projectName: projectName || null,
    taskId: taskId || null,
    taskName: taskName || null,
    description: description || null,
    // Seed entryServerBase from the renderer's already-known task total so that
    // elapsedToday displays correctly from the first tick, without waiting for
    // the ~30s server sync response (avoids the 0→jump UX regression).
    taskAccumulatedToday: typeof taskDurationToday === "number" ? taskDurationToday : 0,
    mode: startMode,
  });
  queue.enqueueTimerCommand({
    clientCommandId,
    type: "start",
    entryId: localEntryId,
    crmProjectId,
    taskId: taskId || null,
    description: description || null,
    // No mode is a switch on the server, as before #400.
    ...(startMode === "add" ? { mode: "add" as const } : {}),
  });
  widgetDismissed = false;
  console.log(`[Main] timer.start (local, ${startMode}) — localEntryId=${localEntryId} project="${projectName || ""}" task="${taskName || ""}"`);
  pushStateToRenderer();
  syncWorker?.triggerSync();
  return { ok: true };
});

/** The Timer an IPC call names; without one (widget, v1 screens), the Timer they show. */
function timerFor(args: { entryId?: string } | undefined): string | null {
  const entryId = args?.entryId ?? store.getActiveEntryId();
  return entryId && store.getTimer(entryId) ? entryId : null;
}

ipcMain.handle("agent:timer-pause", async (_event, args?: { entryId?: string }) => {
  const entryId = timerFor(args);
  if (!entryId) return { ok: false, error: "No active timer" };
  if (store.getTimer(entryId)?.status !== "running") return { ok: true };

  const clientCommandId = randomUUID();
  store.pauseTimer(entryId);
  idlePausedEntryIds = forgetAwayPause(idlePausedEntryIds, entryId);
  queue.enqueueTimerCommand({ clientCommandId, type: "pause", entryId });
  pushStateToRenderer();
  syncWorker?.triggerSync();
  return { ok: true };
});

/** Resume a paused Timer, the latest one by default (IPC handler, tray, paused-reminder notification click). */
function resumeActiveTimer(entryId?: string): { ok: boolean; error?: string } {
  const target = entryId ?? store.getTimers().filter((t) => t.status === "paused").pop()?.entryId ?? null;
  if (stopPausedEntryFromPreviousDay("resume") && (!target || !store.getTimer(target))) {
    return {
      ok: false,
      error: "This timer was paused since a previous day and has been stopped. Start the task again.",
    };
  }
  if (!target || !store.getTimer(target)) return { ok: false, error: "No active timer" };
  if (store.getTimer(target)?.status !== "paused") return { ok: true };

  const clientCommandId = randomUUID();
  store.resumeTimer(target);
  idlePausedEntryIds = forgetAwayPause(idlePausedEntryIds, target);
  queue.enqueueTimerCommand({ clientCommandId, type: "resume", entryId: target });
  pushStateToRenderer();
  syncWorker?.triggerSync();
  return { ok: true };
}

ipcMain.handle("agent:timer-resume", async (_event, args?: { entryId?: string }) => resumeActiveTimer(args?.entryId));

/** Stop one Timer locally and queue the stop command. Shared by agent:timer-stop, stop-all and the previous-day stop. */
function stopActiveTimer(entryId: string): void {
  store.stopTimer(entryId);
  idlePausedEntryIds = forgetAwayPause(idlePausedEntryIds, entryId);
  queue.enqueueTimerCommand({ clientCommandId: randomUUID(), type: "stop", entryId });
  // The idle prompt is about the Timers that ran: it ends with the last one.
  if (idleFlow.active && store.getTimers().length === 0) {
    idleFlow.cancel();
    clearIdleActivityCheck();
    releaseIdleOnTop();
    mainWindow?.webContents.send("agent:idle-dismiss");
  }
  pushStateToRenderer();
  syncWorker?.triggerSync();
}

ipcMain.handle("agent:timer-stop", async (_event, args?: { entryId?: string }) => {
  const entryId = timerFor(args);
  if (!entryId) return { ok: false, error: "No active timer" };

  console.log(`[Main] timer.stop (local) — entry=${entryId}`);
  stopActiveTimer(entryId);
  return { ok: true };
});

/** Stop every Timer (#400): one stop command each. */
ipcMain.handle("agent:timer-stop-all", async () => {
  const entryIds = store.getTimers().map((t) => t.entryId);
  if (entryIds.length === 0) return { ok: false, error: "No active timer" };

  console.log(`[Main] timer.stop-all (local) — entries=${entryIds.join(",")}`);
  for (const entryId of entryIds) stopActiveTimer(entryId);
  return { ok: true };
});

/**
 * A paused entry must not survive into a new local day: stop it (same as agent:timer-stop).
 * Each paused Timer on its own (#400). The server records endTime = pause time for paused entries.
 * Returns true when an entry was stopped.
 */
function stopPausedEntryFromPreviousDay(reason: string): boolean {
  let stopped = false;
  for (const timer of store.getTimers()) {
    if (timer.status !== "paused") continue;
    const pausedSince = store.getPausedSince(timer.entryId);
    if (!pausedSince) continue;
    if (!pausedFromPreviousDay(pausedSince.getTime(), Date.now())) continue;

    stopActiveTimer(timer.entryId);
    console.log(`[Main] ${reason} — paused entry from a previous day stopped (entry=${timer.entryId})`);
    stopped = true;
  }
  return stopped;
}

/** Notify the Member when they are active while the timer sits paused. */
function checkPausedReminder(): void {
  if (store.getTimerStatus() !== "paused") return;
  const entryId = store.getActiveEntryId();
  if (!entryId) return;
  if (pausedForScreenshotPortal || !Notification.isSupported() || !activityWorker) return;

  if (stopPausedEntryFromPreviousDay("reminder")) return;

  const pausedSince = store.getPausedSince();
  const now = Date.now();
  if (!pausedReminderDue({
    pausedSinceMs: pausedSince ? pausedSince.getTime() : null,
    nowMs: now,
    lastReminderAtMs: lastPausedReminderAt,
    idleSeconds: activityWorker.getEffectiveIdleSeconds(),
    idlePromptOpen: idleFlow.active,
  })) return;

  lastPausedReminderAt = now;
  const name = store.getActiveTaskName() || store.getActiveProjectName() || "your task";
  const notification = new Notification({
    title: "Timer is paused",
    body: `You seem to be working but "${name}" is paused. Click to resume tracking.`,
    icon: appIconPath(),
  });
  notification.on("click", () => {
    resumeActiveTimer();
    showMainWindow();
  });
  notification.show();
  console.log(`[Main] paused-reminder shown (entry=${entryId})`);
}

/** Notify the Member when they are active while no timer runs (#351). Local only: never started, queued or synced. */
function checkNoTimerReminder(): void {
  if (!store.isPaired() || !activityWorker) return;
  const now = Date.now();
  // Running or paused counts as tracking: the stopped clock starts when it ends.
  const status = store.getActiveEntryId() ? store.getTimerStatus() : "stopped";
  if (status !== "stopped") noTimerStoppedSince = now;
  // Nothing to decide unless the preference is on and no timer runs: skip the idle read.
  const enabled = store.getNoTimerReminderEnabled();
  if (!enabled || status !== "stopped") {
    noTimerActiveSince = null;
    return;
  }
  const { seconds, reliable } = activityWorker.readIdle();
  noTimerActiveSince = nextActiveSince(noTimerActiveSince, seconds, now);

  if (!Notification.isSupported()) return;
  if (!noTimerReminderDue({
    enabled,
    timerStatus: status,
    stoppedSinceMs: noTimerStoppedSince,
    activeSinceMs: noTimerActiveSince,
    lastReminderAtMs: lastNoTimerReminderAt,
    nowMs: now,
    withinActiveHours: isWithinActiveHours(trackingPolicy, new Date(now)),
    blocked: idleFlow.active || pausedForScreenshotPortal,
    idleSourceReliable: reliable,
  })) return;

  lastNoTimerReminderAt = now;
  const notification = new Notification({
    title: "No timer running",
    body: "You seem to be working. Click to start tracking.",
    icon: appIconPath(),
  });
  notification.on("click", () => {
    showMainWindow();
    mainWindow?.webContents.send("agent:show-timer");
  });
  notification.show();
  console.log("[Main] no-timer reminder shown");
}

ipcMain.handle("agent:timer-state", () => {
  return store.getTimerState();
});

// ─── IPC: Widget ───

ipcMain.handle("widget:dismiss", () => {
  widgetDismissed = true;
  widgetWindow?.hide();
  console.log("[Widget] dismissed by user");
});

ipcMain.handle("widget:open-main", () => {
  console.log("[Widget] open-main requested");
  showMainWindow();
});

ipcMain.on("widget:move-window", (_event, x: number, y: number) => {
  widgetWindow?.setBounds({ x: Math.round(x), y: Math.round(y), width: WIDGET_WIDTH, height: WIDGET_HEIGHT });
});

ipcMain.handle("widget:get-window-pos", () => {
  return widgetWindow?.getPosition() ?? [0, 0];
});

ipcMain.handle("widget:reset-position", () => {
  if (!widgetWindow) return { ok: false };
  const { workArea } = screen.getPrimaryDisplay();
  const x = workArea.x + workArea.width - WIDGET_WIDTH - WIDGET_MARGIN;
  const y = workArea.y + workArea.height - WIDGET_HEIGHT - WIDGET_MARGIN;
  widgetWindow.setPosition(x, y);
  console.log("[Widget] position reset to default corner");
  return { ok: true };
});

// ─── IPC: Settings ───

/** Linux has no Electron login item: use an XDG autostart entry. AppImage runs from a temp mount, so point at the image. */
function linuxAutostartFile(): string {
  return linuxAutostartPath(process.env, os.homedir());
}

function getOpenAtLogin(): boolean {
  if (process.platform === "linux") return readLinuxOpenAtLogin(linuxAutostartFile());
  return app.getLoginItemSettings().openAtLogin;
}

function setOpenAtLogin(value: boolean): void {
  if (process.platform === "linux") {
    writeLinuxOpenAtLogin(linuxAutostartFile(), value, process.env.APPIMAGE || process.execPath);
    return;
  }
  app.setLoginItemSettings({ openAtLogin: value });
}

ipcMain.handle("settings:get-local-prefs", () => {
  return {
    openAtLogin: getOpenAtLogin(),
    isPackaged: app.isPackaged,
    appVersion: app.getVersion(),
  };
});

ipcMain.handle("settings:set-open-at-login", (_event, value: boolean) => {
  try {
    setOpenAtLogin(value);
  } catch (err) {
    console.error("[Settings] openAtLogin failed:", err);
    return { ok: false };
  }
  console.log(`[Settings] openAtLogin → ${value}`);
  return { ok: true };
});

ipcMain.handle("settings:copy-to-clipboard", (_event, text: string) => {
  clipboard.writeText(String(text));
  return { ok: true };
});

ipcMain.handle("settings:get-display-timezone", () => store.getDisplayTimezone());

ipcMain.handle("settings:get-no-timer-reminder", () => store.getNoTimerReminderEnabled());

ipcMain.handle("settings:set-no-timer-reminder", (_event, enabled: boolean) => {
  store.setNoTimerReminderEnabled(enabled === true);
  return { ok: true };
});

ipcMain.handle("settings:set-display-timezone", (_event, tz: string) => {
  const value = tz === 'utc' ? 'utc' : 'local';
  store.setDisplayTimezone(value);
  return { ok: true };
});

/**
 * Window size for the renderer that is actually running.
 *
 * The window is created at v1's portrait 680×780. The v2 rail layout is three
 * columns and needs a landscape window, but which UI boots is a renderer-side
 * decision (localStorage, then the DOCUFLOW_UI env var), so the renderer asks
 * for its own size once it knows. A window the user has already made big enough
 * is left where they put it.
 */
ipcMain.handle(
  "ui:set-window-layout",
  (
    _event,
    layout: {
      width: number;
      height: number;
      minWidth: number;
      minHeight: number;
      background?: string;
      /** 'app' when the renderer draws its own title bar. */
      chrome?: 'app' | 'native';
    },
  ) => {
    if (!mainWindow) return { ok: false };
    const { width, height, minWidth, minHeight, background, chrome } = layout;

    // Remembered for the next launch, because frame/transparent cannot change
    // on a live window. A UI switch therefore costs one restart.
    store.setUiMode(chrome === 'app' ? 'v2' : 'v1');

    // Only meaningful on an opaque window; setting it on a transparent one
    // would fill the corners we just cut.
    if (background && mainWindowChrome !== 'app') mainWindow.setBackgroundColor(background);

    mainWindow.setMinimumSize(minWidth, minHeight);
    const [w, h] = mainWindow.getSize();
    if (w < minWidth || h < minHeight) {
      mainWindow.setSize(width, height);
      mainWindow.center();
    }
    console.log(
      `[Main] ui.layout — renderer wants ${chrome ?? 'native'} chrome; ` +
      `this window was built ${mainWindowChrome}`,
    );
    // What this window is, not what the next one will be. `chromeApplied` is
    // the older, narrower question — "do I draw the buttons?" — kept for a
    // renderer hot-reloaded on top of a main process that predates the modes.
    return {
      ok: true,
      chrome: mainWindowChrome,
      chromeApplied: drawsWindowControls(mainWindowChrome),
    };
  },
);

// ─── IPC: window controls (frameless chrome) ───

ipcMain.handle("window:minimize", () => {
  mainWindow?.minimize();
  return { ok: true };
});

ipcMain.handle("window:toggle-maximize", () => {
  if (!mainWindow) return { ok: false, maximized: false };
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
  return { ok: true, maximized: mainWindow.isMaximized() };
});

/** Same as the frame's close button: the agent keeps running in the tray. */
ipcMain.handle("window:hide", () => {
  mainWindow?.hide();
  return { ok: true };
});

ipcMain.handle("window:is-maximized", () => ({ maximized: mainWindow?.isMaximized() ?? false }));

// ─── IPC: Screenshots ───

ipcMain.handle("agent:list-screenshots", async () => {
  try {
    const screenshotDir = path.join(app.getPath("userData"), "screenshots");
    if (!fs.existsSync(screenshotDir)) {
      return { ok: true, data: [] };
    }
    const files = await fs.promises.readdir(screenshotDir);
    const captureFiles = files.filter((f) => isCaptureFileName(f));
    const entries = await Promise.all(
      captureFiles.map(async (filename) => {
        const filePath = path.join(screenshotDir, filename);
        const stat = await fs.promises.stat(filePath);
        // Extract timestamp from filename "screenshot-<ms>.jpg" (or .png from older agents)
        const match = filename.match(/screenshot-(\d+)\.(?:png|jpg)$/);
        const timestampMs = match ? parseInt(match[1], 10) : stat.mtimeMs;
        // Read sidecar JSON for project context (non-fatal if missing)
        let projectName: string | null = null;
        let taskName: string | null = null;
        try {
          const sidecarPath = path.join(screenshotDir, filename.replace(/\.(?:png|jpg)$/, ".json"));
          if (fs.existsSync(sidecarPath)) {
            const raw = JSON.parse(await fs.promises.readFile(sidecarPath, "utf-8"));
            projectName = raw.projectName ?? null;
            taskName = raw.taskName ?? null;
          }
        } catch { /* ignore */ }
        return { filename, timestampMs, sizeKb: Math.round(stat.size / 1024), projectName, taskName };
      })
    );
    // Sort newest first
    entries.sort((a, b) => b.timestampMs - a.timestampMs);
    return { ok: true, data: entries };
  } catch (err: any) {
    console.error("[Main] list-screenshots failed:", err.message);
    return { ok: false, data: [] };
  }
});

ipcMain.handle("agent:read-screenshot", async (_event, filename: string) => {
  try {
    const screenshotDir = path.join(app.getPath("userData"), "screenshots");
    // Sanitise: only allow plain filenames (no path traversal)
    const safe = path.basename(filename);
    if (!isCaptureFileName(safe)) return { ok: false };
    const filePath = path.join(screenshotDir, safe);
    if (!fs.existsSync(filePath)) return { ok: false };
    const data = await fs.promises.readFile(filePath);
    return { ok: true, dataUrl: `data:${captureMimeFromName(safe)};base64,${data.toString("base64")}` };
  } catch (err: any) {
    console.error("[Main] read-screenshot failed:", err.message);
    return { ok: false };
  }
});

ipcMain.handle("agent:worked-period", async (_event, startIso: string, endIso: string) => {
  try {
    const total = await apiClient.getWorkedPeriod(new Date(startIso), new Date(endIso));
    return { ok: true, total };
  } catch {
    return { ok: false, total: 0 };
  }
});

ipcMain.handle("settings:get-org-policy", () => {
  if (!store.isPaired()) return null;
  return { ...trackingPolicy, status: trackingPolicyStatus };
});

ipcMain.handle("agent:get-worked-today", () => {
  return { ok: true, total: store.getWorkedTodaySeconds() };
});

ipcMain.handle("agent:today-breakdown", async () => {
  if (!store.isPaired()) return { ok: false, rows: [] };
  try {
    const rows = await apiClient.getTodayBreakdown();
    // Overlay live elapsed for each active Timer onto its matching row (#400: a
    // Task counts its time in full, Simultaneous Time included).
    for (const timer of store.getTimerState().timers) {
      const activeRow = timer.taskId ? rows.find((r) => r.taskId === timer.taskId) : undefined;
      if (activeRow) {
        (activeRow as any).activeSeconds = timer.elapsedToday;
      } else {
        // No row yet, or a Timer with no task: its own row
        rows.push({
          projectName: timer.projectName ?? "Unknown Project",
          taskId: timer.taskId,
          taskName: timer.taskName,
          stoppedSeconds: 0,
          activeSeconds: timer.elapsedToday,
        } as any);
      }
    }
    return { ok: true, rows };
  } catch (err: any) {
    return { ok: false, rows: [], error: err.message };
  }
});

// ─── Idle / break UX ───

/** Tracks whether a global-input callback is registered on activityWorker (for cleanup). */
let idleActivityCheckActive = false;

function clearIdleActivityCheck(): void {
  if (idleActivityCheckActive) {
    activityWorker?.setIdleInputCallback(null);
    idleActivityCheckActive = false;
  }
}

function enqueueTimerCommands(...drafts: TimerCommandDraft[]): void {
  for (const draft of drafts) {
    queue.enqueueTimerCommand({ clientCommandId: randomUUID(), ...draft });
  }
}

/** Idle pause and prompt (lib/idleFlow.ts); these ports are its only reach into the app. */
const idleFlow = new IdleFlow({
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  timerStatus: () => (store.getActiveEntryId() ? store.getTimerStatus() : "stopped"),
  pauseAt: (at) => {
    // Every running Timer pauses where the idle time began (ADR-0031); closing
    // the sessions at `at` keeps the idle time out of Worked Today.
    const paused = store.pauseRunningTimers(at);
    if (paused.length === 0) return;
    idlePausedEntryIds = paused;
    enqueueTimerCommands(...paused.map((entryId) => pauseCommandAt(entryId, at)));
    syncWorker?.triggerSync();
    pushStateToRenderer();
  },
  dropIdleSince: (at) => {
    // The server is told too: for each running Timer, a pause where the idle
    // time began and a resume now, so both totals agree (#333).
    const dropped = store.pauseRunningTimers(at);
    if (dropped.length === 0) return;
    store.resumeTimers(dropped);
    enqueueTimerCommands(...dropped.flatMap((entryId) => droppedIdleCommands(entryId, at)));
    syncWorker?.triggerSync();
    pushStateToRenderer();
  },
  resume: () => resumeTimerAfterIdle(),
  stopAt: (at) => stopTimerAfterIdle(at),
  showPrompt: (payload) => {
    raiseForIdlePrompt();
    mainWindow?.webContents.send("agent:idle-prompt", payload);
    watchForReturnFromIdle();
  },
  dismissPrompt: () => dismissIdlePrompt(),
  log: (message) => console.log(`[Main] ${message}`),
});

/** "I'm back": resume the Timers the idle pause stopped, not one paused by hand (#400). */
function resumeTimerAfterIdle(): void {
  // None recorded (a stale prompt): the latest paused Timer, as before.
  const latestPaused = store.getTimers().filter((t) => t.status === "paused").pop()?.entryId;
  const awayPaused = awayResumeTargets(idlePausedEntryIds, store.getTimers());
  const entryIds = awayPaused.length > 0 ? awayPaused : latestPaused ? [latestPaused] : [];
  idlePausedEntryIds = [];
  const resumed = store.resumeTimers(entryIds);
  if (resumed.length === 0) return;
  enqueueTimerCommands(...resumed.map((entryId) => ({ type: "resume" as const, entryId })));
  pushStateToRenderer();
  syncWorker?.triggerSync();
}

/** "I'm not working": stop every Timer, each closed where the idle time began (#400). */
function stopTimerAfterIdle(at: Date): void {
  idlePausedEntryIds = [];
  const stopped = store.stopAllTimers(at);
  if (stopped.length === 0) return;
  enqueueTimerCommands(...stopped.map((entryId) => stopCommandAt(entryId, at)));
  pushStateToRenderer();
  syncWorker?.triggerSync();
}

function dismissIdlePrompt(): void {
  clearIdleActivityCheck();
  releaseIdleOnTop();
  mainWindow?.webContents.send("agent:idle-dismiss");
}

/**
 * Pause the timer when the system sleeps or the screen is locked.
 * The pause goes to the server too, effective when the machine slept or locked
 * (or where an idle countdown began); see
 * docs/adr/0030-date-away-and-idle-pauses-when-the-member-left.md.
 * Wake still leaves the Timer paused until the Member resumes.
 */
function pauseTimerForSystemAway(reason: string): void {
  const entryIds = store.getRunningEntryIds();
  const at = pauseForSystemAway({
    now: () => new Date(),
    timerStatus: () => store.getTimerStatus(),
    activeEntryId: () => store.getActiveEntryId(),
    // Every running Timer pauses, one dated command each (ADR-0031).
    runningEntryIds: () => store.getRunningEntryIds(),
    cancelIdle: () => {
      const idleSince = idleFlow.cancel();
      clearIdleActivityCheck();
      releaseIdleOnTop();
      mainWindow?.webContents.send("agent:idle-dismiss");
      return idleSince;
    },
    pauseLocally: (pausedAt) => store.setTimerPaused(pausedAt),
    enqueue: (draft) => enqueueTimerCommands(draft),
  });
  if (!at) return;
  // Remembered like an idle pause, so one resume brings back every Timer the
  // sleep or lock paused, and none the Member had paused by hand (ADR-0031).
  idlePausedEntryIds = entryIds;
  syncWorker?.triggerSync();
  pushStateToRenderer();
  console.log(`[Main] ${reason} — timers paused at ${at.toISOString()} (entries=${entryIds.join(",")})`);
}

/** Bring mainWindow above all other windows for the duration of the idle prompt. */
function raiseForIdlePrompt(): void {
  if (!mainWindow) return;
  mainWindow.setAlwaysOnTop(true, "screen-saver"); // highest level on Windows/macOS
  mainWindow.showInactive();                        // make visible without stealing keyboard focus
  mainWindow.moveTop();                             // ensure z-order
  console.log("[Main] idle — window raised to top");
}

/** Restore normal z-order after the idle prompt is resolved. */
function releaseIdleOnTop(): void {
  if (!mainWindow) return;
  mainWindow.setAlwaysOnTop(false);
  console.log("[Main] idle — alwaysOnTop released");
}

/**
 * While the idle prompt is up, a keydown/mousedown outside the agent window
 * counts as "I'm back", matching Time Doctor behaviour. Input inside the window
 * is left to the prompt's own buttons.
 */
function watchForReturnFromIdle(): void {
  clearIdleActivityCheck();
  if (!activityWorker) return;
  idleActivityCheckActive = true;
  activityWorker.setIdleInputCallback((payload: IdleGlobalInputPayload) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (payload.kind === "mousedown") {
        const b = mainWindow.getBounds();
        const { x, y } = payload;
        if (x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height) {
          return false; // click inside agent window — handled by modal buttons
        }
      }
      if (payload.kind === "keydown" && mainWindow.isFocused()) {
        return false; // key while window is focused — handled by modal
      }
    }
    idleActivityCheckActive = false;
    console.log("[Main] idle.globalActivity — Member is back (outside agent window / key while unfocused)");
    if (!idleFlow.memberBack()) dismissIdlePrompt();
    return true;
  });
}

/**
 * Called by ActivityWorker when input has stopped for the Idle timeout while
 * the Timer runs. The Timer pauses either way; the Tracking Policy decides
 * whether the Member is asked first (lib/idleFlow.ts).
 */
function handleIdleUx(idleSeconds: number): void {
  const outcome = idleFlow.onIdleTimeout(idleSeconds, trackingPolicy);
  console.log(
    `[Main] handleIdleUx — idleSeconds=${idleSeconds} timerStatus=${store.getTimerStatus()} ` +
    `prompt=${trackingPolicy.idlePromptEnabled} outcome=${outcome}`
  );
}

/** Renderer: "I'm back", or input outside the prompt card. */
ipcMain.handle("agent:idle-resume", () => {
  if (!idleFlow.memberBack()) {
    // No prompt in flight (a stale overlay): resume a paused Timer as before.
    if (store.getTimerStatus() === "paused") resumeTimerAfterIdle();
    dismissIdlePrompt();
  }
  return { ok: true };
});

/** Renderer: "I'm not working" — stop the Timer where the idle time began. */
ipcMain.handle("agent:idle-break", () => {
  if (!idleFlow.memberNotWorking()) {
    const status = store.getTimerStatus();
    if (status === "paused" || status === "running") stopTimerAfterIdle(new Date());
    dismissIdlePrompt();
  }
  return { ok: true };
});

// ─── Auto-resume from offline queue ───

/**
 * Restore timer running/paused state on restart.
 *
 * Called after reconcileOrphanSessions() which already closed open sessions.
 * Uses the pending queue intent when commands are still waiting to sync (offline case),
 * or falls back to the persisted timerStatus when the queue is empty (normal case:
 * commands already synced before shutdown but timer was still active).
 */
function autoResumeFromQueue(): void {
  // Each Timer on its own (#400).
  for (const timer of store.getTimers()) {
    // Use pending queue intent when available (offline case — commands not yet synced).
    // Fall back to the persisted status when the queue is empty, which is the common
    // case after a clean PC restart: the start command already synced before shutdown,
    // leaving the queue empty, but the timer was still active.
    const queueIntent = queue.getTimerIntent(timer.entryId);
    const intent = queueIntent !== "stopped" ? queueIntent : timer.status;

    if (intent === "running") {
      // Create a fresh session starting now — the PC-off gap is excluded because
      // reconcileOrphanSessions() already closed the previous session at lastActivityAt.
      store.resumeTimer(timer.entryId);
      console.log(`[Main] timer.autoResume (running) — entry=${timer.entryId}`);
    } else if (intent === "paused") {
      // The last command was pause — no open sessions to reconcile. Just restore status.
      store.pauseTimer(timer.entryId);
      console.log(`[Main] timer.autoResume (paused) — entry=${timer.entryId}`);
    }
  }
}

// ─── Single instance ───
// The lock itself is taken before AgentStore opens. This handler runs on the
// instance that already holds it, when another launch calls requestSingleInstanceLock.

app.on("second-instance", (_event, _argv, _cwd, additionalData) => {
  const incoming =
    additionalData &&
    typeof additionalData === "object" &&
    "apiBase" in additionalData &&
    typeof (additionalData as { apiBase?: unknown }).apiBase === "string"
      ? (additionalData as { apiBase: string }).apiBase
      : "";
  if (incoming && incoming !== API_BASE) {
    console.warn(
      `[Main] refused a second instance that wanted API_BASE=${incoming}; this process stays on ${API_BASE}`,
    );
    return;
  }
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    showMainWindow();
  }
});

// ─── App lifecycle ───

app.whenReady().then(() => {
  initLogger();

  // Print test overrides in the very first log output so env propagation is
  // confirmed before any worker starts. If these lines are absent the vars
  // are not visible to the Electron process (shell scope issue, not a code bug).
  const _testIdleMin = process.env.DOCUFLOW_TEST_IDLE_TIMEOUT_MINUTES;
  const _testCapture = process.env.DOCUFLOW_TEST_CAPTURE_INTERVAL_SECONDS;
  const _testDayRollover = process.env.DOCUFLOW_TEST_DAY_ROLLOVER_SECONDS;
  if (_testIdleMin || _testCapture || _testDayRollover) {
    console.log(
      "[Main] TEST OVERRIDES:" +
      (_testIdleMin ? ` IDLE_TIMEOUT_MINUTES=${_testIdleMin}` : "") +
      (_testCapture ? ` CAPTURE_INTERVAL_SECONDS=${_testCapture}` : "") +
      (_testDayRollover ? ` DAY_ROLLOVER_SECONDS=${_testDayRollover}` : "")
    );
  } else {
    console.log("[Main] No test overrides detected (DOCUFLOW_TEST_* vars not set)");
  }

  Menu.setApplicationMenu(null);
  store.setClientVersion(app.getVersion());

  // Enable OS autostart once, on the first packaged run (avoids polluting dev registry);
  // afterwards the user's choice in Settings stands.
  if (app.isPackaged) {
    try {
      applyOpenAtLoginDefault(store, setOpenAtLogin);
    } catch (err) {
      console.error("[Main] openAtLogin default failed:", err);
    }
  }

  // Close any sessions that were left open by a crash or force-quit.
  // Must run before autoResumeFromQueue() so getElapsedSeconds() starts from a clean state.
  store.reconcileOrphanSessions();

  // Restore timer running/paused state from any pending offline commands.
  // Must run before startWorkers() so the renderer gets the correct status on first push.
  autoResumeFromQueue();
  stopPausedEntryFromPreviousDay("startup");

  createTray();
  mainWindow = createMainWindow();

  if (store.isPaired()) {
    const email = store.getUserEmail() ?? "unknown";
    console.log(`[Main] session.restore.start — user=${email}`);
    startWorkers();
    // Sync timer state from server on startup, then always push to renderer.
    // If the device was revoked while offline, ensureAccessToken fires onRevoke
    // (handleDeviceRevoked) which clears session and pushes unpaired state.
    refreshAgentTimerPolicy()
      .then(() => syncTimerFromServer())
      .then(() => refreshWorkedTodayServerBase())
      .then(() => {
        console.log("[Main] session.restore.success");
      })
      .catch((err: any) => {
        console.warn(`[Main] session.restore.failed: ${(err as Error).message}`);
        // onRevoke already called by ApiClient for permanent failures (401/403).
        // Transient network errors are non-fatal — workers will retry.
      })
      .finally(() => pushStateToRenderer());
  }
});

app.on("window-all-closed", () => {
  // Keep app running in tray — window hides on close, not quits
});

app.on("activate", () => {
  showMainWindow();
});

app.on("before-quit", () => {
  stopWorkers();
  queue.close();
  clearInstanceRecord();
});
