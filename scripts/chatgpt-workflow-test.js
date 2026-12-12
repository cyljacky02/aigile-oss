// A ChatGPT secretary designs or revises a project workflow through the existing
// workflow engine: text and structured previews show roles, prerequisites,
// hand-ins, approvals and the diff; only the owner's decision in Aigile applies the
// exact previewed version, with the owner's current rights and the engine's
// revision rules. Real cards then follow the applied flow: return, re-delivery
// and approval gate the work, and board columns stay separate from flow steps.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/core.js";
import { dbStorage } from "../src/storage-db.js";
import { openTestDb } from "./test-db.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aigile-chatgpt-workflow-"));
const db = await openTestDb(path.join(dir, "switch.db"));
const issuer = "https://aigile.example";
const resource = issuer + "/api/chatgpt/mcp";
const app = createApp({ db, storage: dbStorage(db), docText: "", config: { openJoin: "1", appUrl: issuer, rateLimitPerMin: "100000", teamCacheMs: "0" } });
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
const SHA_A = "a".repeat(40), SHA_B = "b".repeat(40);

try {
  const join = async (name, role = "PG") => ok("/api/join", null, { name, role });
  const admin = await join("Admin");
  const owner = await join("Owner", "PO");
  const qa = await join("Quinn", "QA");
  const project = "預設專案";
  const P = encodeURIComponent(project);
  const ownerId = owner.participant.participantId, qaId = qa.participant.participantId;
  for (const id of [ownerId, qaId]) await ok(`/api/participants/${id}/projects`, admin.token, { projects: [project] }, "PUT");
  await ok(`/api/participants/${qaId}/project-roles`, admin.token, { roles: { [project]: "QA" } }, "PUT");
  const dev = await ok("/api/my-ais", owner.token, { name: "Builder", projects: [project], roleKey: "PG", role: "PG",
    duties: "x", style: "x", autonomy: "x", mustConfirm: "x", handoff: "x" });
  const ai = await ok("/api/my-ais", owner.token, { name: "Planner", runtime: "external", projects: [project] });
  const sample = await ok("/api/cards", owner.token, { project, title: "Baseline", requestId: "sample" });
  const client_id = "https://chatgpt.com/oauth/client.json";
  const redirect_uri = "https://chatgpt.com/connector_platform_oauth_redirect";
  async function connect(scope) {
    const query = new URLSearchParams({ resource, client_id, redirect_uri, response_type: "code", state: "opaque",
      code_challenge_method: "S256", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", scope });
    const { redirect } = await ok("/api/chatgpt/consent", owner.token, {
      query: query.toString(), aiId: ai.participantId, project, cardId: sample.cardId, decision: "allow" });
    const tokens = await ok("/api/chatgpt/token", null, new URLSearchParams({ grant_type: "authorization_code", client_id,
      redirect_uri, resource, code: new URL(redirect).searchParams.get("code"), code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk" }));
    refreshToken = tokens.refresh_token;
    return tokens.access_token;
  }
  let refreshToken;
  const refresh = async () => {
    const tokens = await ok("/api/chatgpt/token", null, new URLSearchParams({ grant_type: "refresh_token", client_id, resource, refresh_token: refreshToken }));
    refreshToken = tokens.refresh_token;
    token = tokens.access_token;
  };
  let token = await connect("cards.read");
  const rpc = async (method, params) => ok(resource, token, { jsonrpc: "2.0", id: 1, method, params });
  const names = async () => (await rpc("tools/list")).result.tools.map(t => t.name);
  const tool = async (name, args) => {
    const out = await rpc("tools/call", { name, arguments: args });
    return out.error ? out : out.result.structuredContent;
  };
  const textOf = async (name, args) => (await rpc("tools/call", { name, arguments: args })).result.content[0].text;
  const workflow = () => ok(`/api/projects/${P}/workflow`, owner.token);
  const secretary = preset => ok(`/api/my-ais/${ai.participantId}/secretary`, owner.token, { preset, projects: [project] }, "PUT");
  const leader = leaderOf => ok("/api/members/matrix", admin.token, { changes: [{ id: ownerId, leaderOf }] }, "PUT");

  // ---- Reading rides on cards.read; previews need cards.write ----
  assert.ok((await names()).includes("aigile_workflow_read"));
  assert.ok(!(await names()).includes("aigile_workflow_preview"));
  const current = await tool("aigile_workflow_read", {});
  assert.equal(current.revision, 0);
  assert.deepEqual(current.flows, []);
  assert.equal(current.engineOn, false);
  assert.ok(current.roles.some(r => r.id === "QA") && current.roles.some(r => r.id === "PG"), JSON.stringify(current.roles));
  assert.ok(current.people.some(p => p.id === qaId && p.roles.includes("QA") && p.kind === "human"));
  assert.ok(current.people.some(p => p.id === dev.participantId && p.kind === "ai"));
  assert.equal((await tool("aigile_workflow_read", { extra: 1 })).error.code, -32602);
  token = await connect("cards.read cards.write");
  for (const name of ["aigile_workflow_read", "aigile_workflow_preview"]) assert.ok((await names()).includes(name), name);
  const listed = (await rpc("tools/list")).result.tools;
  assert.equal(listed.find(t => t.name === "aigile_workflow_read").annotations.readOnlyHint, true);
  assert.equal(listed.find(t => t.name === "aigile_workflow_preview").annotations.readOnlyHint, false);
  console.log("Workflow read needs cards.read; preview needs cards.write");

  // Development, QA review with return, and a human sign-off before the card may finish.
  const steps = [
    { id: "dev", name: "開發", action: "develop", assignee: { kind: "role", id: "PG" }, dependsOn: [],
      conditions: { pass: [{ id: "c1", type: "check", items: [{ key: "sha" }, { key: "tests", label: "測試結果" }] }] } },
    { id: "qa", name: "QA 審查", action: "custom", assignee: { kind: "role", id: "QA" }, dependsOn: ["dev"],
      conditions: { before: [{ id: "in", type: "require", items: [{ key: "sha" }, { key: "tests" }] }],
        pass: [{ id: "a1", type: "approve", who: [{ kind: "role", id: "QA" }], back: { to: "dev", max: 2 } }] } },
    { id: "signoff", name: "人類核准", action: "custom", assignee: { kind: "role", id: "PO" }, dependsOn: ["qa"],
      conditions: { pass: [{ id: "ok", type: "approve", who: [{ kind: "lead" }], back: { to: "dev", max: 2 } }] } },
  ];
  const flow = { id: "delivery", name: "交付流程", steps };
  const preview = (requestId, f = flow, extra = {}) => tool("aigile_workflow_preview", { requestId, flow: f, ...extra });

  // ---- An owner who cannot change workflows gets nothing to apply ----
  await secretary("Manager");
  const notLead = await preview("design");
  assert.equal(notLead.error, "OWNER_CANNOT_APPLY", JSON.stringify(notLead));
  assert.equal(notLead.id, undefined);

  // ---- Without management delegation the secretary only drafts ----
  await leader([project]);
  await secretary("Assistant");
  const draft = await preview("design");
  assert.equal(draft.draft, true, JSON.stringify(draft));
  assert.equal(draft.applicable, false);
  assert.equal(draft.reason, "NOT_DELEGATED");
  assert.equal(draft.id, undefined, "no plan exists");
  assert.equal(draft.reviewUrl, undefined);
  const qaStep = draft.change.preview.steps.find(s => s.id === "qa");
  assert.deepEqual(qaStep.owner, { kind: "role", id: "QA", name: "品質驗收" });
  assert.deepEqual(qaStep.after.map(s => s.name), ["開發"]);
  assert.deepEqual(qaStep.needs[0].items.map(i => i.key), ["sha", "tests"]);
  assert.deepEqual(qaStep.approvals[0].by.map(w => w.id), ["QA"]);
  assert.deepEqual(qaStep.approvals[0].back, { to: "dev", toName: "開發", max: 2 });
  assert.deepEqual(draft.change.preview.steps.find(s => s.id === "dev").handIn[0].items.map(i => i.label ?? i.key), ["sha", "測試結果"]);
  assert.deepEqual(draft.change.preview.steps.find(s => s.id === "signoff").approvals[0].by, [{ kind: "lead", name: "專案負責人" }]);
  assert.deepEqual(draft.change.preview.diff.steps, { added: ["dev", "qa", "signoff"], removed: [], changed: [] });
  assert.equal(draft.change.preview.diff.flow, "added");
  assert.deepEqual(draft.change.preview.diff.mode, { from: "auto", to: "configured" });
  assert.deepEqual(draft.change.preview.diff.engine, { from: false, to: true });
  const text = await textOf("aigile_workflow_preview", { requestId: "design", flow });
  for (const part of ["交付流程", "QA 審查", "品質驗收", "退回", "開發", "測試結果", "專案負責人", "草稿"]) assert.ok(text.includes(part), part + "\n" + text);
  assert.equal((await workflow()).revision, 0, "a draft changes nothing");
  console.log("Without management delegation the secretary only drafts; the preview shows roles, prerequisites, hand-ins, approvals and diff");

  // ---- Engine rules refuse bad drafts; protected steps keep human approval ----
  const refused = await preview("bad", { ...flow, steps: [{ ...steps[0], assignee: { kind: "role", id: "NOPE" } }] });
  assert.equal(refused.error, "INVALID_DRAFT");
  assert.ok(refused.problems.length);
  for (const sneaky of [{ hooks: [] }, { approval: { required: false, count: 1, allowAuthor: true, eligibleIds: [] } }, { auto: { kind: "x" } }]) {
    const out = await rpc("tools/call", { name: "aigile_workflow_preview", arguments: { requestId: "bad", flow: { ...flow, steps: [{ ...steps[0], ...sneaky }] } } });
    assert.equal(out.error?.code, -32602, JSON.stringify(sneaky));
  }
  assert.equal((await rpc("tools/call", { name: "aigile_workflow_preview", arguments: { requestId: "bad", flow, confirmProjectName: project } })).error?.code, -32602);
  const guarded = await preview("guarded", { ...flow, steps: [...steps, { id: "ship", name: "部署", action: "deploy", assignee: { kind: "role", id: "PG" }, dependsOn: ["signoff"] }] });
  const ship = guarded.change.preview.steps.find(s => s.id === "ship");
  assert.deepEqual([ship.protected, ship.humanApproval], [true, true], "a protected step keeps its human approval");
  console.log("Engine validation refuses bad drafts; protected steps keep human approval");

  // ---- With management delegation: a plan the owner approves in Aigile ----
  await secretary("Manager");
  const plan = await preview("design");
  assert.equal(plan.state, "pending", JSON.stringify(plan));
  assert.equal(plan.action, "workflow.apply");
  assert.equal(plan.version, 1);
  assert.equal(plan.reviewUrl, `${issuer}/secretary/approval?id=${plan.id}&version=1`);
  assert.deepEqual(plan.change.preview, draft.change.preview, "the plan previews what the draft showed");
  assert.match(plan.text, /待專案負責人在 Aigile 核准/);
  assert.deepEqual(await preview("design"), plan, "a retry returns the same preview");
  assert.equal((await workflow()).revision, 0, "previewing changes nothing");

  // Revise: a changed draft needs the current version and voids the earlier consent.
  const revisedFlow = { ...flow, steps: steps.map(s => (s.id === "qa" ? { ...s, conditions: { ...s.conditions,
    pass: [{ ...s.conditions.pass[0], back: { to: "dev", max: 3 } }] } } : s)) };
  assert.equal((await preview("design", revisedFlow)).error, "APPROVAL_CHANGED");
  const revised = await preview("design", revisedFlow, { version: 1 });
  assert.deepEqual([revised.id, revised.version, revised.state], [plan.id, 2, "pending"]);
  assert.equal(revised.change.preview.steps.find(s => s.id === "qa").approvals[0].back.max, 3);
  const shown = await ok(`/api/secretary/approvals/${plan.id}`, owner.token);
  assert.deepEqual(shown.change, revised.change, "the owner reviews the same preview in Aigile");
  const decide = (p, decision, who = owner) => call(`/api/secretary/approvals/${p.id}`, who.token, { decision, version: p.version });
  assert.equal((await decide(plan, "approve")).status, 409, "consent to an older version is void");
  assert.equal((await decide(revised, "approve", qa)).status, 404, "only the owner decides");
  const resume = p => tool("aigile_resume_approval", { id: p.id, version: p.version });
  assert.equal((await resume(revised)).state, "pending", "nothing runs before the owner decides");
  assert.equal((await workflow()).revision, 0);
  const boardBefore = await ok(`/api/projects/${P}/statuses`, owner.token);
  assert.equal((await decide(revised, "approve")).status, 200);
  const done = await resume(revised);
  assert.equal(done.state, "completed", JSON.stringify(done));
  assert.deepEqual(done.result, { revision: 1, flowId: "delivery", engineOn: true });
  assert.deepEqual(await resume(revised), done, "a resent resume returns the same result");
  let saved = await workflow();
  assert.equal(saved.revision, 1, "applied once");
  assert.equal(saved.mode, "configured");
  assert.equal(saved.flowV2, true);
  const applied = saved.flows.find(f => f.id === "delivery");
  assert.deepEqual(applied.steps.map(s => [s.id, s.assignee.id]), [["dev", "PG"], ["qa", "QA"], ["signoff", "PO"]]);
  assert.equal(applied.steps[1].conditions.pass[0].back.max, 3);
  assert.ok(await db.get("SELECT 1 FROM project_events WHERE project_id = ? AND actor_id = ? AND text LIKE '流程設定 v1%'", project, ownerId), "recorded as the owner's change");
  const boardAfter = await ok(`/api/projects/${P}/statuses`, owner.token);
  assert.deepEqual(boardAfter.items, boardBefore.items, "board columns are not workflow steps");
  const history = (await ok(`/api/my-ais/${ai.participantId}/secretary/activity?limit=100`, owner.token)).items;
  const executed = history.filter(e => e.action === "secretary.workflow.apply" && e.approvalId === plan.id);
  assert.equal(executed.length, 1, "the approved change runs once");
  assert.deepEqual([executed[0].approval, executed[0].before.revision, executed[0].after.revision], ["approved", 0, 1]);
  assert.ok(history.some(e => e.action === "secretary.workflow.draft"), "drafts are audited");
  console.log("Only the owner's approval of the current version applies it once, as the owner, through the engine");

  // ---- Real cards follow the applied flow: return, re-delivery, then approval ----
  const devToken = dev.token;
  assert.ok(devToken, "the developer AI has a token");
  const card = (await ok("/api/cards", devToken, { project, title: "Login timeout", requestId: "wf-card-1", ownerId: dev.participantId, status: "進行中" })).cardId;
  const cardUrl = `/api/cards/${card}`;
  const flowOf = async (who = owner) => (await ok(cardUrl, who.token)).workflow;
  const st = (w, sid) => w.steps.find(s => s.stepId === sid);
  let w = await flowOf();
  assert.equal(w.flowV2.revision, 1, "the card is pinned to the applied revision");
  assert.equal(st(w, "dev").status, "ready");
  // The column is a display of the card's system status; the flow changes status only through the existing rules.
  const columnOf = async () => {
    const c = await ok(cardUrl, owner.token);
    const columns = (await ok(`/api/projects/${P}/statuses`, owner.token)).items;
    return { status: c.status, category: columns.find(x => x.id === Number(c.statusId))?.category };
  };
  const report = (sha, tests) => ok(`${cardUrl}/steps/dev/report`, devToken, { conditionId: "c1", items: [{ key: "sha", value: sha }, { key: "tests", value: tests }] });
  const finishDev = () => ok(`${cardUrl}/steps`, devToken, { stepId: "dev", status: "done" });
  assert.equal((await call(`${cardUrl}/steps`, devToken, { stepId: "dev", status: "done" })).status, 409, "hand-ins come first");
  await report(SHA_A, "8/9");
  await finishDev();
  w = await flowOf(qa);
  assert.equal(st(w, "qa").phase, "pass", "QA starts once the prerequisites were handed in");
  assert.equal((await call(`${cardUrl}/steps/qa/decide`, devToken, { conditionId: "a1", result: "approve" })).status, 403, "an AI cannot approve");
  w = await ok(`${cardUrl}/steps/qa/decide`, qa.token, { conditionId: "a1", result: "reject", reason: "timeout case fails" });
  assert.equal(st(w, "dev").status, "ready", "returned to development");
  assert.equal(st(w, "qa").backCount.a1, 1);
  assert.equal(st(w, "signoff").status, "pending", "the sign-off cannot start");
  await report(SHA_B, "9/9");
  await finishDev();
  w = await ok(`${cardUrl}/steps/qa/decide`, qa.token, { conditionId: "a1", result: "approve" });
  assert.equal(st(w, "qa").status, "done", "re-delivered work passes QA");
  assert.notEqual(st(w, "signoff").status, "done");
  const early = await call(`${cardUrl}/steps`, devToken, { stepId: "signoff", status: "done" });
  const waiting = st((await flowOf()), "signoff");
  assert.ok(early.status === 409 || waiting.status !== "done", "marking the step does not finish it without the human approval");
  assert.equal(waiting.conditions.find(c => c.id === "ok").state, "waiting");
  assert.equal((await call(`${cardUrl}/steps/signoff/decide`, qa.token, { conditionId: "ok", result: "approve" })).status, 403, "only the project lead signs off");
  w = await ok(`${cardUrl}/steps/signoff/decide`, owner.token, { conditionId: "ok", result: "approve" });
  assert.equal(st(w, "signoff").status, "done", "approval lets the work continue");
  const shownIn = await columnOf();
  assert.equal(shownIn.category, shownIn.status, "the board column follows the system status, not a flow step");
  assert.deepEqual((await ok(`/api/projects/${P}/statuses`, owner.token)).items, boardBefore.items, "no column was created for a step");
  console.log("A real card returns, is re-delivered and continues only after approval");

  // ---- Old approvals never overwrite a newer workflow ----
  const renamed = { ...flow, steps: revisedFlow.steps.map(s => (s.id === "signoff" ? { ...s, name: "主管核准" } : s)) };
  const stale = await preview("rename", renamed);
  assert.deepEqual(stale.change.preview.diff.steps.changed, [{ id: "signoff", fields: ["name"] }]);
  assert.deepEqual(stale.change.preview.diff.steps.removed, []);
  assert.equal(stale.change.preview.diff.mode, null);
  assert.equal((await decide(stale, "approve")).status, 200);
  saved = await workflow();
  const edited = await ok(`/api/projects/${P}/workflow`, owner.token, { mode: saved.mode, baseRevision: saved.revision, repositories: saved.repositories,
    flows: saved.flows.map(f => ({ ...f, name: "人工改過" })) }, "PUT");
  assert.equal(edited.revision, 2);
  assert.equal((await resume(stale)).state, "invalidated", "an approval of an older revision is void");
  saved = await workflow();
  assert.deepEqual([saved.revision, saved.flows[0].name, saved.flows[0].steps[2].name], [2, "人工改過", "人類核准"], "the newer workflow stays");
  const outdated = await preview("rename", renamed);
  assert.equal(outdated.error, "APPROVAL_CHANGED", "the draft must be revised against the newer workflow");
  assert.equal(outdated.current.state, "invalidated");
  const fresh = await preview("rename", renamed, { version: 1 });
  assert.deepEqual([fresh.state, fresh.version, fresh.change.baseRevision], ["pending", 2, 2], "a new preview starts from the current revision");
  assert.deepEqual(fresh.change.preview.diff.flowFields, ["name"], "the diff shows what the draft would undo");
  assert.equal((await ok(cardUrl, owner.token)).workflow.flowV2.revision, 1, "existing cards keep their pinned revision");

  // An expired draft cannot be approved or resumed.
  advance(31 * 60_000);
  await refresh();
  assert.equal((await decide(fresh, "approve")).status, 409);
  assert.equal((await resume(fresh)).state, "expired");
  Date.now = realNow;
  await refresh();
  assert.equal((await workflow()).revision, 2);

  // A later downgrade voids an approval, even after rights return.
  const again = await preview("rename", renamed);
  assert.deepEqual([again.state, again.version], ["pending", 3]);
  assert.equal((await decide(again, "approve")).status, 200);
  await secretary("Coordinator");
  assert.equal((await resume(again)).state, "invalidated");
  await secretary("Manager");
  assert.equal((await resume(again)).state, "invalidated");
  const lost = await preview("lead-lost", renamed);
  assert.equal((await decide(lost, "approve")).status, 200);
  await leader([]);
  assert.equal((await resume(lost)).state, "invalidated", "the owner must still be able to change workflows");
  await leader([project]);
  assert.equal((await workflow()).revision, 2);
  console.log("Stale, expired and downgraded approvals never overwrite the current workflow");

  // ---- Sharing limits apply before anything leaves Aigile ----
  const sharing = categories => ok(`/api/my-ais/${ai.participantId}/external-sharing`, owner.token, { categories }, "PUT");
  await sharing(["projects", "cards"]);
  assert.ok(!(await names()).some(n => n.startsWith("aigile_workflow_")), "workflow tools are not listed");
  assert.equal((await tool("aigile_workflow_read", {})).error, "ACCESS_DENIED");
  assert.equal((await preview("rename", renamed)).error, "ACCESS_DENIED");
  const hidden = await resume(revised);
  assert.ok(hidden.error, "a workflow plan is not released without workflow sharing");
  assert.ok(!JSON.stringify(hidden).includes("QA 審查"));
  await sharing(["projects", "cards", "workflows"]);
  assert.deepEqual(await resume(revised), done);
  console.log("Workflow data leaves Aigile only when workflows are shared");

  // ---- The engine's save is idempotent per approved change ----
  saved = await workflow();
  const body = { mode: saved.mode, baseRevision: saved.revision, repositories: saved.repositories, flows: saved.flows, changeKey: "retry-key" };
  const first = await ok(`/api/projects/${P}/workflow`, owner.token, body, "PUT");
  const second = await ok(`/api/projects/${P}/workflow`, owner.token, body, "PUT");
  assert.deepEqual([first.revision, second.revision, second.duplicate], [3, 3, true]);
  const dry = await ok(`/api/projects/${P}/workflow?dryRun=1`, owner.token, { ...body, baseRevision: 3, changeKey: undefined }, "PUT");
  assert.deepEqual([dry.dryRun, dry.revision, (await workflow()).revision], [true, 4, 3], "a dry run saves nothing");
  assert.equal((await call(`/api/projects/${P}/workflow?dryRun=1`, qa.token, { ...body, baseRevision: 3 }, "PUT")).status, 403, "a dry run checks permission");
  console.log("Workflow saves are idempotent per change key; dry runs check everything and save nothing");

  // ---- A revision keeps settings the draft cannot express ----
  saved = await workflow();
  const reviewed = await ok(`/api/projects/${P}/workflow`, owner.token, { mode: saved.mode, baseRevision: saved.revision, repositories: saved.repositories,
    flows: saved.flows.map(f => ({ ...f, steps: f.steps.map(s => (s.id === "dev" ? { ...s, review: { who: "human", need: 1, differ: "vendor" } } : s)) })) }, "PUT");
  assert.equal(reviewed.flows[0].steps[0].review.differ, "vendor");
  const seen = (await tool("aigile_workflow_read", {})).flows[0].steps.find(s => s.id === "dev");
  assert.deepEqual(seen.fixed, ["review"], "the draft vocabulary lists what it keeps");
  assert.ok(!JSON.stringify(seen).includes("vendor"));
  const latest = (await tool("aigile_workflow_read", {})).flows[0];
  const rename = { id: latest.id, name: latest.name, steps: latest.steps.map(({ fixed: _f, humanApproval: _h, ...s }) => (s.id === "dev" ? { ...s, name: "實作" } : s)) };
  const keep = await preview("keep-review", rename);
  assert.equal(keep.state, "pending", JSON.stringify(keep));
  assert.deepEqual(keep.change.preview.diff.steps.changed, [{ id: "dev", fields: ["name"] }]);
  assert.ok(!JSON.stringify(keep).includes("vendor"), "hidden settings never leave in a plan");
  assert.equal((await decide(keep, "approve")).status, 200);
  assert.equal((await resume(keep)).state, "completed");
  const kept = (await workflow()).flows[0].steps[0];
  assert.deepEqual([kept.name, kept.review.who, kept.review.differ], ["實作", "human", "vendor"], "the review setting survives the revision");
  console.log("Revisions keep settings the draft cannot express, without sending them out");
} finally {
  Date.now = realNow;
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
