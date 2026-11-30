/**
 * The v2 search answer (`GET /api/workspace-search`, F125). The server groups
 * what the reader may see by kind, in this order; the browser shows it as is.
 */

export const WORKSPACE_SEARCH_KINDS = [
  "project",
  "opportunity",
  "client",
  "task",
  "document",
  "workspace-document",
  "folder",
] as const;

export type WorkspaceSearchKind = (typeof WORKSPACE_SEARCH_KINDS)[number];

export type WorkspaceSearchHit = {
  id: string;
  title: string;
  meta: string | null;
  href: string;
};

export type WorkspaceSearchGroup = {
  kind: WorkspaceSearchKind;
  hits: WorkspaceSearchHit[];
};

export type WorkspaceSearchResponse = {
  groups: WorkspaceSearchGroup[];
};

/** At most this many hits per kind. */
export const WORKSPACE_SEARCH_LIMIT = 8;
