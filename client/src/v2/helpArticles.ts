/**
 * The Help Center's articles for v2 (F119). Plain words, checked against the
 * screens as they read on 2026-11-30: a label quoted here is the label on
 * screen. The v1 articles (`client/src/pages/help-center/articles`) stay for v1.
 *
 * Data, not components, so the hub can search every word (F121). No images:
 * article images were uploaded per Workspace in v1 (F120).
 */

import type { LucideIcon } from "lucide-react";
import { Activity, FolderKanban, MessageCircleQuestion, Monitor, Rocket, Shield, Timer } from "lucide-react";
import { flags } from "../lib/featureFlags";

export type HelpBlock =
  | { kind: "p"; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "steps"; items: string[] }
  | { kind: "note"; text: string };

export type HelpSection = {
  /** The anchor: `#<id>` on the article's address. */
  id: string;
  title: string;
  blocks: HelpBlock[];
};

export type HelpArticle = {
  slug: string;
  title: string;
  /** One line on the hub and under the article's title. */
  summary: string;
  icon: LucideIcon;
  sections: HelpSection[];
};

export const HELP_ARTICLES: HelpArticle[] = [
  {
    slug: "getting-started",
    title: "Getting started",
    summary: "Find your way around: the sidebar, Today, search, and what your role lets you see.",
    icon: Rocket,
    sections: [
      {
        id: "sidebar",
        title: "The sidebar",
        blocks: [
          { kind: "p", text: "Every part of DocuFlow is one click away in the sidebar." },
          {
            kind: "list",
            items: [
              "Today: what needs your attention, your active Projects and your team's day.",
              "Work: Opportunities, Clients and Projects.",
              "Knowledge: Workspace Documents, shared with the whole Workspace, and Project Documentation, kept with each Project.",
              "Time and activity: Time Tracking and Activity.",
              "People, and for Owners and Administrators, Analytics and Administration.",
              "At the bottom: Devices, where you install and pair the desktop app, and this Help Center.",
            ],
          },
          { kind: "p", text: "On a phone, the menu button at the top left opens the sidebar." },
        ],
      },
      {
        id: "today",
        title: "Today",
        blocks: [
          {
            kind: "list",
            items: [
              "Needs attention lists what is waiting for you, such as a Daily Update to submit.",
              "Active Projects shows each Project's status, Project manager, budget used and hours tracked this month.",
              "Workday shows who in your team has tracked time today and posted their update.",
              "Recent knowledge changes lists the documents edited lately.",
            ],
          },
        ],
      },
      {
        id: "search",
        title: flags.askDocuflow ? "Search and Ask DocuFlow" : "Search",
        blocks: [
          { kind: "p", text: "Search sits at the top of every page. Press / to jump to it from anywhere." },
          ...(flags.askDocuflow
            ? [
                {
                  kind: "p" as const,
                  text: "Ask DocuFlow, next to it, answers questions about your work. It only uses the Projects you can see.",
                },
              ]
            : []),
        ],
      },
      {
        id: "roles",
        title: "What your role lets you see",
        blocks: [
          {
            kind: "list",
            items: [
              "Owner: runs the Workspace, its billing and its name. There is one Owner.",
              "Administrator: sees Analytics and Administration, and every Project.",
              "Member: sees the Projects they are assigned to, and tracks time on them.",
            ],
          },
          { kind: "p", text: "Your role is shown in People and in Administration, on the Workspace tab." },
        ],
      },
    ],
  },
  {
    slug: "time-tracking",
    title: "Time tracking",
    summary: "Start, pause and stop Timers, run several at once, and read your Worked time.",
    icon: Timer,
    sections: [
      {
        id: "start",
        title: "Start a Timer",
        blocks: [
          {
            kind: "steps",
            items: [
              "Open Time Tracking.",
              "On the Timer card, choose a Project, then a Task.",
              "Select Start.",
            ],
          },
          {
            kind: "p",
            text: "You can also start from the desktop app by clicking a Task. If the Project you want has no Task yet, add one first: see Projects and tasks.",
          },
        ],
      },
      {
        id: "control",
        title: "Pause, resume and stop",
        blocks: [
          {
            kind: "p",
            text: "The Timer chip at the top of every page shows the running Timer, its Project and how long it has run, with Pause and Stop beside it. The Timer card on Time Tracking has the same buttons.",
          },
          {
            kind: "list",
            items: [
              "Pause keeps the Timer where it is. Resume carries on in the same Time Entry.",
              "Stop ends the Time Entry. Starting again begins a new one.",
            ],
          },
        ],
      },
      {
        id: "several",
        title: "Several Timers at once",
        blocks: [
          {
            kind: "p",
            text: "When your Workspace allows it, you can run up to 3 Timers at once: for example a call on one Project while a long task runs on another. An Owner or Administrator turns this on in Administration, on the Tracking Policy tab.",
          },
          {
            kind: "p",
            text: "When a Timer is already running, Start asks you to choose:",
          },
          {
            kind: "list",
            items: [
              "Add keeps your other Timers running beside the new one.",
              "Switch stops your other Timers, paused ones included, and starts the new one.",
            ],
          },
          {
            kind: "p",
            text: "Add is not offered when 3 Timers already run, when the Task already has a Timer, or when a Timer without a Task already runs on that Project. A Timer without a Task takes the whole Project.",
          },
          {
            kind: "p",
            text: "With more than one Timer, the Timer chip shows +1 or +2 after its buttons. Select it to see every Timer, pause or stop each one, or stop them all.",
          },
        ],
      },
      {
        id: "worked-time",
        title: "Worked time",
        blocks: [
          {
            kind: "p",
            text: "Worked time is how long you worked today, with each hour counted once, however many Timers ran. When two Timers ran together, the time they shared is shown beside it, for example “Worked time 4h 30m · 1h 30m simultaneous”.",
          },
          {
            kind: "list",
            items: [
              "A Task counts all of its own time, shared time included.",
              "A Project counts each hour once, even when two of its Tasks ran together.",
              "Your day, Time stats and Project budgets use Worked time.",
            ],
          },
        ],
      },
      {
        id: "entries",
        title: "Time Entries and Time stats",
        blocks: [
          {
            kind: "p",
            text: "The Time Entries tab lists the Time Entries for the Range you choose, Today at first. Filter by Project, Status or Member. When nothing shows, Show this week widens the Range.",
          },
          {
            kind: "p",
            text: "The Time stats tab totals the period: tracked time with idle time left out, the number of Time Entries, idle time and captures, then the time by Project and by Member.",
          },
        ],
      },
      {
        id: "idle",
        title: "Idle time",
        blocks: [
          {
            kind: "p",
            text: "With the desktop app, a Timer pauses after a while without keyboard or mouse input, and that idle time is not counted. Your Workspace's Tracking Policy sets how long: 10 minutes unless your Administrator changed it. See Desktop app for what the app asks you.",
          },
        ],
      },
    ],
  },
  {
    slug: "projects-and-tasks",
    title: "Projects and tasks",
    summary: "Opportunities, Clients, Projects and their Tasks, and who can see them.",
    icon: FolderKanban,
    sections: [
      {
        id: "opportunities",
        title: "Opportunities and Clients",
        blocks: [
          {
            kind: "p",
            text: "Opportunities is a board with one column per stage. Drag a card to another column, or open its menu to move it, rename it, change its owner, add a note, or mark it won or lost. New Opportunity adds one.",
          },
          { kind: "p", text: "Clients lists the companies you work for. A Client's page holds its details, its contacts, its Opportunities and its Projects. New Client adds one." },
        ],
      },
      {
        id: "projects",
        title: "Projects",
        blocks: [
          {
            kind: "p",
            text: "Projects lists every Project you can see, as a list or a board. Filter by status, Client, Project manager, type or due date. Each row shows the budget used and the hours tracked this month.",
          },
          { kind: "p", text: "New Project creates one. A Project's page has tabs for its overview, Tasks, time, activity, updates, notes, reminders, documentation and files." },
        ],
      },
      {
        id: "tasks",
        title: "Tasks",
        blocks: [
          {
            kind: "steps",
            items: [
              "Open Time Tracking, then the Projects & Tasks tab.",
              "Choose a Project in the list.",
              "Type the Task names, one per line, and select Add Task.",
            ],
          },
          {
            kind: "p",
            text: "Each Task has a status: To do, In progress or Done. Tasks are what the Timer asks for, on the web and in the desktop app.",
          },
        ],
      },
      {
        id: "access",
        title: "Who sees a Project",
        blocks: [
          {
            kind: "list",
            items: [
              "A Member sees the Projects they are assigned to, and the Opportunities they own or belong to.",
              "Owners and Administrators see every Project.",
              "Only an Owner or an Administrator can delete a Project.",
            ],
          },
        ],
      },
    ],
  },
  {
    slug: "desktop-app",
    title: "Desktop app",
    summary: "Install and pair the desktop app, track time from it, and what it does when you step away.",
    icon: Monitor,
    sections: [
      {
        id: "install",
        title: "Install",
        blocks: [
          {
            kind: "p",
            text: "Open Devices at the bottom of the sidebar. Under Install the desktop agent, download the installer for your computer: Windows 10 or 11, macOS 12 or later, or Ubuntu 20.04 or later.",
          },
        ],
      },
      {
        id: "pair",
        title: "Pair your computer",
        blocks: [
          {
            kind: "steps",
            items: [
              "In DocuFlow, open Devices and select Pair a device.",
              "Copy the 6-character code. It stays valid for 10 minutes.",
              "In the desktop app, type the code under Pair this device.",
            ],
          },
          { kind: "p", text: "A new code cancels the ones before it. If a code expired, select New code." },
        ],
      },
      {
        id: "timers",
        title: "Start a Timer from the app",
        blocks: [
          {
            kind: "p",
            text: "The app lists your Projects. Open one and click a Task to start its Timer. The + button adds a Task to the open Project, or a Project, without starting anything.",
          },
          {
            kind: "p",
            text: "When your Workspace allows several Timers, clicking another Task while one runs asks Add or Switch, as on the web. The day's total at the top is your Worked time.",
          },
        ],
      },
      {
        id: "away",
        title: "When you step away",
        blocks: [
          {
            kind: "p",
            text: "After a while without keyboard or mouse input, the app asks Are you still working? and counts down. The idle time is never counted.",
          },
          {
            kind: "list",
            items: [
              "I'm back, or any key or click, carries on.",
              "I'm not working stops your Timers where the idle time began.",
              "With no answer, your Timers pause when the countdown ends.",
            ],
          },
          {
            kind: "p",
            text: "When your computer sleeps or locks, your Timers pause at the moment you left and stay paused. Back at your desk, resume them from the app, or from Resume timer in the app's menu in the system tray, which brings back every Timer the pause stopped.",
          },
        ],
      },
      {
        id: "reminders",
        title: "Reminders",
        blocks: [
          {
            kind: "list",
            items: [
              "No timer running: you seem to be working and no Timer runs. Click the notification to start one.",
              "Timer is paused: you seem to be working and your Timer is paused. Click it to resume.",
            ],
          },
        ],
      },
      {
        id: "devices",
        title: "Your Devices and updates",
        blocks: [
          {
            kind: "p",
            text: "Devices lists the computers you paired, with their system, whether they are Online, Offline or Never seen, and when they were last seen.",
          },
          {
            kind: "p",
            text: "Revoke signs a computer out of every Workspace and stops it recording. Captures it had not sent yet are lost, and it must be paired again.",
          },
          {
            kind: "p",
            text: "When DocuFlow needs a newer version of the app, the app says so and DocuFlow shows a banner. Install the new version from Devices.",
          },
        ],
      },
    ],
  },
  {
    slug: "activity",
    title: "Activity",
    summary: "What captures are, when they are taken, and who reviews them.",
    icon: Activity,
    sections: [
      {
        id: "captures",
        title: "Captures",
        blocks: [
          {
            kind: "p",
            text: "While a Timer runs, the desktop app takes a screen capture at a random moment between the two intervals your Workspace sets, every 3 to 5 minutes unless your Administrator changed it. No capture is taken while no Timer runs.",
          },
          { kind: "p", text: "One capture is enough for all your Timers: it counts once, and shows on each Project that was running." },
        ],
      },
      {
        id: "policy",
        title: "The Tracking Policy",
        blocks: [
          {
            kind: "p",
            text: "The top of Activity shows your Workspace's Tracking Policy to everyone: how often captures are taken, during which hours, when the Timer pauses for idle time, and what counts as low activity. Owners and Administrators change it in Administration, on the Tracking Policy tab.",
          },
        ],
      },
      {
        id: "review",
        title: "Evidence and Gallery",
        blocks: [
          {
            kind: "p",
            text: "Evidence lists the captures for a date, filtered by Project, and by Member for Owners and Administrators. Gallery shows them as images. Low activity and Similar narrow the list to those captures.",
          },
          { kind: "p", text: "Owners and Administrators review every Member's captures, and can delete one." },
        ],
      },
      {
        id: "low-activity",
        title: "Low activity",
        blocks: [
          {
            kind: "p",
            text: "A capture is low activity when keyboard and mouse were both below the threshold, 10 % unless your Administrator changed it, in the minute before it. It is a fact about that capture, not a score.",
          },
        ],
      },
    ],
  },
  {
    slug: "administration",
    title: "Administration",
    summary: "For Owners and Administrators: the Workspace, billing, the Tracking Policy, lists and support access.",
    icon: Shield,
    sections: [
      {
        id: "workspace",
        title: "Workspace",
        blocks: [
          {
            kind: "p",
            text: "The Workspace tab shows the Workspace's name, which the Owner can rename, the Owner, the number of Members, and the time zone reminders follow. Change the time zone from there.",
          },
          {
            kind: "p",
            text: "The working days and the reminder time of the Daily Update reminder are changed there too. They start as Monday to Friday, from 18:00. Uncheck every day to stop the reminder.",
          },
          {
            kind: "p",
            text: "Invite and manage Members in People: Invite sends an invitation, and each Member has a Workspace role.",
          },
        ],
      },
      {
        id: "billing",
        title: "Billing",
        blocks: [
          { kind: "p", text: "The Billing tab shows the Plan, the Billable Seats used and the term. Card details stay with Stripe." },
        ],
      },
      {
        id: "tracking-policy",
        title: "Tracking Policy",
        blocks: [
          { kind: "p", text: "The Tracking Policy tab sets, for the whole Workspace:" },
          {
            kind: "list",
            items: [
              "Whether the desktop app takes captures, how often, and whether only during active hours.",
              "The low-activity threshold.",
              "The idle timeout, whether Members are asked first, and how long the question counts down.",
              "Simultaneous Timers: whether Members can run up to 3 Timers at once.",
            ],
          },
          { kind: "p", text: "Select Save Tracking Policy. Computers running the desktop app apply it within a minute." },
        ],
      },
      {
        id: "lists",
        title: "Pipeline and lists",
        blocks: [
          {
            kind: "p",
            text: "The Pipeline and lists tab sets the Opportunity stages, the Project types, the Sources and the Lost reasons. A change applies to everyone in the Workspace.",
          },
        ],
      },
      {
        id: "integrations",
        title: "Integrations",
        blocks: [
          { kind: "p", text: "A Service Account gives an integration its own key to DocuFlow's public API. Create one on the Integrations tab." },
        ],
      },
      {
        id: "support-access",
        title: "Support access",
        blocks: [
          {
            kind: "p",
            text: "When DocuFlow support needs to look into a problem, grant them read-only access on the Support access tab, for the time you choose. It ends on its own.",
          },
          {
            kind: "p",
            text: "The same tab can require a second factor from everyone. Anyone without one is asked to set it up.",
          },
        ],
      },
    ],
  },
  {
    slug: "faq",
    title: "Questions and fixes",
    summary: "Timers that will not start or add, totals that look low, missing captures, and the desktop app.",
    icon: MessageCircleQuestion,
    sections: [
      {
        id: "start-unavailable",
        title: "I cannot start a Timer",
        blocks: [
          {
            kind: "p",
            text: "Choose a Project and a Task first. If the Project has no Task, add one on the Projects & Tasks tab of Time Tracking. If the Project is missing from the list, ask an Administrator to assign you to it.",
          },
        ],
      },
      {
        id: "first-stopped",
        title: "Starting a Timer stopped the other one",
        blocks: [
          {
            kind: "p",
            text: "Either your Workspace runs one Timer at a time, or you chose Switch. To keep both, an Owner or Administrator turns on Simultaneous Timers, then choose Add.",
          },
        ],
      },
      {
        id: "add-missing",
        title: "Add is not offered",
        blocks: [
          {
            kind: "p",
            text: "3 Timers already run, the Task already has a Timer, or a Timer without a Task runs on that Project. Stop one, or choose another Task.",
          },
        ],
      },
      {
        id: "total-low",
        title: "My day is shorter than my Time Entries",
        blocks: [
          {
            kind: "p",
            text: "Worked time counts each hour once. When two Timers ran together, their Time Entries add up to more than your day; the shared part is shown as simultaneous.",
          },
        ],
      },
      {
        id: "no-captures",
        title: "No captures appear",
        blocks: [
          {
            kind: "list",
            items: [
              "Captures are only taken while a Timer runs, by a paired desktop app that is open.",
              "The Tracking Policy may have captures turned off, or limited to active hours.",
              "Your computer may need you to allow the app to record the screen.",
            ],
          },
        ],
      },
      {
        id: "update-required",
        title: "The desktop app asks for an update",
        blocks: [
          {
            kind: "p",
            text: "Install the latest version from Devices. Until then the app cannot start a Timer. DocuFlow also shows a banner naming the computers to update.",
          },
        ],
      },
      {
        id: "policy-delay",
        title: "A Tracking Policy change has not reached my computer",
        blocks: [{ kind: "p", text: "Computers apply a change within a minute, while the app is open and paired." }],
      },
      {
        id: "code-expired",
        title: "My pairing code expired",
        blocks: [{ kind: "p", text: "A code lasts 10 minutes. On Devices, select New code and type the new one." }],
      },
    ],
  },
];

/** Addresses of the v1 topics that live on under a v2 article. */
export const HELP_SLUG_ALIASES: Record<string, string> = {
  "crm-projects-tasks": "projects-and-tasks",
  "devices-entries-screencasts": "time-tracking",
  "faq-troubleshooting": "faq",
};

export function findHelpArticle(slug: string): HelpArticle | undefined {
  const target = HELP_SLUG_ALIASES[slug] ?? slug;
  return HELP_ARTICLES.find((article) => article.slug === target);
}
