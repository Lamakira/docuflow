/**
 * v2 chrome actions (#184, #210). Search, Timer commands, Ask, Notifications,
 * Delivery Preference, account menu, refusals, and toast copy. Motion lives
 * in motion.ts.
 */

import { PLATFORM_CONSOLE_LABEL } from "./platform";
import { isReadableDocument } from "@shared/documentAccess";
import {
  DELIVERY_CATEGORIES,
  emailChannelEnabled,
  toggleDeliveryPreference,
  type DeliveryCategoryId,
} from "@shared/deliveryPreference";
import { documentHref, projectDocumentHref } from "./library";
import { administrationTabHref, type V2CommandPanel } from "./presentation";
import { projectHref, teamDailyUpdatesHref } from "./today";
import {
  WORKSPACE_SEARCH_KINDS,
  type WorkspaceSearchHit,
  type WorkspaceSearchKind,
  type WorkspaceSearchResponse,
} from "@shared/workspaceSearch";
import { notificationOrigin, workspaceRoleInCopy } from "./workspace";
import { MONTHS } from "./dates";
import { capitalize } from "./text";
import type { WorkSchedule } from "@shared/workSchedule";
import { reminderScheduleSentence } from "./workSchedule";

/** The headings of the search results, one per kind, in the server's order (F125). */
export const SEARCH_GROUP_HEADINGS: Record<WorkspaceSearchKind, string> = {
  project: "Projects",
  opportunity: "Opportunities",
  client: "Clients",
  task: "Tasks",
  document: "Project Documentation",
  "workspace-document": "Workspace Documents",
  folder: "Folders",
};

export const SEARCH_HINT = "Search Projects, Opportunities, Clients, Tasks and documents.";

export type SearchRow = {
  id: string;
  title: string;
  meta: string | null;
  href: string;
};

export type SearchGroupModel = {
  kind: WorkspaceSearchKind;
  heading: string;
  rows: SearchRow[];
};

export type SearchModel = {
  groups: SearchGroupModel[];
  count: number;
  /** What the polite live region reads once a search lands. */
  announcement: string;
  /** The line shown when the query found nothing, else null. */
  noHits: string | null;
};

/**
 * The search overlay over `/api/workspace-search`. The server already kept the
 * reader to what they may see (F127): every hit it sent is shown, grouped by
 * kind in a fixed order.
 */
export function composeSearch(input: { query: string; response: WorkspaceSearchResponse | null | undefined }): SearchModel {
  const query = input.query.trim();
  if (!query || !input.response) return { groups: [], count: 0, announcement: "", noHits: null };
  const byKind = new Map<WorkspaceSearchKind, WorkspaceSearchHit[]>();
  for (const group of input.response.groups) byKind.set(group.kind, [...(byKind.get(group.kind) ?? []), ...group.hits]);
  const groups: SearchGroupModel[] = [];
  for (const kind of WORKSPACE_SEARCH_KINDS) {
    const hits = byKind.get(kind) ?? [];
    if (hits.length === 0) continue;
    groups.push({
      kind,
      heading: SEARCH_GROUP_HEADINGS[kind],
      rows: hits.map((hit) => ({ id: `${kind}-${hit.id}`, title: hit.title, meta: hit.meta || null, href: hit.href })),
    });
  }
  const count = groups.reduce((total, group) => total + group.rows.length, 0);
  const noHits = count === 0 ? `Nothing matches “${query}”` : null;
  return {
    groups,
    count,
    announcement: noHits ?? (count === 1 ? "1 result" : `${count} results`),
    noHits,
  };
}

export type TimerChipCommand = "start" | "pause" | "resume" | "stop";

export function timerChipCommands(appearance: "running" | "paused" | "idle"): {
  primary: TimerChipCommand;
  stop: "stop" | null;
} {
  if (appearance === "running") return { primary: "pause", stop: "stop" };
  if (appearance === "paused") return { primary: "resume", stop: "stop" };
  return { primary: "start", stop: null };
}

export type CommandPanel = V2CommandPanel | null;

export function selectCommandPanel(current: CommandPanel, next: V2CommandPanel): CommandPanel {
  return current === next ? null : next;
}

/** The bell's accessible name: the count is inside the button, so `aria-label` must say it (F139). */
export function notificationsButtonLabel(count: number): string {
  return count > 0 ? `Notifications, ${count} unread` : "Notifications";
}

/** The count drawn on the bell: nothing at zero, `99+` above 99. */
export function unreadBadgeText(count: number): string | null {
  if (count <= 0) return null;
  return count > 99 ? "99+" : String(count);
}

export type ChromeNotification = {
  id: string;
  type: string;
  message: string | null;
  isRead: number;
  createdAt: Date | string | null;
  crmProjectId?: string | null;
  fromUserId?: string | null;
  workspace?: { id: string; name: string } | null;
};

export type NotificationRow = {
  id: string;
  kind: string;
  title: string;
  when: string;
  origin: string;
  href: string;
  unread: boolean;
};

export type NotificationsModel = {
  rows: NotificationRow[];
  unreadCount: number;
  emptyCopy: string;
};

export function composeNotifications(input: {
  notifications: ChromeNotification[];
  now: Date;
}): NotificationsModel {
  const rows = input.notifications.map((notification) => ({
    id: notification.id,
    kind: notificationKind(notification.type),
    title: notification.message?.trim() || "You have a notification",
    when: formatWhen(notification.createdAt, input.now),
    origin: notificationOrigin(notification),
    href: notificationHref(notification),
    unread: notification.isRead === 0,
  }));
  return {
    emptyCopy: "No notifications yet.",
    unreadCount: rows.filter((row) => row.unread).length,
    rows,
  };
}

/** Trial ending, payment failed, and read-only notices (#298). */
function isBillingNotice(type: string): boolean {
  return type.startsWith("billing_");
}

function notificationKind(type: string): string {
  if (type === "daily_update_reminder") return "Update";
  if (type === "daily_update_submitted") return "Daily Update";
  if (type === "mention") return "Mention";
  if (type === "reminder") return "Reminder";
  if (isBillingNotice(type)) return "Billing";
  const words = type.replace(/_/g, " ");
  return capitalize(words);
}

function notificationHref(notification: ChromeNotification): string {
  if (notification.type === "daily_update_reminder") return "/daily-update";
  if (notification.type === "daily_update_submitted") {
    return teamDailyUpdatesHref(notification.fromUserId, notification.createdAt);
  }
  if (isBillingNotice(notification.type)) return administrationTabHref("billing");
  if (notification.crmProjectId) return projectHref(notification.crmProjectId);
  return "/";
}

export const ASK_CHAT_MODE = "both" as const;

export type AskCitationInput = {
  id: string;
  title: string;
  kind: "document" | "project-document";
  access?: string | null;
  effectiveAccess?: string | null;
};

export type AskMessageInput = {
  role: "user" | "assistant";
  content: string;
  relevantDocs?: number;
  citations?: AskCitationInput[];
};

export type AskSource = {
  id: string;
  title: string;
  kind: string;
  href: string;
};

export type AskMessage = {
  role: "user" | "assistant";
  content: string;
  source: string | null;
  sources: AskSource[];
};

export type AskModel = {
  kicker: string;
  title: string;
  mode: "workspace-records";
  messages: AskMessage[];
  emptyCopy: string;
  footnote: string;
};

export function composeAsk(input: { messages: AskMessageInput[] }): AskModel {
  return {
    kicker: "Ask DocuFlow",
    title: "Answers from your records",
    mode: "workspace-records",
    emptyCopy:
      "Ask about a Project, Client, or policy in this Workspace. Answers honor Document Access.",
    footnote: "Restricted Documents stay hidden from this panel when they are hidden from search and the library.",
    messages: input.messages.map((message) => {
      const sources = message.role === "assistant" ? citeAskSources(message.citations ?? []) : [];
      const cited =
        message.role === "assistant" &&
        (sources.length > 0 || ((message.relevantDocs ?? 0) > 0 && message.citations === undefined));
      return {
        role: message.role,
        content: message.content,
        source: cited ? "SOURCES · Records in this Workspace" : null,
        sources,
      };
    }),
  };
}

function citeAskSources(citations: AskCitationInput[]): AskSource[] {
  const seen = new Set<string>();
  const sources: AskSource[] = [];
  for (const citation of citations) {
    if (!isReadableDocument(citation)) continue;
    if (seen.has(citation.id)) continue;
    seen.add(citation.id);
    sources.push({
      id: citation.id,
      title: citation.title,
      kind: citation.kind === "project-document" ? "Project document" : "Document",
      href:
        citation.kind === "project-document" ? projectDocumentHref(citation.id) : documentHref(citation.id),
    });
  }
  return sources;
}

export {
  DELIVERY_CATEGORIES,
  toggleDeliveryPreference,
  type DeliveryCategoryId,
};

export type DeliveryChannelState = { on: boolean; locked: boolean };

export type DeliveryPreferenceRow = {
  id: DeliveryCategoryId;
  label: string;
  inbox: { on: true; locked: true };
  email: DeliveryChannelState;
  /** When the Daily Update reminder goes out (#439), on the Reminders row alone. */
  note: string | null;
};

export type DeliveryPreferenceModel = {
  kicker: string;
  title: string;
  copy: string;
  rows: DeliveryPreferenceRow[];
};

export function composeDeliveryPreference(input: {
  workspaceName: string;
  emailByCategory: Partial<Record<DeliveryCategoryId, boolean>>;
  /** Omitted or `null` while it is not read. */
  workSchedule?: WorkSchedule | null;
}): DeliveryPreferenceModel {
  const scheduleNote = input.workSchedule ? reminderScheduleSentence(input.workSchedule) : null;
  return {
    kicker: "Channels",
    title: "Delivery Preference",
    copy: `The in-app inbox cannot be disabled. Delivery Preference is for ${input.workspaceName}. Security, billing, and membership notices always arrive.`,
    rows: DELIVERY_CATEGORIES.map((category) => {
      const locked = category.mandatory;
      return {
        id: category.id,
        label: category.label,
        inbox: { on: true, locked: true },
        email: { on: emailChannelEnabled(input.emailByCategory, category.id), locked },
        note: category.id === "reminders" ? scheduleNote : null,
      };
    }),
  };
}

export type AccountTheme = "light" | "dark" | "system";

export type AccountMenuStructure = "theme" | "separator" | "platform" | "account" | "signOut";

export type AccountMenuModel = {
  themeOptions: Array<{ id: AccountTheme; label: string; selected: boolean }>;
  /** Radio group, then a separator, then Account and Sign out (#249). */
  structure: AccountMenuStructure[];
  /** The account destination itself — where deletion lives (#217, Flow 10). */
  accountLabel: "Account";
  /** The platform console, for a platform admin only (#266) — never a rail destination. */
  platformLabel: typeof PLATFORM_CONSOLE_LABEL;
  signOutLabel: "Sign out";
};

export function composeAccountMenu(input: { theme: string; platformAdmin?: boolean }): AccountMenuModel {
  // System follows the OS (#272); anything unrecognised reads as Light.
  const theme: AccountTheme = input.theme === "dark" || input.theme === "system" ? input.theme : "light";
  return {
    accountLabel: "Account",
    platformLabel: PLATFORM_CONSOLE_LABEL,
    signOutLabel: "Sign out",
    structure: input.platformAdmin
      ? ["theme", "separator", "platform", "account", "signOut"]
      : ["theme", "separator", "account", "signOut"],
    themeOptions: [
      { id: "light", label: "Light", selected: theme === "light" },
      { id: "dark", label: "Dark", selected: theme === "dark" },
      { id: "system", label: "System", selected: theme === "system" },
    ],
  };
}

export type ChromeRefusal =
  | { kind: "capability"; capability: string; ownerName?: string | null }
  | {
      /**
       * A destination governed by the Workspace Role rather than by a Capability
       * (#238). Naming a Capability here would name a row that does not exist and
       * offer a grant nobody — the Owner included — could make.
       */
      kind: "workspace-role";
      destination: string;
      roles: string;
      workspaceRole: string;
      ownerName?: string | null;
    }
  | { kind: "workspace-condition"; workspaceName: string; condition: "Read-only" | "Trial" | "Past due" }
  | { kind: "seat"; purchased: number }
  | { kind: "generic"; message: string };

export function chromeRefusal(input: ChromeRefusal): string {
  if (input.kind === "capability") {
    const base = `You do not have the ${input.capability} Capability.`;
    return input.ownerName ? `${base} ${input.ownerName} (Owner) can grant it.` : base;
  }
  if (input.kind === "workspace-role") {
    const role = workspaceRoleInCopy(input.workspaceRole);
    const base = `${input.destination} is open to ${input.roles}. Your Workspace Role is ${role}.`;
    // The Owner is never told to ask the Owner: that was the refusal #238 found.
    if (!input.ownerName || role === "Owner") return base;
    return `${base} ${input.ownerName} (Owner) can change it.`;
  }
  if (input.kind === "workspace-condition") {
    if (input.condition === "Read-only") {
      return `${input.workspaceName} is read-only. Viewing, export, and recovery stay available.`;
    }
    return `${input.workspaceName} is ${input.condition.toLowerCase()}.`;
  }
  if (input.kind === "seat") {
    // Naming the wall without naming the way out leaves the reader to discover
    // the seat control on another destination unaided (#245, F3). Every surface
    // that raises this refusal is already gated on the Workspace Role that can
    // reach Billing, so the instruction is one the reader can follow.
    return `All ${input.purchased} purchased seats are consumed. Add seats in Administration → Billing.`;
  }
  const lower = input.message.toLowerCase();
  if (
    lower.includes("permission denied") ||
    lower.includes("not authorized") ||
    lower.includes("access denied") ||
    lower.includes("forbidden")
  ) {
    return "This action needs a Capability. An Owner can grant it.";
  }
  return input.message;
}

export type RefusalPlacement = {
  open: boolean;
  align: "end";
  side: "bottom";
};

/**
 * A Capability refusal hangs from the control that failed (#245 F3, #249).
 * The composer names that attachment so a screen cannot place the popover
 * against a distant ancestor.
 */
export function composeRefusalPlacement(input: {
  failedControlId: string | null;
  controlId: string;
}): RefusalPlacement {
  return {
    open: input.failedControlId === input.controlId,
    align: "end",
    side: "bottom",
  };
}

function parseDate(value: Date | string | null | undefined): Date | null {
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

function formatWhen(updatedAt: Date | string | null, now: Date): string {
  const value = parseDate(updatedAt);
  if (!value) return "";
  if (sameDay(value, now)) return formatClock(value);
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (sameDay(value, yesterday)) return "Yesterday";
  return `${value.getDate()} ${MONTHS[value.getMonth()]}`;
}
