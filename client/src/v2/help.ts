/**
 * Help Center destination (#194).
 * Novelty: article open is opacity only (tens/day).
 * Do not animate: Help search keystrokes, article TOC highlight chasing scroll.
 */

import { findHelpArticle, HELP_ARTICLES, type HelpArticle, type HelpSection } from "./helpArticles";

export type HelpSectionMatch = {
  id: string;
  title: string;
  href: string;
};

export type HelpTopic = {
  slug: string;
  title: string;
  subtitle: string;
  href: string;
  /** Sections that hold every word of the search; empty when the title or the summary matched alone. */
  matches: HelpSectionMatch[];
};

export type HelpTocItem = {
  id: string;
  label: string;
};

export type HelpHubModel = {
  kind: "hub";
  topics: HelpTopic[];
};

export type HelpArticleModel = {
  kind: "article";
  slug: string;
  title: string;
  subtitle: string;
  toc: HelpTocItem[];
  sections: HelpSection[];
  backHref: "/help";
};

export type HelpMissingModel = {
  kind: "missing";
  emptyCopy: string;
  backHref: "/help";
};

export type HelpModel = HelpHubModel | HelpArticleModel | HelpMissingModel;

export function helpHubPath(): string {
  return "/help";
}

export function helpArticleHref(slug: string): string {
  return `/help/${slug}`;
}

function slugFromPath(path: string): string | undefined {
  const parts = (path.split("?")[0] || "/").split("/").filter(Boolean);
  if (parts[0] !== "help" && parts[0] !== "help-center") return undefined;
  return parts[1];
}

function blockText(block: HelpSection["blocks"][number]): string {
  return block.kind === "list" || block.kind === "steps" ? block.items.join(" ") : block.text;
}

function sectionText(section: HelpSection): string {
  return [section.title, ...section.blocks.map(blockText)].join(" ").toLowerCase();
}

function articleText(article: HelpArticle): string {
  return [article.title, article.summary, ...article.sections.map(sectionText)].join(" ").toLowerCase();
}

function topicFor(article: HelpArticle, terms: string[]): HelpTopic | null {
  if (terms.length > 0) {
    const text = articleText(article);
    if (!terms.every((term) => text.includes(term))) return null;
  }
  const matches =
    terms.length === 0
      ? []
      : article.sections
          .filter((section) => {
            const text = sectionText(section);
            return terms.every((term) => text.includes(term));
          })
          .map((section) => ({
            id: section.id,
            title: section.title,
            href: `${helpArticleHref(article.slug)}#${section.id}`,
          }));
  return {
    slug: article.slug,
    title: article.title,
    subtitle: article.summary,
    href: helpArticleHref(article.slug),
    matches,
  };
}

export function composeHelp(input: { path: string; query: string }): HelpModel {
  const slug = slugFromPath(input.path);
  if (slug) {
    const article = findHelpArticle(slug);
    if (!article) {
      return {
        kind: "missing",
        emptyCopy: "This topic is not in the Help Center",
        backHref: "/help",
      };
    }
    return {
      kind: "article",
      slug: article.slug,
      title: article.title,
      subtitle: article.summary,
      toc: article.sections.map((section) => ({ id: section.id, label: section.title })),
      sections: article.sections,
      backHref: "/help",
    };
  }

  const terms = input.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const topics = HELP_ARTICLES.map((article) => topicFor(article, terms)).filter(
    (topic): topic is HelpTopic => topic !== null,
  );
  return { kind: "hub", topics };
}

/* ------------------------------------------------------- Contact support --- */

export const SUPPORT_REQUESTS_PATH = "/api/support-requests";
export const SUPPORT_REQUEST_MAX = 5000;

export const supportRequestCategories: Array<{ value: "billing" | "bug" | "account" | "other"; label: string }> = [
  { value: "billing", label: "Billing" },
  { value: "bug", label: "Bug" },
  { value: "account", label: "Account" },
  { value: "other", label: "Other" },
];

export const CONTACT_SUPPORT_COPY = {
  title: "Contact support",
  description:
    "The DocuFlow team replies by email. Your request carries your Workspace and your account, never anything inside the Workspace.",
  sent: "Request sent. The DocuFlow team replies by email.",
} as const;

/** The card's line, naming the address the reply goes to when the account has one. */
export function contactSupportDescription(email: string | null | undefined): string {
  const address = email?.trim();
  return CONTACT_SUPPORT_COPY.description.replace("replies by email", address ? `replies by email to ${address}` : "replies by email");
}

export type SupportFieldErrors = { category?: string; message?: string };

/** Every problem at once, each next to its field. */
export function supportRequestProblems(input: { category: string; message: string }): SupportFieldErrors {
  const problems: SupportFieldErrors = {};
  if (!supportRequestCategories.some((category) => category.value === input.category)) {
    problems.category = "Choose a category.";
  }
  const message = input.message.trim();
  if (!message) problems.message = "Describe what you need help with.";
  else if (message.length > SUPPORT_REQUEST_MAX) {
    problems.message = `Keep your message under ${SUPPORT_REQUEST_MAX} characters.`;
  }
  return problems;
}

export function validateSupportRequest(input: {
  category: string;
  message: string;
}):
  | { ok: true; body: { category: string; message: string } }
  | { ok: false; reason: string } {
  if (!supportRequestCategories.some((category) => category.value === input.category)) {
    return { ok: false, reason: "Choose a category." };
  }
  const message = input.message.trim();
  if (!message) return { ok: false, reason: "Describe what you need help with." };
  if (message.length > SUPPORT_REQUEST_MAX) {
    return { ok: false, reason: `Keep your message under ${SUPPORT_REQUEST_MAX} characters.` };
  }
  return { ok: true, body: { category: input.category, message } };
}
