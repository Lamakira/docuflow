import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { useReturnFocus } from "./returnFocus";
import { Link, useLocation } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { useTimeTracker } from "@/contexts/TimeTrackerContext";
import type { SafeUser } from "@shared/schema";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { SidebarProvider } from "@/components/ui/sidebar";
import { V2AppBar } from "./V2AppBar";
import { V2CommandBar } from "./V2CommandBar";
import { V2ContextPanel } from "./V2ContextPanel";
import { V2PageTitle } from "./V2PageTitle";
import { V2Rail } from "./V2Rail";
import { V2TimerChip } from "./V2TimerChip";
import { useV2Fonts } from "./useV2Fonts";
import { WorkspaceSecondFactor } from "./V2SupportAccess";
import { V2FirstWorkspace } from "./V2FirstWorkspace";
import { V2WorkspaceChooser } from "./V2WorkspaceChooser";
import { selectCommandPanel } from "./chrome";
import { canManageAdministration } from "./administration";
import { AGENT_UPDATE_PATH, agentUpdateBanner, type AgentUpdateResponse } from "./agentUpdate";
import { planGateCopy, planGateFor, trialNotice, useEntitlements } from "./plan";
import {
  chromeLayoutForViewport,
  contextSurface,
  administrationTabHref,
  navIdForPath,
  readRailCollapsed,
  writeRailCollapsed,
  type V2ChromeLayout,
  type V2CommandPanel,
} from "./presentation";
import { motionForSurface } from "./motion";
import { notify } from "./notify";
import { invitationAcceptPath, myInvitationsPath } from "./people";
import {
  SUPPORT_GRANTS_PATH,
  secondFactorBlocksPage,
  supportAccessNotice,
  TWO_FACTOR_PATH,
  workspaceNeedsSecondFactor,
  type SupportGrantView,
  type WorkspaceAssurance,
} from "./supportAccess";
import { chooserInvitationRows, workspaceEntry, type MembershipsResponse, type PendingInvitationOption } from "./workspace";
import { flags } from "@/lib/featureFlags";
import "./tokens.css";

const RAIL_DESTINATION_MOTION = motionForSurface("rail-destination").enterExit;
const WORKSPACE_SWITCH_MOTION = motionForSurface("workspace-switch").enterExit;

const DESKTOP_LAYOUT = chromeLayoutForViewport(1280);

const V2ChromeContext = createContext<{
  openPanel: (panel: V2CommandPanel) => void;
  layout: V2ChromeLayout;
  memberships: MembershipsResponse | undefined;
  switchWorkspace: (workspaceId: string) => Promise<void>;
}>({
  openPanel: () => {},
  layout: DESKTOP_LAYOUT,
  memberships: undefined,
  switchWorkspace: async () => {},
});

export function useV2Chrome() {
  return useContext(V2ChromeContext);
}

function useViewportWidth(): number {
  const [width, setWidth] = useState(() => (typeof window === "undefined" ? 1280 : window.innerWidth));
  useEffect(() => {
    const sync = () => setWidth(window.innerWidth);
    sync();
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, []);
  return width;
}

async function switchWorkspace(workspaceId: string): Promise<void> {
  await apiRequest("PUT", "/api/memberships/active", { workspaceId });
  await queryClient.invalidateQueries();
}

async function acceptPendingInvitation(token: string): Promise<void> {
  await apiRequest("POST", invitationAcceptPath(), { token });
  await queryClient.invalidateQueries();
}

function openWorkspace(workspaceId: string) {
  switchWorkspace(workspaceId).catch((error) => notify.error(error, { fallback: "Workspace could not be opened." }));
}

function acceptInvitation(token: string) {
  acceptPendingInvitation(token)
    .then(() => notify.success("Invitation accepted"))
    .catch((error) => notify.error(error, { fallback: "Invitation could not be accepted." }));
}

export function V2Shell({ children }: { children: React.ReactNode }) {
  const [location] = useLocation();
  const [collapsed, setCollapsed] = useState(() =>
    typeof window === "undefined" ? false : readRailCollapsed(window.localStorage),
  );
  const [panel, setPanel] = useState<V2CommandPanel | null>(null);
  const [navOpen, setNavOpen] = useState(false);
  const width = useViewportWidth();
  const layout = chromeLayoutForViewport(width);
  const mobile = layout.mode === "mobile";
  const surface = contextSurface(panel, layout, location);
  const { isRunning, activeEntry } = useTimeTracker();
  const { data: users = [] } = useQuery<SafeUser[]>({ queryKey: ["/api/users"] });
  const { data: projectsResponse } = useQuery<{ total?: number }>({
    queryKey: ["/api/crm/projects", "v2-count"],
    queryFn: () => fetch("/api/crm/projects?pageSize=1&kind=delivery").then((res) => res.json()),
  });
  const { data: memberships } = useQuery<MembershipsResponse>({
    queryKey: ["/api/memberships"],
    // Every Workspace Role check reads this. The first read can land before the
    // identity session does, and with the app's retry: false and staleTime:
    // Infinity a failed read would stick until a full reload.
    retry: 3,
    retryDelay: (attempt) => 500 * 2 ** attempt,
  });
  const { data: invitations = [] } = useQuery<PendingInvitationOption[]>({
    queryKey: [myInvitationsPath()],
    enabled: Boolean(memberships),
  });
  const { data: entitlements } = useEntitlements();
  const { data: assurance, isLoading: assuranceLoading } = useQuery<WorkspaceAssurance>({
    queryKey: [TWO_FACTOR_PATH],
    enabled: Boolean(memberships?.activeWorkspaceId),
  });
  const secondFactorRequired = workspaceNeedsSecondFactor(assurance);
  const secondFactorBlocked = secondFactorBlocksPage(assurance, location);
  const { data: supportGrants = [] } = useQuery<SupportGrantView[]>({
    queryKey: [SUPPORT_GRANTS_PATH],
    enabled: Boolean(memberships?.activeWorkspaceId) && !assuranceLoading && !secondFactorRequired,
  });
  const supportNotice = supportAccessNotice(supportGrants);
  const planGate = planGateFor(navIdForPath(location), entitlements);
  const trial = trialNotice(entitlements);
  const { data: agentUpdate } = useQuery<AgentUpdateResponse>({
    queryKey: [AGENT_UPDATE_PATH],
    enabled: Boolean(memberships?.activeWorkspaceId),
    staleTime: 5 * 60_000,
  });
  const agentBanner = agentUpdateBanner(agentUpdate);

  useEffect(() => {
    setPanel(null);
    setNavOpen(false);
  }, [location]);

  useEffect(() => {
    if (!mobile) setNavOpen(false);
  }, [mobile]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      setPanel(null);
      setNavOpen(false);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useV2Fonts();

  const chrome = useMemo(
    () => ({
      openPanel: (next: V2CommandPanel) => {
        if (next === "ask" && !flags.askDocuflow) return;
        setNavOpen(false);
        setPanel((current) => selectCommandPanel(current, next));
      },
      layout,
      memberships,
      switchWorkspace,
    }),
    [layout, memberships],
  );
  const timerWorkspaceLabel =
    memberships?.memberships.find((row) => row.workspaceId === activeEntry?.workspaceId)?.workspaceName ??
    null;
  const current = memberships?.memberships.find((row) => row.workspaceId === memberships.activeWorkspaceId);
  const workspaceName = current?.workspaceName ?? "Workspace";
  const memberCount = users.length;
  const projectCount = projectsResponse?.total ?? 0;
  const sheetOpen = surface.kind !== "none";
  const phoneSheet = surface.kind === "sheet";
  const returnFocus = useReturnFocus(sheetOpen);
  // The phone drawer is opened by the app bar's menu button, not a SheetTrigger.
  const navReturnFocus = useReturnFocus(navOpen);
  const entry = workspaceEntry({
    memberships: memberships?.memberships ?? [],
    lastActiveWorkspaceId: memberships?.preferredWorkspaceId ?? null,
    invitations,
  });
  const onInvitation = location.startsWith("/invitations/");
  // Flow 4's secondary action stands ahead of the chooser: a User with
  // Memberships reaches Workspace creation without being sent into one first.
  const onNewWorkspace = location === "/workspaces/new";

  function selectPanel(next: V2CommandPanel | null) {
    if (next === "ask" && !flags.askDocuflow) return;
    setNavOpen(false);
    setPanel(next);
  }

  function setRailOpen(open: boolean) {
    const next = !open;
    setCollapsed(next);
    writeRailCollapsed(window.localStorage, next);
  }

  if (onInvitation) {
    return <V2ChromeContext.Provider value={chrome}>{children}</V2ChromeContext.Provider>;
  }

  if (onNewWorkspace) {
    return (
      <V2ChromeContext.Provider value={chrome}>
        <V2FirstWorkspace />
      </V2ChromeContext.Provider>
    );
  }

  // Flow 1: a User who belongs nowhere names a Workspace instead of entering one.
  if (memberships && entry.kind === "first-run") {
    return (
      <V2ChromeContext.Provider value={chrome}>
        <V2FirstWorkspace belongedBefore={memberships.hasArchivedMemberships === true} />
      </V2ChromeContext.Provider>
    );
  }

  if (memberships && entry.kind === "chooser") {
    return (
      <V2ChromeContext.Provider value={chrome}>
        <V2WorkspaceChooser
          rows={entry.rows}
          newWorkspaceHref="/workspaces/new"
          invitations={chooserInvitationRows(invitations)}
          onChoose={openWorkspace}
          onAccept={acceptInvitation}
        />
      </V2ChromeContext.Provider>
    );
  }

  return (
    <V2ChromeContext.Provider value={chrome}>
      <SidebarProvider
        mobile={layout.mode === "mobile"}
        open={!collapsed}
        onOpenChange={setRailOpen}
        openMobile={navOpen}
        onOpenMobileChange={setNavOpen}
        className="df-v2 df-shell"
        data-testid="v2-shell"
        data-chrome={layout.mode}
        data-page-primary="case-ink"
        data-timer-running={isRunning ? "true" : "false"}
        data-sheet-open={phoneSheet ? "true" : "false"}
        style={
          {
            height: "100vh",
            display: "flex",
            overflow: "hidden",
            "--sidebar-width": "var(--df-rail-width)",
            "--sidebar-width-icon": "var(--df-rail-collapsed)",
          } as React.CSSProperties
        }
      >
        <a href="#df-main" className="df-skip-link">
          Skip to content
        </a>
        <V2PageTitle />
        <V2Rail
          workspaceName={workspaceName}
          memberCount={memberCount}
          projectCount={projectCount}
          memberships={memberships}
          timerWorkspaceId={activeEntry?.workspaceId ?? null}
          onSwitchWorkspace={openWorkspace}
          onCloseAutoFocus={navReturnFocus.onCloseAutoFocus}
        />
        <div
          style={{
            flex: 1,
            minWidth: 0,
            display: "flex",
            flexDirection: "column",
            overflow: mobile ? "hidden" : "auto",
          }}
        >
          <div
            style={{
              flex: 1,
              minWidth: layout.contentMinWidth ?? 0,
              minHeight: 0,
              display: "flex",
              flexDirection: "column",
            }}
          >
            {layout.chrome === "app-bar" ? (
              <V2AppBar
                workspaceName={workspaceName}
                panel={panel}
                onPanel={selectPanel}
                onMenu={() => setNavOpen(true)}
                navOpen={navOpen}
              />
            ) : (
              <V2CommandBar
                workspaceName={workspaceName}
                panel={panel}
                onPanel={selectPanel}
                timerWorkspaceLabel={timerWorkspaceLabel}
              />
            )}
            <div className="df-chrome-body">
              <div className="df-stage">
                {layout.timer === "strip" ? (
                  <V2TimerChip variant="strip" workspaceLabel={timerWorkspaceLabel} />
                ) : null}
                <main id="df-main" tabIndex={-1} className="df-main" data-motion={RAIL_DESTINATION_MOTION}>
                  <div
                    key={memberships?.activeWorkspaceId ?? "workspace"}
                    className="df-workspace-content"
                    data-motion={WORKSPACE_SWITCH_MOTION}
                    data-testid="v2-workspace-content"
                  >
                    {planGate && entitlements ? (
                      <div className="df-plan-banner" role="status" data-plan-gate={planGate.kind} data-testid="v2-plan-banner">
                        <p>{planGateCopy(planGate, entitlements)}</p>
                        {canManageAdministration(current?.workspaceRole ?? "") ? (
                          <Button asChild variant="outline" size="sm" className="df-btn">
                            <Link href={administrationTabHref("billing")}>See Plans</Link>
                          </Button>
                        ) : null}
                      </div>
                    ) : trial && canManageAdministration(current?.workspaceRole ?? "") ? (
                      <div className="df-plan-banner" role="status" data-plan-gate="trial" data-testid="v2-trial-banner">
                        <p>{trial.copy}</p>
                        <Button asChild variant="outline" size="sm" className="df-btn">
                          <Link href={administrationTabHref("billing")}>{trial.action}</Link>
                        </Button>
                      </div>
                    ) : null}
                    {!secondFactorRequired && supportNotice ? (
                      <div className="df-plan-banner" role="status" data-testid="v2-support-access-banner">
                        <p>{supportNotice}</p>
                      </div>
                    ) : null}
                    {agentBanner ? (
                      <div className="df-plan-banner" role="status" data-testid="v2-agent-update-banner">
                        <p>{agentBanner.copy}</p>
                        <Button asChild variant="outline" size="sm" className="df-btn">
                          <Link href={agentBanner.href}>{agentBanner.linkLabel}</Link>
                        </Button>
                      </div>
                    ) : null}
                    {secondFactorBlocked ? (
                      <WorkspaceSecondFactor />
                    ) : assuranceLoading && memberships?.activeWorkspaceId ? null : (
                      children
                    )}
                  </div>
                </main>
              </div>
            </div>
          </div>
        </div>
        <Sheet open={sheetOpen} onOpenChange={(open) => { if (!open) setPanel(null); }}>
          <SheetContent onCloseAutoFocus={returnFocus.onCloseAutoFocus}
            onOpenAutoFocus={(event) => {
              // The inbox opens on itself, not on its first control: while the list
              // loads that is an Email toggle, one Enter away from a changed setting.
              if (panel !== "notifications") return;
              event.preventDefault();
              (event.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>(".df-context-sheet-body")?.focus();
            }}
            side={phoneSheet ? "bottom" : "right"}
            overlayClassName="df-command-scrim"
            closeClassName="df-sheet-close"
            className={phoneSheet ? "df-v2 df-context-sheet" : "df-v2 df-context-drawer"}
          >
            {panel && sheetOpen ? (
              <>
                <SheetTitle className="sr-only">
                  {panel === "ask" ? "Ask DocuFlow" : "Notifications"}
                </SheetTitle>
                <V2ContextPanel panel={panel} onClose={() => setPanel(null)} surface={phoneSheet ? "sheet" : "side-panel"} />
              </>
            ) : null}
          </SheetContent>
        </Sheet>
      </SidebarProvider>
    </V2ChromeContext.Provider>
  );
}
