import { beforeEach, describe, expect, it } from "vitest";
import { PARALLEL_WORKSPACE_ID } from "../../shared/schema";
import { makeApp } from "../helpers/app";
import { resetDb } from "../helpers/db";
import { registerAdmin, registerUser, type Agent } from "../helpers/auth";
import { createClient, createCrmProject, createDocument, createFolder, createTask, tiptap } from "../helpers/fixtures";
import { addWorkspaceMembership, plantParallelWorkspace, removeAllMemberships } from "../helpers/workspace";

/**
 * v2 search (F125, F127): one route answers every kind the reader may see,
 * grouped, whatever the case of the query.
 */

type Group = { kind: string; hits: Array<{ id: string; title: string; meta: string | null; href: string }> };

async function search(agent: Agent, q: string): Promise<Group[]> {
  const res = await agent.get("/api/workspace-search").query({ q });
  expect(res.status).toBe(200);
  return res.body.groups;
}

function hitsOf(groups: Group[], kind: string) {
  return groups.find((group) => group.kind === kind)?.hits ?? [];
}

describe("GET /api/workspace-search", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("answers nothing for an empty query", async () => {
    const app = await makeApp();
    const user = await registerUser(app);
    expect(await search(user.agent, "   ")).toEqual([]);
  });

  it("finds Projects, Opportunities, Tasks and Project Documentation whatever the case, in kind order", async () => {
    const app = await makeApp();
    const admin = await registerAdmin(app);
    const client = await createClient(admin.agent, { name: "Caldera", company: "Caldera Ltd" });
    const delivery = await createCrmProject(admin.agent, { name: "Ledger migration", projectType: "internal" });
    const sale = await createCrmProject(admin.agent, { name: "Ledger renewal", clientId: client.id });
    const task = await createTask(admin.agent, delivery.crmProject.id, "Ledger import");
    const page = await createDocument(admin.agent, delivery.project.id, { title: "Ledger runbook" });

    const groups = await search(admin.agent, "ledger");
    expect(groups.map((group) => group.kind)).toEqual(["project", "opportunity", "task", "document"]);
    expect(hitsOf(groups, "project")).toEqual([
      { id: delivery.crmProject.id, title: "Ledger migration", meta: null, href: `/projects/${delivery.crmProject.id}` },
    ]);
    expect(hitsOf(groups, "opportunity")).toEqual([
      { id: sale.crmProject.id, title: "Ledger renewal", meta: "Caldera", href: `/opportunities/${sale.crmProject.id}` },
    ]);
    expect(hitsOf(groups, "task")).toEqual([
      { id: task.id, title: "Ledger import", meta: "Ledger migration", href: `/projects/${delivery.crmProject.id}/tasks` },
    ]);
    expect(hitsOf(groups, "document")).toEqual([
      { id: page.id, title: "Ledger runbook", meta: "Ledger migration", href: `/document/${page.id}` },
    ]);
  });

  it("lists a won Client Project as a Project under its Client's name, never as an Opportunity", async () => {
    const app = await makeApp();
    const admin = await registerAdmin(app);
    const client = await createClient(admin.agent, { name: "Caldera" });
    const won = await createCrmProject(admin.agent, { name: "Harbor fit-out", clientId: client.id, status: "won_in_progress" });

    const groups = await search(admin.agent, "harbor");
    expect(groups.map((group) => group.kind)).toEqual(["project"]);
    expect(hitsOf(groups, "project")).toEqual([
      { id: won.crmProject.id, title: "Harbor fit-out", meta: "Caldera", href: `/projects/${won.crmProject.id}` },
    ]);
  });

  it("finds a Client by name or company", async () => {
    const app = await makeApp();
    const user = await registerUser(app);
    const client = await createClient(user.agent, { name: "Caldera", company: "Caldera Ltd" });
    const byCompany = await createClient(user.agent, { name: "Ana Diaz", company: "Caldera Works" });

    const groups = await search(user.agent, "CALDERA");
    expect(hitsOf(groups, "client")).toEqual([
      { id: byCompany.id, title: "Ana Diaz", meta: "Caldera Works", href: `/clients/${byCompany.id}` },
      { id: client.id, title: "Caldera", meta: "Caldera Ltd", href: `/clients/${client.id}` },
    ]);
  });

  it("gives a Member none of a Project they are not on, while an Administrator gets all of it", async () => {
    const app = await makeApp();
    const lead = await registerUser(app);
    const outsider = await registerUser(app);
    const admin = await registerAdmin(app);
    const delivery = await createCrmProject(lead.agent, { name: "Ledger migration", projectType: "internal" });
    await createCrmProject(lead.agent, { name: "Ledger renewal" });
    await createTask(lead.agent, delivery.crmProject.id, "Ledger import");
    await createDocument(lead.agent, delivery.project.id, { title: "Ledger runbook" });

    expect(await search(outsider.agent, "ledger")).toEqual([]);
    expect((await search(admin.agent, "ledger")).map((group) => group.kind)).toEqual([
      "project",
      "opportunity",
      "task",
      "document",
    ]);
    expect((await search(lead.agent, "ledger")).map((group) => group.kind)).toEqual([
      "project",
      "opportunity",
      "task",
      "document",
    ]);
  });

  it("finds Workspace Documents and Folders whatever the case; a Folder opens itself", async () => {
    const app = await makeApp();
    const user = await registerUser(app);
    const folder = await createFolder(user.agent, { name: "Auditor folder" });
    const document = await user.agent
      .post("/api/company-documents")
      .send({ name: "Auditor sign-off pack", folderId: folder.id, content: tiptap("Sign-off") });
    expect(document.status).toBe(201);

    const groups = await search(user.agent, "auditor");
    expect(groups.map((group) => group.kind)).toEqual(["workspace-document", "folder"]);
    expect(hitsOf(groups, "workspace-document")).toEqual([
      { id: document.body.id, title: "Auditor sign-off pack", meta: "Auditor folder", href: `/documents/${document.body.id}` },
    ]);
    expect(hitsOf(groups, "folder")).toEqual([
      { id: folder.id, title: "Auditor folder", meta: null, href: `/documents?in=${folder.id}` },
    ]);
  });

  it("keeps a Restricted Folder and what is in it to the Members it names (#278)", async () => {
    const app = await makeApp();
    const admin = await registerAdmin(app);
    const named = await registerUser(app);
    const outsider = await registerUser(app);
    const folder = await createFolder(admin.agent, { name: "Payroll" });
    const ledger = await admin.agent
      .post("/api/company-documents")
      .send({ name: "Payroll ledger", folderId: folder.id, content: tiptap("Salaries") });
    expect(ledger.status).toBe(201);
    const restricted = await admin.agent
      .put(`/api/company-document-folders/${folder.id}/access`)
      .send({ level: "restricted", memberIds: [named.id] });
    expect(restricted.status).toBe(200);

    expect(await search(outsider.agent, "payroll")).toEqual([]);
    const seen = await search(named.agent, "payroll");
    expect(hitsOf(seen, "workspace-document").map((hit) => hit.id)).toEqual([ledger.body.id]);
    expect(hitsOf(seen, "folder").map((hit) => hit.id)).toEqual([folder.id]);
  });

  it("reads % and _ in the query as themselves", async () => {
    const app = await makeApp();
    const user = await registerUser(app);
    await createClient(user.agent, { name: "Growth 50% plan" });
    await createClient(user.agent, { name: "Growth 500 plan" });
    await createClient(user.agent, { name: "Growth 5x plan" });

    expect(hitsOf(await search(user.agent, "50%"), "client").map((hit) => hit.title)).toEqual(["Growth 50% plan"]);
    expect(hitsOf(await search(user.agent, "5_ "), "client").map((hit) => hit.title)).toEqual([]);
  });

  it("never answers another Workspace's records", async () => {
    const app = await makeApp();
    const a = await registerUser(app);
    await plantParallelWorkspace();
    const b = await registerUser(app);
    await removeAllMemberships(b.id);
    await addWorkspaceMembership(b.id, PARALLEL_WORKSPACE_ID, "member");
    const theirs = await createCrmProject(b.agent, { name: "Zebra account", projectType: "internal" });
    await createCrmProject(b.agent, { name: "Zebra renewal" });
    await createTask(b.agent, theirs.crmProject.id, "Zebra import");
    await createDocument(b.agent, theirs.project.id, { title: "Zebra runbook" });
    await createClient(b.agent, { name: "Zebra Co" });
    await createFolder(b.agent, { name: "Zebra folder" });
    expect((await b.agent.post("/api/company-documents").send({ name: "Zebra policy", content: tiptap("x") })).status).toBe(201);

    expect((await search(b.agent, "zebra")).length).toBeGreaterThan(0);
    expect(await search(a.agent, "zebra")).toEqual([]);
  });

  it("is case-insensitive on the older search routes too", async () => {
    const app = await makeApp();
    const user = await registerUser(app);
    const { project } = await createCrmProject(user.agent, { name: "Ledger migration", projectType: "internal" });
    await createDocument(user.agent, project.id, { title: "Ledger runbook" });
    expect((await user.agent.post("/api/company-documents").send({ name: "Auditor pack", content: tiptap("x") })).status).toBe(201);

    const old = await user.agent.get("/api/search").query({ q: "ledger" });
    expect(old.body.map((hit: { title: string }) => hit.title)).toContain("Ledger runbook");
    const company = await user.agent.get("/api/company-documents/search").query({ q: "auditor" });
    expect(company.body.documents.map((document: { name: string }) => document.name)).toEqual(["Auditor pack"]);
  });
});
