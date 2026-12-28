import { useMutation, useQuery } from "@tanstack/react-query";
import { Fragment, useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "wouter";
import type { NotificationWithDetails } from "@shared/schema";
import type { WorkSchedule } from "@shared/workSchedule";
import { apiRequest, queryClient } from "@/lib/queryClient";
import {
  ASK_CHAT_MODE,
  chromeRefusal,
  composeAsk,
  composeDeliveryPreference,
  composeNotifications,
  toggleDeliveryPreference,
  type AskCitationInput,
  type AskMessageInput,
  type DeliveryCategoryId,
} from "./chrome";
import { SendIcon } from "./icons";
import { motionForSurface } from "./motion";
import { notify } from "./notify";
import type { V2ChromeLayout, V2CommandPanel } from "./presentation";
import { useV2Chrome } from "./V2Shell";
import { V2CompactEmpty, V2EmptyLine, V2LoadFailed } from "./V2EmptyState";
import { useHeld } from "./useHeld";

const ASK_COMPOSER_MOTION = motionForSurface("ask-composer").enterExit;
const NOTICE_MOTION = motionForSurface("notification-inbox").enterExit;
const DELIVERY_MOTION = motionForSurface("delivery-preference").enterExit;

export function V2ContextPanel({
  panel,
  onClose,
  surface = "side-panel",
}: {
  panel: V2CommandPanel;
  onClose: () => void;
  surface?: V2ChromeLayout["context"];
}) {
  const sheet = surface === "sheet";
  const ask = composeAsk({ messages: [] });
  const title = panel === "ask" ? ask.title : "Notifications";

  return (
    <aside
      className="df-context-sheet-body"
      tabIndex={-1}
      data-testid={sheet ? `v2-sheet-${panel}` : `v2-panel-${panel}`}
      aria-label={title}
    >
      <header className="df-panel-head">
        <div style={{ flex: 1, minWidth: 0 }}>
          {panel === "ask" ? (
            <div className="df-mono" style={{ fontSize: 10, color: "var(--df-archive-slate)" }}>
              {ask.kicker}
            </div>
          ) : null}
          <div
            style={{
              fontFamily: "var(--df-font-display)",
              fontWeight: 700,
              fontSize: sheet ? 19 : 18,
            }}
          >
            {title}
          </div>
        </div>
      </header>
      {panel === "ask" ? (
        <AskBody />
      ) : (
        <NotificationsBody onClose={onClose} />
      )}
    </aside>
  );
}

function AskBody() {
  const { memberships } = useV2Chrome();
  const workspaceId = memberships?.activeWorkspaceId;
  const [messages, setMessages] = useState<AskMessageInput[]>([]);
  const [input, setInput] = useState("");
  const [refusal, setRefusal] = useState<string | null>(null);
  const model = composeAsk({ messages });

  useEffect(() => {
    setMessages([]);
    setRefusal(null);
  }, [workspaceId]);

  const ask = useMutation({
    mutationFn: async (payload: { message: string; history: Array<{ role: "user" | "assistant"; content: string }> }) => {
      return apiRequest("POST", "/api/chat", {
        message: payload.message,
        conversationHistory: payload.history.map(({ role, content }) => ({ role, content })),
        mode: ASK_CHAT_MODE,
      }) as Promise<{ message: string; relevantDocs?: number; citations?: AskCitationInput[] }>;
    },
    onSuccess: (data) => {
      setMessages((current) => [
        ...current,
        {
          role: "assistant",
          content: data.message,
          relevantDocs: data.relevantDocs,
          citations: data.citations,
        },
      ]);
      setRefusal(null);
    },
    onError: (error: unknown) => {
      const message = error instanceof Error ? error.message : "Ask DocuFlow could not answer.";
      setRefusal(chromeRefusal({ kind: "generic", message }));
    },
  });

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    const message = input.trim();
    if (!message || ask.isPending) return;
    const history = messages.map(({ role, content }) => ({ role, content }));
    setMessages((current) => [...current, { role: "user", content: message }]);
    setInput("");
    ask.mutate({ message, history });
  }

  return (
    <>
      <div className="df-panel-scroll-stack">
        {model.messages.length === 0 ? (
          <V2CompactEmpty>{model.emptyCopy}</V2CompactEmpty>
        ) : (
          model.messages.map((message, index) =>
            message.role === "user" ? (
              <div key={`user-${index}`} className="df-ask-user">
                {message.content}
              </div>
            ) : (
              <div key={`assistant-${index}`} className="df-ask-answer">
                <span>{message.content}</span>
                {message.sources.length > 0 ? (
                  <ul className="df-ask-sources">
                    {message.sources.map((source) => (
                      <li key={source.id}>
                        <Link href={source.href} className="df-ask-source">
                          {source.title}
                        </Link>
                      </li>
                    ))}
                  </ul>
                ) : message.source ? (
                  <span className="df-ask-source">{message.source}</span>
                ) : null}
              </div>
            ),
          )
        )}
        {refusal ? <p className="df-refusal">{refusal}</p> : null}
        <p style={{ fontSize: 11, color: "var(--df-archive-slate)" }}>{model.footnote}</p>
      </div>
      <form className="df-ask-composer" onSubmit={onSubmit} data-motion={ASK_COMPOSER_MOTION}>
        <input
          value={input}
          onChange={(event) => setInput(event.target.value)}
          placeholder="Ask about a Project, Client, or policy…"
          aria-label="Ask DocuFlow"
        />
        <button type="submit" className="df-ask-send" aria-label="Send" disabled={ask.isPending || !input.trim()}>
          <SendIcon />
        </button>
      </form>
    </>
  );
}

function NotificationsBody({ onClose }: { onClose: () => void }) {
  const { memberships } = useV2Chrome();
  const workspaceId = memberships?.activeWorkspaceId ?? "workspace";
  const workspaceName =
    memberships?.memberships.find((row) => row.workspaceId === workspaceId)?.workspaceName ?? "Workspace";
  const {
    data: notifications = [],
    isPending,
    isError,
    refetch,
  } = useQuery<NotificationWithDetails[]>({
    queryKey: ["/api/notifications"],
    refetchOnMount: "always",
  });
  const waiting = useHeld(isPending, 250);
  // Opening the panel refreshes the bell's count too.
  useEffect(() => {
    queryClient.invalidateQueries({ queryKey: ["/api/notifications/unread-count"] });
  }, []);
  const { data: deliveryPreference } = useQuery<{
    emailByCategory: Partial<Record<DeliveryCategoryId, boolean>>;
  }>({
    queryKey: ["/api/notifications/delivery-preferences", workspaceId],
    queryFn: async () => apiRequest("GET", "/api/notifications/delivery-preferences"),
  });
  const workSchedule = useQuery<WorkSchedule>({
    queryKey: ["/api/work-schedule", workspaceId],
    queryFn: async () => apiRequest("GET", "/api/work-schedule"),
    // An Administrator may have changed it since the panel was last open.
    refetchOnMount: "always",
  });
  const model = composeNotifications({ notifications, now: new Date() });
  const knownIds = useRef<Set<string> | null>(null);
  const [entering, setEntering] = useState<Set<string>>(() => new Set());
  const emailByCategory = deliveryPreference?.emailByCategory ?? {};
  const delivery = composeDeliveryPreference({ workspaceName, emailByCategory, workSchedule: workSchedule.data });
  const scheduleFailed = workSchedule.isError && !workSchedule.data;

  useEffect(() => {
    const ids = model.rows.map((row) => row.id);
    if (knownIds.current === null) {
      knownIds.current = new Set(ids);
      return;
    }
    const next = new Set<string>();
    for (const id of ids) {
      if (!knownIds.current.has(id)) next.add(id);
    }
    knownIds.current = new Set(ids);
    if (next.size > 0) setEntering(next);
  }, [model.rows]);

  const markRead = useMutation({
    mutationFn: async (id: string) => {
      await apiRequest("PATCH", `/api/notifications/${id}/read`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/notifications"] });
      queryClient.invalidateQueries({ queryKey: ["/api/notifications/unread-count"] });
    },
  });

  const markAll = useMutation({
    mutationFn: async () => {
      await apiRequest("PATCH", "/api/notifications/mark-all-read");
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/notifications"] });
      queryClient.invalidateQueries({ queryKey: ["/api/notifications/unread-count"] });
    },
    onError: (error: Error) => notify.error(error, { fallback: "Notifications could not be marked read." }),
  });

  const saveDelivery = useMutation({
    mutationFn: async (next: Partial<Record<DeliveryCategoryId, boolean>>) => {
      await apiRequest("PUT", "/api/notifications/delivery-preferences", { emailByCategory: next });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/notifications/delivery-preferences"] });
    },
    onError: (error: Error) => notify.error(error, { fallback: "Delivery Preference could not be saved." }),
  });

  return (
    <>
      <div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
        {isPending ? (
          waiting ? <p className="df-note">Loading notifications…</p> : null
        ) : isError ? (
          <V2LoadFailed title="Notifications could not be loaded" onRetry={() => void refetch()} />
        ) : model.rows.length === 0 ? (
          <V2CompactEmpty>{model.emptyCopy}</V2CompactEmpty>
        ) : (
          model.rows.map((row) => (
            <Link
              key={row.id}
              href={row.href}
              className="df-notice-row"
              data-unread={row.unread ? "true" : "false"}
              data-enter={entering.has(row.id) ? "true" : undefined}
              data-motion={entering.has(row.id) ? NOTICE_MOTION : undefined}
              onClick={() => {
                if (row.unread) markRead.mutate(row.id);
                onClose();
              }}
            >
              <span className="df-notice-kind">
                {row.unread ? (
                  <>
                    <span className="df-notice-dot" aria-hidden="true" />
                    <span className="df-sr-only">Unread</span>
                  </>
                ) : null}
                <span className="df-mono" style={{ fontSize: 10, color: "var(--df-archive-slate)" }}>
                  {row.kind}
                </span>
              </span>
              <span className="df-notice-title" style={{ fontSize: 13 }}>{row.title}</span>
              <span className="df-mono" style={{ fontSize: 10.5, color: "var(--df-archive-slate)" }}>
                {row.when}
                {row.origin ? ` · ${row.origin}` : ""}
              </span>
            </Link>
          ))
        )}
        <section className="df-delivery" data-testid="v2-delivery-preference">
          <div className="df-mono" style={{ fontSize: 10, color: "var(--df-archive-slate)" }}>
            {delivery.kicker}
          </div>
          <div style={{ fontWeight: 600, fontSize: 13 }}>{delivery.title}</div>
          <p className="df-subhead">{delivery.copy}</p>
          {delivery.rows.map((row) => (
            <Fragment key={row.id}>
              <div className="df-delivery-row">
                <span style={{ fontSize: 13, fontWeight: 500 }}>{row.label}</span>
                <span className="df-mono" style={{ fontSize: 10, color: "var(--df-archive-slate)" }}>
                  Inbox on
                </span>
                <button
                  type="button"
                  className="df-delivery-toggle"
                  role="switch"
                  aria-checked={row.email.on}
                  aria-label={`Email for ${row.label}`}
                  disabled={row.email.locked}
                  data-motion={DELIVERY_MOTION}
                  onClick={() => {
                    saveDelivery.mutate(
                      toggleDeliveryPreference(emailByCategory, {
                        category: row.id,
                        email: !row.email.on,
                      }),
                    );
                  }}
                >
                  Email {row.email.on ? "on" : "off"}
                </button>
              </div>
              {row.note ? <p className="df-note df-flush">{row.note}</p> : null}
              {row.id === "reminders" && scheduleFailed ? (
                <V2EmptyLine>The reminder schedule could not be loaded.</V2EmptyLine>
              ) : null}
            </Fragment>
          ))}
        </section>
      </div>
      <div className="df-notice-foot">
        <button
          type="button"
          className="df-notice-mark"
          onClick={() => markAll.mutate()}
          disabled={markAll.isPending || model.unreadCount === 0}
        >
          Mark all as read
        </button>
      </div>
    </>
  );
}
