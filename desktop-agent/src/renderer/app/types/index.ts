import type { ChromeMode } from '../../../lib/windowChrome';
import type { IdlePromptPayload } from '../../../lib/idleFlow';
import type { TrackingPolicy, TrackingPolicyStatus } from '../../../lib/trackingPolicy';
import type { UpdateRequired } from '../../../lib/agentProtocol';

export type { IdlePromptPayload };
export type DeviceTrackingPolicy = TrackingPolicy & { status: TrackingPolicyStatus };

export interface Project {
  id: string;
  name: string;
}

export interface Task {
  id: string;
  name: string;
  crmProjectId: string;
  durationToday?: number;
}

export type TimerStatus = 'running' | 'paused' | 'stopped';

/** One active Timer (#400). Up to three run at once when the Tracking Policy allows it. */
export interface ActiveTimerState {
  entryId: string;
  status: 'running' | 'paused';
  crmProjectId: string | null;
  projectName: string | null;
  taskName: string | null;
  taskId: string | null;
  description: string | null;
  elapsed: number;
  elapsedToday: number; // the task counts its time in full, Simultaneous Time included
}

export interface TimerState {
  status: TimerStatus;
  elapsed: number;      // total entry elapsed (unclamped) — for server reconciliation
  elapsedToday: number; // entry elapsed clamped to current local day — use this for UI display
  workedToday: number;  // Worked Time today, counted once however many Timers ran (all devices)
  /** The part of workedToday during which two or more Timers ran (#400). */
  simultaneousToday?: number;
  thisSession: number;  // total tracked since this app launch (all tasks, not day-scoped)
  dayKey: string;       // local calendar day or synthetic test-day key (midnight rollover detection)
  entryId: string | null;
  taskId: string | null;
  projectName: string | null;
  taskName: string | null;
  description: string | null;
  /** Every active Timer, oldest first; the fields above describe the latest running one (#400). */
  timers?: ActiveTimerState[];
}

export interface AgentState {
  isPaired: boolean;
  deviceName: string | null;
  userEmail: string | null;
  apiHost: string | null;
  apiBase: string | null;
  apiBaseSource: string | null;
  timer: TimerState;
  /** False when the Workspace's Plan has no Tasks: the timer tracks the Project itself (#299). */
  timerRequiresTask?: boolean;
  /** The Tracking Policy lets this Member run up to three Timers at once (#400). */
  simultaneousTimersEnabled?: boolean;
  /** Set when the server refused this agent's protocol version (#398). */
  updateRequired?: (UpdateRequired & { downloadUrl: string | null }) | null;
}

export interface RecentTask {
  crmProjectId: string;
  taskId: string | null;
  taskName: string | null;
  projectName: string;
  description: string | null;
}

export type AppPage = 'timer' | 'activity' | 'screenshots' | 'settings';

export interface BreakdownRow {
  projectName: string;
  taskId: string | null;
  taskName: string | null;
  stoppedSeconds: number;
  activeSeconds?: number; // only on an active Timer's row: its own seconds, stoppedSeconds not included
}

export interface AgentBridge {
  getState: () => Promise<AgentState>;
  login: (data: { pairingCode: string }) => Promise<{ ok: boolean; error?: string }>;
  unpair: () => Promise<{ ok: boolean }>;
  getProjects: () => Promise<{ ok: boolean; data: Project[]; error?: string }>;
  /** Answers for any project that exists, listed or not; 404s on one that does not. */
  getTasks: (data: { crmProjectId: string }) => Promise<{ ok: boolean; data: Task[]; error?: string }>;
  /** Creates a CRM project on the server — it appears in the web app too. */
  createProject: (data: { name: string }) => Promise<{ ok: boolean; data?: Project; error?: string }>;
  createTask: (data: { crmProjectId: string; name: string }) => Promise<{ ok: boolean; data?: Task; error?: string }>;
  timerStart: (data: {
    crmProjectId: string;
    taskId?: string;
    taskName?: string;
    projectName: string;
    description?: string;
    taskDurationToday?: number; // seeds elapsedToday immediately, avoids 0→jump on restart
    /** `add` keeps the other Timers; absent or `switch` stops them (#400). */
    mode?: 'add' | 'switch';
  }) => Promise<{ ok: boolean; entry?: any; error?: string }>;
  /** Without an entry id: the Timer the screen shows. */
  timerPause: (data?: { entryId?: string }) => Promise<{ ok: boolean; error?: string }>;
  timerResume: (data?: { entryId?: string }) => Promise<{ ok: boolean; error?: string }>;
  timerStop: (data?: { entryId?: string }) => Promise<{ ok: boolean; error?: string }>;
  /** Stop every Timer (#400). Optional: absent from a preload before it. */
  timerStopAll?: () => Promise<{ ok: boolean; error?: string }>;
  /** The server refused a start; its Timer is already gone (#400). */
  onTimerRefused?: (cb: (data: { message: string }) => void) => () => void;
  timerState: () => Promise<TimerState>;
  openExternal: (url: string) => void;
  checkUpdate: () => Promise<{
    ok: boolean;
    updateAvailable?: boolean;
    currentVersion: string;
    latestVersion?: string;
    downloadUrl?: string;
    error?: string;
  }>;
  getWorkedToday: () => Promise<{ ok: boolean; total: number }>;
  idleBreak: () => Promise<{ ok: boolean }>;
  idleResume: () => Promise<{ ok: boolean; error?: string }>;
  onIdlePrompt: (cb: (data: IdlePromptPayload) => void) => () => void;
  onIdleDismiss: (cb: () => void) => () => void;
  onShowTimer: (cb: () => void) => () => void;
  getTodayBreakdown: () => Promise<{ ok: boolean; rows: BreakdownRow[]; error?: string }>;
  onLoginProgress: (cb: (data: { message: string }) => void) => () => void;
  onStateUpdate: (cb: (state: any) => void) => void;
  getLocalPrefs: () => Promise<{ openAtLogin: boolean; isPackaged: boolean; appVersion: string }>;
  setOpenAtLogin: (value: boolean) => Promise<{ ok: boolean }>;
  resetWidgetPosition: () => Promise<{ ok: boolean }>;
  /**
   * Ask the main process for the window size this UI needs. Optional: v1 never
   * calls it and keeps the portrait window the app is created with.
   */
  setWindowLayout?: (layout: {
    width: number;
    height: number;
    minWidth: number;
    minHeight: number;
    /** Pre-paint fill. Ignored on a transparent window. */
    background?: string;
    /** 'app' when this UI draws its own title bar; remembered for next launch. */
    chrome?: 'app' | 'native';
    /**
     * `chrome` is the request; `chrome` in the answer is what the window was
     * actually built with, which the main process decides per platform. Absent
     * from a main process that predates the modes — `chromeApplied` then says
     * whether this UI draws the window buttons.
     */
  }) => Promise<{ ok: boolean; chrome?: ChromeMode; chromeApplied?: boolean }>;

  /* Window controls. Present only in builds whose preload exposes them, and
     only meaningful when the window was created without a native frame. */
  windowMinimize?: () => Promise<{ ok: boolean }>;
  windowToggleMaximize?: () => Promise<{ ok: boolean; maximized: boolean }>;
  windowHide?: () => Promise<{ ok: boolean }>;
  windowIsMaximized?: () => Promise<{ maximized: boolean }>;
  onWindowMaximizedChange?: (cb: (maximized: boolean) => void) => () => void;
  copyToClipboard: (text: string) => Promise<{ ok: boolean }>;
  getDisplayTimezone: () => Promise<'local' | 'utc'>;
  setDisplayTimezone: (tz: 'local' | 'utc') => Promise<{ ok: boolean }>;
  getNoTimerReminder: () => Promise<boolean>;
  setNoTimerReminder: (enabled: boolean) => Promise<{ ok: boolean }>;
  getWorkedPeriod: (startIso: string, endIso: string) => Promise<{ ok: boolean; total: number }>;
  /** Tracking Policy in force on this Device and where it came from; null when not paired. */
  getOrgPolicy: () => Promise<DeviceTrackingPolicy | null>;
  listScreenshots: () => Promise<{
    ok: boolean;
    data: Array<{ filename: string; timestampMs: number; sizeKb: number; projectName: string | null; taskName: string | null }>;
  }>;
  readScreenshot: (filename: string) => Promise<{ ok: boolean; dataUrl?: string }>;
}

declare global {
  interface Window {
    agentBridge: AgentBridge;
  }
}

export function formatTime(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return [h, m, s].map((v) => String(v).padStart(2, '0')).join(':');
}

/** Format as "Xh MMm" — used for Worked Today (no seconds) */
export function formatWorkedToday(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return `${h}h ${String(m).padStart(2, '0')}m`;
}
