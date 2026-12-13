// A ChatGPT secretary plans AI members for its owner. Members appear in Aigile only
// after the owner approves the exact version, and creating them issues no token,
// starts nothing, adds no cost and grants no sensitive permission.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/core.js";
import { dbStorage } from "../src/storage-db.js";
import { openTestDb } from "./test-db.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aigile-team-"));
const db = await openTestDb(path.join(dir, "switch.db"));
const issuer = "https://aigile.example";
const resource = issuer + "/api/chatgpt/mcp";
const start = () => createApp({ db, storage: dbStorage(db), docText: "", config: { openJoin: "1", appUrl: issuer, rateLimitPerMin: "10000" } });
let app = start();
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
const advance = ms => { Date.now = () => realNow() + ms; };
const SECRET = "sk-" + "Zq7".repeat(10);

try {
  const join = async name => (await ok("/api/join", null, { name, role: "PG" }));
  const admin = await join("Admin");
  const owner = await join("Owner");
  const peer = await join("Peer");
  const project = "預設專案", other = "第二專案";
  const ownerId = owner.participant.participantId;
  for (const person of [owner, peer]) {
    await ok(`/api/participants/${person.participant.participantId}/projects`, admin.token, { projects: [project, other] }, "PUT");
  }
  const ai = await ok("/api/my-ais", owner.token, { name: "Planner", runtime: "external", projects: [project] });
  const sample = await ok("/api/cards", owner.token, { project, title: "Baseline", requestId: "sample" });
  const client_id = "https://chatgpt.com/oauth/client.json";
  const redirect_uri = "https://chatgpt.com/connector_platform_oauth_redirect";
  let token, refreshToken;
  async function connect(scope = "cards.read cards.write") {
    const query = new URLSearchParams({ resource, client_id, redirect_uri, response_type: "code", state: "opaque",
      code_challenge_method: "S256", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", scope });
    const { redirect } = await ok("/api/chatgpt/consent", owner.token, {
      query: query.toString(), aiId: ai.participantId, project, cardId: sample.cardId, decision: "allow",
    });
    const tokens = await ok("/api/chatgpt/token", null, new URLSearchParams({ grant_type: "authorization_code", client_id,
      redirect_uri, resource, code: new URL(redirect).searchParams.get("code"), code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk" }));
    refreshToken = tokens.refresh_token;
    token = tokens.access_token;
  }
  const refresh = async () => {
    const tokens = await ok("/api/chatgpt/token", null, new URLSearchParams({ grant_type: "refresh_token", client_id, resource, refresh_token: refreshToken }));
    refreshToken = tokens.refresh_token;
    token = tokens.access_token;
  };
  const rpc = async (method, params) => ok(resource, token, { jsonrpc: "2.0", id: 1, method, params });
  const tool = async (name, args) => {
    const out = await rpc("tools/call", { name, arguments: args });
    return out.error ? out : out.result.structuredContent;
  };
  const propose = (requestId, members, extra = {}) => tool("aigile_propose_ai_team", { requestId, members, ...extra });
  const resume = p => tool("aigile_resume_approval", { id: p.id, version: p.version });
  const decide = (p, decision, who = owner) => call(`/api/secretary/approvals/${p.id}`, who.token, { decision, version: p.version });
  const mine = async () => (await ok("/api/my-ais", owner.token)).items ?? (await ok("/api/my-ais", owner.token));
  const names = async () => (await mine()).map(a => a.name).sort();
  const secretary = preset => ok(`/api/my-ais/${ai.participantId}/secretary`, owner.token, { preset, projects: [project] }, "PUT");
  const matrix = change => ok("/api/members/matrix", admin.token, { changes: [{ id: ownerId, ...change }] }, "PUT");
  const history = async () => (await ok(`/api/my-ais/${ai.participantId}/secretary/activity?limit=100`, owner.token)).items;

  await connect("cards.read");
  assert.ok(!(await rpc("tools/list")).result.tools.some(t => t.name === "aigile_propose_ai_team"));
  assert.ok((await rpc("tools/call", { name: "aigile_propose_ai_team", arguments: { requestId: "x", members: [] } })).error);
  await connect();
  const listed = (await rpc("tools/list")).result.tools.find(t => t.name === "aigile_propose_ai_team");
  assert.equal(listed?.annotations.readOnlyHint, false);
  assert.deepEqual(listed.securitySchemes[0].scopes, ["cards.read", "cards.write"], "no new OAuth scope");
  console.log("The team tool exists only for a connection that granted writes");

  const frontend = { name: "FrontendAI", roleKey: "PG", duties: "Build the checkout UI", handoff: "Hand finished screens to QaAI",
    alsoRequested: ["credentials", "launch", "billing"] };
  const qa = { name: "QaAI", roleKey: "QA", role: "Release QA", duties: "Verify checkout before release", projects: [project, other],
    alsoRequested: ["permissions", "resources"] };
  const team = [frontend, qa,
    { name: "Ghost", roleKey: "ZZZ", duties: "Undefined role" },
    { name: "Leaky", roleKey: "PG", duties: "Call the payment API with " + SECRET }];

  // The default Assistant delegation may not manage a team: list what is missing, change nothing.
  const blocked = await propose("team", team);
  assert.equal(blocked.state, "not_executable", JSON.stringify(blocked));
  assert.ok(blocked.change.blockers.some(b => b.code === "TEAM_DELEGATION_REQUIRED"));
  assert.ok(!blocked.id, "no approval plan is stored for a team the secretary may not manage");
  assert.deepEqual(await names(), ["Planner"]);
  await secretary("Manager");
  assert.ok((await propose("team", team)).change.blockers.some(b => b.code === "TEAM_DELEGATION_REQUIRED"),
    "Manager narrows to the owner's rights: an ordinary member does not manage the project team");
  await matrix({ leaderOf: [project] });
  console.log("Missing team authority is listed as a pending item and nothing is created");

  const plan = await propose("team", team);
  assert.equal(plan.state, "pending", JSON.stringify(plan));
  assert.equal(plan.action, "team.create");
  assert.ok(plan.reviewUrl.startsWith(issuer + "/secretary/approval?"));
  const { change } = plan;
  assert.deepEqual(change.blockers, []);
  assert.deepEqual(change.owner, { participantId: ownerId, name: "Owner" });
  assert.equal(change.project.id, project);
  const byName = Object.fromEntries(change.members.map(m => [m.name, m]));
  assert.equal(byName.FrontendAI.state, "executable");
  assert.equal(byName.FrontendAI.roleKey, "PG");
  assert.equal(byName.FrontendAI.role, "程式開發", "the role preset fills the display name");
  assert.equal(byName.FrontendAI.duties, "Build the checkout UI");
  assert.equal(byName.FrontendAI.handoff, "Hand finished screens to QaAI");
  assert.ok(byName.FrontendAI.style && byName.FrontendAI.autonomy && byName.FrontendAI.mustConfirm, "preset fills the rest");
  assert.deepEqual(byName.FrontendAI.separate.map(s => s.need).sort(), ["billing", "credentials", "launch"]);
  assert.equal(byName.QaAI.state, "executable");
  assert.equal(byName.QaAI.role, "Release QA");
  assert.deepEqual(byName.QaAI.separate.find(s => s.need === "otherProjects")?.projects, [other]);
  assert.deepEqual(byName.Ghost.blockers.map(b => b.code), ["ROLE_NOT_DEFINED"]);
  assert.equal(byName.Ghost.state, "blocked");
  assert.deepEqual(byName.Leaky.blockers.map(b => b.code), ["SECRET_IN_TEXT"]);
  assert.equal(byName.Leaky.duties, undefined, "text holding a secret is never echoed or stored");
  assert.ok(!JSON.stringify(plan).includes(SECRET));
  assert.deepEqual(change.impact, { members: 2, tokens: 0, launches: 0, paidResources: 0, sensitivePermissions: 0 });
  assert.deepEqual(await propose("team", team), plan, "a resent preview returns the same plan");
  assert.deepEqual(await names(), ["Planner"], "a preview creates nobody");
  console.log("Preview shows names, roles, duties, owner, project, blockers and separately authorized needs");

  const shown = await ok(`/api/secretary/approvals/${plan.id}`, owner.token);
  assert.deepEqual(shown.change, change);
  assert.equal((await call(`/api/secretary/approvals/${plan.id}`, peer.token)).status, 404);
  assert.equal((await decide(plan, "approve", admin)).status, 404, "an administrator is not the owner");
  assert.equal((await resume(plan)).state, "pending");
  assert.equal((await decide(plan, "approve")).status, 200);
  const done = await resume(plan);
  assert.equal(done.state, "completed", JSON.stringify(done));
  assert.equal(done.result.memberIds.length, 2);
  assert.deepEqual([done.result.created, done.result.existing], [2, 0]);
  assert.deepEqual(await resume(plan), done, "a resent resume returns the same result");
  assert.deepEqual(await propose("team", team), done, "a resent preview of a finished plan returns its result");
  assert.deepEqual(await names(), ["FrontendAI", "Planner", "QaAI"]);
  console.log("Only the approved version runs, once");

  const created = (await mine()).filter(a => done.result.memberIds.includes(a.participantId));
  for (const member of created) {
    assert.equal(member.ownerParticipantId ?? member.ownerId ?? ownerId, ownerId);
    assert.deepEqual(member.projects, [project], "other projects are never assigned by the plan");
    assert.equal(member.awaitingSetup, true);
    assert.equal(member.token, undefined, "no credential is issued");
    assert.equal(member.tokenExpired, true);
    const grants = await ok(`/api/my-ais/${member.participantId}/grants`, owner.token);
    assert.deepEqual(grants.items, [], "no standing permission");
  }
  const fe = created.find(a => a.name === "FrontendAI");
  assert.equal(fe.roleKey, "PG");
  assert.equal(fe.duties, "Build the checkout UI");
  assert.equal(fe.handoff, "Hand finished screens to QaAI");
  assert.equal(created.find(a => a.name === "QaAI").role, "Release QA");
  const members = await ok("/api/projects", admin.token);
  assert.ok(!(members.leaders?.[project] ?? []).some(id => done.result.memberIds.includes(id)), "no project leadership");
  assert.ok(!(members.adminIds ?? []).some(id => done.result.memberIds.includes(id)), "no administration");
  assert.equal((await call(`/api/my-ais/${fe.participantId}/onboarding`, token)).status, 401, "the secretary cannot fetch a credential");
  assert.equal((await call(`/api/my-ais/${fe.participantId}/reissue`, peer.token, {})).status, 404);
  const issued = await ok(`/api/my-ais/${fe.participantId}/reissue`, owner.token, {});
  assert.ok(issued.token, "the owner can issue a credential separately");
  assert.equal(issued.awaitingSetup, undefined);
  console.log("Members match the Aigile list and carry no key, launch, cost or sensitive permission");

  const declined = await propose("declined", [{ name: "RejectAI", roleKey: "SA", duties: "Model the data" }]);
  assert.equal((await decide(declined, "reject")).body.state, "rejected");
  assert.equal((await resume(declined)).state, "rejected");
  assert.ok(!(await names()).includes("RejectAI"));

  const downgrade = await propose("down", [{ name: "DownAI", roleKey: "SA", duties: "Model the data" }]);
  assert.equal((await decide(downgrade, "approve")).status, 200);
  await matrix({ leaderOf: [] });
  assert.equal((await resume(downgrade)).state, "invalidated", "the owner no longer leads the project");
  await matrix({ leaderOf: [project] });
  assert.equal((await resume(downgrade)).state, "invalidated", "restoring rights does not revive consent");
  const viewer = await propose("viewer", [{ name: "ViewerAI", roleKey: "SA", duties: "Model the data" }]);
  assert.equal((await decide(viewer, "approve")).status, 200);
  await matrix({ leaderOf: [], readOnlyIn: [project] });
  assert.equal((await resume(viewer)).state, "invalidated", "the owner became read-only");
  const readOnlyPreview = await propose("viewer2", [{ name: "ViewerAI", roleKey: "SA", duties: "Model the data" }]);
  assert.deepEqual(readOnlyPreview.change.blockers.map(b => b.code).sort(), ["OWNER_READ_ONLY", "TEAM_DELEGATION_REQUIRED"]);
  await matrix({ readOnlyIn: [] });
  await matrix({ leaderOf: [project] });
  const narrowed = await propose("narrowed", [{ name: "NarrowAI", roleKey: "SA", duties: "Model the data" }]);
  assert.equal((await decide(narrowed, "approve")).status, 200);
  await secretary("Coordinator");
  assert.equal((await resume(narrowed)).state, "invalidated");
  await secretary("Manager");
  const taken = await propose("taken", [{ name: "TakenAI", roleKey: "SA", duties: "Model the data" }]);
  assert.equal((await decide(taken, "approve")).status, 200);
  await ok("/api/my-ais", owner.token, { name: "TakenAI", projects: [project], roleKey: "PG", role: "PG",
    duties: "x", style: "x", autonomy: "x", mustConfirm: "x", handoff: "x" });
  assert.equal((await resume(taken)).state, "invalidated", "a name taken after approval voids it");
  assert.ok(!(await names()).some(n => ["DownAI", "NarrowAI", "ViewerAI"].includes(n)));
  assert.equal((await names()).filter(n => n === "TakenAI").length, 1);
  console.log("Rejection and downgrades on the way stop the plan with a recorded state");

  // A crash after the first member: the retry keeps it and creates only the rest.
  const crash = await propose("crash", [{ name: "AlphaAI", roleKey: "PG", duties: "Build" }, { name: "BetaAI", roleKey: "QA", duties: "Test" }]);
  assert.equal((await decide(crash, "approve")).status, 200);
  const realBatch = db.batch.bind(db), realRun = db.run.bind(db);
  let crashed = false;
  const fault = sql => {
    if (!crashed && /INSERT INTO participants/.test(sql) && fault.armed++ === 1) { crashed = true; throw new Error("simulated crash"); }
  };
  fault.armed = 0;
  db.batch = async stmts => { for (const [sql] of stmts) fault(sql); return realBatch(stmts); };
  db.run = async (sql, ...args) => { fault(sql); return realRun(sql, ...args); };
  const failed = await call(resource, token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "aigile_resume_approval", arguments: { id: crash.id, version: crash.version } } });
  db.batch = realBatch; db.run = realRun;
  assert.ok(crashed && failed.status >= 500, failed.text);
  assert.deepEqual((await names()).filter(n => ["AlphaAI", "BetaAI"].includes(n)), ["AlphaAI"]);
  assert.equal((await resume(crash)).state, "executing", "a fresh claim waits for the stalled run");
  advance(61_000);
  await refresh();
  const recovered = await resume(crash);
  Date.now = realNow;
  assert.equal(recovered.state, "completed", JSON.stringify(recovered));
  assert.deepEqual([recovered.result.created, recovered.result.existing], [1, 1]);
  assert.deepEqual((await names()).filter(n => ["AlphaAI", "BetaAI"].includes(n)), ["AlphaAI", "BetaAI"]);

  // A partial run that loses consent: the next version shows the created member and does not rebuild it.
  const split = await propose("split", [{ name: "GammaAI", roleKey: "PG", duties: "Build" }, { name: "DeltaAI", roleKey: "QA", duties: "Test" }]);
  assert.equal((await decide(split, "approve")).status, 200);
  crashed = false; fault.armed = 0;
  db.batch = async stmts => { for (const [sql] of stmts) fault(sql); return realBatch(stmts); };
  db.run = async (sql, ...args) => { fault(sql); return realRun(sql, ...args); };
  await call(resource, token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "aigile_resume_approval", arguments: { id: split.id, version: split.version } } });
  db.batch = realBatch; db.run = realRun;
  await secretary("Coordinator");
  advance(61_000);
  await refresh();
  assert.equal((await resume(split)).state, "invalidated");
  Date.now = realNow;
  await refresh();
  await secretary("Manager");
  const members2 = [{ name: "GammaAI", roleKey: "PG", duties: "Build" }, { name: "DeltaAI", roleKey: "QA", duties: "Test" }];
  assert.equal((await propose("split", members2)).error, "APPROVAL_CHANGED", "the preview changed: a created member");
  // Renaming a member this plan already created does not rename it: the preview says it is kept as it is.
  const renamed = await propose("split", [{ name: "GammaPrime", roleKey: "PG", duties: "Build" }, members2[1]], { version: split.version });
  assert.equal(renamed.version, split.version + 1, JSON.stringify(renamed));
  assert.deepEqual(renamed.change.kept.map(m => m.name), ["GammaAI"], "the created member is listed as kept, not renamed");
  assert.match(renamed.change.kept[0].memberId, /^p_/);
  assert.equal(renamed.change.members.find(m => m.name === "GammaPrime").state, "executable", "the new name would be a new member");
  const next = await propose("split", members2, { version: renamed.version });
  assert.equal(next.version, split.version + 2);
  assert.deepEqual(next.change.kept, []);
  const gamma = next.change.members.find(m => m.name === "GammaAI");
  assert.equal(gamma.state, "created");
  assert.match(gamma.memberId, /^p_/);
  assert.equal(next.change.impact.members, 1);
  assert.equal((await decide(next, "approve")).status, 200);
  const finished = await resume(next);
  assert.equal(finished.state, "completed");
  assert.deepEqual([finished.result.created, finished.result.existing], [1, 1]);
  assert.ok(finished.result.memberIds.includes(gamma.memberId));
  assert.deepEqual((await names()).filter(n => ["GammaAI", "DeltaAI"].includes(n)).sort(), ["DeltaAI", "GammaAI"]);
  console.log("Retries after a crash or a lost consent never rebuild a created member");

  const sharing = categories => ok(`/api/my-ais/${ai.participantId}/external-sharing`, owner.token, { categories }, "PUT");
  await sharing(["cards"]);
  const unshared = await propose("unshared", [{ name: "HiddenAI", roleKey: "PG", duties: "Build" }]);
  assert.ok(unshared.error, JSON.stringify(unshared));
  assert.ok(!JSON.stringify(unshared).includes("Owner"));
  await sharing(["projects", "cards"]);
  assert.ok(!(await names()).includes("HiddenAI"));
  console.log("External sharing limits apply to team previews");

  const local = await ok("/api/my-ais", owner.token, { name: "LocalAI", projects: [project], roleKey: "PG", role: "PG",
    duties: "x", style: "x", autonomy: "x", mustConfirm: "x", handoff: "x" });
  assert.ok(local.token, "a local agent still receives its token at creation");
  assert.equal(local.awaitingSetup, undefined);
  console.log("Local agent creation is unchanged");

  app = start();
  const events = await history();
  const executed = events.filter(e => e.action === "secretary.team.create");
  assert.ok(executed.some(e => e.approvalId === plan.id && e.after?.memberIds?.length === 2 && e.basis === "consent"));
  assert.ok(events.some(e => e.action === "secretary.team.preview" && e.result === "refused"));
  assert.ok(events.some(e => e.action === "secretary.approval.invalidate"));
  assert.ok(events.some(e => e.action === "secretary.approval.reject"));
  const audit = JSON.stringify(events);
  assert.ok(!audit.includes(SECRET) && !audit.includes(issued.token), "no secret in the activity history");
  console.log("Previews, refusals, decisions and created members are audited without secrets");
} finally {
  Date.now = realNow;
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
