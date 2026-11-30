import { isReadableDocument } from "@shared/documentAccess";
import {
  WORKSPACE_SEARCH_KINDS,
  WORKSPACE_SEARCH_LIMIT,
  type WorkspaceSearchHit,
  type WorkspaceSearchKind,
  type WorkspaceSearchResponse,
} from "@shared/workspaceSearch";
import { storage } from "../storage";
import { accessViewer, annotateDocument, canSeeDocument, canSeeFolder, loadAccessGraph } from "./knowledge/documentAccess";
import { visibleProjectScope } from "./projects/access";

/** The query as a LIKE needle: `%` and `_` are the reader's characters, not wildcards. */
export function escapeLikeNeedle(query: string): string {
  return query.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * v2 search (F125): Projects, Opportunities, Clients, Tasks, Project
 * Documentation, Workspace Documents and Folders, case-insensitive, each kind
 * kept to what the reader may see. The browser filters nothing again (F127).
 */
export async function searchWorkspace(userId: string, query: string): Promise<WorkspaceSearchResponse> {
  const trimmed = query.trim();
  if (!trimmed) return { groups: [] };
  const needle = escapeLikeNeedle(trimmed);

  const [records, viewer, graph, companyDocuments, folders] = await Promise.all([
    visibleProjectScope(userId).then((scope) =>
      storage.searchWorkspaceRecords(userId, needle, scope, WORKSPACE_SEARCH_LIMIT),
    ),
    accessViewer(userId),
    loadAccessGraph(),
    storage.searchCompanyDocuments(needle),
    storage.searchCompanyDocumentFolders(needle),
  ]);

  const hits: Record<WorkspaceSearchKind, WorkspaceSearchHit[]> = {
    project: records.projects.map((row) => ({ ...row, href: `/projects/${row.id}` })),
    opportunity: records.opportunities.map((row) => ({ ...row, href: `/opportunities/${row.id}` })),
    client: records.clients.map((row) => ({ ...row, href: `/clients/${row.id}` })),
    task: records.tasks.map((row) => ({
      id: row.id,
      title: row.title,
      meta: row.meta,
      href: `/projects/${row.crmProjectId}/tasks`,
    })),
    document: records.documents.map((row) => ({ ...row, href: `/document/${row.id}` })),
    // Only what `/api/company-documents/search` would list, and only what v2 opens.
    "workspace-document": companyDocuments
      .filter((document) => canSeeDocument(graph, viewer, document))
      .map((document) => annotateDocument(graph, viewer, document))
      .filter(isReadableDocument)
      .map((document) => ({
        id: document.id,
        title: document.name,
        meta: document.folder?.name ?? null,
        href: `/documents/${document.id}`,
      })),
    folder: folders
      .filter((folder) => canSeeFolder(graph, viewer, folder.id))
      .map((folder) => ({ id: folder.id, title: folder.name, meta: null, href: `/documents?in=${folder.id}` })),
  };

  return {
    groups: WORKSPACE_SEARCH_KINDS.map((kind) => ({ kind, hits: hits[kind].slice(0, WORKSPACE_SEARCH_LIMIT) })).filter(
      (group) => group.hits.length > 0,
    ),
  };
}
