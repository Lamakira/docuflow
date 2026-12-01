import { Link, useLocation } from "wouter";
import { useTheme } from "@/components/ThemeProvider";
import { useAuth } from "@/hooks/useAuth";
import { signOutOfIdentityProvider } from "@/lib/identitySession";
import { queryClient } from "@/lib/queryClient";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { composeAccountMenu } from "./chrome";
import { BrandLockup, BrandMark } from "./BrandMark";
import { V2ThemeToggle } from "./V2ThemeToggle";
import { V2UserAvatar } from "./V2UserAvatar";
import { isPlatformAdmin } from "./platform";
import {
  CloseIcon,
  CollapseIcon,
  KebabIcon,
  RailIcon,
  SwapIcon,
} from "./icons";
import {
  V2_FOOTER_NAV,
  V2_NAV,
  destinationsInReach,
  memberCountLabel,
  navIdForPath,
  workspaceInitials,
  workspaceRoleLabel,
} from "./presentation";
import { workspaceSwitcher, type MembershipOption, type MembershipsResponse } from "./workspace";
import { planGateFor, useEntitlements } from "./plan";
import { useRecordRoot } from "./useRecordLabel";

type V2RailProps = {
  workspaceName: string;
  memberCount: number;
  projectCount: number;
  memberships?: MembershipsResponse;
  timerWorkspaceId?: string | null;
  onSwitchWorkspace?: (workspaceId: string) => void;
  /** Hands focus back to the app bar's menu button when the phone drawer closes. */
  onCloseAutoFocus?: (event: Event) => void;
};

export function V2Rail({
  workspaceName,
  memberCount,
  projectCount,
  memberships,
  timerWorkspaceId = null,
  onSwitchWorkspace,
  onCloseAutoFocus,
}: V2RailProps) {
  const [location] = useLocation();
  const { user } = useAuth();
  const { theme } = useTheme();
  const { state, isMobile, toggleSidebar, setOpenMobile } = useSidebar();
  const collapsed = state === "collapsed" && !isMobile;
  const account = composeAccountMenu({ theme, platformAdmin: isPlatformAdmin(user) });
  const activeId = navIdForPath(location, useRecordRoot(location));
  const initials = workspaceInitials(workspaceName);
  const displayName =
    user?.firstName && user?.lastName
      ? `${user.firstName} ${user.lastName}`
      : user?.email || "User";
  const userInitials =
    user?.firstName && user?.lastName
      ? `${user.firstName[0]}${user.lastName[0]}`.toUpperCase()
      : (user?.email?.[0] ?? "U").toUpperCase();
  const current = memberships?.memberships.find((row) => row.workspaceId === memberships.activeWorkspaceId);
  const workspaceRole = current?.workspaceRole ?? "";
  // Undefined memberships is "not loaded", not a Member. Do not pass "" into reach (#258).
  const roleForReach = memberships === undefined ? null : workspaceRole;
  const role = current ? workspaceRoleLabel(current.workspaceRole) : "";
  const { data: entitlements } = useEntitlements();

  async function handleSignOut() {
    try {
      queryClient.cancelQueries();
      queryClient.setQueryData(["/api/auth/user"], null);
      queryClient.removeQueries({
        predicate: ({ queryKey }) => queryKey[0] !== "/api/auth/user",
      });
      await signOutOfIdentityProvider();
      window.location.href = "/auth";
    } catch {
      window.location.href = "/auth";
    }
  }

  return (
    <Sidebar
      collapsible="icon"
      className="df-v2 df-rail"
      data-collapsed={collapsed ? "true" : "false"}
      data-testid="v2-rail"
      mobileTitle="Navigation"
      mobileDescription="The pages of this Workspace"
      onCloseAutoFocus={onCloseAutoFocus}
      overlayClassName="df-command-scrim"
    >
      <SidebarHeader className="df-rail-head">
        <div className="df-rail-brand">
          {collapsed ? (
            <button
              type="button"
              className="df-rail-expand"
              aria-label="Expand navigation"
              aria-expanded="false"
              title="Expand navigation"
              onClick={toggleSidebar}
              data-testid="v2-rail-collapse"
            >
              <BrandMark />
            </button>
          ) : (
            <>
              <BrandLockup />
              <button
                type="button"
                className="df-rail-collapse"
                aria-label={isMobile ? "Close navigation" : "Collapse navigation"}
                aria-expanded={isMobile ? undefined : true}
                onClick={isMobile ? () => setOpenMobile(false) : toggleSidebar}
                data-testid="v2-rail-collapse"
              >
                {isMobile ? <CloseIcon /> : <CollapseIcon />}
              </button>
            </>
          )}
        </div>

        <WorkspaceSelector
          name={workspaceName}
          initials={initials}
          memberCount={memberCount}
          collapsed={collapsed}
          memberships={memberships}
          timerWorkspaceId={timerWorkspaceId}
          onSwitchWorkspace={onSwitchWorkspace}
        />
      </SidebarHeader>

      <SidebarContent className="df-rail-body">
        <nav aria-label="Workspace" className="df-rail-nav">
          {V2_NAV.map((section, index) => (
            <SidebarGroup
              key={section.label ?? `section-${index}`}
              className="df-rail-section"
              data-separated={section.separated ? "true" : "false"}
            >
              {!collapsed && section.label ? (
                <div className="df-group-label">{section.label}</div>
              ) : null}
              <SidebarMenu className="df-rail-menu">
                {destinationsInReach(section.items, roleForReach).map((item) => {
                  const active = activeId === item.id;
                  const gate = planGateFor(item.id, entitlements);
                  const count =
                    item.countKey === "projects"
                      ? projectCount
                      : item.countKey === "people"
                        ? memberCount
                        : undefined;
                  return (
                    <SidebarMenuItem key={item.id}>
                      <SidebarMenuButton
                        asChild
                        isActive={active}
                        tooltip={{
                          children: gate ? `${item.label} · ${gate.requiredPlan}` : item.label,
                          className: "df-v2",
                        }}
                        className="df-rail-item df-nav"
                      >
                        <Link
                          href={item.href}
                          aria-current={active ? "page" : undefined}
                          data-plan-gate={gate?.kind}
                        >
                          <span className="df-rail-label">
                            <RailIcon id={item.id} active={active} />
                            {/* Collapsed, the name stays for screen readers; the tooltip only shows it. */}
                            <span
                              className={collapsed ? "df-sr-only" : undefined}
                              style={collapsed ? undefined : { whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
                            >
                              {item.label}
                            </span>
                          </span>
                          {!collapsed && gate ? (
                            <span className="df-mono df-plan-tag" data-testid={`v2-plan-tag-${item.id}`}>
                              {gate.requiredPlan.toUpperCase()}
                            </span>
                          ) : !collapsed && count != null ? (
                            <span className="df-mono" style={{ fontSize: 10, color: "var(--df-archive-slate)" }}>
                              {count}
                            </span>
                          ) : null}
                        </Link>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </SidebarGroup>
          ))}
        </nav>
      </SidebarContent>

      <SidebarFooter className="df-rail-foot">
        <SidebarMenu className="df-rail-menu">
          {V2_FOOTER_NAV.map((item) => {
            const active = activeId === item.id;
            return (
              <SidebarMenuItem key={item.id}>
                <SidebarMenuButton
                  asChild
                  isActive={active}
                  tooltip={{ children: item.label, className: "df-v2" }}
                  className="df-rail-item df-nav"
                >
                  <Link href={item.href} aria-current={active ? "page" : undefined}>
                    <span className="df-rail-label">
                      <RailIcon id={item.id} active={active} />
                      <span className={collapsed ? "df-sr-only" : undefined}>{item.label}</span>
                    </span>
                  </Link>
                </SidebarMenuButton>
              </SidebarMenuItem>
            );
          })}
        </SidebarMenu>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="df-user-card"
              title={displayName}
            >
              <V2UserAvatar
                imageUrl={user?.profileImageUrl}
                initials={userInitials}
                fallbackClassName="df-tile df-user-avatar-initials"
              />
              {!collapsed ? (
                <>
                  <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
                    <span style={{ fontWeight: 600, fontSize: 12.5, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {displayName}
                    </span>
                    <span className="df-mono" style={{ fontSize: "var(--df-text-1)", color: "var(--df-archive-slate)" }}>
                      {role}
                    </span>
                  </span>
                  <KebabIcon />
                </>
              ) : null}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            className={`df-v2 df-menu${collapsed ? "" : " df-menu-match-trigger"}`}
            data-testid="v2-account-menu"
          >
            {account.structure.map((part) => {
              if (part === "theme") {
                return <V2ThemeToggle key={part} />;
              }
              if (part === "separator") {
                return <DropdownMenuSeparator key={part} className="df-menu-separator" />;
              }
              if (part === "platform") {
                return (
                  <DropdownMenuItem key={part} asChild className="df-menu-item">
                    <Link href="/platform" data-testid="v2-platform-link">
                      {account.platformLabel}
                    </Link>
                  </DropdownMenuItem>
                );
              }
              if (part === "account") {
                return (
                  <DropdownMenuItem key={part} asChild className="df-menu-item">
                    <Link href="/account" data-testid="v2-account-link">
                      {account.accountLabel}
                    </Link>
                  </DropdownMenuItem>
                );
              }
              return (
                <DropdownMenuItem
                  key={part}
                  className="df-menu-item"
                  data-testid="v2-sign-out"
                  onSelect={() => void handleSignOut()}
                >
                  {account.signOutLabel}
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarFooter>
    </Sidebar>
  );
}

function WorkspaceSelector({
  name,
  initials,
  memberCount,
  collapsed,
  memberships,
  timerWorkspaceId,
  onSwitchWorkspace,
}: {
  name: string;
  initials: string;
  memberCount: number;
  collapsed: boolean;
  memberships?: MembershipsResponse;
  timerWorkspaceId: string | null;
  onSwitchWorkspace?: (workspaceId: string) => void;
}) {
  const switcher = workspaceSwitcher({
    memberships: memberships?.memberships ?? [
      { workspaceId: "active", workspaceName: name, workspaceRole: "MEMBER", condition: null },
    ],
    activeWorkspaceId: memberships?.activeWorkspaceId ?? "active",
    timerWorkspaceId,
  });

  return (
    <DropdownMenu>
      {collapsed ? (
        // Collapsed, the tile itself opens the Workspace menu (F145).
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="df-rail-ws-tile"
                aria-label={`${name}, switch Workspace`}
                data-testid="v2-workspace-selector"
              >
                {/* The tile is a span: v2 resets a button's colour, which hid the initials. */}
                <span className="df-tile" aria-hidden="true" style={{ width: 32, height: 32, borderRadius: 6, fontSize: 11 }}>
                  {initials}
                </span>
              </button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="right" align="center" className="df-v2">
            {name}
          </TooltipContent>
        </Tooltip>
      ) : (
        <DropdownMenuTrigger asChild>
          <button type="button" className="df-ws" data-testid="v2-workspace-selector">
            <span className="df-tile" style={{ width: 22, height: 22, borderRadius: 4, fontSize: 10 }}>
              {initials}
            </span>
            <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
              <span style={{ fontWeight: 600, fontSize: 12.5, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {name}
              </span>
              <span className="df-mono" style={{ fontSize: "var(--df-text-1)", color: "var(--df-archive-slate)" }}>
                {memberCountLabel(memberCount)}
              </span>
            </span>
            <SwapIcon />
          </button>
        </DropdownMenuTrigger>
      )}
      <DropdownMenuContent
        side={collapsed ? "right" : "bottom"}
        align="start"
        className={`df-v2 df-menu${collapsed ? "" : " df-menu-match-trigger"}`}
        data-testid="v2-workspace-menu"
      >
        {switcher.others.map((row) => (
          <WorkspaceRow
            key={row.workspaceId}
            row={row}
            onSwitch={onSwitchWorkspace}
          />
        ))}
        {/* Flow 4: a secondary action, under the Workspaces it belongs beside. */}
        {switcher.others.length > 0 ? <DropdownMenuSeparator className="df-menu-separator" /> : null}
        <DropdownMenuItem asChild className="df-menu-item">
          <Link href="/workspaces/new" data-testid="v2-new-workspace">
            Create a Workspace
          </Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function WorkspaceRow({
  row,
  onSwitch,
}: {
  row: MembershipOption & { active: boolean; timer: boolean };
  onSwitch?: (workspaceId: string) => void;
}) {
  const initials = workspaceInitials(row.workspaceName);
  return (
    <DropdownMenuItem
      className="df-menu-item"
      disabled={!onSwitch}
      onSelect={() => onSwitch?.(row.workspaceId)}
      data-testid={`v2-workspace-${row.workspaceId}`}
    >
      <span className="df-tile" style={{ width: 18, height: 18, borderRadius: 4, fontSize: 8 }}>
        {initials}
      </span>
      <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", textAlign: "left" }}>
        <span>{row.workspaceName}</span>
        <span className="df-mono" style={{ fontSize: 9, color: "var(--df-archive-slate)" }}>
          {row.workspaceRole}
          {row.condition ? ` · ${row.condition}` : ""}
        </span>
      </span>
      {row.timer ? (
        <span className="df-mono" style={{ fontSize: 9, color: "var(--df-amber-800)" }}>
          Timer
        </span>
      ) : null}
    </DropdownMenuItem>
  );
}
