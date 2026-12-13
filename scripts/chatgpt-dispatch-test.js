// ChatGPT secretary dispatch: proposing new work for another member and tracking
// it from proposal to acceptance, through the private plugin MCP endpoint and the
// board's own routes. Aigile records are the only evidence of each stage.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/core.js";
import { dbStorage } from "../src/storage-db.js";
import { openTestDb } from "./test-db.js";
import { appCaller } from "./test-call.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aigile-dispatch-"));
const db = await openTestDb(path.join(dir, "switch.db"));
const appUrl = "https://aigile.example", mcp = "/api/chatgpt/mcp";
const start = () => appCaller(createApp({ db, storage: dbStorage(db), docText: "", config: { appUrl, openJoin: "1", rateLimitPerMin: "10000" } }));
let call = start();
const join = async (name, role = "PG") => (await call(null, "/api/join", "POST", { name, role })).body;
const project = "預設專案", other = "第二專案";
try {
  const admin = await join("Admin"), owner = await join("Planner"), mate = await join("Mira"), viewer = await join("Vera"), outsider = await join("Otto");
  const max = await join("Max", "QA");
  const api = async (url, method, body, user = owner) => {
    const r = await call(user.token, url, method, body);
    assert.ok(r.status < 300, `${url}: ${r.status} ${r.text}`);
    return r.body;
  };
  const pid = user => user.participant.participantId;
  const id = pid(owner), mateId = pid(mate);
  await api(`/api/participants/${id}/projects`, "PUT", { projects: [project, other] }, admin);
  for (const user of [mate, viewer, max]) await api(`/api/participants/${pid(user)}/projects`, "PUT", { projects: [project] }, admin);
  await api(`/api/participants/${pid(outsider)}/projects`, "PUT", { projects: [other] }, admin);
  await api("/api/members/matrix", "PUT", { changes: [{ id: pid(viewer), readOnlyIn: [project] }] }, admin);
  // A local agent with its own token stands in for any AI that tries to adopt work.
  const bot = await api("/api/my-ais", "POST", { projects: [project], roleKey: "PG", role: "PG", name: "Bot", duties: "x", style: "x",
    autonomy: "x", mustConfirm: "x", handoff: "x" });
  const agent = await api("/api/my-ais", "POST", { runtime: "external", name: "Desk", projects: [project, other] });
  const aiId = agent.participantId;
  const sample = await api("/api/cards", "POST", { project, requestId: "sample", title: "Owner sample" });
  const oauth = { client_id: "https://chatgpt.com/oauth/client.json", redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect", resource: appUrl + mcp };
  async function connect(scope = "cards.read cards.write") {
    const query = new URLSearchParams({ ...oauth, response_type: "code", state: "opaque", scope,
      code_challenge_method: "S256", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM" }).toString();
    const allow = await api("/api/chatgpt/consent", "POST", { decision: "allow", query, project, aiId, cardId: sample.cardId });
    const code = new URL(allow.redirect).searchParams.get("code");
    const result = await call(null, "/api/chatgpt/token", "POST", new URLSearchParams({ ...oauth, code, grant_type: "authorization_code",
      code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk" }), true);
    assert.equal(result.status, 200);
    return result.body.access_token;
  }
  let token = await connect();
  const rpc = async (method, params) => (await call(token, mcp, "POST", { jsonrpc: "2.0", id: 1, method, params })).body;
  const run = async (name, args) => {
    const reply = await rpc("tools/call", { name, arguments: args });
    assert.ok(reply.result, JSON.stringify(reply));
    assert.equal(reply.result.isError, !!reply.result.structuredContent.error);
    return reply.result.structuredContent;
  };
  const tools = async () => (await rpc("tools/list")).result.tools;
  const dispatch = args => run("aigile_dispatch_work", args);
  const status = dispatchId => run("aigile_dispatch_status", dispatchId ? { dispatchId } : {});
  const board = cardId => api(`/api/cards/${cardId}`, "GET", undefined, owner);
  const titled = async title => (await api(`/api/cards?project=${encodeURIComponent(project)}&scope=project&limit=200`, "GET", undefined, owner))
    .items.filter(c => c.title === title);
  const secretary = body => api(`/api/my-ais/${aiId}/secretary`, "PUT", body);
  const inbox = async user => (await api("/api/notifications?limit=50", "GET", undefined, user)).items;
  const activity = async () => (await api(`/api/my-ais/${aiId}/secretary/activity?limit=100`, "GET", undefined, owner)).items;

  const listed = Object.fromEntries((await tools()).map(t => [t.name, t.annotations]));
  assert.deepEqual(listed.aigile_dispatch_work, { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true });
  assert.deepEqual(listed.aigile_dispatch_status, { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true });
  console.log("Dispatch tools carry annotations that match their side effects");

  // The owner confirms the assignee by the exact mention shown in the context.
  const members = (await run("aigile_card_context", {})).members;
  const mira = members.find(m => m.name === "Mira").mention;
  assert.ok(!members.some(m => m.name === "Vera" || m.name === "Otto" || m.name === "Desk"));
  const base = { project, assignee: mira, confirmed: true, why: "Mira owns the release notes" };

  // ===== Assistant: no direct assignment, so the existing proposal flow =====
  const work = { ...base, requestId: "dispatch-1", title: "Write release notes", next: "Draft by Friday" };
  const proposed = await dispatch(work);
  assert.equal(proposed.path, "proposal", JSON.stringify(proposed));
  assert.equal(proposed.stage, "proposed");
  assert.equal(proposed.started, false);
  assert.equal(proposed.assignee.name, "Mira");
  assert.equal(proposed.assignee.mention, mira);
  assert.equal(proposed.work.title, work.title);
  assert.match(proposed.dispatchId, /^S-\d+$/);
  assert.equal((await titled(work.title)).length, 0);
  assert.equal((await dispatch(work)).dispatchId, proposed.dispatchId);
  const pending = await status(proposed.dispatchId);
  assert.equal(pending.stage, "proposed");
  assert.equal(pending.awaiting, "adoption");
  assert.ok(!(await inbox(mate)).some(n => JSON.stringify(n).includes(work.title)));
  console.log("Without dispatch rights the secretary only proposes; nothing is assigned or sent to the assignee");

  // Unclear or ineligible assignees are never guessed.
  for (const assignee of ["@Mira", members.find(m => m.name === "Planner").mention.replace("Planner", "Vera"), "@Otto·XXXX", "@Desk"]) {
    const refused = await dispatch({ ...base, assignee, requestId: "bad-" + assignee.length + assignee.charCodeAt(1), title: "Never assigned" });
    assert.equal(refused.error, "CLARIFY", assignee + " " + JSON.stringify(refused));
  }
  assert.equal((await dispatch({ ...base, requestId: "other-project", project: other, title: "Never assigned" })).error, "CLARIFY");
  assert.equal((await titled("Never assigned")).length, 0);
  assert.equal((await api("/api/suggestions", "GET", undefined, owner)).items.filter(s => s.create?.title === "Never assigned").length, 0);
  console.log("Read-only members, outsiders, the secretary and unclear names cannot be assigned");

  // No AI can adopt the proposal, including the secretary itself.
  const aiAdopt = await call(bot.token, `/api/suggestions/${proposed.dispatchId}/apply`, "POST", {});
  assert.equal(aiAdopt.status, 403);
  const aiBatch = await call(bot.token, "/api/suggestions/batch", "POST", { action: "apply", ids: [proposed.dispatchId] });
  assert.equal(aiBatch.status, 403);
  // A proposal is not a plan the secretary can resume: refused like any unknown plan.
  assert.equal((await rpc("tools/call", { name: "aigile_resume_approval", arguments: { id: proposed.dispatchId, version: 1 } })).error?.code, -32001);
  // A read-only member cannot adopt it either.
  assert.equal((await call(viewer.token, `/api/suggestions/${proposed.dispatchId}/apply`, "POST", {})).status, 403);
  assert.equal((await titled(work.title)).length, 0);
  assert.equal((await status(proposed.dispatchId)).stage, "proposed");
  console.log("AI or read-only adoption is refused and creates nothing");

  // A skipped proposal is rejected and never becomes work.
  const skipped = await dispatch({ ...base, requestId: "dispatch-2", title: "Skipped work" });
  await api(`/api/suggestions/${skipped.dispatchId}/skip`, "POST", {});
  const rejected = await status(skipped.dispatchId);
  assert.equal(rejected.stage, "rejected");
  assert.equal(rejected.decidedBy.name, "Planner");
  assert.equal((await titled("Skipped work")).length, 0);
  assert.equal((await call(owner.token, `/api/suggestions/${skipped.dispatchId}/apply`, "POST", {})).status, 409);
  assert.equal((await titled("Skipped work")).length, 0);
  console.log("A rejected proposal creates no card, even when adopted afterwards");

  // Adoption by a member with edit rights creates exactly one to-do card for the assignee.
  const adoptions = await Promise.all([1, 2].map(() => call(owner.token, `/api/suggestions/${proposed.dispatchId}/apply`, "POST", {})));
  assert.deepEqual(adoptions.map(r => r.status).sort(), [201, 409], JSON.stringify(adoptions.map(r => r.body)));
  const [card] = await titled(work.title);
  assert.equal((await titled(work.title)).length, 1);
  const created = await board(card.cardId);
  assert.equal(created.status, "待處理");
  assert.equal(created.owner.participantId, mateId);
  assert.equal(created.createdBy.participantId, aiId);
  assert.equal(created.waitFor ?? null, null);
  const notified = await status(proposed.dispatchId);
  assert.equal(notified.stage, "notified", JSON.stringify(notified));
  assert.equal(notified.started, false);
  assert.equal(notified.card.cardId, card.cardId);
  assert.equal(notified.card.status, "待處理");
  assert.equal(notified.card.owner.name, "Mira");
  assert.equal(notified.card.claimer, null);
  assert.equal(notified.card.waitingFor, null);
  assert.equal(notified.decidedBy.name, "Planner");
  assert.equal(notified.notification.state, "delivered");
  assert.ok((await inbox(mate)).some(n => n.cardId === card.cardId || JSON.stringify(n).includes(card.cardId)));
  console.log("Adoption creates one to-do card owned by the assignee, notified, not a hand-over for acceptance");

  // Moving the card to in progress is not acceptance; only the assignee's claim is.
  await api(`/api/cards/${card.cardId}`, "PATCH", { version: created.version, status: "進行中" }, owner);
  const moved = await status(proposed.dispatchId);
  assert.equal(moved.card.status, "進行中");
  assert.equal(moved.stage, "notified");
  assert.equal(moved.started, false);
  assert.ok(moved.warning);
  await api(`/api/cards/${card.cardId}/takeover`, "POST", {}, mate);
  const accepted = await status(proposed.dispatchId);
  assert.equal(accepted.stage, "accepted");
  assert.equal(accepted.started, true);
  assert.equal(accepted.card.claimer.name, "Mira");
  assert.ok(accepted.acceptedAt);
  const notice = (await inbox(mate)).map(n => n.notificationId);
  assert.ok(notice.length);
  await api("/api/notifications/ack", "POST", { notificationIds: notice }, mate);
  assert.equal((await status(proposed.dispatchId)).notification.state, "seen");
  console.log("Started is reported only after the assignee accepts; reading the notice is tracked separately");

  // Work handed back for acceptance is not done; it is done once accepted.
  const ready = await board(card.cardId);
  await api(`/api/cards/${card.cardId}`, "PATCH", { version: ready.version, status: "待確認", waitForId: id }, mate);
  const review = await status(proposed.dispatchId);
  assert.equal(review.stage, "awaiting_acceptance");
  assert.equal(review.card.waitingFor.name, "Planner");
  assert.equal(review.card.owner.name, "Mira");
  await api(`/api/cards/${card.cardId}`, "PATCH", { version: ready.version + 1, status: "已完成" }, owner);
  const done = await status(proposed.dispatchId);
  assert.equal(done.stage, "done");
  assert.equal(done.card.verifiedBy.name, "Planner");
  console.log("Done and awaiting acceptance are separate stages");

  // A notification that never reached the assignee is visible.
  const silent = await dispatch({ ...base, requestId: "dispatch-3", title: "Silent work" });
  await api(`/api/suggestions/${silent.dispatchId}/apply`, "POST", {});
  // Fault injection: the notice to the assignee is lost.
  const [silentCard] = await titled("Silent work");
  await db.run(`DELETE FROM notifications WHERE recipient_id = ? AND message_id IN
    (SELECT message_id FROM card_msgs WHERE card_seq = (SELECT seq FROM cards WHERE created_by = ? AND title = ?))`, mateId, aiId, "Silent work");
  const lost = await status(silent.dispatchId);
  assert.equal(lost.stage, "dispatched");
  assert.equal(lost.notification.state, "failed");
  assert.equal(lost.started, false);
  assert.equal(lost.card.cardId, silentCard.cardId);
  console.log("A missing notification is reported as failed, not as notified or started");

  // ===== Coordinator: direct dispatch, approved by the owner in Aigile =====
  await secretary({ preset: "Coordinator", projects: [project, other] });
  const direct = { ...base, requestId: "direct-1", title: "Prepare the demo", criteria: "Demo runs end to end" };
  const plan = await dispatch(direct);
  assert.equal(plan.path, "approval", JSON.stringify(plan));
  assert.equal(plan.stage, "proposed");
  assert.equal(plan.approval.state, "pending");
  assert.ok(plan.approval.reviewUrl.includes(plan.approval.id));
  assert.equal(plan.approval.change.assignee.name, "Mira");
  assert.equal(plan.approval.change.title, direct.title);
  assert.equal((await titled(direct.title)).length, 0);
  const resume = p => run("aigile_resume_approval", { id: p.id, version: p.version });
  assert.equal((await resume(plan.approval)).state, "pending");
  assert.equal((await titled(direct.title)).length, 0);
  const decide = (p, decision, user = owner) => call(user.token, `/api/secretary/approvals/${p.id}`, "POST", { decision, version: p.version });
  assert.equal((await decide(plan.approval, "approve", mate)).status, 404);
  const page = await api(`/api/secretary/approvals/${plan.approval.id}`, "GET");
  assert.equal(page.action, "card.dispatch");
  assert.equal(page.change.assignee.name, "Mira");
  assert.equal((await decide(plan.approval, "approve")).status, 200);
  assert.equal((await status(plan.dispatchId)).awaiting, "resume");
  const [first, second] = await Promise.all([resume(plan.approval), resume(plan.approval)]);
  const receipt = first.state === "completed" ? first : second;
  assert.equal(receipt.state, "completed", JSON.stringify([first, second]));
  assert.equal((await titled(direct.title)).length, 1);
  const directCard = await board(receipt.result.cardId);
  assert.equal(directCard.status, "待處理");
  assert.equal(directCard.owner.participantId, mateId);
  assert.equal(directCard.createdBy.participantId, aiId);
  assert.equal((await resume(plan.approval)).result.cardId, directCard.cardId);
  assert.equal((await titled(direct.title)).length, 1);
  const tracked = await status(plan.dispatchId);
  assert.equal(tracked.stage, "notified");
  assert.equal(tracked.started, false);
  assert.equal(tracked.card.owner.name, "Mira");
  console.log("With dispatch rights the owner's approval in Aigile creates one to-do card for the assignee");

  // Rejected, expired and invalidated approvals never become work.
  const no = await dispatch({ ...base, requestId: "direct-2", title: "Rejected direct" });
  assert.equal((await decide(no.approval, "reject")).status, 200);
  assert.equal((await resume(no.approval)).state, "rejected");
  assert.equal((await status(no.dispatchId)).stage, "rejected");
  const late = await dispatch({ ...base, requestId: "direct-3", title: "Expired direct" });
  // Fault injection: the approval deadline passes.
  await db.run("UPDATE secretary_approvals SET expires_at = ? WHERE id = ?", new Date(Date.now() - 1000).toISOString(), late.approval.id);
  assert.equal((await status(late.dispatchId)).stage, "expired");
  assert.notEqual((await decide(late.approval, "approve")).status, 200);
  assert.equal((await resume(late.approval)).state, "expired");
  const maxMention = members.find(m => m.name === "Max").mention;
  const downgraded = await dispatch({ ...base, assignee: maxMention, requestId: "direct-4", title: "Invalidated direct" });
  assert.equal((await decide(downgraded.approval, "approve")).status, 200);
  await api("/api/members/matrix", "PUT", { changes: [{ id: pid(max), readOnlyIn: [project] }] }, admin);
  assert.equal((await resume(downgraded.approval)).state, "invalidated");
  await api("/api/members/matrix", "PUT", { changes: [{ id: pid(max), readOnlyIn: [] }] }, admin);
  assert.equal((await resume(downgraded.approval)).state, "invalidated");
  assert.equal((await status(downgraded.dispatchId)).stage, "expired");
  for (const title of ["Rejected direct", "Expired direct", "Invalidated direct"]) assert.equal((await titled(title)).length, 0, title);
  console.log("Rejected, expired and invalidated approvals create nothing");

  // A pending proposal stops counting once the secretary loses the right to propose.
  await secretary({ preset: "Assistant", projects: [project, other] });
  const revoked = await dispatch({ ...base, requestId: "dispatch-4", title: "Revoked proposal" });
  assert.equal(revoked.path, "proposal");
  await secretary({ preset: "Observer", projects: [project, other] });
  assert.ok(!(await tools()).some(t => t.name === "aigile_dispatch_work"));
  assert.equal((await dispatch({ ...base, requestId: "dispatch-5", title: "Observer work" })).error, "ACCESS_DENIED");
  assert.equal((await status(revoked.dispatchId)).stage, "expired");
  assert.equal((await call(owner.token, `/api/suggestions/${revoked.dispatchId}/apply`, "POST", {})).status, 409);
  assert.equal((await titled("Revoked proposal")).length, 0);
  assert.equal((await titled("Observer work")).length, 0);
  console.log("After a downgrade the secretary cannot dispatch and its pending proposal cannot be adopted");

  // Tracking lists every dispatch with a distinct stage.
  await secretary({ preset: "Assistant", projects: [project, other] });
  const all = await status();
  const stages = Object.fromEntries(all.items.map(i => [i.work.title, i.stage]));
  assert.equal(stages["Write release notes"], "done");
  assert.equal(stages["Skipped work"], "rejected");
  assert.equal(stages["Silent work"], "dispatched");
  assert.equal(stages["Prepare the demo"], "notified");
  assert.equal(stages["Expired direct"], "expired");
  assert.equal(stages["Invalidated direct"], "expired");
  assert.equal(stages["Revoked proposal"], "proposed");
  assert.ok(all.items.every(i => i.started === (i.stage === "done")), JSON.stringify(all.items.map(i => [i.stage, i.started])));
  // An assignee who loses write access is taken off the card; nobody is doing the work now.
  await api("/api/members/matrix", "PUT", { changes: [{ id: mateId, readOnlyIn: [project] }] }, admin);
  const orphan = await status(plan.dispatchId);
  assert.equal(orphan.stage, "unassigned");
  assert.equal(orphan.card.owner, null);
  assert.equal(orphan.started, false);
  await api("/api/members/matrix", "PUT", { changes: [{ id: mateId, readOnlyIn: [] }] }, admin);
  console.log("The tracking list shows proposed, rejected, expired, dispatched, notified, accepted and done separately");

  // Workflow steps keep their role-based executors; the card owner is listed separately.
  await api("/api/members/matrix", "PUT", { changes: [{ id: mateId, projectRoles: { [project]: "PG" } }] }, admin);
  const approval = { required: true, count: 1, allowAuthor: false, eligibleIds: [id] };
  await api(`/api/projects/${encodeURIComponent(project)}/workflow`, "PUT", { mode: "configured", baseRevision: 0, repositories: [], flows: [
    { id: "f", name: "Flow", emergency: false, isDefault: true, cardTypes: [], steps: [
      { id: "dev", name: "Develop", action: "develop", assignee: { kind: "role", id: "PG" }, completion: "manual", dependsOn: [], skipWhen: "never", approval }] }] }, admin);
  const flowed = await dispatch({ ...base, assignee: maxMention, requestId: "dispatch-flow", title: "Flow work" });
  await api(`/api/suggestions/${flowed.dispatchId}/apply`, "POST", {});
  const [flowCard] = await titled("Flow work");
  const stepped = await status(flowed.dispatchId);
  assert.equal(stepped.card.cardId, flowCard.cardId);
  assert.equal(stepped.card.owner.name, "Max");
  assert.equal(stepped.card.status, "待處理");
  const [develop] = stepped.card.steps;
  assert.equal(develop.name, "Develop");
  assert.ok(develop.executors.includes("Mira") && !develop.executors.includes("Max"), JSON.stringify(develop));
  assert.deepEqual(develop.approvers, ["Planner"]);
  assert.equal(stepped.started, false);
  console.log("Workflow step executors and approvers follow the project's roles and are listed apart from the card owner");

  // A workflow whose first step belongs to someone else would take the card away from the assignee:
  // the dispatch is refused before any card exists, and tracking says nothing was assigned.
  const P = encodeURIComponent(project);
  const v2 = (stepId, assignee) => ({ id: stepId, name: stepId, scope: "card", version: 2, action: "custom", skipWhen: "never", dependsOn: [],
    assignee, approval: { required: false, count: 1, allowAuthor: false, eligibleIds: [] } });
  const publish = async step => {
    const { revision } = await api(`/api/projects/${P}/workflow`, "GET", undefined, admin);
    await api(`/api/projects/${P}/workflow`, "PUT", { mode: "configured", baseRevision: revision, repositories: [], flows: [
      { id: "f", name: "Flow", emergency: false, isDefault: true, cardTypes: ["工作"], steps: [step] }] }, admin);
  };
  await api(`/api/projects/${P}/flow-v2`, "PUT", { on: true }, admin);
  await publish(v2("triage", { kind: "person", id }));
  await secretary({ preset: "Coordinator", projects: [project, other] });
  const taken = await dispatch({ ...base, requestId: "flow-takes", title: "Taken by the flow" });
  assert.equal(taken.error, "WORKFLOW_ASSIGNS", JSON.stringify(taken));
  assert.deepEqual(taken.to, ["Planner"]);
  assert.equal(taken.approval, undefined, "no plan to approve");
  assert.equal((await titled("Taken by the flow")).length, 0);
  // The step's own executor keeps the card, so dispatching to them is fine.
  const planner = members.find(m => m.name === "Planner").mention;
  assert.equal((await dispatch({ ...base, assignee: planner, requestId: "flow-keeps", title: "Kept by the flow" })).path, "approval");
  // A plan approved before the workflow changed is refused at resume, still before any card exists.
  await publish(v2("dev2", { kind: "role", id: "PG" }));
  const early = await dispatch({ ...base, requestId: "flow-early", title: "Approved before the flow changed" });
  assert.equal(early.path, "approval", JSON.stringify(early));
  assert.equal((await decide(early.approval, "approve")).status, 200);
  await publish(v2("triage2", { kind: "person", id }));
  const refusedLate = await resume(early.approval);
  assert.equal(refusedLate.state, "invalidated", JSON.stringify(refusedLate));
  assert.equal((await titled("Approved before the flow changed")).length, 0, "no orphan card");
  const lateStatus = await status(early.dispatchId);
  assert.equal(lateStatus.stage, "expired");
  assert.equal(lateStatus.card, undefined);
  await api(`/api/projects/${P}/flow-v2`, "PUT", { on: false }, admin);
  await secretary({ preset: "Assistant", projects: [project, other] });
  console.log("A workflow that would re-own the card refuses the dispatch before any card is created");

  // Every attempt is attributed: the secretary proposes, a person adopts or rejects.
  const history = await activity();
  const seen = action => history.filter(e => e.action === "secretary." + action);
  assert.ok(seen("dispatch").some(e => e.result === "allowed"));
  assert.ok(seen("dispatch").some(e => e.result === "duplicate"));
  assert.ok(seen("dispatch").some(e => e.result === "refused"));
  assert.ok(seen("dispatch.adopt").some(e => e.result === "allowed" && e.executorId === id && e.after?.cardId === card.cardId));
  assert.ok(seen("dispatch.adopt").some(e => e.result === "refused"));
  assert.ok(seen("dispatch.reject").some(e => e.executorId === id));
  assert.ok(seen("card.dispatch").some(e => e.result === "allowed" && e.approvalId === plan.approval.id));
  assert.ok(!JSON.stringify(history).includes("release notes"));
  console.log("Proposals, adoptions, rejections and approved dispatches are in the activity history without content");

  // Sharing limits hide the tools and their results.
  await api(`/api/my-ais/${aiId}/external-sharing`, "PUT", { categories: ["projects"] });
  assert.equal((await call(token, mcp, "POST", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);
  await api(`/api/my-ais/${aiId}/external-sharing`, "PUT", { categories: ["projects", "cards", "messages"] });
  token = await connect("cards.read");
  assert.ok(!(await tools()).some(t => t.name === "aigile_dispatch_work"));
  console.log("Sharing limits and a read-only grant leave no dispatch tool");

  // The formal record survives a restart.
  call = start();
  assert.equal((await board(card.cardId)).owner.participantId, mateId);
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
