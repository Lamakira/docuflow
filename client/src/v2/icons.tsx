import {
  CircleAlert,
  Activity,
  FilterX,
  SearchX,
  ArrowLeftRight,
  Bell,
  Building2,
  Calendar,
  ChartColumn,
  Clock,
  FileText,
  Folder,
  Grid2x2,
  HelpCircle,
  KeyRound,
  ListChecks,
  Menu,
  Monitor,
  MoreVertical,
  PanelLeft,
  Paperclip,
  Check,
  Pause,
  Play,
  Search,
  Send,
  Square,
  Settings,
  ShieldCheck,
  Sparkles,
  StickyNote,
  Target,
  UserRound,
  Users,
  Webhook,
  X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { swatchStyle } from "./palette";
import { sourceIcon } from "./sourceIcons";
import type { V2NavId } from "./presentation";

const stroke = { width: 15, height: 15, strokeWidth: 1.4 };

/* Lucide strokes and fills in currentColor, and an SVG presentation attribute
   cannot be trusted to resolve var(), so the token rides on the CSS colour. */
function tone(token: string) {
  return { style: { color: `var(${token})` } };
}

export const NAV_ICONS: Record<V2NavId, LucideIcon> = {
  today: Calendar,
  opportunities: Target,
  clients: Building2,
  projects: Grid2x2,
  documents: Folder,
  "project-documentation": FileText,
  time: Clock,
  activity: Activity,
  analytics: ChartColumn,
  people: Users,
  administration: Settings,
  help: HelpCircle,
  devices: Monitor,
};

export function RailIcon({ id, active }: { id: V2NavId; active: boolean }) {
  const Icon = NAV_ICONS[id];
  return <Icon {...stroke} {...tone(active ? "--df-case-ink" : "--df-archive-slate")} />;
}

export function CollapseIcon() {
  return <PanelLeft {...stroke} {...tone("--df-archive-slate")} />;
}

export function SwapIcon() {
  return <ArrowLeftRight width={14} height={14} strokeWidth={1.4} {...tone("--df-archive-slate")} />;
}

export function SearchIcon() {
  return <Search width={14} height={14} strokeWidth={1.4} {...tone("--df-archive-slate")} />;
}

export function MenuIcon() {
  return <Menu width={18} height={18} strokeWidth={1.5} {...tone("--df-case-ink")} />;
}

export function SparkleIcon() {
  return <Sparkles width={13} height={13} strokeWidth={1.4} {...tone("--df-case-ink")} />;
}

export function BellIcon() {
  return <Bell width={15} height={15} strokeWidth={1.4} {...tone("--df-case-ink")} />;
}

export function PauseIcon() {
  return <Pause width={13} height={13} strokeWidth={1.6} fill="currentColor" {...tone("--df-case-ink")} />;
}

export function PlayIcon() {
  return <Play width={13} height={13} strokeWidth={1.6} fill="currentColor" {...tone("--df-case-ink")} />;
}

export function KebabIcon() {
  return <MoreVertical width={12} height={12} strokeWidth={1.4} {...tone("--df-archive-slate")} />;
}

export function CloseIcon() {
  return <X width={14} height={14} strokeWidth={1.4} {...tone("--df-archive-slate")} />;
}

export function CheckIcon() {
  return <Check width={12} height={12} strokeWidth={1.8} {...tone("--df-signed-off")} />;
}

/** The tick inside a done Task's green badge: paper on the fill, in both palettes. */
export function TaskCheckIcon() {
  return <Check width={11} height={11} strokeWidth={3} aria-hidden {...tone("--df-fill-paper")} />;
}

export type EmptyStateIconId =
  | "tasks"
  | "time"
  | "activity"
  | "updates"
  | "notes"
  | "reminders"
  | "documents"
  | "files"
  | "failed"
  | "search"
  | "filters"
  | "access"
  | "clients"
  | "projects"
  | "opportunities"
  | "people"
  | "devices"
  | "keys"
  | "webhooks";

const EMPTY_STATE_ICONS: Record<EmptyStateIconId, LucideIcon> = {
  tasks: ListChecks,
  time: Clock,
  activity: Activity,
  updates: Send,
  notes: StickyNote,
  reminders: Bell,
  documents: FileText,
  files: Paperclip,
  failed: CircleAlert,
  search: SearchX,
  filters: FilterX,
  access: ShieldCheck,
  clients: Users,
  projects: Folder,
  opportunities: Target,
  people: UserRound,
  devices: Monitor,
  keys: KeyRound,
  webhooks: Webhook,
};

export function EmptyStateIcon({ id }: { id: EmptyStateIconId }) {
  const Icon = EMPTY_STATE_ICONS[id];
  return <Icon width={18} height={18} strokeWidth={1.5} aria-hidden {...tone("--df-archive-slate")} />;
}

export function StopIcon() {
  return <Square width={11} height={11} strokeWidth={1.6} fill="currentColor" {...tone("--df-case-ink")} />;
}

export function SendIcon() {
  return <Send width={14} height={14} strokeWidth={1.6} {...tone("--df-card-white")} />;
}

/**
 * A Client Source as one mark wherever it shows. A brand wears its hue through
 * the swatch ink palette.ts contrast-checks for each ground; a Source without
 * a mark falls back to its colour dot when it has one. `inline` sits in a line
 * of text or a select; `box` fills the mark box on Pipeline & lists.
 */
export function SourceMark({
  value,
  color,
  size = "inline",
}: {
  value: string | null | undefined;
  color?: string;
  size?: "inline" | "box";
}) {
  const spec = sourceIcon(value);
  if (spec) {
    const { Icon, hue, shape, viewBox } = spec;
    return (
      <Icon
        className="df-source-icon"
        data-size={size}
        data-shape={shape}
        viewBox={viewBox}
        data-brand={hue ? "" : undefined}
        style={hue ? swatchStyle(hue) : undefined}
        aria-hidden="true"
      />
    );
  }
  if (!color) return null;
  return <span className="df-pipeline-swatch" style={swatchStyle(color)} aria-hidden="true" />;
}
