import type { ProjectDocumentScope } from "../projects/persistence";
import type { DocumentWriter } from "../writers";
import type { ProjectDocumentationFile } from "../projects/persistence";
import type {
  Document,
  InsertDocument,
  CompanyDocument,
  InsertCompanyDocument,
  CompanyDocumentWithUploader,
  CompanyDocumentRegisterRow,
  CompanyDocumentFolder,
  InsertCompanyDocumentFolder,
  CompanyDocumentFolderWithCreator,
  KnowledgeFile,
  InsertKnowledgeFile,
  FileScanStatus,
  AudioRecording,
  InsertAudioRecording,
} from "@shared/schema";

export interface SaveOptions {
  /** Save only over the version stamped with this time, to the millisecond (F52). */
  expectedUpdatedAt?: Date;
}

/** One record the v2 search found: `meta` is the line under its title, or null. */
export type WorkspaceSearchRecord = { id: string; title: string; meta: string | null };

/** The records v2 search reads by SQL, each kind at most `limit` long (F125). */
export interface WorkspaceSearchRecords {
  projects: WorkspaceSearchRecord[];
  opportunities: WorkspaceSearchRecord[];
  clients: WorkspaceSearchRecord[];
  tasks: Array<WorkspaceSearchRecord & { crmProjectId: string }>;
  documents: WorkspaceSearchRecord[];
}

export interface CompanyDocumentSaveOptions extends SaveOptions {
  /** Who is saving, for the audit trail of a move. Required when `folderId` is saved. */
  actorId?: string;
}

export interface KnowledgePersistence {
  getDocuments(projectId: string): Promise<Document[]>;
  getDocument(id: string): Promise<Document | undefined>;
  getDocumentAncestors(id: string): Promise<Document[]>;
  getRecentDocuments(userId: string, limit?: number, scope?: ProjectDocumentScope): Promise<Document[]>;
  createDocument(document: InsertDocument, writer?: DocumentWriter): Promise<Document>;
  updateDocument(
    id: string,
    data: Partial<InsertDocument>,
    writer?: DocumentWriter,
    options?: SaveOptions
  ): Promise<Document | undefined>;
  deleteDocument(id: string): Promise<void>;
  duplicateDocument(id: string): Promise<Document | undefined>;
  reorderDocument(id: string, newParentId: string | null, newPosition: number): Promise<void>;

  getCompanyDocumentFolders(): Promise<CompanyDocumentFolderWithCreator[]>;
  getCompanyDocumentFolder(id: string): Promise<CompanyDocumentFolderWithCreator | undefined>;
  createCompanyDocumentFolder(
    folder: InsertCompanyDocumentFolder
  ): Promise<CompanyDocumentFolder>;
  updateCompanyDocumentFolder(
    id: string,
    data: Partial<InsertCompanyDocumentFolder>
  ): Promise<CompanyDocumentFolder | undefined>;
  deleteCompanyDocumentFolder(id: string): Promise<CompanyDocumentFolder | undefined>;

  getCompanyDocuments(folderId?: string): Promise<CompanyDocumentWithUploader[]>;
  /** Every Workspace Document and File, in and out of Folders, newest first. */
  getCompanyDocumentRegister(): Promise<CompanyDocumentRegisterRow[]>;
  getCompanyDocument(id: string): Promise<CompanyDocumentWithUploader | undefined>;
  createCompanyDocument(doc: InsertCompanyDocument & { id?: string }): Promise<CompanyDocument>;
  updateCompanyDocument(
    id: string,
    data: Partial<InsertCompanyDocument>,
    options?: CompanyDocumentSaveOptions
  ): Promise<CompanyDocument | undefined>;
  deleteCompanyDocument(id: string): Promise<CompanyDocument | undefined>;
  searchCompanyDocuments(query: string): Promise<CompanyDocumentWithUploader[]>;
  searchCompanyDocumentFolders(query: string): Promise<CompanyDocumentFolderWithCreator[]>;

  getFile(id: string): Promise<KnowledgeFile | undefined>;
  getFiles(folderId?: string): Promise<KnowledgeFile[]>;
  /** Available Project Files (#278), newest first, for the given `projects` ids. */
  getProjectFiles(projectIds: string[]): Promise<ProjectDocumentationFile[]>;
  createFile(
    file: InsertKnowledgeFile & { id?: string; scanStatus?: FileScanStatus; hold?: boolean }
  ): Promise<KnowledgeFile>;
  updateFile(
    id: string,
    data: Partial<InsertKnowledgeFile>
  ): Promise<KnowledgeFile | undefined>;
  deleteFile(id: string): Promise<KnowledgeFile | undefined>;

  getAudioRecording(id: string): Promise<AudioRecording | undefined>;
  createAudioRecording(recording: InsertAudioRecording): Promise<AudioRecording>;
  updateAudioRecording(
    id: string,
    data: Partial<InsertAudioRecording>
  ): Promise<AudioRecording | undefined>;

  /** Project+document LIKE lookup for the chatbot corpus, not Intelligence index artifacts. */
  search(
    userId: string,
    query: string,
    scope?: ProjectDocumentScope
  ): Promise<Array<{ type: string; id: string; title: string; projectName?: string }>>;
  /**
   * Projects, Opportunities, Clients, Tasks and Project Documentation pages whose
   * name holds `needle`, as far as `scope` lets the reader see (F125). `needle`
   * is already escaped for LIKE.
   */
  searchWorkspaceRecords(
    userId: string,
    needle: string,
    scope: ProjectDocumentScope,
    limit: number
  ): Promise<WorkspaceSearchRecords>;
  getAllUserDocuments(userId: string, scope?: ProjectDocumentScope): Promise<Array<Document & { projectName: string }>>;
}

export type { DocumentWriter };
