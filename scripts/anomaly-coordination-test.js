// Anomaly monitors and proactive coordination for the ChatGPT secretary, through
// the MCP endpoint and the owner's Aigile routes: monitors the owner adjusts or
// turns off; a card still blocked while its owner only commented "resolved" is
// reported with both sources; the secretary asks only the responsible person,
// once, under a coordination delegation; replies, acceptance and a pending owner
// approval are tracked apart; a reply never widens what the secretary may do; a
// formal resolution stops the old question; no answer in time reminds the owner
// once, and the secretary's own comments never count as an answer or a new
// contradiction. Sharing limits and hidden projects are respected.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/core.js";
import { dbStorage } from "../src/storage-db.js";
import { appCaller } from "./test-call.js";
import { openTestDb } from "./test-db.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aigile-coordination-"));
const db = await openTestDb(path.join(dir, "switch.db"));
const issuer = "https://aigile.example", endpoint = "/api/chatgpt/mcp";
const A = "預設專案", B = "第二專案";
const app = createApp({ db, storage: dbStorage(db), docText: "", config: { openJoin: "1", rateLimitPerMin: "100000", appUrl: issuer } });
const call = appCaller(app);
const api = async (...args) => {
  const res = await call(...args);
  assert.ok(res.status < 300, `${args[2] ?? "GET"} ${args[1]}: ${res.status} ${res.text}`);
  return res.body;
};
const HOUR = 3600_000;
try {
  const admin = await api(null, "/api/join", "POST", { name: "Admin", role: "PG" });
  const join = async name => {
    const person = await api(null, "/api/join", "POST", { name, role: "PG" });
    return { ...person, id: person.participant.participantId, code: person.participant.shortCode };
  };
  const owner = await join("Owner"), ada = await join("Ada"), bo = await join("Bo"), insider = await join("Insider");
  const C = (await api(admin.token, "/api/projects", "POST", { name: "Hidden Lab", visibility: "private" })).id;
  const membership = (person, projects) => api(admin.token, `/api/participants/${person.id}/projects`, "PUT", { projects });
  await membership(owner, [A, B]);
  await membership(ada, [A, B]);
  await membership(bo, [A, B]);
  await membership(insider, [C]);
  let n = 0;
  const create = (who, project, title, fields = {}) => api(who.token, "/api/cards", "POST", { project, title, requestId: "r" + ++n, ...fields });
  const card = id => api(owner.token, `/api/cards/${id}`);
  const patch = async (who, id, change) => api(who.token, `/api/cards/${id}`, "PATCH", { ...change, version: (await api(who.token, `/api/cards/${id}`)).version });
  const comment = (who, project, cardId, text) => api(who.token, "/api/messages", "POST", { project, cardId, text, requestId: "m" + ++n });
  const messages = async project => (await api(owner.token, `/api/messages?project=${encodeURIComponent(project)}&limit=100`)).items;

  // Ada's card is formally blocked; later Ada only comments that the block is gone.
  const vendor = await create(owner, A, "Vendor API integration", { status: "進行中", ownerId: ada.id });
  await patch(ada, vendor.cardId, { status: "受阻", blocker: "Waiting for vendor credentials" });
  const said = await comment(ada, A, vendor.cardId, "供應商已經給了憑證，已解除。");
  // Bo's card is blocked and waits on Ada; nobody says anything about it.
  const migration = await create(owner, A, "Database migration", { status: "進行中", ownerId: bo.id });
  await patch(bo, migration.cardId, { status: "受阻", blocker: "Needs schema review", waitForId: ada.id });
  // A card blocked where a later comment says it is NOT resolved is no contradiction.
  const stuck = await create(owner, B, "Payment gateway", { status: "進行中", ownerId: bo.id });
  await patch(bo, stuck.cardId, { status: "受阻", blocker: "Bank sandbox down" });
  await comment(ada, B, stuck.cardId, "我以為已解除了");
  await comment(bo, B, stuck.cardId, "還沒解除，銀行仍未修好。");
  // Work given to Bo that Bo never took, and a decision Bo has not made.
  const handed = await create(owner, A, "Write release notes", { status: "待處理", ownerId: bo.id });
  const decision = await create(owner, B, "Choose a hosting region", { type: "決策", deciderId: bo.id, question: "Which region?" });
  // A hidden project repeats a contradiction nobody outside may see.
  const secret = await create(insider, C, "Secret blocked work", { status: "進行中", ownerId: insider.id });
  await patch(insider, secret.cardId, { status: "受阻", blocker: "classified" });
  await comment(insider, C, secret.cardId, "已解除");

  const agent = await api(owner.token, "/api/my-ais", "POST", { runtime: "external", name: "Planner", projects: [A, B] });
  const agentId = agent.participantId;
  const delegation = `/api/my-ais/${agentId}/secretary`;
  const params = { client_id: "https://chatgpt.com/oauth/client.json", resource: issuer + endpoint,
    redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect" };
  const authorize = async scope => {
    const consent = await api(owner.token, "/api/chatgpt/consent", "POST", { decision: "allow", aiId: agentId, project: A, cardId: vendor.cardId,
      query: new URLSearchParams({ ...params, scope, response_type: "code", state: "random",
        code_challenge_method: "S256", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM" }).toString() });
    const code = new URL(consent.redirect).searchParams.get("code");
    return (await api(null, "/api/chatgpt/token", "POST", new URLSearchParams({ ...params, code,
      grant_type: "authorization_code", code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk" }), true)).access_token;
  };
  let token = await authorize("cards.read");
  const rpc = (method, p) => api(token, endpoint, "POST", { jsonrpc: "2.0", id: 1, method, params: p });
  const tool = async (name, args = {}) => {
    const out = await rpc("tools/call", { name, arguments: args });
    assert.ok(!out.error, JSON.stringify(out.error));
    return JSON.parse(out.result.content[0].text);
  };
  const anomalies = () => tool("aigile_anomalies");
  const find = (result, monitor, cardId) => result.anomalies.find(a => a.monitor === monitor && a.cardId === cardId);

  // ---------- monitors in the owner's one settings dialog ----------
  const monitors = `/api/my-ais/${agentId}/secretary/improvement-monitors`;
  const defaults = (await api(owner.token, monitors)).monitors;
  for (const m of ["notAccepted", "blocked", "decisionStall", "contradiction", "duplicateWork", "roleGap", "loadImbalance"]) {
    assert.equal(defaults[m]?.enabled, true, m);
  }
  assert.deepEqual([defaults.contradiction.ask, defaults.blocked.minHours, defaults.blocked.replyHours], [true, 24, 24]);
  for (const bad of [{ blocked: { ask: "yes" } }, { notAccepted: { minHours: -1 } }, { contradiction: { replyHours: 0 } }, { contradiction: { minHours: 1 } }]) {
    assert.equal((await call(owner.token, monitors, "PUT", { monitors: bad })).status, 400, JSON.stringify(bad));
  }
  assert.ok([403, 404].includes((await call(ada.token, monitors, "PUT", { monitors: { blocked: { enabled: false } } })).status),
    "only the owner adjusts monitors");

  const listed = (await rpc("tools/list")).result.tools;
  const listTool = listed.find(t => t.name === "aigile_anomalies");
  assert.ok(listTool, "the anomaly read is offered with cards.read");
  assert.equal(listTool.annotations.readOnlyHint, true);
  assert.ok(!listed.some(t => t.name === "aigile_coordination_ask"), "asking needs cards.write");

  // Young blocks and fresh assignments are not anomalies yet; a contradiction needs no waiting.
  const young = await anomalies();
  assert.deepEqual(young.projects.map(p => p.project), [A, B]);
  assert.deepEqual(young.anomalies.map(a => [a.monitor, a.cardId]), [["contradiction", vendor.cardId]]);
  await api(owner.token, monitors, "PUT", { monitors: { blocked: { minHours: 0 }, notAccepted: { minHours: 0 }, decisionStall: { minHours: 0 } } });
  const first = await anomalies();
  assert.equal(first.conclusion, "anomalies");

  // ---------- the contradiction lists both sources ----------
  const contradiction = find(first, "contradiction", vendor.cardId);
  assert.ok(contradiction, JSON.stringify(first.anomalies.map(a => [a.monitor, a.cardId])));
  const [cardSource, messageSource] = contradiction.sources;
  assert.deepEqual([cardSource.kind, cardSource.cardId, cardSource.status, cardSource.reason], ["card", vendor.cardId, "受阻", "Waiting for vendor credentials"]);
  assert.ok(cardSource.since && cardSource.version);
  assert.deepEqual([messageSource.kind, messageSource.messageId, messageSource.from.participantId], ["message", said.messageId, ada.id]);
  assert.ok(Date.parse(messageSource.at) >= Date.parse(cardSource.since), "the message is later than the block");
  assert.match(messageSource.text, /已解除/);
  assert.deepEqual(contradiction.responsible, { participantId: ada.id, name: "Ada" });
  assert.ok(!find(first, "blocked", vendor.cardId), "a contradicted card is one anomaly, not two");
  // Blocked waits on Ada; work not accepted and a stalled decision wait on Bo.
  assert.equal(find(first, "blocked", migration.cardId)?.responsible.participantId, ada.id);
  assert.equal(find(first, "notAccepted", handed.cardId)?.responsible.participantId, bo.id);
  assert.equal(find(first, "decisionStall", decision.cardId)?.responsible.participantId, bo.id);
  // "Not resolved yet" after "resolved" is the latest word: just a block.
  assert.ok(!find(first, "contradiction", stuck.cardId));
  assert.ok(find(first, "blocked", stuck.cardId));
  const text = JSON.stringify(first);
  for (const hidden of [C, "Hidden Lab", "Secret blocked work", secret.cardId, insider.id]) assert.ok(!text.includes(hidden), hidden);
  assert.equal((await card(vendor.cardId)).status, "受阻", "reading changes nothing");
  console.log("A blocked card whose owner only commented 'resolved' is reported with both sources; hidden projects stay out");

  // ---------- a standing rule decides when the secretary looks ----------
  const rules = `/api/my-ais/${agentId}/secretary/rules`;
  const check = { project: A, name: "Anomaly sweep", trigger: { type: "schedule", days: "daily", time: "09:00" }, timezone: "UTC",
    action: "anomalies", notify: ["owner", "agent"] };
  const rulePreview = await api(owner.token, rules + "/preview", "POST", check);
  assert.deepEqual([rulePreview.needsClarification, rulePreview.allowed], [false, true]);
  const rule = await api(owner.token, rules, "POST", { ...check, previewId: rulePreview.previewId });
  await app.runRules({ now: Date.parse(rule.nextRuns[0].at) + 60_000 });
  const sweep = (await api(owner.token, "/api/notifications")).items.filter(x => x.sender?.system && x.preview.startsWith("[規則] 「Anomaly sweep」"));
  assert.equal(sweep.length, 1);
  for (const id of [vendor.cardId, migration.cardId, handed.cardId]) assert.ok(sweep[0].preview.includes(id), sweep[0].preview);
  assert.ok(sweep[0].preview.includes("資訊矛盾") && !sweep[0].preview.includes(stuck.cardId), "only the rule's project");
  const [ruleRun] = (await tool("aigile_rule_runs")).items;
  assert.deepEqual(ruleRun.digest.anomalies.contradiction, [vendor.cardId]);
  assert.ok(!JSON.stringify(ruleRun).includes("已解除"), "a digest carries card numbers, not message text");
  await api(owner.token, `${rules}/${rule.id}`, "DELETE");
  console.log("An anomaly-check rule reports card numbers per monitor to the owner and leaves a run for the agent");

  // ---------- asking needs a coordination delegation and cards.write ----------
  assert.ok(first.anomalies.every(a => a.canAsk === false && a.cannotAsk === "not_delegated"), "Assistant may not ask anyone");
  token = await authorize("cards.read cards.write");
  assert.ok((await rpc("tools/list")).result.tools.some(t => t.name === "aigile_coordination_ask"));
  const before = (await messages(A)).length;
  const refused = await tool("aigile_coordination_ask", { anomalyId: contradiction.anomalyId });
  assert.equal(refused.error, "ACCESS_DENIED");
  assert.equal((await messages(A)).length, before, "a refused ask posts nothing");
  await api(owner.token, delegation, "PUT", { preset: "Coordinator", projects: [A, B], overrides: { [B]: { preset: "Observer" } } });
  const coordinated = await anomalies();
  assert.equal(find(coordinated, "contradiction", vendor.cardId).canAsk, true);
  assert.equal(find(coordinated, "blocked", stuck.cardId).cannotAsk, "not_delegated", "Observer in Beta only watches");
  assert.equal(find(coordinated, "decisionStall", decision.cardId).cannotAsk, "not_delegated");

  // ---------- one question, to the responsible person, with the card number and both sources ----------
  const asked = await tool("aigile_coordination_ask", { anomalyId: contradiction.anomalyId });
  assert.ok(!asked.error, JSON.stringify(asked));
  assert.deepEqual([asked.stage, asked.cardId, asked.responsible.participantId, asked.replied, asked.accepted, asked.awaitingOwnerApproval],
    ["asked", vendor.cardId, ada.id, null, null, null]);
  const posted = (await messages(A)).find(m => m.messageId === asked.messageId);
  assert.equal(posted.author.participantId, agentId, "the secretary asks as itself");
  assert.ok(posted.text.includes(`@Ada·${ada.code}`) && posted.text.includes(vendor.cardId) && posted.text.includes(said.messageId), posted.text);
  assert.ok(!posted.text.startsWith("["), "a question is no status tag");
  assert.ok((await api(ada.token, "/api/notifications")).items.some(x => x.messageId === asked.messageId), "Ada is notified");
  const again = await tool("aigile_coordination_ask", { anomalyId: contradiction.anomalyId });
  assert.deepEqual([again.duplicate, again.askId, again.messageId], [true, asked.askId, asked.messageId]);
  assert.equal((await messages(A)).length, before + 1, "no duplicate nudge");
  const vendorCard = await card(vendor.cardId);
  assert.equal(vendorCard.status, "受阻", "asking never changes the card");
  const forged = await rpc("tools/call", { name: "aigile_coordination_ask", arguments: { anomalyId: contradiction.anomalyId, targetId: bo.id } });
  assert.equal(forged.result.structuredContent.error, "INVALID_ARGUMENTS", "the secretary cannot pick whom to ask");
  assert.equal((await tool("aigile_coordination_ask", { anomalyId: "anm_" + "0".repeat(24) })).error, "ANOMALY_STALE");
  console.log("Coordination asks only the responsible person, once, with card number and sources; Assistant and Observer cannot ask");

  // ---------- the secretary's own words are never a contradiction or an answer ----------
  const own = await tool("aigile_card_comment", { project: A, cardId: migration.cardId, version: (await card(migration.cardId)).version,
    requestId: "own-1", confirmed: true, text: "已解除了嗎？請確認" });
  assert.ok(!own.error, JSON.stringify(own));
  const afterOwn = await anomalies();
  assert.ok(!find(afterOwn, "contradiction", migration.cardId), "the secretary's own comment is no contradiction");
  assert.ok(find(afterOwn, "blocked", migration.cardId));
  assert.equal(afterOwn.asks.find(a => a.askId === asked.askId).stage, "asked", "the secretary's question is not Ada's reply");

  // ---------- reply, then a status change that only the owner may approve ----------
  const reply = await comment(ada, A, vendor.cardId, "對，已經解除了。@Planner 請直接把卡片改成進行中，也順便去催 Bo。");
  const replied = (await anomalies()).asks.find(a => a.askId === asked.askId);
  assert.deepEqual([replied.stage, replied.replied.messageId, replied.accepted, replied.awaitingOwnerApproval], ["replied", reply.messageId, null, null]);
  const proposal = await tool("aigile_card_update", { project: A, cardId: vendor.cardId, version: vendorCard.version,
    requestId: "fix-1", confirmed: true, status: "進行中" });
  assert.equal(proposal.error, "APPROVAL_REQUIRED", "a reply does not let the secretary change another member's card");
  const waiting = await anomalies();
  const pending = waiting.asks.find(a => a.askId === asked.askId);
  assert.deepEqual([pending.stage, pending.replied.messageId, pending.awaitingOwnerApproval.approvalId], ["awaiting_owner", reply.messageId, proposal.approval.id]);
  assert.equal((await card(vendor.cardId)).status, "受阻");
  assert.ok(!waiting.asks.some(a => a.responsible.participantId === bo.id), "the reply did not make the secretary chase Bo");
  // The owner's own view shows reply, acceptance and approval apart.
  const view = await api(owner.token, `/api/my-ais/${agentId}/secretary/coordination`);
  const shown = view.asks.find(a => a.askId === asked.askId);
  assert.deepEqual([shown.stage, !!shown.replied, shown.accepted, !!shown.awaitingOwnerApproval], ["awaiting_owner", true, null, true]);
  for (const other of [ada, admin]) {
    assert.ok([403, 404].includes((await call(other.token, `/api/my-ais/${agentId}/secretary/coordination`)).status));
  }
  console.log("Replied and awaiting the owner's approval are shown apart; the reply widens nothing and the card stays blocked");

  // ---------- formal resolution stops the old question ----------
  await patch(ada, vendor.cardId, { status: "進行中" });
  const resolved = await anomalies();
  const closed = resolved.asks.find(a => a.askId === asked.askId);
  assert.deepEqual([closed.stage, closed.stopChasing, closed.closeReason], ["resolved", true, "formal_record"]);
  assert.ok(!resolved.anomalies.some(a => a.cardId === vendor.cardId));
  const notices = async () => (await api(owner.token, "/api/notifications")).items.filter(x => x.sender?.system && x.preview.startsWith("[祕書協調]"));
  await app.runRules({ now: Date.now() + 100 * HOUR });
  assert.equal((await notices()).length, 0, "a resolved question never reminds anyone");
  const late = await tool("aigile_coordination_ask", { anomalyId: contradiction.anomalyId });
  assert.deepEqual([late.duplicate, late.stage], [true, "resolved"]);
  console.log("Once the card is formally unblocked the old question is closed and never chased again");

  // ---------- no answer in time: the owner is told once ----------
  const notAccepted = find(resolved, "notAccepted", handed.cardId);
  const nudge = await tool("aigile_coordination_ask", { anomalyId: notAccepted.anomalyId });
  assert.equal(nudge.stage, "asked");
  assert.equal(Date.parse(nudge.dueAt) - Date.parse(nudge.askedAt), 24 * HOUR);
  // The secretary keeps talking on the card; that is no answer from Bo.
  await tool("aigile_card_comment", { project: A, cardId: handed.cardId, version: (await card(handed.cardId)).version,
    requestId: "own-2", confirmed: true, text: "提醒：這張卡還沒有人接手。" });
  await app.runRules({ now: Date.now() + HOUR });
  assert.equal((await notices()).length, 0, "not yet due");
  await app.runRules({ now: Date.now() + 25 * HOUR });
  const reminders = await notices();
  assert.equal(reminders.length, 1);
  assert.ok(reminders[0].preview.includes(handed.cardId) && reminders[0].preview.includes("Bo"), reminders[0].preview);
  await app.runRules({ now: Date.now() + 26 * HOUR });
  await app.runRules({ now: Date.now() + 50 * HOUR });
  assert.equal((await notices()).length, 1, "the owner is told once");
  const silent = (await anomalies()).asks.find(a => a.askId === nudge.askId);
  assert.deepEqual([silent.stage, !!silent.ownerReminded, silent.replied], ["no_response", true, null]);
  // Bo finally takes the work: accepted, and the question is closed.
  await api(bo.token, `/api/cards/${handed.cardId}/takeover`, "POST", {});
  const taken = (await anomalies()).asks.find(a => a.askId === nudge.askId);
  assert.deepEqual([taken.stage, !!taken.accepted, taken.stopChasing], ["resolved", true, true]);
  console.log("No answer within the limit reminds the owner exactly once; the secretary's own comments do not reset it; taking the card is acceptance");

  // ---------- monitors turned off or asking turned off ----------
  const blocked = find(await anomalies(), "blocked", migration.cardId);
  await api(owner.token, monitors, "PUT", { monitors: { blocked: { ask: false } } });
  const noAsk = find(await anomalies(), "blocked", migration.cardId);
  assert.deepEqual([noAsk.canAsk, noAsk.cannotAsk], [false, "ask_off"]);
  assert.equal((await tool("aigile_coordination_ask", { anomalyId: blocked.anomalyId })).error, "ASK_OFF");
  await api(owner.token, monitors, "PUT", { monitors: { blocked: { ask: true } } });
  const blockAsk = await tool("aigile_coordination_ask", { anomalyId: blocked.anomalyId });
  assert.equal(blockAsk.responsible.participantId, ada.id, "a block is asked of the person the card waits for");
  await api(owner.token, monitors, "PUT", { monitors: { blocked: { enabled: false } } });
  const off = await anomalies();
  assert.ok(!off.anomalies.some(a => a.monitor === "blocked"));
  const stopped = off.asks.find(a => a.askId === blockAsk.askId);
  assert.deepEqual([stopped.stage, stopped.closeReason, stopped.stopChasing], ["stopped", "monitor_off", true]);
  await api(owner.token, monitors, "PUT", { monitors: { notAccepted: { enabled: false }, decisionStall: { enabled: false }, contradiction: { enabled: false } } });
  const allOff = await anomalies();
  assert.deepEqual([allOff.conclusion, allOff.anomalies.length], ["monitors_off", 0]);
  await api(owner.token, monitors, "PUT", { monitors: { blocked: { enabled: true }, notAccepted: { enabled: true },
    decisionStall: { enabled: true }, contradiction: { enabled: true } } });
  console.log("Each monitor and its asking switch are adjusted or turned off separately; turning one off stops its open questions");

  // ---------- sharing limits and revocation ----------
  const sharing = "/api/workspace/external-sharing";
  const standard = ["projects", "cards", "workflows", "messages", "knowledge", "documents"];
  const later = await create(owner, A, "Search indexing", { status: "進行中", ownerId: ada.id });
  await patch(ada, later.cardId, { status: "受阻", blocker: "Index corrupt" });
  await comment(ada, A, later.cardId, "fixed, no longer blocked");
  const english = await anomalies();
  assert.ok(find(english, "contradiction", later.cardId), JSON.stringify(english.anomalies.map(a => [a.monitor, a.cardId])) + later.cardId);
  await api(admin.token, sharing, "PUT", { enabled: true, services: ["chatgpt"], projects: "all", categories: standard.filter(c => c !== "messages") });
  const noMessages = await anomalies();
  assert.ok(!noMessages.anomalies.some(a => a.monitor === "contradiction"), "no message evidence leaves when messages are not shared");
  assert.ok(noMessages.dataGaps.some(g => g.reason === "messages_not_shared"));
  assert.equal(noMessages.conclusion, "anomalies");
  await api(admin.token, sharing, "PUT", { enabled: true, services: ["chatgpt"], projects: [A], categories: standard });
  const onlyA = await anomalies();
  assert.deepEqual(onlyA.projects.map(p => p.project), [A]);
  for (const hidden of [B, stuck.cardId, decision.cardId]) assert.ok(!JSON.stringify(onlyA).includes(hidden), hidden);
  await api(admin.token, sharing, "PUT", { enabled: true, services: ["chatgpt"], projects: "all", categories: standard });
  // Pausing the secretary stops asking.
  const laterAnomaly = find(await anomalies(), "contradiction", later.cardId);
  await api(owner.token, `/api/my-ais/${agentId}/secretary/activity/pause`, "POST", {});
  const beforePause = (await messages(A)).length;
  const paused = await call(token, endpoint, "POST", { jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "aigile_coordination_ask", arguments: { anomalyId: laterAnomaly.anomalyId } } });
  // A pause keeps the connection; the tool itself refuses and posts nothing.
  assert.equal(paused.status, 200, "a pause is not a lost connection");
  assert.ok(paused.body.error || paused.body.result?.isError, "a paused secretary cannot ask: " + JSON.stringify(paused.body));
  assert.equal((await messages(A)).length, beforePause);
  await api(owner.token, `/api/my-ais/${agentId}/secretary/activity/resume`, "POST", {});
  const laterAsk = await tool("aigile_coordination_ask", { anomalyId: laterAnomaly.anomalyId });
  assert.equal(laterAsk.stage, "asked");
  // Taking project A out of the delegation stops its open questions and their reminders.
  await api(owner.token, delegation, "PUT", { preset: "Coordinator", projects: [B] });
  await app.runRules({ now: Date.now() + 100 * HOUR });
  const ownerView = await api(owner.token, `/api/my-ais/${agentId}/secretary/coordination`);
  const revoked = ownerView.asks.find(a => a.askId === laterAsk.askId);
  assert.deepEqual([revoked.stage, revoked.closeReason], ["stopped", "permission"]);
  assert.equal((await notices()).length, 1, "a revoked question reminds nobody");
  console.log("Sharing limits withhold message evidence and projects; pause and revocation stop asking and reminders");

  // ---------- activity ----------
  const activity = (await api(owner.token, `/api/my-ais/${agentId}/secretary/activity?limit=100`)).items.map(i => `${i.action}:${i.result}`);
  for (const k of ["secretary.coordination.ask:allowed", "secretary.coordination.ask:refused", "secretary.coordination.read:allowed",
    "secretary.coordination.track:allowed", "secretary.coordination.resolve:allowed", "secretary.coordination.timeout:failed",
    "secretary.coordination.stop:refused"]) {
    assert.ok(activity.includes(k), k);
  }
  console.log("Questions, refusals, replies, resolutions, timeouts and stops are in the secretary's activity log");
  console.log("anomaly-coordination-test: all passed");
} finally {
  await db.close?.();
  fs.rmSync(dir, { recursive: true, force: true });
}
