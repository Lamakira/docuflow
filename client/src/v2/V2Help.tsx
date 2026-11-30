import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { useMutation } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { apiRequest } from "@/lib/queryClient";
import { useAuth } from "@/hooks/useAuth";
import {
  CONTACT_SUPPORT_COPY,
  SUPPORT_REQUESTS_PATH,
  composeHelp,
  contactSupportDescription,
  supportRequestCategories,
  supportRequestProblems,
  validateSupportRequest,
} from "./help";
import { findHelpArticle } from "./helpArticles";
import type { HelpBlock } from "./helpArticles";
import { notify } from "./notify";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { motionForSurface } from "./motion";
import { matchV2Route } from "./presentation";
import { Button } from "@/components/ui/button";
import { V2EmptyState, V2RecordEmpty } from "./V2EmptyState";
import { filteredEmptyModel } from "./emptyState";
import { V2PageHead } from "./V2PageHead";

const ARTICLE_MOTION = motionForSurface("help-article").enterExit;

export function V2HelpPage() {
  const [location, setLocation] = useLocation();
  const search = useSearch();
  const match = matchV2Route(location);
  const query = new URLSearchParams(search).get("q") ?? "";
  const path = match.kind === "help" && match.slug ? `/help/${match.slug}` : "/help";
  const page = composeHelp({ path, query });

  // An address that names a section opens the article at it.
  const slug = page.kind === "article" ? page.slug : null;
  useEffect(() => {
    if (!slug) return;
    const id = decodeURIComponent(window.location.hash.slice(1));
    if (id) document.getElementById(id)?.scrollIntoView();
  }, [slug]);

  function setQuery(next: string) {
    setLocation(next ? `/help?q=${encodeURIComponent(next)}` : "/help", { replace: true });
  }

  if (page.kind === "missing") {
    return (
      <div className="df-page" data-testid="v2-help">
        <V2PageHead title="Help Center" />
        <V2EmptyState
          icon="documents"
          title={page.emptyCopy}
          action={
            <Button asChild variant="outline" className="df-btn">
              <Link href={page.backHref}>Back to Help Center</Link>
            </Button>
          }
        />
      </div>
    );
  }

  if (page.kind === "article") {
    return (
      <div className="df-page" data-testid="v2-help">
        <V2PageHead title={page.title} subhead={page.subtitle} />

        <div className="df-help-doc">
          <div className="df-help-doc-grid">
            {page.toc.length > 0 ? (
              <nav className="df-help-toc" aria-label="On this page">
                <h2 className="df-help-toc-title">On this page</h2>
                <ul className="df-help-toc-list">
                  {page.toc.map((item) => (
                    <li key={item.id}>
                      <a href={`#${item.id}`}>{item.label}</a>
                    </li>
                  ))}
                </ul>
              </nav>
            ) : null}

            <article
              key={page.slug}
              className="df-card df-help-article df-doc-article"
              data-motion={ARTICLE_MOTION}
              data-testid="v2-help-article"
            >
              {page.sections.map((section) => (
                <section key={section.id} id={section.id} className="df-doc-section">
                  <h2 className="df-doc-section-title">{section.title}</h2>
                  <div className="df-doc-section-body">
                    {section.blocks.map((block, index) => (
                      <HelpBlockView key={index} block={block} />
                    ))}
                  </div>
                </section>
              ))}
            </article>
          </div>
        </div>
      </div>
    );
  }

  const count = `${page.topics.length} ${page.topics.length === 1 ? "topic" : "topics"}`;
  return (
    <div className="df-page" data-testid="v2-help">
      <V2PageHead
        title="Help Center"
        subhead="Guides to time tracking, projects, the desktop app and administration."
        actions={
          <label className="df-filter-input">
            <Search width={14} height={14} strokeWidth={1.4} style={{ color: "var(--df-archive-slate)" }} aria-hidden />
            <input
              type="search"
              className="df-help-search"
              value={query}
              placeholder="Search the Help Center"
              aria-label="Search the Help Center"
              autoComplete="off"
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
        }
      />
      <p className="df-sr-only" aria-live="polite" data-testid="v2-help-count">
        {count}
      </p>

      {page.topics.length === 0 ? (
        <V2RecordEmpty
          model={filteredEmptyModel("Help Center topics", { search: query, searchOnly: true })}
          icon="search"
          onClear={() => setQuery("")}
        />
      ) : (
        <section className="df-help-topics" data-testid="v2-help-hub">
          {page.topics.map((topic) => {
            const Icon = findHelpArticle(topic.slug)?.icon;
            return (
              <div key={topic.slug} className="df-card df-help-topic" data-testid={`v2-help-topic-${topic.slug}`}>
                <Link href={topic.href} className="df-help-topic-inner">
                  {Icon ? <Icon className="df-help-topic-icon" aria-hidden /> : null}
                  <span style={{ minWidth: 0 }}>
                    <span className="df-row-title">{topic.title}</span>
                    <span className="df-note df-flush">{topic.subtitle}</span>
                  </span>
                </Link>
                {topic.matches.length > 0 ? (
                  <ul className="df-help-topic-matches" aria-label={`Sections of ${topic.title} that match`}>
                    {topic.matches.map((hit) => (
                      <li key={hit.id}>
                        <Link href={hit.href}>{hit.title}</Link>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            );
          })}
        </section>
      )}

      <ContactSupport />
    </div>
  );
}

function HelpBlockView({ block }: { block: HelpBlock }) {
  if (block.kind === "p") return <p className="df-doc-p">{block.text}</p>;
  if (block.kind === "note") return <div className="df-doc-callout df-doc-callout-note">{block.text}</div>;
  const items = block.items.map((item, index) => (
    <li key={index} className="df-doc-item">
      {item}
    </li>
  ));
  return block.kind === "list" ? <ul className="df-doc-list">{items}</ul> : <ol className="df-doc-ordered-list">{items}</ol>;
}

/** A Support Request reaches Platform Staff with the Workspace and the account, never Workspace content. */
function ContactSupport() {
  const { user } = useAuth();
  const [category, setCategory] = useState("");
  const [message, setMessage] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const firstCategory = useRef<HTMLButtonElement>(null);
  const messageField = useRef<HTMLTextAreaElement>(null);
  // Problems show once Send has been pressed, and go as each field is fixed.
  const problems = submitted ? supportRequestProblems({ category, message }) : {};

  const send = useMutation({
    mutationFn: (body: { category: string; message: string }) => apiRequest("POST", SUPPORT_REQUESTS_PATH, body),
    onSuccess: () => {
      setMessage("");
      setCategory("");
      setSubmitted(false);
      setRefusal(null);
      notify.success(CONTACT_SUPPORT_COPY.sent);
    },
    onError: (error: Error) => setRefusal(error.message),
  });

  return (
    <section className="df-card" data-testid="v2-help-contact-support">
      <div className="df-card-head">
        <div className="df-card-head-text">
          <h2 className="df-card-title">{CONTACT_SUPPORT_COPY.title}</h2>
          <p className="df-card-sub">{contactSupportDescription(user?.email)}</p>
        </div>
      </div>
      <form
        className="df-daily-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          setSubmitted(true);
          const request = validateSupportRequest({ category, message });
          if (request.ok) {
            send.mutate(request.body);
            return;
          }
          const found = supportRequestProblems({ category, message });
          if (found.category) firstCategory.current?.focus();
          else messageField.current?.focus();
        }}
      >
        <div className="df-daily-field">
          <span id="v2-help-support-category-label">Category</span>
          <ToggleGroup
            type="single"
            className="df-segment df-help-categories"
            aria-labelledby="v2-help-support-category-label"
            aria-invalid={problems.category ? true : undefined}
            aria-describedby={problems.category ? "v2-help-support-category-error" : undefined}
            value={category}
            onValueChange={setCategory}
            data-testid="v2-help-support-category"
          >
            {supportRequestCategories.map((option, index) => (
              <ToggleGroupItem
                key={option.value}
                ref={index === 0 ? firstCategory : undefined}
                value={option.value}
                className="df-segment-item"
              >
                {option.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          {problems.category ? (
            <p id="v2-help-support-category-error" className="df-refusal df-flush">
              {problems.category}
            </p>
          ) : null}
        </div>
        <div className="df-daily-field">
          <label htmlFor="v2-help-support-message">Message</label>
          <Textarea
            id="v2-help-support-message"
            ref={messageField}
            value={message}
            rows={5}
            aria-invalid={problems.message ? true : undefined}
            aria-describedby={problems.message ? "v2-help-support-message-error" : undefined}
            placeholder="Tell us what you need help with"
            onChange={(event) => setMessage(event.target.value)}
          />
          {problems.message ? (
            <p id="v2-help-support-message-error" className="df-refusal df-flush">
              {problems.message}
            </p>
          ) : null}
        </div>
        {refusal ? <p className="df-refusal">{refusal}</p> : null}
        <div className="df-form-actions">
          <Button
            variant="default"
            type="submit"
            className="df-btn"
            disabled={send.isPending}
            data-testid="v2-help-support-send"
          >
            {send.isPending ? "Sending…" : "Send request"}
          </Button>
        </div>
      </form>
    </section>
  );
}
