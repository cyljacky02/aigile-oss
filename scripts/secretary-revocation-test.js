// Losing a right ends what the old right still carried. When the owner's role,
// the secretary's delegation or the workspace policy shrinks, open approvals,
// standing rules and standing grants end at once; restoring the right later
// revives none of them, even when nobody tried to use them in between. Every
// automatic ending, and every policy or delegation change, is in the audit.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/core.js";
import { dbStorage } from "../src/storage-db.js";
import { openTestDb } from "./test-db.js";
import { appCaller } from "./test-call.js";
import { adminSession } from "./test-admin.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aigile-revocation-"));
const db = await openTestDb(path.join(dir, "switch.db"));
const appUrl = "https://aigile.example", mcp = "/api/chatgpt/mcp";
// A local fake model endpoint; the backup is only authorized here, never run.
const cloudFetch = async () => Response.json({ choices: [{ message: { role: "assistant", content: "OK" } }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
const call = appCaller(createApp({ db, storage: dbStorage(db), docText: "", config: { appUrl, openJoin: "1", rateLimitPerMin: "10000",
  teamCacheMs: "0", masterKey: "local fixture", cloudAuto: "0", cloudFetch } }));
const project = "預設專案", other = "第二專案";
const P = encodeURIComponent(project);
try {
  const join = async (name, role = "PG") => (await call(null, "/api/join", "POST", { name, role })).body;
  const admin = await join("Admin"), owner = await join("Planner"), mate = await join("Mira");
  const api = async (url, method, body, user = owner) => {
    const r = await call(user.token, url, method, body);
    assert.ok(r.status < 300, `${method} ${url}: ${r.status} ${r.text}`);
    return r.body;
  };
  const pid = user => user.participant.participantId;
  const ownerId = pid(owner), mateId = pid(mate);
  await api(`/api/participants/${ownerId}/projects`, "PUT", { projects: [project, other] }, admin);
  await api(`/api/participants/${mateId}/projects`, "PUT", { projects: [project] }, admin);
  const agent = await api("/api/my-ais", "POST", { runtime: "external", name: "Desk", projects: [project, other] });
  const aiId = agent.participantId;
  const secretaryUrl = `/api/my-ais/${aiId}/secretary`;
  const secretary = (preset, projects = [project, other]) => api(secretaryUrl, "PUT", { preset, projects });
  const matrix = change => api("/api/members/matrix", "PUT", { changes: [{ id: ownerId, ...change }] }, admin);
  await secretary("Coordinator");
  const sample = await api("/api/cards", "POST", { project, requestId: "sample", title: "Owner sample" });
  const oauth = { client_id: "https://chatgpt.com/oauth/client.json", redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect", resource: appUrl + mcp };
  let token;
  async function connect() {
    const query = new URLSearchParams({ ...oauth, response_type: "code", state: "opaque", scope: "cards.read cards.write",
      code_challenge_method: "S256", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM" }).toString();
    const allow = await api("/api/chatgpt/consent", "POST", { decision: "allow", query, project, aiId, cardId: sample.cardId });
    const code = new URL(allow.redirect).searchParams.get("code");
    const result = await call(null, "/api/chatgpt/token", "POST", new URLSearchParams({ ...oauth, code, grant_type: "authorization_code",
      code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk" }), true);
    assert.equal(result.status, 200, result.text);
    token = result.body.access_token;
  }
  await connect();
  const run = async (name, args) => {
    const reply = (await call(token, mcp, "POST", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).body;
    assert.ok(reply.result, JSON.stringify(reply));
    return reply.result.structuredContent;
  };
  const titled = async title => (await api(`/api/cards?project=${P}&scope=project&limit=200`, "GET")).items.filter(c => c.title === title);
  const decide = (plan, decision = "approve") => call(owner.token, `/api/secretary/approvals/${plan.id}`, "POST", { decision, version: plan.version });
  const stateOf = async plan => (await api(`/api/secretary/approvals/${plan.id}`, "GET")).state;
  const resume = plan => run("aigile_resume_approval", { id: plan.id, version: plan.version });
  const activity = async () => (await api(`${secretaryUrl}/activity?limit=100`, "GET")).items;
  const members = (await run("aigile_card_context", {})).members;
  const mira = members.find(m => m.name === "Mira").mention;

  // ===== An approved dispatch does not survive a read-only spell =====
  const dispatched = await run("aigile_dispatch_work", { project, assignee: mira, confirmed: true, why: "x", requestId: "ro-1", title: "Read-only spell" });
  assert.equal(dispatched.path, "approval", JSON.stringify(dispatched));
  assert.equal((await decide(dispatched.approval)).status, 200);
  await matrix({ readOnlyIn: [project] });
  await matrix({ readOnlyIn: [] });
  assert.equal(await stateOf(dispatched.approval), "invalidated");
  assert.equal((await resume(dispatched.approval)).state, "invalidated");
  assert.equal((await titled("Read-only spell")).length, 0);
  console.log("An approved dispatch ends when the owner is set read-only, and a restore does not revive it");

  // A plan still waiting for the owner ends too; the owner cannot approve it after the restore.
  const waiting = await run("aigile_propose_card", { requestId: "ro-2", title: "Waiting spell" });
  assert.equal(waiting.state, "pending", JSON.stringify(waiting));
  await matrix({ readOnlyIn: [project] });
  await matrix({ readOnlyIn: [] });
  assert.equal(await stateOf(waiting), "invalidated");
  assert.equal((await decide(waiting)).status, 409);
  assert.equal((await titled("Waiting spell")).length, 0);
  console.log("A pending plan ends with the cut and cannot be approved after the restore");

  // ===== Narrowing and restoring the delegation =====
  const narrowed = await run("aigile_propose_card", { requestId: "narrow-1", title: "Narrowed" });
  assert.equal((await decide(narrowed)).status, 200);
  await secretary("Observer");
  await secretary("Coordinator");
  assert.equal(await stateOf(narrowed), "invalidated");
  assert.equal((await resume(narrowed)).state, "invalidated");
  assert.equal((await titled("Narrowed")).length, 0);
  console.log("Narrowing the delegation ends approvals that needed the removed action");

  // An unrelated change keeps an open approval usable.
  const kept = await run("aigile_propose_card", { requestId: "keep-1", title: "Kept" });
  assert.equal((await decide(kept)).status, 200);
  await api("/api/members/matrix", "PUT", { changes: [{ id: mateId, readOnlyIn: [project] }] }, admin);
  await api("/api/members/matrix", "PUT", { changes: [{ id: mateId, readOnlyIn: [] }] }, admin);
  assert.equal((await resume(kept)).state, "completed");
  assert.equal((await titled("Kept")).length, 1);
  console.log("Another member's role change leaves the owner's approval usable");

  // ===== Losing the leader role ends a workflow plan =====
  await matrix({ leaderOf: [project] });
  await secretary("Manager");
  const flow = { id: "delivery", name: "交付流程", steps: [
    { id: "dev", name: "開發", action: "develop", assignee: { kind: "role", id: "PG" }, dependsOn: [] }] };
  const wf = await run("aigile_workflow_preview", { requestId: "wf-1", flow });
  assert.equal(wf.state, "pending", JSON.stringify(wf));
  assert.equal((await decide(wf)).status, 200);
  await matrix({ leaderOf: [] });
  await matrix({ leaderOf: [project] });
  assert.equal(await stateOf(wf), "invalidated");
  assert.equal((await resume(wf)).state, "invalidated");
  assert.equal((await api(`/api/projects/${P}/workflow`, "GET")).revision, 0);
  await matrix({ leaderOf: [] });
  console.log("Removing and restoring the leader role ends an approved workflow plan");

  // ===== The project-creation policy and the owner's admin role =====
  const createPolicy = createProjects => api("/api/workspace/settings", "PUT", { createProjects }, admin);
  const columns = [{ name: "待辦", category: "待處理" }, { name: "進行中", category: "進行中" }, { name: "完成", category: "已完成" }];
  const newProject = requestId => run("aigile_preview_project", { requestId, name: requestId, goal: "x", columns, includeInDelegation: false });
  await createPolicy("members");
  const created = await newProject("policy-cut");
  assert.equal(created.state, "pending", JSON.stringify(created));
  assert.equal((await decide(created)).status, 200);
  await createPolicy("admins");
  await createPolicy("members");
  assert.equal(await stateOf(created), "invalidated");
  console.log("Tightening the project-creation policy ends an approved project plan; loosening it again revives nothing");
  await createPolicy("admins");
  const session = await adminSession(call, admin.token);
  const adminRole = role => api(`/api/participants/${ownerId}/workspace-role`, "PUT", { role }, session);
  await adminRole("admin");
  const asAdmin = await newProject("demoted");
  assert.equal((await decide(asAdmin)).status, 200);
  await adminRole("member");
  await adminRole("admin");
  assert.equal(await stateOf(asAdmin), "invalidated");
  await adminRole("member");
  console.log("Losing the admin role ends an approved project plan; regaining it revives nothing");

  // ===== The workspace policy =====
  await secretary("Coordinator");
  const policy = await run("aigile_propose_card", { requestId: "policy-1", title: "Policy spell" });
  assert.equal((await decide(policy)).status, 200);
  await api("/api/workspace/secretary-policy", "PUT", { enabled: false }, admin);
  await api("/api/workspace/secretary-policy", "PUT", { enabled: true }, admin);
  assert.equal(await stateOf(policy), "invalidated");
  const audit = async action => (await api(`/api/audit-log?action=${encodeURIComponent(action)}&limit=100`, "GET", undefined, admin)).items;
  const policyLog = await audit("secretary.policy");
  assert.equal(policyLog.length, 2, JSON.stringify(policyLog));
  assert.deepEqual(policyLog.map(e => e.detail?.enabled ?? JSON.parse(e.detail ?? "{}").enabled).sort(), [false, true]);
  console.log("Turning the workspace policy off ends approvals; turning it on revives none; both changes are audited");
  await connect();

  // ===== Standing rules =====
  const rules = `${secretaryUrl}/rules`;
  const daily = { project, name: "Morning digest", trigger: { type: "schedule", days: "daily", time: "09:00" }, timezone: "Asia/Taipei", action: "summary" };
  const preview = await api(rules + "/preview", "POST", daily);
  const rule = await api(rules, "POST", { ...daily, previewId: preview.previewId });
  assert.equal(rule.status, "active");
  await api(`/api/participants/${ownerId}/projects`, "PUT", { projects: [other] }, admin);
  await api(`/api/participants/${ownerId}/projects`, "PUT", { projects: [project, other] }, admin);
  const after = (await api(rules, "GET")).items.find(r => r.id === rule.id);
  assert.equal(after.status, "suspended", JSON.stringify(after));
  assert.equal(after.reason, "permission");
  assert.ok((await api("/api/notifications?limit=50", "GET")).items.some(n => JSON.stringify(n).includes("Morning digest")));
  console.log("Leaving the project suspends a standing rule at once; rejoining does not restart it");

  // ===== Standing grants: create, revoke and automatic endings are audited =====
  const grants = `${secretaryUrl}/standing-grants`;
  const g1 = await api(grants, "POST", { project, workType: "Bug", targetId: mateId });
  await api(`${grants}/${g1.id}`, "DELETE");
  const g2 = await api(grants, "POST", { project, workType: "Bug", targetId: mateId });
  await matrix({ readOnlyIn: [project] });
  await matrix({ readOnlyIn: [] });
  assert.equal((await api(grants, "GET")).items.find(g => g.id === g2.id).status, "invalidated");
  const log = await activity();
  const seen = action => log.filter(e => e.action === "secretary." + action);
  assert.ok(seen("standing.create").some(e => e.basisId === g1.id && e.result === "allowed"), JSON.stringify(log.map(e => e.action)));
  assert.ok(seen("standing.revoke").some(e => e.basisId === g1.id && e.executorId === ownerId));
  assert.ok(seen("standing.end").some(e => e.basisId === g2.id && e.reason === "access_lost"), JSON.stringify(seen("standing.end")));
  assert.ok(seen("approval.invalidate").some(e => e.approvalId === dispatched.approval.id && e.reason === "access_lost" && e.source === "background"));
  assert.ok(seen("rule.suspend").some(e => e.workId === rule.id));
  console.log("Standing grant create, revoke and automatic ending, and automatic invalidations are in the activity history");

  // ===== Backup authorizations =====
  const mc = `/api/projects/${P}/model-connections`;
  await matrix({ leaderOf: [project] });
  const conn = (await api(mc, "POST", { kind: "openai", name: "Fake", key: "sk-local-fake", models: ["fake-1"] })).connection;
  assert.equal((await api(`${mc}/${conn.id}/test`, "POST", {})).ok, true);
  const backupAgent = (await api("/api/my-ais", "POST", { runtime: "cloud", connectionId: conn.id, model: "fake-1", project, roleKey: "PG", role: "PG",
    name: "Backup", duties: "x", style: "x", autonomy: "x", mustConfirm: "x", handoff: "x" })).participantId;
  await matrix({ leaderOf: [] });
  const backupUrl = `${secretaryUrl}/backup`;
  const enabled = await api(backupUrl, "PUT", { backupId: backupAgent, costAuthorized: true });
  assert.deepEqual(enabled.items.map(i => [i.backupId, i.status]), [[backupAgent, "active"]]);
  await matrix({ readOnlyIn: [project] });
  await matrix({ readOnlyIn: [] });
  assert.deepEqual((await api(backupUrl, "GET")).items, [], "the cost authorization ended with the cut");
  assert.ok((await activity()).some(e => e.action === "secretary.backup.end" && e.reason === "not_permitted"));
  console.log("A read-only spell ends the backup authorization; the restore does not revive it");

  // ===== Sharing changes are audited =====
  await secretary("Coordinator");
  await api(`/api/my-ais/${aiId}/external-sharing`, "PUT", { categories: ["projects", "cards"] });
  assert.ok((await activity()).some(e => e.action === "secretary.sharing" && e.executorId === ownerId));
  const ws = await api("/api/workspace/external-sharing", "GET", undefined, admin);
  await api("/api/workspace/external-sharing", "PUT", ws, admin);
  assert.equal((await audit("secretary.sharing.workspace")).length, 1);
  console.log("Personal and workspace external-sharing changes are audited");
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
