import { useEffect, useState } from "react";
import { MenuIcon, SearchIcon, SparkleIcon } from "./icons";
import { SearchOverlay } from "./V2CommandBar";
import { V2NotificationsButton } from "./V2NotificationsButton";
import { selectCommandPanel } from "./chrome";
import { workspaceInitials, type V2CommandPanel } from "./presentation";
import { flags } from "@/lib/featureFlags";

type V2AppBarProps = {
  workspaceName: string;
  panel: V2CommandPanel | null;
  onPanel: (panel: V2CommandPanel | null) => void;
  onMenu: () => void;
  navOpen?: boolean;
};

export function V2AppBar({ workspaceName, panel, onPanel, onMenu, navOpen = false }: V2AppBarProps) {
  const [searchOpen, setSearchOpen] = useState(false);
  const initials = workspaceInitials(workspaceName);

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

  return (
    <>
      <header className="df-app-bar" data-testid="v2-app-bar">
        <button type="button" className="df-app-icon" onClick={onMenu} aria-label="Open navigation" aria-expanded={navOpen} data-testid="v2-menu">
          <MenuIcon />
        </button>
        <span className="df-tile" style={{ width: 22, height: 22, borderRadius: 4, fontSize: 9.5 }}>
          {initials}
        </span>
        <span className="df-app-ws">{workspaceName}</span>
        <button
          type="button"
          className="df-app-icon"
          onClick={() => setSearchOpen(true)}
          aria-label={`Search ${workspaceName}`}
          data-testid="v2-search"
        >
          <SearchIcon />
        </button>
        {flags.askDocuflow ? (
          <button
            type="button"
            className="df-app-icon"
            data-testid="v2-ask"
            aria-label="Ask DocuFlow"
            aria-expanded={panel === "ask"}
            aria-haspopup="dialog"
            onClick={() => onPanel(selectCommandPanel(panel, "ask"))}
          >
            <SparkleIcon />
          </button>
        ) : null}
        <V2NotificationsButton
          variant="app"
          open={panel === "notifications"}
          onToggle={() => onPanel(selectCommandPanel(panel, "notifications"))}
        />
      </header>
      {searchOpen ? <SearchOverlay workspaceName={workspaceName} onClose={() => setSearchOpen(false)} /> : null}
    </>
  );
}
