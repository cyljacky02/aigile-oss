// A ChatGPT secretary previews a new project with its own board columns. Only
// the owner's decision in Aigile lets it run, the workspace's project creation
// policy decides between creating and filing a request, and a resend or a
// resumed interruption never builds the project or its columns twice.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/core.js";
import { dbStorage } from "../src/storage-db.js";
import { openTestDb } from "./test-db.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aigile-project-build-"));
const db = await openTestDb(path.join(dir, "switch.db"));
const issuer = "https://aigile.example";
const resource = issuer + "/api/chatgpt/mcp";
const app = createApp({ db, storage: dbStorage(db), docText: "", config: { openJoin: "1", appUrl: issuer, rateLimitPerMin: "10000" } });
async function call(url, token, body, method = body ? "POST" : "GET") {
  const res = await app(new Request(new URL(url, issuer), {
    method, headers: token ? { Authorization: "Bearer " + token, "Content-Type": "application/json" } : {},
    body: body instanceof URLSearchParams ? body : body === undefined ? undefined : JSON.stringify(body),
  }), issuer);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, text };
}
async function ok(...args) {
  const res = await call(...args);
  assert.ok(res.status < 300, `${args[0]} ${res.status} ${res.text}`);
  return res.body;
}
const realNow = Date.now;

try {
  const join = async name => (await ok("/api/join", null, { name, role: "PG" }));
  const admin = await join("Admin");
  const owner = await join("Owner");
  const project = "預設專案";
  const ownerId = owner.participant.participantId;
  await ok(`/api/participants/${ownerId}/projects`, admin.token, { projects: [project] }, "PUT");
  const ai = await ok("/api/my-ais", owner.token, { name: "Builder", runtime: "external", projects: [project] });
  const sample = await ok("/api/cards", owner.token, { project, title: "Anchor", requestId: "anchor" });
  const client_id = "https://chatgpt.com/oauth/client.json";
  const redirect_uri = "https://chatgpt.com/connector_platform_oauth_redirect";
  async function connect(scope = "cards.read cards.write") {
    const query = new URLSearchParams({ resource, client_id, redirect_uri, response_type: "code", state: "opaque",
      code_challenge_method: "S256", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", scope });
    const { redirect } = await ok("/api/chatgpt/consent", owner.token, {
      query: query.toString(), aiId: ai.participantId, project, cardId: sample.cardId, decision: "allow",
    });
    const code = new URL(redirect).searchParams.get("code");
    const tokens = await ok("/api/chatgpt/token", null, new URLSearchParams({ grant_type: "authorization_code", client_id,
      redirect_uri, resource, code, code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk" }));
    return tokens.access_token;
  }
  let token = await connect();
  const rpc = async (method, params) => (await call(resource, token, { jsonrpc: "2.0", id: 1, method, params }));
  const tool = async (name, args) => {
    const res = await rpc("tools/call", { name, arguments: args });
    if (res.status !== 200) return { httpStatus: res.status };
    return res.body.error ? res.body : res.body.result.structuredContent;
  };
  const columns = [
    { name: "待辦", category: "待處理" },
    { name: "開發中", category: "進行中" },
    { name: "等 QA", category: "進行中" },
    { name: "完成", category: "已完成" },
  ];
  const preview = (requestId, extra = {}) => tool("aigile_preview_project",
    { requestId, name: "Launch", goal: "三月上線新官網", columns, includeInDelegation: true, ...extra });
  const resume = p => tool("aigile_resume_approval", { id: p.id, version: p.version });
  const decide = (p, decision, who = owner) => call(`/api/secretary/approvals/${p.id}`, who.token, { decision, version: p.version });
  const projects = async (who = owner) => (await ok("/api/projects", who.token)).items ?? (await ok("/api/projects", who.token)).projects;
  const named = async name => (await projects()).filter(p => p.name === name);
  const secretary = (preset, extra = {}) => ok(`/api/my-ais/${ai.participantId}/secretary`, owner.token, { preset, projects: [project], ...extra }, "PUT");
  const policy = createProjects => ok("/api/workspace/settings", admin.token, { createProjects }, "PUT");

  const tools = (await rpc("tools/list")).body.result.tools;
  const previewTool = tools.find(t => t.name === "aigile_preview_project");
  assert.ok(previewTool, "the preview tool is offered on a write connection");
  assert.equal(previewTool.annotations.readOnlyHint, false);
  assert.deepEqual(previewTool._meta.securitySchemes[0].scopes, ["cards.read", "cards.write"]);

  // The default Assistant delegation cannot plan projects.
  assert.equal((await preview("assistant")).error, "ACCESS_DENIED");
  await secretary("Manager");
  // Managing the secretary does not let a non-admin owner create projects under the admins-only policy.
  assert.equal((await preview("admins-only")).error, "ACCESS_DENIED");
  assert.deepEqual(await named("Launch"), []);
  console.log("Owners without project creation rights cannot create one through the secretary");

  await policy("members");
  const flawed = await preview("flawed", {
    name: "Launch, v2",
    columns: [
      { name: "待辦", category: "待處理" },
      { name: "測試中", category: "QA" },
      { name: "等 QA", category: "進行中", approval: "QA 簽核才能往下" },
    ],
  });
  assert.equal(flawed.error, "INVALID_PLAN", JSON.stringify(flawed));
  const fields = flawed.problems.map(p => p.field);
  assert.ok(fields.includes("name"), "a name with a comma is explained");
  assert.ok(fields.includes("columns[1]"), "an unknown category is explained");
  assert.ok(flawed.problems.some(p => p.field === "columns[2]" && /核准條件/.test(p.message)), "a column cannot carry approval conditions");
  assert.ok(flawed.problems.some(p => p.field === "columns" && /已完成/.test(p.message)), "a missing required category is named");
  assert.deepEqual(flawed.rules.required, ["待處理", "進行中", "已完成"]);
  const undecided = await tool("aigile_preview_project", { requestId: "undecided", name: "Launch", columns });
  assert.deepEqual(undecided.problems.map(p => p.field), ["includeInDelegation"], "delegation of the new project must be decided");
  assert.equal((await tool("aigile_preview_project", { requestId: "x", name: "Launch", columns, includeInDelegation: true, approved: true })).error.code, -32602);
  assert.deepEqual(await named("Launch"), []);
  assert.deepEqual(await named("Launch, v2"), []);
  console.log("Invalid names, categories, approval conditions and missing columns are explained before anything is applied");

  const plan = await preview("launch");
  assert.equal(plan.state, "pending", JSON.stringify(plan));
  assert.equal(plan.action, "project.create");
  assert.deepEqual(plan.change, { mode: "create", name: "Launch", goal: "三月上線新官網", visibility: "review",
    columns: [
      { name: "待辦", category: "待處理", color: "indigo" },
      { name: "開發中", category: "進行中", color: "blue" },
      { name: "等 QA", category: "進行中", color: "blue" },
      { name: "完成", category: "已完成", color: "green" },
    ], includeInDelegation: true, delegation: "included", workflow: "unchanged" });
  assert.ok(plan.reviewUrl.startsWith(issuer + "/secretary/approval?"));
  assert.deepEqual(await preview("launch"), plan, "a resent preview is the same plan");
  assert.equal((await resume(plan)).state, "pending");
  assert.deepEqual(await named("Launch"), [], "a preview creates nothing");
  const shown = await call(`/api/secretary/approvals/${plan.id}`, owner.token);
  assert.deepEqual(shown.body.change, plan.change, "the owner reviews the same plan in Aigile");
  assert.equal((await decide(plan, "approve", admin)).status, 404, "an administrator is not the owner");
  assert.equal((await decide(plan, "approve")).status, 200);
  const done = await resume(plan);
  assert.equal(done.state, "completed", JSON.stringify(done));
  assert.equal(done.result.mode, "create");
  assert.equal(done.result.delegated, true);
  const created = done.result.projectId;
  const [mine] = (await projects()).filter(p => p.id === created);
  assert.equal(mine?.name, "Launch", "the owner sees the new project in Aigile");
  assert.equal(mine.description, "三月上線新官網");
  const board = await ok(`/api/projects/${created}/statuses`, owner.token);
  assert.deepEqual(board.items.map(c => [c.name, c.category]),
    [["待辦", "待處理"], ["開發中", "進行中"], ["等 QA", "進行中"], ["完成", "已完成"]],
    "two display columns share one system category");
  assert.equal(board.canManage, true, "the owner leads the project they created");
  // Columns change nothing about the workflow: compare with a project the owner creates by hand.
  const control = (await ok("/api/projects", owner.token, { name: "Control", statuses: columns })).id;
  for (const part of ["approval-rules", "workflow"]) {
    const [a, b] = await Promise.all([ok(`/api/projects/${created}/${part}`, owner.token), ok(`/api/projects/${control}/${part}`, owner.token)]);
    const same = (value, id, name) => JSON.parse(JSON.stringify(value).replaceAll(id, "P").replaceAll(`"${name}"`, '"N"'));
    assert.deepEqual(same(a, created, "Launch"), same(b, control, "Control"), part);
  }
  const delegation = await ok(`/api/my-ais/${ai.participantId}/secretary`, owner.token);
  assert.ok(delegation.projects.includes(created), "the owner chose to delegate the new project");
  assert.equal(delegation.projects.includes(control), false, "other new projects stay outside the delegation");
  console.log("After the owner approves, Aigile shows the same project and columns, delegated as chosen, workflow untouched");

  const boardOf = async id => (await ok(`/api/projects/${id}/statuses`, owner.token)).items.length;
  assert.deepEqual(await resume(plan), done, "a resent resume returns the same result");
  assert.deepEqual(await preview("launch"), done, "a resent preview returns the finished plan");
  // Fault injection: the process stopped after the project was committed and before the receipt was saved.
  await db.run("UPDATE secretary_approvals SET state = 'executing', receipt = NULL, updated_at = ? WHERE id = ?",
    new Date(realNow() - 120_000).toISOString(), plan.id);
  const recovered = await resume(plan);
  assert.equal(recovered.state, "completed", JSON.stringify(recovered));
  assert.equal(recovered.result.projectId, created, "the interrupted run resumes without building again");
  assert.equal((await named("Launch")).length, 1);
  assert.equal(await boardOf(created), 4);

  const solo = await preview("solo", { name: "Solo", includeInDelegation: false });
  assert.equal(solo.change.delegation, "excluded");
  assert.equal((await decide(solo, "approve")).status, 200);
  const raced = await Promise.all([resume(solo), resume(solo), resume(solo)]);
  const finished = await resume(solo);
  // Once it exists, a project kept out of the delegation is outside this connection: its plan
  // answers like an unknown one, so neither its id nor its existence leaves Aigile.
  const unknownPlan = { jsonrpc: "2.0", id: 1, error: { code: -32001, message: "Access denied" } };
  assert.deepEqual(finished, unknownPlan, JSON.stringify(finished));
  for (const out of raced) assert.ok(["executing", "approved"].includes(out.state) || JSON.stringify(out) === JSON.stringify(unknownPlan), JSON.stringify(out));
  assert.equal((await named("Solo")).length, 1, "concurrent resumes create one project");
  assert.equal((await call(`/api/secretary/approvals/${solo.id}`, owner.token)).body.state, "completed", "the owner sees it completed");
  const soloId = (await named("Solo"))[0].id;
  assert.equal(await boardOf(soloId), 4);
  assert.equal((await ok(`/api/my-ais/${ai.participantId}/secretary`, owner.token)).projects.includes(soloId), false,
    "a project the owner kept out of the delegation stays out");
  // A standing choice to include future projects is shown, not silently applied.
  await secretary("Manager", { includeFuture: true });
  const future = await preview("future", { name: "Future", includeInDelegation: false });
  assert.equal(future.change.delegation, "future");
  assert.equal((await decide(future, "approve")).status, 200);
  assert.equal((await resume(future)).result.delegated, true);
  await secretary("Manager");
  console.log("Resends, concurrent resumes and a resumed interruption never rebuild the project or its columns");

  // Rights are rechecked when the plan runs, not when it was approved.
  const downgraded = await preview("downgraded", { name: "Downgraded" });
  assert.equal((await decide(downgraded, "approve")).status, 200);
  await secretary("Coordinator");
  assert.equal((await resume(downgraded)).state, "invalidated");
  await secretary("Manager");
  assert.equal((await resume(downgraded)).state, "invalidated", "restoring the delegation does not revive the consent");
  const tightened = await preview("tightened", { name: "Tightened" });
  assert.equal((await decide(tightened, "approve")).status, 200);
  await policy("admins");
  assert.equal((await resume(tightened)).state, "invalidated", "the owner lost the right to create projects");
  await policy("members");
  const switched = await preview("switched", { name: "Switched" });
  assert.equal((await decide(switched, "approve")).status, 200);
  await policy("approval");
  assert.equal((await resume(switched)).state, "invalidated", "consent to create is not consent to file a request");
  await policy("members");
  const revoked = await preview("revoked", { name: "Revoked" });
  assert.equal((await decide(revoked, "approve")).status, 200);
  await ok(`/api/my-ais/${ai.participantId}/secretary/activity/revoke`, owner.token, {});
  assert.equal((await resume(revoked)).httpStatus, 401, "a revoked secretary cannot continue the setup");
  assert.equal((await call(`/api/secretary/approvals/${revoked.id}`, owner.token)).body.state, "invalidated", "the revocation ended the consent at once");
  await secretary("Manager");
  token = await connect();
  assert.equal((await resume(revoked)).error, "APPROVAL_CHANGED", "a new connection cannot pick up the old consent");
  for (const name of ["Downgraded", "Tightened", "Switched", "Revoked"]) assert.deepEqual(await named(name), [], name);
  const taken = await preview("taken", { name: "Taken" });
  assert.equal((await decide(taken, "approve")).status, 200);
  await ok("/api/projects", owner.token, { name: "Taken" });
  assert.equal((await resume(taken)).state, "invalidated", "a name taken meanwhile stops the plan");
  assert.equal((await named("Taken")).length, 1);
  console.log("A downgrade, a policy change, a revocation or a name clash after approval stops the setup");

  await policy("approval");
  const asked = await preview("asked", { name: "Asked" });
  assert.equal(asked.change.mode, "request");
  assert.equal(asked.change.delegation, "on_approval", "the owner's choice applies once an admin approves the request");
  assert.equal((await decide(asked, "approve")).status, 200);
  const filed = await resume(asked);
  assert.equal(filed.state, "completed", JSON.stringify(filed));
  assert.deepEqual([filed.result.mode, filed.result.status], ["request", "pending"]);
  assert.deepEqual(await named("Asked"), [], "an owner who needs review only files a request");
  await db.run("UPDATE secretary_approvals SET state = 'executing', receipt = NULL, updated_at = ? WHERE id = ?",
    new Date(realNow() - 120_000).toISOString(), asked.id);
  assert.equal((await resume(asked)).result.creationRequestId, filed.result.creationRequestId, "an interrupted filing is not repeated");
  const queue = (await ok("/api/project-creation-requests?scope=review&state=pending", admin.token)).items;
  assert.deepEqual(queue.map(r => [r.id, r.name, r.requesterId]), [[filed.result.creationRequestId, "Asked", ownerId]]);
  assert.deepEqual(queue[0].statuses.map(c => c.name), ["待辦", "開發中", "等 QA", "完成"]);
  const approved = await ok(`/api/project-creation-requests/${filed.result.creationRequestId}/approve`, admin.token, {});
  const requested = await ok(`/api/projects/${approved.projectId}/statuses`, owner.token);
  assert.deepEqual(requested.items.map(c => [c.name, c.category]),
    [["待辦", "待處理"], ["開發中", "進行中"], ["等 QA", "進行中"], ["完成", "已完成"]]);
  const delegated = await ok(`/api/my-ais/${ai.participantId}/secretary`, owner.token);
  assert.ok(delegated.projects.includes(approved.projectId), "the owner's include choice applies after the admin's approval");
  // Without the owner's include choice the approved project stays outside the delegation.
  const apart = await preview("apart", { name: "Apart", includeInDelegation: false });
  assert.equal(apart.change.delegation, "excluded");
  assert.equal((await decide(apart, "approve")).status, 200);
  const apartFiled = await resume(apart);
  const apartProject = (await ok(`/api/project-creation-requests/${apartFiled.result.creationRequestId}/approve`, admin.token, {})).projectId;
  assert.ok(!(await ok(`/api/my-ais/${ai.participantId}/secretary`, owner.token)).projects.includes(apartProject));
  console.log("Where review is required the secretary only files a request, once, with the same board");

  await policy("members");
  const sharing = categories => ok(`/api/my-ais/${ai.participantId}/external-sharing`, owner.token, { categories }, "PUT");
  await sharing(["cards"]);
  assert.deepEqual((await preview("unshared", { name: "Unshared" })).error, { code: -32001, message: "Access denied" }, "no project plan leaves Aigile when projects are not shared");
  await sharing(["projects", "cards"]);
  const history = (await ok(`/api/my-ais/${ai.participantId}/secretary/activity?limit=100`, owner.token)).items;
  const runs = history.filter(e => e.action === "secretary.project.create");
  // The resumed interruption is audited as its own run, pointing at the same project.
  const planRuns = runs.filter(e => e.approvalId === plan.id && e.result === "allowed");
  assert.equal(planRuns.length, 2);
  assert.deepEqual(planRuns.map(e => e.after.projectId), [created, created]);
  assert.equal(runs.filter(e => e.approvalId === solo.id && e.result === "allowed").length, 1, "concurrent resumes run once");
  assert.ok(runs.some(e => e.result === "refused" && !e.approvalId), "refusals are audited");
  assert.ok(!JSON.stringify(history).includes("三月上線"), "history keeps references, not plan content");
  console.log("External sharing limits and the audit trail apply to project plans");
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
