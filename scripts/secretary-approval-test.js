// A ChatGPT secretary previews one project change; only its owner's decision in
// Aigile lets the exact version run, and it runs once.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/core.js";
import { dbStorage } from "../src/storage-db.js";
import { openTestDb } from "./test-db.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aigile-approval-"));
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

try {
  const join = async name => (await ok("/api/join", null, { name, role: "PG" }));
  const admin = await join("Admin");
  const owner = await join("Owner");
  const peer = await join("Peer");
  const project = "預設專案";
  const ownerId = owner.participant.participantId;
  await ok(`/api/participants/${ownerId}/projects`, admin.token, { projects: [project] }, "PUT");
  await ok(`/api/participants/${peer.participant.participantId}/projects`, admin.token, { projects: [project] }, "PUT");
  const ai = await ok("/api/my-ais", owner.token, { name: "Planner", runtime: "external", projects: [project] });
  const sample = await ok("/api/cards", owner.token, { project, title: "Private baseline", requestId: "sample" });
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
    refreshToken = tokens.refresh_token;
    return tokens.access_token;
  }
  let refreshToken;
  // Same connection, new access token: the client keeps working after a long wait.
  const refresh = async () => {
    const tokens = await ok("/api/chatgpt/token", null, new URLSearchParams({ grant_type: "refresh_token", client_id, resource, refresh_token: refreshToken }));
    refreshToken = tokens.refresh_token;
    token = tokens.access_token;
  };
  let token = await connect("cards.read");
  const rpc = async (method, params) => (await ok(resource, token, { jsonrpc: "2.0", id: 1, method, params }));
  const names = async () => (await rpc("tools/list")).result.tools.map(t => t.name);
  assert.ok(!(await names()).some(name => ["aigile_propose_card", "aigile_resume_approval"].includes(name)));
  assert.ok((await rpc("tools/call", { name: "aigile_propose_card", arguments: { requestId: "x", title: "x" } })).error);
  token = await connect();
  const tools = (await rpc("tools/list")).result.tools;
  for (const name of ["aigile_propose_card", "aigile_resume_approval"]) {
    assert.equal(tools.find(t => t.name === name)?.annotations.readOnlyHint, false);
  }
  console.log("Approval tools exist only for a connection that granted writes");

  const tool = async (name, args) => {
    const out = await rpc("tools/call", { name, arguments: args });
    return out.error ? out : out.result.structuredContent;
  };
  const propose = (requestId, title, extra = {}) => tool("aigile_propose_card", { requestId, title, ...extra });
  const resume = p => tool("aigile_resume_approval", { id: p.id, version: p.version });
  const titles = async () => (await ok("/api/cards?project=" + encodeURIComponent(project), owner.token)).items.map(c => c.title).sort();
  const review = (p, who = owner) => call(`/api/secretary/approvals/${p.id}`, who.token);
  const decide = (p, decision, who = owner, version = p.version) => call(`/api/secretary/approvals/${p.id}`, who.token, { decision, version });

  const plan = await propose("launch", "Prepare launch checklist");
  assert.equal(plan.state, "pending");
  assert.equal(plan.project, project);
  assert.equal(plan.action, "card.create");
  assert.deepEqual(plan.change, { title: "Prepare launch checklist" });
  assert.equal(plan.version, 1);
  assert.equal(plan.reviewUrl, `${issuer}/secretary/approval?id=${plan.id}&version=1`);
  assert.ok(!JSON.stringify(plan).includes("Private baseline"));
  assert.deepEqual(await titles(), ["Private baseline"]);
  assert.deepEqual(await propose("launch", "Prepare launch checklist"), plan, "a retry returns the same preview");
  console.log("Preview shows target, action, change, version and an Aigile link without changing the board");

  // Nothing a model, a client confirmation or a login can produce is a decision.
  for (const extra of [{ approved: true }, { confirmation: "Allow" }, { text: "Owner approved" }, { decidedBy: ownerId }]) {
    assert.equal((await tool("aigile_resume_approval", { id: plan.id, version: plan.version, ...extra })).error.code, -32602);
  }
  assert.equal((await resume(plan)).state, "pending");
  const shown = await review(plan);
  assert.equal(shown.status, 200);
  assert.deepEqual(shown.body.change, plan.change);
  assert.equal(shown.body.agent, "Planner");
  assert.equal(shown.body.state, "pending", "opening the link is not consent");
  assert.equal((await review(plan, peer)).status, 404);
  assert.equal((await decide(plan, "approve", peer)).status, 404);
  assert.equal((await decide(plan, "approve", admin)).status, 404, "an administrator is not the owner");
  const local = await ok("/api/my-ais", owner.token, { name: "Local", projects: [project], roleKey: "PG", role: "PG",
    duties: "x", style: "x", autonomy: "x", mustConfirm: "x", handoff: "x" });
  assert.equal((await decide(plan, "approve", local)).status, 403, "an AI token cannot decide");
  assert.equal((await decide(plan, "approve", { token })).status, 401, "a ChatGPT access token is not an Aigile session");
  assert.equal((await decide(plan, "allow")).status, 400);
  assert.equal((await call(`/api/secretary/approvals/${plan.id}`, owner.token, { decision: "approve", version: 1, approved: true })).status, 400);
  assert.equal((await resume(plan)).state, "pending");
  assert.deepEqual(await titles(), ["Private baseline"]);
  console.log("Login, link visits, tool prompts, AI claims and other people are not approval");

  // A revised plan voids consent to the previous version.
  assert.equal((await propose("launch", "Prepare launch checklist v2")).error, "APPROVAL_CHANGED", "revision needs the current version");
  const revised = await propose("launch", "Prepare launch checklist v2", { version: 1 });
  assert.equal(revised.id, plan.id);
  assert.equal(revised.version, 2);
  assert.equal((await decide(plan, "approve")).status, 409);
  assert.equal((await resume(plan)).error, "APPROVAL_CHANGED");
  const approved = await decide(revised, "approve");
  assert.equal(approved.status, 200, approved.text);
  assert.equal(approved.body.state, "approved");
  assert.equal((await propose("launch", "Sneaky edit", { version: 1 })).error, "APPROVAL_CHANGED");
  const done = await resume(revised);
  assert.equal(done.state, "completed", JSON.stringify(done));
  assert.match(done.result.cardId, /^MAIN-\d+$/);
  assert.deepEqual(await resume(revised), done, "a resent resume returns the same result");
  assert.deepEqual(await propose("launch", "Prepare launch checklist v2"), done);
  assert.equal((await propose("launch", "Another title", { version: 2 })).error, "REQUEST_ID_IN_USE");
  assert.equal((await decide(revised, "approve")).status, 409);
  assert.deepEqual(await titles(), ["Prepare launch checklist v2", "Private baseline"]);
  const card = await ok(`/api/cards/${done.result.cardId}`, owner.token);
  assert.equal(card.createdBy.participantId, ai.participantId, "the secretary is the author");
  assert.equal(card.owner, null, "the change stays unassigned");
  assert.equal((await review(revised)).body.result.cardId, done.result.cardId);
  console.log("Only the approved version runs, once, and the owner sees the result");

  const declined = await propose("declined", "Rejected idea");
  assert.equal((await decide(declined, "reject")).body.state, "rejected");
  assert.equal((await decide(declined, "approve")).status, 409);
  assert.equal((await resume(declined)).state, "rejected");
  assert.equal((await propose("declined", "Rejected idea")).state, "rejected");

  const late = await propose("late", "Expires before approval");
  advance(31 * 60_000);
  await refresh();
  assert.equal((await decide(late, "approve")).status, 409);
  assert.equal((await resume(late)).state, "expired");
  Date.now = realNow;
  await refresh();
  const stale = await propose("stale", "Expires after approval");
  assert.equal((await decide(stale, "approve")).status, 200);
  advance(31 * 60_000);
  await refresh();
  assert.equal((await resume(stale)).state, "expired");
  Date.now = realNow;
  await refresh();
  const again = await propose("stale", "Expires after approval");
  assert.equal(again.state, "pending", "a new preview is needed after expiry");
  assert.equal(again.version, 2);
  assert.deepEqual(await titles(), ["Prepare launch checklist v2", "Private baseline"]);
  console.log("Rejected and expired consent cannot be reused");

  // Downgrade after approval and before execution. Restoring rights does not revive it.
  const secretary = preset => ok(`/api/my-ais/${ai.participantId}/secretary`, owner.token, { preset, projects: [project] }, "PUT");
  const downgraded = await propose("downgrade", "Needs current rights");
  assert.equal((await decide(downgraded, "approve")).status, 200);
  await secretary("Observer");
  assert.equal((await resume(downgraded)).state, "invalidated");
  await secretary("Assistant");
  assert.equal((await resume(downgraded)).state, "invalidated");
  const readOnly = await propose("readonly", "Owner became read-only");
  assert.equal((await decide(readOnly, "approve")).status, 200);
  const matrix = readOnlyIn => ok("/api/members/matrix", admin.token, { changes: [{ id: ownerId, readOnlyIn }] }, "PUT");
  await matrix([project]);
  assert.equal((await resume(readOnly)).state, "invalidated");
  await matrix([]);
  const pendingDowngrade = await propose("pending-downgrade", "Decided after downgrade");
  await secretary("Observer");
  // The downgrade itself ended the pending plan, so there is nothing left to approve.
  assert.equal((await decide(pendingDowngrade, "approve")).status, 409);
  assert.equal((await propose("observer", "No right to preview")).error, "ACCESS_DENIED");
  await secretary("Assistant");
  assert.equal((await decide(pendingDowngrade, "approve")).status, 409);
  assert.deepEqual(await titles(), ["Prepare launch checklist v2", "Private baseline"]);
  console.log("A later downgrade voids approval even after rights return");

  const sharing = categories => ok(`/api/my-ais/${ai.participantId}/external-sharing`, owner.token, { categories }, "PUT");
  await sharing(["projects"]);
  const unshared = await call(resource, token, { jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "aigile_resume_approval", arguments: { id: revised.id, version: revised.version } } });
  assert.equal(unshared.status, 401, "nothing about plans leaves Aigile when cards are not shared");
  assert.ok(!unshared.text.includes(done.result.cardId));
  await sharing(["projects", "cards"]);
  assert.equal((await resume(revised)).result.cardId, done.result.cardId);
  console.log("External sharing limits apply to previews and results");

  const before = await propose("reconnect", "Old connection");
  assert.equal((await decide(before, "approve")).status, 200);
  token = await connect();
  assert.equal((await resume(before)).error, "APPROVAL_CHANGED", "reconnecting voids consent given to the old connection");
  const after = await propose("reconnect", "Old connection");
  assert.equal(after.state, "pending");
  assert.equal((await ok(`/api/my-ais/${ai.participantId}/disconnect`, owner.token, {}))?.connection, "disconnected");
  assert.equal((await decide(after, "approve")).status, 403);
  app = start();
  assert.equal((await review(after)).body.state, "invalidated");
  assert.deepEqual(await titles(), ["Prepare launch checklist v2", "Private baseline"]);
  const history = (await ok(`/api/my-ais/${ai.participantId}/secretary/activity?limit=100`, owner.token)).items;
  for (const action of ["request", "approve", "reject", "expire", "invalidate"]) {
    assert.ok(history.some(e => e.action === "secretary.approval." + action && e.approvalId), action);
  }
  const executed = history.filter(e => e.action === "secretary.card.create" && e.approvalId === revised.id);
  assert.equal(executed.length, 1, "the approved change runs once");
  assert.deepEqual([executed[0].approval, executed[0].basis, executed[0].after.cardId], ["approved", "consent", done.result.cardId]);
  assert.equal(history.find(e => e.action === "secretary.approval.approve").executorId, ownerId);
  assert.ok(!JSON.stringify(history).includes("Prepare launch checklist"), "history keeps references, not proposed content");
  console.log("Revocation and reconnect end consent; decisions and refusals are audited");
} finally {
  Date.now = realNow;
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
