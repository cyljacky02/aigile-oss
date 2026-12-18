// ChatGPT project summary through the MCP endpoint: consent, RBAC and sharing limits,
// 205 cards with tied timestamps read exactly once across pages and resumed reads,
// responsibility roles, comment-only progress and read-only history.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock } from "node:test";
import { createApp } from "../src/core.js";
import { dbStorage } from "../src/storage-db.js";
import { appCaller } from "./test-call.js";
import { openTestDb } from "./test-db.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aigile-summary-"));
const db = await openTestDb(path.join(dir, "switch.db"));
const issuer = "https://aigile.example", endpoint = "/api/chatgpt/mcp";
const project = "預設專案", hidden = "第二專案", name = "aigile_project_summary";
const start = (extra = {}) => appCaller(createApp({ db, storage: dbStorage(db), docText: "",
  config: { openJoin: "1", rateLimitPerMin: "100000", appUrl: issuer, ...extra } }));
let call = start();
const api = async (...args) => {
  const res = await call(...args);
  assert.ok(res.status < 300, `${args[1]}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};
try {
  const owner = await api(null, "/api/join", "POST", { name: "Owner", role: "PO" });
  const ownerId = owner.participant.participantId;
  const dev = await api(null, "/api/join", "POST", { name: "Dev", role: "PG" });
  const devId = dev.participant.participantId;
  await api(owner.token, `/api/participants/${devId}/projects`, "PUT", { projects: [project] });
  const agent = await api(owner.token, "/api/my-ais", "POST", { runtime: "external", name: "Planner", projects: [project, hidden] });
  const create = (title, fields) => api(owner.token, "/api/cards", "POST", { project, title, requestId: title, ...fields });
  const blocked = await create("Old blocker", { status: "受阻", blocker: "Needs a decision", ownerId });
  const params = { client_id: "https://chatgpt.com/oauth/client.json", resource: issuer + endpoint,
    redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect" };
  const consentBody = scope => ({ decision: "allow", aiId: agent.participantId, project, cardId: blocked.cardId,
    query: new URLSearchParams({ ...params, scope, response_type: "code", state: "random",
      code_challenge_method: "S256", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM" }).toString() });
  const authorize = async scope => {
    const consent = await api(owner.token, "/api/chatgpt/consent", "POST", consentBody(scope));
    const code = new URL(consent.redirect).searchParams.get("code");
    return (await api(null, "/api/chatgpt/token", "POST", new URLSearchParams({ ...params, code,
      grant_type: "authorization_code", code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk" }), true)).access_token;
  };
  let token = await authorize("cards.read");
  const rpc = (args, method = "tools/call") => api(token, endpoint, "POST", { jsonrpc: "2.0", id: 1,
    method, params: { name, arguments: args } });
  const tool = async () => (await rpc({}, "tools/list")).result.tools.find(t => t.name === name);
  const summary = async (args = {}) => {
    const out = await rpc(args);
    assert.ok(!out.error, out.error?.message);
    return JSON.parse(out.result.content[0].text);
  };
  // The scope set is frozen, so the summary needs no scope of its own.
  const extra = await call(owner.token, "/api/chatgpt/consent", "POST", consentBody("cards.read project.summary"));
  assert.deepEqual([extra.status, extra.body], [400, { error: "invalid_scope" }]);
  assert.deepEqual((await tool()).securitySchemes, [{ type: "oauth2", scopes: ["cards.read"] }]);
  assert.equal((await tool()).annotations.readOnlyHint, true);
  assert.ok((await rpc({ project: "no-such-project" })).error);
  assert.equal((await rpc({ cursor: "not-a-cursor" })).error.message, "Invalid cursor");
  const first = await summary();
  assert.equal(first.project, project);
  assert.equal(first.cards[0].cardId, blocked.cardId);
  assert.equal(first.cards[0].status, "受阻");
  assert.equal(first.cards[0].blocker, "Needs a decision");
  assert.equal(first.cards[0].updatedAt, blocked.updatedAt);
  assert.equal(first.blockedCount, 1);
  console.log("Explicit OAuth consent, grant-bound project and cited card state");

  // Delegation without the summary action hides the tool; the test card stays readable.
  const secretary = `/api/my-ais/${agent.participantId}/secretary`;
  // Keep monitor: dropping it revokes the ChatGPT connection (standing-grant revocation).
  await api(owner.token, secretary, "PUT", { preset: "Custom", actions: ["read", "monitor"], projects: [project, hidden] });
  assert.equal(await tool(), undefined);
  assert.equal((await rpc({})).error.message, "Invalid tool or arguments");
  await api(owner.token, secretary, "PUT", { preset: "Observer", projects: [project, hidden] });
  assert.ok(await tool());
  const activity = `/api/my-ais/${agent.participantId}/secretary/activity`;
  await api(owner.token, activity + "/pause", "POST", {});
  // A pause keeps the connection; the summary tool refuses and returns nothing.
  const paused = await call(token, endpoint, "POST", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } });
  assert.equal(paused.status, 200);
  assert.ok(paused.body.error, JSON.stringify(paused.body));
  assert.ok(!JSON.stringify(paused.body).includes(blocked.cardId));
  await api(owner.token, activity + "/resume", "POST", {});
  assert.ok(await tool());
  const read = (await api(owner.token, activity)).items.find(i => i.action === "secretary.summary");
  assert.deepEqual([read.result, read.project, read.executorId, read.source], ["allowed", project, agent.participantId, "unknown"]);
  console.log("Secretary RBAC and pause gate the summary tool; reads appear in secretary activity");

  // Different owners, an unassigned card, a claim by someone other than the owner and a decision.
  const worker = await api(owner.token, "/api/my-ais", "POST", { name: "Worker", projects: [project], roleKey: "PG",
    role: "PG", duties: "x", style: "x", autonomy: "x", mustConfirm: "x", handoff: "x" });
  const receipts = [blocked];
  receipts.push(await create("Visible-1", { ownerId: worker.participantId, status: "待處理" }));
  receipts.push(await create("Visible-2", {}));
  receipts.push(await create("Visible-3", { ownerId: worker.participantId, status: "進行中" }));
  await api(dev.token, `/api/cards/${receipts[3].cardId}/takeover`, "POST", { reason: "Pairing" });
  receipts.push(await create("Visible-4", { type: "決策", question: "Ship?", deciderId: ownerId }));

  // Workflow steps: one with only an executor, one waiting for an approver.
  const P = encodeURIComponent(project), wf = `/api/projects/${P}/workflow`;
  await api(owner.token, `/api/projects/${P}/flow-v2`, "PUT", { on: true });
  const step = (id, pass) => ({ scope: "card", version: 2, completion: "manual", skipWhen: "never",
    approval: { required: false, count: 1, allowAuthor: true, eligibleIds: [] },
    id, name: id, action: "commit", dependsOn: [], assignee: { kind: "person", id: devId }, conditions: { pass } });
  const flow = (id, isDefault, pass) => ({ id, name: id, isDefault, cardTypes: [], emergency: false, steps: [step(id, pass)] });
  await api(owner.token, wf, "PUT", { mode: "configured", confirmProjectName: project,
    baseRevision: (await api(owner.token, wf)).revision, repositories: [],
    flows: [flow("build", true, []), flow("review", false, [{ id: "ok", type: "approve", who: [{ kind: "person", id: ownerId }] }])] });
  const revision = (await api(owner.token, wf)).revision;

  // From here on every card shares one timestamp, so pages split inside ties.
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 1000 });
  receipts.push(await create("Visible-5", { ownerId: devId, status: "進行中" }));
  await api(owner.token, `/api/cards/${receipts[5].cardId}/flow-version`, "POST", { revision, flowId: "review" });
  for (let i = receipts.length; i < 205; ++i) receipts.push(await create(`Visible-${i}`, {}));
  const invisible = await create("Secret card", { project: hidden });
  const post = (text, fields) => api(owner.token, "/api/messages", "POST", { project, text, recipientIds: [], requestId: text, ...fields });
  for (let i = 0; i < 101; ++i) await post(`Update ${i}`);
  await post("Secret history", { project: hidden });
  mock.timers.tick(1000);
  const reply = await post("已解除", { cardId: blocked.cardId });
  const ids = receipts.map(c => c.cardId).sort();
  const versions = async () => (await api(owner.token, `/api/cards?scope=project&project=${P}&limit=200`)).items
    .map(c => `${c.cardId}:${c.version}:${c.updatedAt}`).sort();
  const counts = async () => [(await api(owner.token, "/api/notifications/count")),
    (await api(dev.token, "/api/notifications/count"))];
  const before = [await versions(), await counts()];

  // A one-page budget forces the read to stop and resume across tied timestamps.
  call = start({ summaryMaxPages: "1" });
  const pages = [await summary()];
  while (!pages.at(-1).complete && pages.length < 10) pages.push(await summary({ cursor: pages.at(-1).nextCursor }));
  assert.equal(pages.at(-1).complete, true);
  assert.equal(pages[0].complete, false);
  assert.deepEqual(pages[0].gaps.map(g => g.stream).sort(), ["cards", "messages"]);
  assert.deepEqual(pages[0].gaps.find(g => g.stream === "cards"), { stream: "cards", reason: "not_fully_read", read: 100, total: 205 });
  assert.ok(!pages[0].cards.some(c => c.cardId === blocked.cardId));
  const cardEnd = pages.findIndex(p => p.coverage.cards.complete);
  assert.equal(cardEnd, 2);
  assert.equal(pages[cardEnd].cards.at(-1).cardId, blocked.cardId);
  assert.ok(pages.every(p => p.blockedCount === null));
  assert.deepEqual(pages.flatMap(p => p.cards.map(c => c.cardId)).sort(), ids);
  assert.ok(pages.slice(cardEnd + 1).every(p => p.coverage.cards.phase === "updates" && p.coverage.cards.total === 0));
  const streamed = pages.flatMap(p => p.messages);
  assert.equal(new Set(streamed.map(m => m.messageId)).size, streamed.length);
  const baseline = pages.map(p => p.coverage.messages).find(c => c.phase === "baseline" && c.complete);
  assert.deepEqual([baseline.read, baseline.total], [streamed.length, streamed.length]);
  assert.ok(streamed.length > 200 && streamed.some(m => m.messageId === reply.messageId));
  console.log("Interrupted read resumes: 205 tied cards exactly once, unknown blocked count until read in full");

  call = start();
  const report = await summary();
  assert.deepEqual(report.cards.map(c => c.cardId).sort(), ids);
  assert.ok(!JSON.stringify(report).includes(invisible.cardId));
  assert.doesNotMatch(JSON.stringify(report), /Secret|第二專案/);
  assert.equal(report.complete, true);
  assert.deepEqual(report.gaps, []);
  assert.deepEqual([report.coverage.cards.read, report.coverage.cards.total], [205, 205]);
  assert.equal(report.coverage.messages.read, report.coverage.messages.total);
  assert.equal(report.lastUpdatedAt, reply.createdAt);
  const byId = id => report.cards.find(c => c.cardId === id);
  const old = report.cards.at(-1);
  assert.equal(old.cardId, blocked.cardId);
  assert.equal(old.status, "受阻");
  assert.equal(old.updatedAt, blocked.updatedAt);
  assert.equal(old.latestMessageId, reply.messageId);
  const source = report.messages.find(m => m.messageId === reply.messageId);
  assert.deepEqual([source.text, source.at, source.fromId, source.cardIds], ["已解除", reply.createdAt, ownerId, [blocked.cardId]]);
  assert.equal(report.blockedCount, 1);
  assert.equal(byId(receipts[1].cardId).ownerId, worker.participantId);
  assert.equal(byId(receipts[2].cardId).ownerId, null);
  const claimed = byId(receipts[3].cardId);
  assert.deepEqual([claimed.ownerId, claimed.claimedBy?.id], [worker.participantId, devId]);
  assert.equal(byId(receipts[4].cardId).deciderId, ownerId);
  assert.ok(receipts.slice(1, 5).every(c => !("step" in byId(c.cardId))));
  const plain = byId(receipts[6].cardId).step;
  assert.deepEqual([plain.stepId, plain.executorIds, plain.approverIds], ["build", [devId], []]);
  const approval = byId(receipts[5].cardId).step;
  assert.deepEqual([approval.stepId, approval.state, approval.executorIds, approval.approverIds], ["review", "approve", [devId], [ownerId]]);
  assert.ok(report.waitingOnOwner.includes(receipts[4].cardId));
  assert.ok(report.waitingOnOwner.includes(receipts[5].cardId));
  assert.ok(!report.waitingOnOwner.includes(receipts[2].cardId));
  assert.deepEqual(report.members.map(m => m.participantId).sort(), [agent.participantId, devId, ownerId, worker.participantId].sort());
  assert.ok(report.untrusted_content.includes("message text"));
  assert.deepEqual([await versions(), await counts()], before);
  console.log("Owner, claimer, step executor and approver are distinct; reads leave cards and inboxes unchanged");

  // A comment that does not update the card still appears as later progress.
  mock.timers.tick(1000);
  const comment = await post("Unblocked in chat", { cardId: blocked.cardId });
  const delta = await summary({ cursor: report.nextCursor });
  assert.equal(delta.coverage.cards.phase, "updates");
  assert.deepEqual(delta.cards, []);
  assert.equal(delta.coverage.cards.complete, true);
  assert.equal(delta.blockedCount, null);
  assert.deepEqual(delta.messages.map(m => [m.messageId, m.cardIds]), [[comment.messageId, [blocked.cardId]]]);
  await api(owner.token, `/api/cards/${receipts[2].cardId}`, "PATCH", { status: "進行中", version: receipts[2].version });
  const changed = await summary({ cursor: delta.nextCursor });
  assert.deepEqual(changed.cards.map(c => c.cardId), [receipts[2].cardId]);
  assert.ok(!changed.messages.some(m => m.messageId === comment.messageId));
  console.log("Updates resume from the cursor; comment-only progress is separate evidence; empty pages are complete");

  // A card change between resumed pages restarts the baseline instead of skipping or repeating cards.
  call = start({ summaryMaxPages: "1" });
  const partial = await summary();
  const target = await api(owner.token, `/api/cards/${receipts[150].cardId}`);
  await api(owner.token, `/api/cards/${target.cardId}`, "PATCH", { title: "Visible-150b", version: target.version });
  const restarted = await summary({ cursor: partial.nextCursor });
  assert.deepEqual([restarted.coverage.cards.restarted, restarted.coverage.cards.read, restarted.complete], [true, 100, false]);
  assert.equal(restarted.cards[0].cardId, target.cardId);
  call = start();
  console.log("A change during a resumed read restarts the baseline and says so");

  // Sharing limits apply before serialization, including counts and links.
  await api(owner.token, `/api/my-ais/${agent.participantId}/external-sharing`, "PUT", { categories: ["projects", "cards"] });
  const limited = await summary();
  assert.equal(limited.complete, false);
  assert.deepEqual(limited.gaps.map(g => [g.stream, g.reason]).sort(), [["messages", "not_shared"], ["workflows", "not_shared"]]);
  assert.deepEqual(limited.messages, []);
  assert.equal(limited.coverage.messages, undefined);
  assert.ok(limited.cards.every(c => !("latestMessageId" in c) && !("step" in c)));
  assert.doesNotMatch(JSON.stringify(limited), /已解除|Unblocked/);
  await api(owner.token, `/api/my-ais/${agent.participantId}/external-sharing`, "PUT", { categories: ["cards"] });
  assert.equal(await tool(), undefined);
  console.log("Unshared messages and workflows are reported as gaps, never as empty history");
} finally {
  mock.timers.reset();
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
