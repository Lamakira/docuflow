import { dossierFileDestination } from "./fileViewer";
import { budgetedHoursTotal, formatHours, memberInitials, memberName, projectHref } from "./today";
import { DOSSIER_TAB_IDS, DOSSIER_TAB_LABEL, activityTabHref, dossierDocumentHref, type DossierTabId } from "./presentation";
import { projectStatusColor } from "./palette";
import { isDeliveryProject, isWonStatus, projectStatusFromCombined } from "@shared/projectLifecycle";
import { opportunityHref } from "./opportunities";
import { clientHref } from "./clients";
import { projectDocumentHref } from "./library";
import {
  budgetLabel,
  projectBudgetDraft,
  projectBudgetPercent,
  projectDatesDraft,
  projectStatusChoices,
  projectStatusMovable,
  type ProjectBudgetDraft,
  type ProjectDatesDraft,
} from "./projects";
import { taskStatusLabel } from "./tasks";
import { MONTHS } from "./dates";

export type DossierPerson = {
  id?: string;
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
};

export type DossierProject = {
  id: string;
  projectStatus: string;
  // The combined lifecycle as HTTP returns it: what a write sends, and what decides whether the status can move.
  status?: string | null;
  projectType: string | null;
  budgetedHours: number | null;
  budgetedMinutes?: number | null;
  /** Seconds of every Member's Time Entries on the Project: what the budget is consumed by (F44). */
  trackedSeconds?: number | null;
  updatedAt?: Date | string | null;
  startDate?: Date | string | null;
  dueDate?: Date | string | null;
  documentationEnabled?: number | null;
  /** Holds documentation and nothing else: made from Project Documentation (F60). */
  isDocumentationOnly?: number | null;
  project?: { id: string; name: string; description?: string | null } | null;
  client?: {
    id?: string;
    name: string;
    contacts?: Array<{ id: string; name: string; role?: string | null }>;
  } | null;
  assignee?: DossierPerson | null;
  members?: Array<{ user?: DossierPerson | null }>;
};

export type DossierTask = {
  id: string;
  name: string;
  status: string;
  createdAt?: Date | string | null;
  updatedAt?: Date | string | null;
};

export type DossierDocument = {
  id: string;
  title: string;
  updatedAt: Date | string | null;
  projectId?: string;
  access?: string | null;
  parentId?: string | null;
  position?: number | null;
};

/** One row of `crm_project_stage_history`; the status columns hold the combined lifecycle. */
export type DossierStageChange = {
  id: string;
  fromStatus: string | null;
  toStatus: string;
  changedAt: Date | string | null;
  changedBy?: DossierPerson | null;
};

export type DossierTag = {
  id: string;
  name: string;
  color: string;
};

export type DossierDailyUpdate = {
  id: string;
  whatHappened?: string | null;
  whatWasDone?: string | null;
  nextSteps?: string | null;
  blockageType?: string | null;
  waitingOnClient?: boolean;
  updateDate?: Date | string | null;
  createdAt?: Date | string | null;
  user?: DossierPerson | null;
};

export type DossierScreenshot = {
  id: string;
  capturedAt: Date | string | null;
  userId: string;
  deletedAt?: Date | string | null;
  entryIdleTime?: number | null;
  imagePurgedAt?: Date | string | null;
};

export type DossierTimeEntry = {
  id: string;
  duration: number;
  startTime: Date | string | null;
  userId: string;
  taskId?: string | null;
  status: string;
  description?: string | null;
  user?: DossierPerson | null;
};

export type DossierFile = {
  id: string;
  title: string;
  updatedAt: Date | string | null;
  access?: string | null;
  href?: string;
};

/** `file` leaves the app to open the object; `app` is a v2 route; `none` has no destination. */
export type DossierReminderRow = {
  id: string;
  title: string;
  note: string | null;
  due: string;
  status: string;
  done: boolean;
  canComplete: boolean;
  canReopen: boolean;
  draft: { title: string; note: string; dueAt: string };
  deleteConsequence: string;
};

export type DossierFileRow = {
  id: string;
  title: string;
  meta: string;
  href: string;
  target: "file" | "app" | "none";
};

export type DossierReminder = {
  id: string;
  title: string;
  note?: string | null;
  dueAt: Date | string;
  status: string;
  notified?: number | null;
  taskId?: string | null;
};

export type DossierNote = {
  id: string;
  content: string;
  createdAt?: Date | string | null;
  audioUrl?: string | null;
  audioRecordingId?: string | null;
  transcriptStatus?: string | null;
  audioTranscript?: string | null;
  attachments?: string | null;
  createdById?: string | null;
  createdBy?: DossierPerson | null;
};

export type DossierInput = {
  /** The Workspace's Clients, for the Client picker in Settings (F39). */
  clients?: Array<{ id: string; name: string }>;
  now: Date;
  currentUserId: string;
  tab: DossierTabId;
  /** The page the Documentation tab opens (#307). */
  documentId?: string | null;
  /** The reader is the Owner or an Administrator, who alone may delete a Project. */
  canDeleteProject?: boolean;
  project: DossierProject | null;
  tasks: DossierTask[];
  documents: DossierDocument[];
  dailyUpdate: DossierDailyUpdate | null;
  dailyUpdateCapabilityMiss: boolean;
  ownerName: string | null;
  monthSeconds: number;
  screenshots: DossierScreenshot[];
  /** How many screenshots the Project holds; `screenshots` is only the page fetched (F48). */
  screenshotTotal?: number | null;
  users: Array<DossierPerson & { id: string }>;
  trackingTaskId: string | null;
  /** The reader's Timer is already running on this Project, with or without a Task. */
  timerRunningHere?: boolean;
  clientActiveProjectCount: number;
  timeEntries: DossierTimeEntry[];
  dailyUpdates: DossierDailyUpdate[];
  files: DossierFile[];
  /** Files uploaded to the Project itself, listed on the Files tab beside the note Files (F51). */
  projectFileCount?: number;
  reminders: DossierReminder[];
  notes: DossierNote[];
  stageHistory: DossierStageChange[];
  /** The Tags attached to this Project. */
  tags: DossierTag[];
  /** The Workspace's whole Tag vocabulary. */
  workspaceTags: DossierTag[];
};

export type DossierTab = {
  id: DossierTabId;
  label: string;
  href: string;
  count: string | null;
  active: boolean;
};

/**
 * What an empty Dossier tab offers (#277): `focus` moves to the tab's own add
 * field, `compose` opens the tab's New dialog, `link` goes
 * to the surface that holds the add, and the other two are the page's own
 * Start Timer and New Document.
 */
export type DossierEmptyAction =
  | { kind: "focus"; label: string; target: string }
  | { kind: "compose"; label: string }
  | { kind: "link"; label: string; href: string }
  | { kind: "start-timer"; label: string }
  | { kind: "new-document"; label: string };

export type DossierEmptyState = {
  title: string;
  copy: string;
  action: DossierEmptyAction | null;
};

export type DossierSettingRow = {
  label: string;
  value: string;
  /** Drawn as a status chip; `swatch` is its board colour, when it has one. */
  chip?: boolean;
  swatch?: string;
  /** The date this row sets with the date picker (#307). */
  date?: keyof ProjectDatesDraft;
  /** The choice this row saves at once (F39); `value` then reads as the current choice's label. */
  picker?: DossierSettingPicker;
};

export type DossierSettingPicker = {
  /** The `PATCH /api/crm/projects/:id` field a pick sets. */
  field: "clientId" | "projectType";
  /** The chosen option's value; empty when nothing is chosen yet. */
  value: string;
  /** Shown while nothing is chosen. */
  placeholder?: string;
  options: Array<{ value: string; label: string }>;
};

/** The tabs of a documentation-only Dossier. */
const DOCUMENTATION_ONLY_TABS: readonly DossierTabId[] = ["documents", "files", "settings"];

export const PROJECT_TYPE_CHOICES = [
  { value: "one_time", label: "One-time" },
  { value: "monthly", label: "Monthly" },
  { value: "hourly_budget", label: "Hourly" },
];

/** The fields the New dialogs focus first; the Tasks tab's opens in the New Task dialog (#307). */
export const DOSSIER_FIELD = {
  taskName: "df-dossier-task-name",
  note: "df-dossier-note",
  reminderTitle: "df-dossier-reminder-title",
} as const;

export type DossierTaskRow = {
  id: string;
  title: string;
  done: boolean;
  flag: "TIMER RUNNING" | "BLOCKED" | null;
  meta: string;
  status: string;
  statusValue: string;
};

export type DossierModel = {
  missing: boolean;
  /** No status, budget, Timer or Tasks, and three tabs (F60). */
  documentationOnly: boolean;
  tab: DossierTabId;
  tabIsPlaceholder: boolean;
  identity: {
    clientLabel: string | null;
    /** The Client record the label links to (F50). */
    clientHref: string | null;
    kindLabel: string;
    title: string;
    status: string;
    statusColor: string;
    statusValue: string;
    statusOptions: Array<{ value: string; label: string }>;
    statusMovable: boolean;
    lead: { name: string; initials: string; self: boolean } | null;
    team: Array<{ name: string; initials: string }>;
    updatedLabel: string | null;
    tags: DossierTag[];
  } | null;
  stats: {
    budgetPercent: number | null;
    /** Every Member's tracked time on the Project, all time (F44). */
    tracked: string;
    /** Reads on from `tracked`: `of <budget> budget`, or the month's tracked time without a budget. */
    trackedSub: string;
    showFinance: false;
  };
  tabs: DossierTab[];
  nextActions: {
    openCount: number;
    blockedCount: number;
    rows: DossierTaskRow[];
    empty: boolean;
    emptyCopy: string;
    emptyState: DossierEmptyState;
  };
  tasks: {
    /** Every Task not archived, done ones included; Next actions holds the open ones only (F49). */
    rows: DossierTaskRow[];
    empty: boolean;
    emptyCopy: string;
    emptyState: DossierEmptyState;
    assignees: Array<{ id: string; name: string }>;
    /** The New Task dialog's description: who this Project is assigned to (#307). */
    assignment: string;
  };
  time: {
    rows: Array<{
      id: string;
      when: string;
      who: string;
      task: string;
      duration: string;
      status: string;
    }>;
    /** The listed entries summed, formatted like a row's duration (F51). */
    total: string;
    empty: boolean;
    emptyCopy: string;
    emptyState: DossierEmptyState;
  };
  updates: {
    kind: "empty" | "records" | "refusal";
    copy: string;
    emptyState: DossierEmptyState;
    rows: Array<{
      id: string;
      prose: string | null;
      blocker: string | null;
      meta: string | null;
    }>;
  };
  files: {
    rows: DossierFileRow[];
    /** Note Files plus uploaded Project Files: the tab count and the card chip (F51). */
    count: number;
    empty: boolean;
    emptyCopy: string;
    emptyState: DossierEmptyState;
  };
  reminders: {
    rows: DossierReminderRow[];
    empty: boolean;
    emptyCopy: string;
    emptyState: DossierEmptyState;
  };
  notes: {
    /** `canChange`: only its author deletes a note (#310). */
    rows: Array<{ id: string; content: string; meta: string; audioUrl: string | null; audioRecordingId: string | null; transcriptStatus: string | null; audioTranscript: string | null; deleteConsequence: string; canChange: boolean }>;
    empty: boolean;
    emptyCopy: string;
    emptyState: DossierEmptyState;
  };
  /** Settings as labelled groups (#277), each one a card of its own. */
  settings: {
    identity: DossierSettingRow[];
    lifecycle: { rows: DossierSettingRow[]; note: string };
    /** START and DUE as the date pickers hold them (#307). */
    dates: ProjectDatesDraft;
    budget: {
      draft: ProjectBudgetDraft;
      saved: { budgetedHours: number | null; budgetedMinutes: number };
      consumed: string;
    };
    lead: { id: string; name: string } | null;
    members: Array<{ id: string; name: string }>;
    /** Rows in `project_members`, each one a member a reader could take off. */
    memberRows: Array<{ id: string; name: string; self: boolean; action: string; consequence: string }>;
    documentationEnabled: boolean;
    documentation: { row: DossierSettingRow; copy: string; action: string };
    /** Only the Owner and Administrators see the Danger zone. */
    canDelete: boolean;
    deleteConsequence: string;
  };
  history: {
    rows: Array<{
      id: string;
      from: string | null;
      fromColor: string | null;
      to: string;
      toColor: string;
      when: string;
      who: string;
      /** How long the Project sat in `to` — until the next change, or until now. */
      held: string;
    }>;
    empty: boolean;
    emptyCopy: string;
    emptyState: { title: string; copy: string };
  };
  tags: {
    vocabulary: Array<DossierTag & { attached: boolean; deleteConsequence: string }>;
    emptyCopy: string;
  };
  dailyUpdate: {
    kind: "empty" | "record" | "refusal";
    copy: string;
    prose: string | null;
    blocker: string | null;
    meta: string | null;
  };
  evidence: {
    tiles: Array<{ id: string; kind: "screenshot" | "idle"; caption: string; imageKept: boolean }>;
    /** Every screenshot on the Project, not the page fetched (F48). */
    total: number;
    /** The Activity page filtered to this Project, offered when there are more than the tiles. */
    allHref: string | null;
    empty: boolean;
    emptyCopy: string;
    emptyState: DossierEmptyState;
    footnote: string;
  };
  budgetTime: {
    consumedLabel: string;
    percent: number | null;
    trackedThisMonth: string;
    unapproved: string | null;
  };
  documents: {
    rows: Array<{
      id: string;
      title: string;
      meta: string;
      href: string;
    }>;
    count: number;
    /** `1 doc` / `N docs` (F51). */
    countLabel: string;
    empty: boolean;
    emptyCopy: string;
    emptyState: DossierEmptyState;
    /** New Document writes a Document only where Documentation is on. */
    canCreate: boolean;
    /** The page the URL opens, when this Project has it (#307). */
    selected: { id: string; title: string } | null;
    /** The URL names a page this Project does not have. */
    missing: boolean;
    /** What the editor side says while no page is open: v1's words, then the Project description. */
    selectPage: { title: string; copy: string; description: string | null } | null;
  };
  client: {
    id: string | null;
    name: string;
    initials: string;
    meta: string;
    contacts: Array<{ name: string; role: string | null }>;
    empty: boolean;
  } | null;
};

const PROJECT_STATUS_LABEL: Record<string, string> = {
  planned: "PLANNED",
  active: "ACTIVE",
  on_hold: "ON HOLD",
  in_review: "IN REVIEW",
  completed: "COMPLETED",
};

const VIEW_DAILY_UPDATES_CAPABILITY = "View Daily Updates";

/**
 * Project and Document depth (#260). Each of these routes existed for v1's
 * Project page; the dossier reaches them instead of a v1 screen.
 */
export function projectClonePath(projectId: string): string {
  return `/api/crm/projects/${projectId}/clone`;
}

export function projectStageHistoryPath(projectId: string): string {
  return `/api/crm/projects/${projectId}/stage-history`;
}

export function projectTagsPath(projectId: string): string {
  return `/api/crm/projects/${projectId}/tags`;
}

export function projectTagPath(projectId: string, tagId: string): string {
  return `/api/crm/projects/${projectId}/tags/${tagId}`;
}

export function projectMemberPath(projectId: string, userId: string): string {
  return `/api/crm/projects/${projectId}/members/${userId}`;
}

export function projectDocumentationPath(projectId: string): string {
  return `/api/crm/projects/${projectId}/documentation`;
}

export function tagsPath(): string {
  return "/api/crm/tags";
}

export function tagPath(tagId: string): string {
  return `/api/crm/tags/${tagId}`;
}

export function parseDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function formatClock(value: Date): string {
  return `${value.getHours().toString().padStart(2, "0")}:${value.getMinutes().toString().padStart(2, "0")}`;
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

export function formatWhen(updatedAt: Date | string | null | undefined, now: Date): string {
  const value = parseDate(updatedAt ?? null);
  if (!value) return "";
  if (sameDay(value, now)) return formatClock(value);
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (sameDay(value, yesterday)) return "Yesterday";
  return `${value.getDate()} ${MONTHS[value.getMonth()]}`;
}

export function formatDayStamp(value: Date): string {
  return `${value.getDate().toString().padStart(2, "0")} ${MONTHS[value.getMonth()]}`;
}

function hoursLabel(hours: number): string {
  return `${hours.toFixed(1)} h`;
}

function kindLabel(project: DossierProject): string {
  if (project.isDocumentationOnly) return "DOCUMENTATION";
  if (project.projectType === "internal") return "INTERNAL";
  if (project.projectType === "monthly") return "MONTHLY";
  if (project.projectType === "hourly_budget") return "HOURLY";
  return "CLIENT PROJECT";
}

function clientProjectIdentityRows(
  project: DossierProject,
  clients: Array<{ id: string; name: string }>,
): DossierSettingRow[] {
  const options = clients.map((client) => ({ value: client.id, label: client.name }));
  const current = project.client;
  if (current?.id && !options.some((option) => option.value === current.id)) {
    options.push({ value: current.id, label: current.name });
  }
  options.sort((a, b) => a.label.localeCompare(b.label));
  const type = PROJECT_TYPE_CHOICES.find((choice) => choice.value === project.projectType);
  return [
    {
      label: "Client",
      value: current?.name ?? "",
      picker: {
        field: "clientId",
        value: current?.id ?? "",
        ...(current?.id ? {} : { placeholder: "Choose a Client" }),
        options,
      },
    },
    {
      label: "Type",
      value: type?.label ?? "",
      picker: {
        field: "projectType",
        value: type?.value ?? "",
        ...(type ? {} : { placeholder: "Choose a Type" }),
        options: PROJECT_TYPE_CHOICES,
      },
    },
  ];
}

function statusLabel(status: string): string {
  return PROJECT_STATUS_LABEL[status] ?? status.replace(/_/g, " ").toUpperCase();
}

function personChip(user: DossierPerson): { name: string; initials: string } {
  return { name: memberName(user), initials: memberInitials(user) };
}

function visibleRecords<T extends { access?: string | null }>(records: T[]): T[] {
  return records.filter((record) => record.access !== "restricted");
}

function visibleDocuments(documents: DossierDocument[]): DossierDocument[] {
  return visibleRecords(documents);
}

function capabilityRefusal(capability: string, ownerName: string | null): string {
  const base = `You do not have the ${capability} Capability.`;
  if (!ownerName) return base;
  return `${base} ${ownerName} (Owner) can grant it.`;
}

function composeDailyUpdate(input: DossierInput): DossierModel["dailyUpdate"] {
  if (input.dailyUpdateCapabilityMiss) {
    return {
      kind: "refusal",
      copy: capabilityRefusal(VIEW_DAILY_UPDATES_CAPABILITY, input.ownerName),
      prose: null,
      blocker: null,
      meta: null,
    };
  }
  const update = input.dailyUpdate;
  if (!update) {
    return {
      kind: "empty",
      copy: "No Daily Update on this Project yet.",
      prose: null,
      blocker: null,
      meta: null,
    };
  }
  const prose = (update.whatHappened || update.whatWasDone || update.nextSteps || "").trim();
  const blocker =
    update.waitingOnClient || update.blockageType
      ? "Waiting on the Client."
      : null;
  const when = parseDate(update.updateDate ?? update.createdAt ?? null);
  const who = update.user ? memberName(update.user) : null;
  const metaParts = [
    when ? `${formatDayStamp(when)} ${formatClock(when)}` : null,
    who ? who.toUpperCase() : null,
  ].filter(Boolean);
  return {
    kind: "record",
    copy: "",
    prose: prose || null,
    blocker,
    meta: metaParts.length > 0 ? metaParts.join(" · ") : null,
  };
}

/** Every Task not archived, done ones included: the Tasks tab and its count (F49). */
function composeTaskRows(input: DossierInput): DossierTaskRow[] {
  const tasks = input.tasks.filter((task) => task.status !== "archived");
  return tasks.map((task) => {
    const done = task.status === "done";
    const doneAt = parseDate(task.updatedAt ?? task.createdAt ?? null);
    return {
      id: task.id,
      title: task.name,
      done,
      flag: !done && input.trackingTaskId === task.id ? ("TIMER RUNNING" as const) : null,
      meta: done ? `DONE${doneAt ? ` ${formatDayStamp(doneAt)}` : ""}` : "",
      status: taskStatusLabel(task.status),
      statusValue: task.status,
    };
  });
}

/** Next actions holds the open Tasks only; a done one stays on the Tasks tab (F49). */
function composeNextActions(taskRows: DossierTaskRow[]): DossierModel["nextActions"] {
  const rows = taskRows.filter((row) => !row.done);
  return {
    openCount: rows.length,
    blockedCount: 0,
    rows,
    empty: rows.length === 0,
    emptyCopy: taskRows.length > 0 ? "Every Task on this Project is done." : "No Tasks on this Project yet.",
    emptyState:
      taskRows.length > 0
        ? {
            title: "Every Task is done",
            copy: "Done Tasks stay on the Tasks tab. Add the next step when there is one.",
            action: { kind: "compose", label: "New Task" },
          }
        : {
            title: "No Tasks yet",
            copy: "Tasks are the steps of this Project. Each one carries its own status and timer, so tracked time lands on the right step.",
            action: { kind: "compose", label: "Create the first Task" },
          },
  };
}

function projectAssignees(project: DossierProject | null): Array<{ id: string; name: string }> {
  const assignees: Array<{ id: string; name: string }> = [];
  const seen = new Set<string>();
  for (const member of project?.members ?? []) {
    if (!member.user?.id) continue;
    if (seen.has(member.user.id)) continue;
    seen.add(member.user.id);
    assignees.push({ id: member.user.id, name: memberName(member.user) });
  }
  if (project?.assignee?.id && !seen.has(project.assignee.id)) {
    assignees.unshift({ id: project.assignee.id, name: memberName(project.assignee) });
  }
  return assignees;
}

function composeTime(input: DossierInput): DossierModel["time"] {
  const tasksById = new Map(input.tasks.map((task) => [task.id, task.name]));
  const usersById = new Map(input.users.map((user) => [user.id, user]));
  const rows = input.timeEntries.map((entry) => {
    const user = entry.user ?? (entry.userId ? usersById.get(entry.userId) : undefined);
    return {
      id: entry.id,
      when: formatWhen(entry.startTime, input.now),
      who: user ? memberName(user) : "Member",
      task: (entry.taskId && tasksById.get(entry.taskId)) || "-",
      duration: formatHours(entry.duration),
      status: entry.status.replace(/_/g, " ").toUpperCase(),
    };
  });
  return {
    rows,
    total: formatHours(input.timeEntries.reduce((sum, entry) => sum + (entry.duration ?? 0), 0)),
    empty: rows.length === 0,
    emptyCopy: "No Time Entries on this Project you can access.",
    emptyState: {
      title: "No time tracked yet",
      copy: "Time Entries tracked on this Project land here, with who tracked them and on which Task.",
      action: startTimerAction(input),
    },
  };
}

/** Start Timer is offered only while the reader's Timer is not already on this Project. */
function startTimerAction(input: DossierInput): DossierEmptyAction | null {
  return input.timerRunningHere ? null : { kind: "start-timer", label: "Start Timer" };
}

/** The v2 Daily Update form, opened on this Project. */
export function dailyUpdateHref(crmProjectId: string): string {
  return `/daily-update?${new URLSearchParams({ project: crmProjectId })}`;
}

function composeUpdateRow(update: DossierDailyUpdate): DossierModel["updates"]["rows"][number] {
  const prose = (update.whatHappened || update.whatWasDone || update.nextSteps || "").trim();
  const blocker = update.waitingOnClient || update.blockageType ? "Waiting on the Client." : null;
  const when = parseDate(update.updateDate ?? update.createdAt ?? null);
  const who = update.user ? memberName(update.user) : null;
  const metaParts = [
    when ? `${formatDayStamp(when)} ${formatClock(when)}` : null,
    who ? who.toUpperCase() : null,
  ].filter(Boolean);
  return {
    id: update.id,
    prose: prose || null,
    blocker,
    meta: metaParts.length > 0 ? metaParts.join(" · ") : null,
  };
}

function composeUpdates(input: DossierInput): DossierModel["updates"] {
  const emptyState: DossierEmptyState = {
    title: "No Daily Updates yet",
    copy: "Each Member's Daily Update gives the day's progress, blockers and next plans by Project. The ones that cover this Project land here.",
    action: input.project
      ? { kind: "link", label: "Write a Daily Update", href: dailyUpdateHref(input.project.id) }
      : null,
  };
  if (input.dailyUpdateCapabilityMiss) {
    return {
      kind: "refusal",
      copy: capabilityRefusal(VIEW_DAILY_UPDATES_CAPABILITY, input.ownerName),
      emptyState,
      rows: [],
    };
  }
  const list =
    input.dailyUpdates.length > 0
      ? input.dailyUpdates
      : input.dailyUpdate
        ? [input.dailyUpdate]
        : [];
  if (list.length === 0) {
    return {
      kind: "empty",
      copy: "No Daily Update on this Project yet.",
      emptyState,
      rows: [],
    };
  }
  return {
    kind: "records",
    copy: "",
    emptyState,
    rows: list.map(composeUpdateRow),
  };
}

/**
 * A Dossier File comes from a note attachment, so its href is an object path
 * the backend serves — not a v2 route. The row says which kind of destination
 * it has and the page opens it accordingly (#213); the object path itself now
 * goes to the v2 File viewer rather than a bare browser tab (#216).
 */
function composeFiles(input: DossierInput): DossierModel["files"] {
  const files = visibleRecords(input.files);
  const backHref = input.project ? `${projectHref(input.project.id)}/files` : "/projects";
  return {
    rows: files.map((file) => {
      const destination = dossierFileDestination({
        href: file.href,
        name: file.title,
        backHref,
      });
      return {
        id: file.id,
        title: file.title,
        meta: formatWhen(file.updatedAt, input.now),
        href: destination.href,
        target: destination.target,
      };
    }),
    count: files.length + (input.projectFileCount ?? 0),
    empty: files.length === 0,
    emptyCopy: "No Files on this Project you can access.",
    // A documentation-only Project has no Notes tab to attach one from.
    emptyState: input.project?.isDocumentationOnly
      ? input.project.documentationEnabled
        ? {
            title: "No Files yet",
            copy: "Upload the Files this documentation refers to: they land on this tab.",
            action: { kind: "compose", label: "Upload File" },
          }
        : {
            title: "No Files yet",
            copy: "Files are uploaded here while Documentation is on. Turn it on in Settings to add the first one.",
            action: { kind: "link", label: "Open Settings", href: `${projectHref(input.project.id)}/settings` },
          }
      : // With Documentation on, the tab uploads Files itself, so its empty state says so (F51).
        input.project?.documentationEnabled
        ? {
            title: "No Files yet",
            copy: "Upload a File here, or attach one to a note: both land on this tab.",
            action: { kind: "compose", label: "Upload File" },
          }
        : {
            title: "No Files yet",
            copy: "Files attached to this Project's notes are gathered here, so the scope, the contract and the screenshots sit in one place.",
            action: input.project
              ? { kind: "link", label: "Attach a File to a note", href: `${projectHref(input.project.id)}/notes` }
              : null,
          },
  };
}

/** `<input type="datetime-local">` wants local wall-clock, not an ISO instant. */
function datetimeLocalValue(value: Date | string | null | undefined): string {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (part: number) => part.toString().padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function composeReminders(input: DossierInput): DossierModel["reminders"] {
  const rows = input.reminders.map((reminder) => {
    const done = reminder.status === "done";
    return {
      id: reminder.id,
      title: reminder.title,
      note: reminder.note ?? null,
      due: formatWhen(reminder.dueAt, input.now),
      status: reminder.status.replace(/_/g, " ").toUpperCase(),
      done,
      canComplete: !done,
      canReopen: done,
      // The edit form needs the values back, not the formatted ones.
      draft: {
        title: reminder.title,
        note: reminder.note ?? "",
        dueAt: datetimeLocalValue(reminder.dueAt),
      },
      deleteConsequence: `${reminder.title} will be deleted from this Project and will not come back at its due time. This cannot be undone.`,
    };
  });
  return {
    rows,
    empty: rows.length === 0,
    emptyCopy: "No Reminders on this Project yet.",
    emptyState: {
      title: "No Reminders yet",
      copy: "A Reminder brings something on this Project back at the time you choose: a call to make, a signature to chase.",
      action: { kind: "compose", label: "Add a Reminder" },
    },
  };
}

/** A note has no title, so a confirmation names it by its opening words. */
export function noteName(content: string | null | undefined): string {
  const text = (content ?? "").trim().replace(/\s+/g, " ");
  if (!text) return "This note";
  return `“${text.length > 60 ? `${text.slice(0, 60).trimEnd()}…` : text}”`;
}

function composeNotes(input: DossierInput): DossierModel["notes"] {
  const rows = input.notes.map((note) => ({
    id: note.id,
    content: note.content,
    meta: [note.createdAt ? formatWhen(note.createdAt, input.now) : null, note.createdBy ? memberName(note.createdBy).toUpperCase() : null].filter(Boolean).join(" · "),
    audioUrl: note.audioUrl ?? null,
    audioRecordingId: note.audioRecordingId ?? null,
    transcriptStatus: note.transcriptStatus ?? null,
    audioTranscript: note.audioTranscript ?? null,
    deleteConsequence: `${noteName(note.content)} will be deleted from this Project, with its recording and attached Files. This cannot be undone.`,
    canChange: Boolean(note.createdById) && note.createdById === input.currentUserId,
  }));
  return {
    rows,
    empty: rows.length === 0,
    emptyCopy: "No notes on this Project yet.",
    emptyState: {
      title: "No notes yet",
      copy: "Notes keep what was said and decided on this Project: typed, recorded as audio, or with Files attached.",
      action: { kind: "compose", label: "Write the first note" },
    },
  };
}

function composeSettings(input: DossierInput, history: DossierModel["history"]): DossierModel["settings"] {
  const project = input.project;
  const documentationEnabled = Boolean(project?.documentationEnabled);
  const documentation = {
    row: { label: "Documentation", value: documentationEnabled ? "ON" : "OFF", chip: true },
    copy: documentationEnabled
      ? "This Project's Documents are written on its Documents tab and listed under Project Documentation."
      : "Turn Documentation on to write Project Documents for this Project.",
    action: documentationEnabled ? "Turn Documentation off" : "Turn Documentation on",
  };
  const lifecycleNote =
    "Project Status changes from the header or the Projects board. Every change is kept in Status history on the Overview.";
  if (!project) {
    return {
      identity: [],
      lifecycle: { rows: [], note: lifecycleNote },
      dates: projectDatesDraft(null),
      budget: {
        draft: projectBudgetDraft(null),
        saved: { budgetedHours: null, budgetedMinutes: 0 },
        consumed: "No budget set",
      },
      lead: null,
      members: [],
      memberRows: [],
      documentationEnabled,
      documentation,
      canDelete: false,
      deleteConsequence: "",
    };
  }
  const lead = project.assignee?.id
    ? { id: project.assignee.id, name: memberName(project.assignee) }
    : null;
  const members = projectAssignees(project);
  const start = parseDate(project.startDate ?? null);
  const due = parseDate(project.dueDate ?? null);
  const name = project.project?.name || "Untitled Project";
  const lastChange = history.rows[0];
  // Custom CRM field values are not shown here: `crm_custom_field_values`
  // holds them but no route exposes it, so there is nothing honest to render.
  // Composing one needs a BFF route, which #213 does not carry.
  const identity: DossierSettingRow[] =
    project.projectType === "internal"
      ? [
          { label: "Client", value: "None - Internal Project" },
          { label: "Kind", value: kindLabel(project), chip: true },
        ]
      : clientProjectIdentityRows(project, input.clients ?? []);
  const lifecycle: DossierSettingRow[] = [
    {
      label: "Status",
      value: statusLabel(project.projectStatus),
      chip: true,
      swatch: projectStatusColor(project.projectStatus),
    },
    { label: "Start", value: start ? formatDayStamp(start) : "-", date: "startDate" },
    { label: "Due", value: due ? formatDayStamp(due) : "-", date: "dueDate" },
    { label: "Last change", value: lastChange ? `${lastChange.when} · ${lastChange.who}` : "-" },
  ];
  const budgeted = budgetedHoursTotal(project);
  const percent = projectBudgetPercent(project);
  const consumed =
    budgeted > 0
      ? project.trackedSeconds == null
        ? "-"
        : `${formatHours(project.trackedSeconds)} of ${budgetLabel(project)} · ${percent}% used`
      : "No budget set";
  const memberRows: DossierModel["settings"]["memberRows"] = [];
  const seen = new Set<string>();
  for (const member of project.members ?? []) {
    if (!member.user?.id || seen.has(member.user.id)) continue;
    seen.add(member.user.id);
    const name = memberName(member.user);
    const self = member.user.id === input.currentUserId;
    memberRows.push({
      id: member.user.id,
      name,
      self,
      action: self ? "Leave" : "Remove",
      consequence: self
        ? "You will no longer be assigned to this Project. A Project owner or Administrator can add you back."
        : `${name} will no longer be assigned to this Project. They can be added back from Settings.`,
    });
  }
  return {
    identity,
    lifecycle: { rows: lifecycle, note: lifecycleNote },
    dates: projectDatesDraft(project),
    budget: {
      draft: projectBudgetDraft(project),
      saved: { budgetedHours: project.budgetedHours ?? null, budgetedMinutes: project.budgetedMinutes ?? 0 },
      consumed,
    },
    lead,
    members,
    memberRows,
    documentationEnabled,
    documentation,
    canDelete: input.canDeleteProject === true,
    deleteConsequence: project.isDocumentationOnly
      ? `${name} and its Project Documents and Files will be deleted for everyone in this Workspace. This cannot be undone.`
      : `${name} and everything filed under it (its Tasks, Time Entries, Notes, Reminders and Project Documents) will be deleted for everyone in this Workspace. This cannot be undone.`,
  };
}

/** Delivery work: a won lifecycle or a documented row. A sale stage is the Opportunity's history (F45). */
function isDeliveryStatus(status: string | null | undefined): status is string {
  return Boolean(status) && (isWonStatus(status) || status === "documented");
}

export function formatSpan(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (days > 0) return hours > 0 ? `${days} d ${hours} h` : `${days} d`;
  if (hours > 0) return rest > 0 ? `${hours} h ${rest} min` : `${hours} h`;
  return `${rest} min`;
}

/** The Overview's Status history card shows this many rows, then `Show all N` (F45). */
export const DOSSIER_HISTORY_PREVIEW = 5;

/**
 * Status history: the only record of how long anything took (#260). The route returns newest
 * first; the composer sorts anyway, because the span of each row is measured
 * to the change after it. It speaks in Project Status, as the header chip does
 * (F45): sales moves are left to the Opportunity record, and a move that keeps
 * the same Project Status is dropped before any span is measured.
 */
function composeHistory(input: DossierInput): DossierModel["history"] {
  const changes = input.stageHistory
    .filter((change) => isDeliveryStatus(change.toStatus))
    .map((change) => {
      const to = projectStatusFromCombined(change.toStatus);
      const from = isDeliveryStatus(change.fromStatus) ? projectStatusFromCombined(change.fromStatus) : null;
      return { change, from, to, at: parseDate(change.changedAt) };
    })
    .filter((row) => row.from !== row.to)
    .sort((a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0));
  const rows = changes.map(({ change, from, to, at }, index) => {
    const next = index > 0 ? changes[index - 1].at : null;
    const held = at ? formatSpan((next ?? input.now).getTime() - at.getTime()) : "-";
    return {
      id: change.id,
      from: from ? statusLabel(from) : null,
      fromColor: from ? projectStatusColor(from) : null,
      to: statusLabel(to),
      toColor: projectStatusColor(to),
      when: at ? formatDayStamp(at) : "",
      who: change.changedBy ? memberName(change.changedBy) : "-",
      held: next || !at ? held : `${held} so far`,
    };
  });
  return {
    rows,
    empty: rows.length === 0,
    emptyCopy: "No Project Status changes recorded for this Project yet.",
    emptyState: {
      title: "No Status changes yet",
      copy: "Each move between Planned, Active, In review, Completed and Archived lands here: who made it, when, and how long the Project held each status.",
    },
  };
}

function composeTags(input: DossierInput): DossierModel["tags"] {
  const attached = new Set(input.tags.map((tag) => tag.id));
  const vocabulary = input.workspaceTags
    .map((tag) => ({
      id: tag.id,
      name: tag.name,
      color: tag.color,
      attached: attached.has(tag.id),
      deleteConsequence: `${tag.name} will be removed from every Project that carries it. This cannot be undone.`,
    }))
    .sort((a, b) => Number(b.attached) - Number(a.attached) || a.name.localeCompare(b.name));
  return {
    vocabulary,
    emptyCopy: vocabulary.length === 0 ? "No Tags in this Workspace yet." : "",
  };
}

/**
 * Where a Dossier URL sends a row it does not open. A sale opens on its
 * Opportunity record (F47), its Documents on their own page (F61). A
 * documentation-only Project opens on Documentation (F60). Null stays.
 */
export function dossierRedirect(
  project: {
    id: string;
    isDocumentationOnly?: number | null;
    projectType?: string | null;
    status?: string | null;
  },
  open: { tab?: DossierTabId; documentId?: string | null } = {},
): string | null {
  if (!isDeliveryProject(project)) {
    return open.documentId ? projectDocumentHref(open.documentId) : opportunityHref(project.id);
  }
  if (project.isDocumentationOnly && open.tab && !DOCUMENTATION_ONLY_TABS.includes(open.tab)) {
    return `${projectHref(project.id)}/documents`;
  }
  return null;
}

/** The Activity tab's count: the Project's total, or what was loaded when the total is unknown (F48). */
function screenshotCount(input: DossierInput, loaded: number): number {
  return typeof input.screenshotTotal === "number" ? input.screenshotTotal : loaded;
}

export function composeDossier(input: DossierInput): DossierModel {
  const project = input.project;
  const missing = !project;
  const documents = visibleDocuments(input.documents);
  const taskRows = composeTaskRows(input);
  const nextActions = composeNextActions(taskRows);
  const time = composeTime(input);
  const updates = composeUpdates(input);
  const files = composeFiles(input);
  const reminders = composeReminders(input);
  const notes = composeNotes(input);
  const history = composeHistory(input);
  const settings = composeSettings(input, history);
  const tags = composeTags(input);
  const openDocumentId = input.documentId ?? null;
  const openDocument = openDocumentId ? documents.find((document) => document.id === openDocumentId) ?? null : null;
  const assignees = projectAssignees(project);
  const trackedMtd = formatHours(input.monthSeconds);
  // Every user's tracked total reaches Owners and Administrators only; without it the value is unknown, not 0.
  const trackedKnown = project?.trackedSeconds != null;
  const trackedTotal = trackedKnown ? formatHours(project?.trackedSeconds ?? 0) : "-";
  const budgeted = project ? budgetedHoursTotal(project) : 0;
  const budgetPercent = project ? projectBudgetPercent(project) : null;
  const screenshots = input.screenshots.filter((shot) => !shot.deletedAt);
  const evidenceTotal = screenshotCount(input, screenshots.length);
  const usersById = new Map(input.users.map((user) => [user.id, user]));

  const tabs: DossierTab[] = project
    ? DOSSIER_TAB_IDS.filter((id) => !project.isDocumentationOnly || DOCUMENTATION_ONLY_TABS.includes(id)).map((id) => ({
        id,
        label: DOSSIER_TAB_LABEL[id],
        href: id === "overview" ? projectHref(project.id) : `${projectHref(project.id)}/${id}`,
        count:
          id === "tasks"
            ? String(taskRows.length)
            : id === "time"
              ? String(time.rows.length)
              : id === "activity"
                ? String(evidenceTotal)
                : id === "updates"
                  ? updates.kind === "refusal"
                    ? null
                    : String(updates.rows.length)
                  : id === "documents"
                    ? String(documents.length)
                    : id === "files"
                      ? String(files.count)
                      : id === "notes"
                        ? String(notes.rows.length)
                        : id === "reminders"
                          ? String(reminders.rows.length)
                      : null,
        active: id === input.tab,
      }))
    : [];

  let identity: DossierModel["identity"] = null;
  if (project) {
    const team: Array<{ name: string; initials: string }> = [];
    const seen = new Set<string>();
    for (const member of project.members ?? []) {
      if (!member.user) continue;
      const chip = personChip(member.user);
      if (seen.has(chip.name)) continue;
      seen.add(chip.name);
      team.push(chip);
    }
    const updatedAt = parseDate(project.updatedAt ?? null);
    identity = {
      clientLabel: project.client?.name ?? null,
      clientHref: project.client?.id ? clientHref(project.client.id) : null,
      kindLabel: kindLabel(project),
      title: project.project?.name || "Untitled Project",
      status: statusLabel(project.projectStatus),
      statusColor: projectStatusColor(project.projectStatus),
      statusValue: project.projectStatus,
      statusOptions: projectStatusChoices(project.projectStatus),
      statusMovable: projectStatusMovable({
        projectType: project.projectType,
        clientName: project.client?.name ?? null,
        status: project.status,
      }),
      lead: project.assignee
        ? { ...personChip(project.assignee), self: project.assignee.id === input.currentUserId }
        : null,
      team,
      updatedLabel: updatedAt ? `Updated ${formatWhen(updatedAt, input.now)}` : null,
      tags: (project.isDocumentationOnly ? [] : input.tags).map((tag) => ({ id: tag.id, name: tag.name, color: tag.color })),
    };
  }

  const client = project?.client
    ? {
        id: project.client.id ?? null,
        name: project.client.name,
        initials: project.client.name
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 2)
          .map((part) => part[0]?.toUpperCase() ?? "")
          .join("") || project.client.name.slice(0, 2).toUpperCase(),
        meta:
          input.clientActiveProjectCount === 1
            ? "1 active project"
            : `${input.clientActiveProjectCount} active projects`,
        contacts: (project.client.contacts ?? []).map((contact) => ({
          name: contact.name,
          role: contact.role ? contact.role.replace(/_/g, " ").toUpperCase() : null,
        })),
        empty: false,
      }
    : null;

  return {
    missing,
    documentationOnly: Boolean(project?.isDocumentationOnly),
    tab: input.tab,
    tabIsPlaceholder: false,
    identity,
    stats: {
      budgetPercent,
      tracked: trackedTotal,
      trackedSub: budgeted > 0 ? `of ${hoursLabel(budgeted)} budget` : `tracked · ${trackedMtd} this month`,
      showFinance: false,
    },
    tabs,
    nextActions,
    tasks: {
      rows: taskRows,
      empty: taskRows.length === 0,
      emptyCopy: "No Tasks on this Project yet.",
      emptyState: {
        title: "No Tasks yet",
        copy: "Tasks are the steps of this Project. Each one carries its own status and timer, so tracked time lands on the right step.",
        action: { kind: "compose", label: "Create the first Task" },
      },
      assignees,
      assignment:
        assignees.length > 0
          ? `The Task joins this Project. Project assignment: ${assignees.map((member) => member.name).join(" · ")}.`
          : "The Task joins this Project.",
    },
    time,
    updates,
    files,
    reminders,
    notes,
    settings,
    history,
    tags,
    dailyUpdate: composeDailyUpdate(input),
    evidence: {
      tiles: screenshots.map((shot) => {
        const user = usersById.get(shot.userId);
        const when = formatWhen(shot.capturedAt, input.now);
        const who = user ? memberName(user).toUpperCase() : "";
        return {
          id: shot.id,
          kind: "screenshot" as const,
          caption: [when, who].filter(Boolean).join(" · "),
          imageKept: !shot.imagePurgedAt,
        };
      }),
      total: evidenceTotal,
      allHref:
        project && evidenceTotal > screenshots.length
          ? `${activityTabHref("gallery")}?${new URLSearchParams({ range: "all", project: project.id })}`
          : null,
      empty: screenshots.length === 0,
      emptyCopy: "No Activity Evidence for this Project you can access.",
      emptyState: {
        title: "No Activity Evidence yet",
        copy: "Screenshots, activity levels and idle periods recorded while tracking this Project land here. Members see their own; Tracking Policy decides who else may review it.",
        action: startTimerAction(input),
      },
      footnote: "Members can see their own Activity Evidence. Tracking Policy decides who else may review it.",
    },
    budgetTime: {
      consumedLabel:
        budgeted > 0 && trackedKnown ? `${trackedTotal} / ${hoursLabel(budgeted)}` : trackedTotal,
      percent: budgetPercent,
      trackedThisMonth: trackedMtd,
      unapproved: null,
    },
    documents: {
      rows: documents.map((document) => ({
        id: document.id,
        title: document.title,
        meta: formatWhen(document.updatedAt, input.now),
        href: project ? dossierDocumentHref(project.id, document.id) : `/document/${document.id}`,
      })),
      count: documents.length,
      countLabel: documents.length === 1 ? "1 doc" : `${documents.length} docs`,
      empty: documents.length === 0,
      emptyCopy: "No Project Documents you can access.",
      emptyState: settings.documentationEnabled
        ? {
            title: "No Project Documents yet",
            copy: "Project Documents are the pages written for this Project: the scope, the handover, the runbook.",
            action: { kind: "new-document", label: "New Document" },
          }
        : {
            title: "Documentation is off",
            copy: "This Project holds no Project Documents while Documentation is off. Turn it on in Settings to write the first one.",
            action: project ? { kind: "link", label: "Open Settings", href: `${projectHref(project.id)}/settings` } : null,
          },
      canCreate: settings.documentationEnabled,
      selected: openDocument ? { id: openDocument.id, title: openDocument.title } : null,
      missing: Boolean(openDocumentId) && !openDocument,
      selectPage: openDocumentId
        ? null
        : {
            title: "Select a page to get started",
            copy: "Choose a page from the tree or create a new one to begin documenting this Project.",
            description: project?.project?.description?.trim() || null,
          },
    },
    client,
  };
}
