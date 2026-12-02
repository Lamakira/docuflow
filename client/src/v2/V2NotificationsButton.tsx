import { useQuery } from "@tanstack/react-query";
import { badgeVariants } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { notificationsButtonLabel, unreadBadgeText } from "./chrome";
import { BellIcon } from "./icons";

/** The bell and its unread count, shared by the command bar and the phone app bar. */
export function V2NotificationsButton({
  open,
  onToggle,
  variant,
}: {
  open: boolean;
  onToggle: () => void;
  variant: "command" | "app";
}) {
  // The app's default keeps a query forever; the count must follow new notifications.
  const { data: unread } = useQuery<{ count: number }>({
    queryKey: ["/api/notifications/unread-count"],
    staleTime: 0,
    refetchInterval: 6 * 60_000,
    refetchOnWindowFocus: true,
  });
  const count = unread?.count ?? 0;
  const text = unreadBadgeText(count);
  const content = (
    <>
      <BellIcon />
      {text !== null ? (
        // A span: the shadcn Badge renders a div, invalid inside a button.
        <span className={cn(badgeVariants({ variant: "default" }), "df-count-badge")} aria-hidden="true">
          {text}
        </span>
      ) : null}
    </>
  );
  const shared = {
    type: "button" as const,
    "data-testid": "v2-notifications",
    onClick: onToggle,
    "aria-label": notificationsButtonLabel(count),
    "aria-expanded": open,
    "aria-haspopup": "dialog" as const,
  };

  return variant === "command" ? (
    <Button variant="outline" size="icon" className="df-btn" {...shared}>
      {content}
    </Button>
  ) : (
    <button className="df-app-icon" {...shared}>
      {content}
    </button>
  );
}
