import { useEffect, useState } from "react";
import { Link, useLocation } from "wouter";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { WorkspaceSearchResponse } from "@shared/workspaceSearch";
import { useAuth } from "@/hooks/useAuth";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { BellIcon, SearchIcon, SparkleIcon } from "./icons";
import { V2TimerChip } from "./V2TimerChip";
import { composeSearch, selectCommandPanel, SEARCH_HINT } from "./chrome";
import { motionForSurface } from "./motion";
import { type V2CommandPanel, breadcrumbFor } from "./presentation";
import { useRecordLabel, useRecordRoot } from "./useRecordLabel";
import { useV2Chrome } from "./V2Shell";
import { V2EmptyLine, V2LoadFailed } from "./V2EmptyState";
import { Button } from "@/components/ui/button";

const SEARCH_MOTION = motionForSurface("search-overlay").enterExit;

type Panel = V2CommandPanel | null;

type V2CommandBarProps = {
  workspaceName: string;
  panel: Panel;
  onPanel: (panel: Panel) => void;
  timerWorkspaceLabel?: string | null;
};

export function V2CommandBar({
  workspaceName,
  panel,
  onPanel,
  timerWorkspaceLabel = null,
}: V2CommandBarProps) {
  const [location] = useLocation();
  const recordLabel = useRecordLabel(location);
  const crumbs = breadcrumbFor(location, workspaceName, recordLabel, useRecordRoot(location));
  const [searchOpen, setSearchOpen] = useState(false);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      const typing =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.isContentEditable;
      if (event.key === "/" && !typing) {
        event.preventDefault();
        setSearchOpen(true);
      }
      if (event.key === "Escape") setSearchOpen(false);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const { data: unread } = useQuery<{ count: number }>({
    queryKey: ["/api/notifications/unread-count"],
  });
  const unreadCount = unread?.count ?? 0;

  return (
    <>
      <header className="df-command" data-testid="v2-command-bar">
        <nav className="df-crumb">
          {crumbs.map((crumb, index) => (
            <span key={`${crumb.label}-${index}`}>
              {index > 0 ? <span style={{ color: "var(--df-placeholder)" }}>/</span> : null}
              {crumb.href ? (
                <Link href={crumb.href} style={{ color: "var(--df-archive-slate)" }}>
                  {crumb.label}
                </Link>
              ) : (
                <span style={{ color: "var(--df-case-ink)" }}>{crumb.label}</span>
              )}
            </span>
          ))}
        </nav>

        <button
          type="button"
          className="df-search"
          onClick={() => setSearchOpen(true)}
          aria-label={`Search ${workspaceName}`}
          data-testid="v2-search"
        >
          <SearchIcon />
          <span className="df-search-fit">
            <span className="df-search-label">Search {workspaceName}</span>
          </span>
          <span className="df-keycap">/</span>
        </button>

        <div style={{ flex: 1 }} />

        <V2TimerChip workspaceLabel={timerWorkspaceLabel} />

        <Button variant="outline" type="button" data-testid="v2-ask" onClick={() => onPanel(selectCommandPanel(panel, "ask"))} className="df-btn">
          <SparkleIcon />
          <span className="df-command-label">Ask DocuFlow</span>
        </Button>

        <Button variant="outline" size="icon" type="button" data-testid="v2-notifications" onClick={() => onPanel(selectCommandPanel(panel, "notifications"))} aria-label="Notifications" className="df-btn">
          <BellIcon />
          {unreadCount > 0 ? <span className="df-badge">{unreadCount > 99 ? "99+" : unreadCount}</span> : null}
        </Button>
      </header>

      {searchOpen ? <SearchOverlay workspaceName={workspaceName} onClose={() => setSearchOpen(false)} /> : null}
    </>
  );
}

/** A pause after the last keystroke before searching, so typing sends one request (F126). */
const SEARCH_PAUSE_MS = 200;
/** "Searching…" shows only once a request has run this long, so a quick one never flashes. */
const SEARCHING_DELAY_MS = 250;

type SearchResult = { query: string; response: WorkspaceSearchResponse };

// One request; the server keeps the reader to what they may see (F127).
async function loadSearch(query: string): Promise<SearchResult> {
  const res = await fetch(`/api/workspace-search?q=${encodeURIComponent(query)}`, { credentials: "include" });
  if (!res.ok) throw new Error("Search failed");
  return { query, response: (await res.json()) as WorkspaceSearchResponse };
}

/** `value`, once it has stopped changing for `delay` ms. */
function useSettled<T>(value: T, delay: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), delay);
    return () => window.clearTimeout(timer);
  }, [value, delay]);
  return settled;
}

/** True once `on` has held for `delay` ms; false as soon as it drops. */
function useHeld(on: boolean, delay: number): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!on) {
      setHeld(false);
      return;
    }
    const timer = window.setTimeout(() => setHeld(true), delay);
    return () => window.clearTimeout(timer);
  }, [on, delay]);
  return held;
}

export function SearchOverlay({ workspaceName, onClose }: { workspaceName: string; onClose: () => void }) {
  const [query, setQuery] = useState("");
  // Where search was opened from (the top-bar button when it was clicked), to
  // hand focus back on close: the overlay unmounts, so Radix alone lands on <body>.
  const [opener] = useState<HTMLElement | null>(() =>
    document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null,
  );
  const [, navigate] = useLocation();
  const trimmed = query.trim();
  const settled = useSettled(trimmed, SEARCH_PAUSE_MS);
  const { user } = useAuth();
  const { memberships } = useV2Chrome();
  const { data, isFetching, isError, refetch } = useQuery({
    queryKey: ["/api/workspace-search", settled, user?.id ?? "", memberships?.activeWorkspaceId ?? ""],
    queryFn: () => loadSearch(settled),
    enabled: settled.length > 0,
    // The last results stay on screen while the next search runs.
    placeholderData: keepPreviousData,
    // The app's default keeps a query forever; a search must see what was added since.
    staleTime: 0,
  });
  const searching = useHeld(trimmed.length > 0 && isFetching, SEARCHING_DELAY_MS);
  const model = composeSearch({ query: data?.query ?? "", response: data?.response });
  const failed = trimmed.length > 0 && isError && !isFetching;
  const current = !isFetching && data?.query === trimmed;
  const announcement = trimmed && current && !failed ? model.announcement : "";

  return (
    <CommandDialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      onCloseAutoFocus={(event) => {
        if (!opener?.isConnected) return;
        event.preventDefault();
        opener.focus();
      }}
      shouldFilter={false}
      overlayClassName="df-command-scrim"
      className="df-v2 df-command-palette"
      title={`Search ${workspaceName}`}
      data-testid="v2-search-overlay"
    >
      <CommandInput
        value={query}
        onValueChange={setQuery}
        placeholder={`Search ${workspaceName}`}
        data-motion={SEARCH_MOTION}
      />
      <p className="df-sr-only" aria-live="polite" data-testid="v2-search-count">
        {announcement}
      </p>
      <CommandList className="df-search-hits">
        {!trimmed ? (
          // Without this the palette is an input and nothing else, which on a
          // phone reads as a stray field rather than a surface waiting for a
          // query.
          <CommandEmpty>
            <V2EmptyLine>{SEARCH_HINT}</V2EmptyLine>
          </CommandEmpty>
        ) : searching ? (
          <p className="df-note">Searching…</p>
        ) : null}
        {!trimmed || searching ? null : failed ? (
          <V2LoadFailed title="Search failed" onRetry={() => void refetch()} />
        ) : current && model.noHits ? (
          <CommandEmpty>
            <V2EmptyLine>{model.noHits}</V2EmptyLine>
          </CommandEmpty>
        ) : null}
        {!trimmed || failed
          ? null
          : model.groups.map((group) => (
              <CommandGroup key={group.kind} heading={group.heading}>
                {group.rows.map((row) => (
                  <CommandItem
                    key={row.id}
                    value={row.id}
                    className="df-search-row"
                    onSelect={() => {
                      onClose();
                      navigate(row.href);
                    }}
                  >
                    <span className="df-search-title">{row.title}</span>
                    {row.meta ? <span className="df-search-meta">{row.meta}</span> : null}
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
      </CommandList>
    </CommandDialog>
  );
}
