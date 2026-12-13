// Cross-project improvement suggestions for the ChatGPT secretary, through the
// MCP endpoint and the owner's Aigile routes: evidence-backed findings (duplicate
// work, role gaps, bottlenecks, load imbalance) with sources, observation window,
// affected work and data gaps; monitors the owner adjusts or turns off; private
// results that are forwarded only after every recipient can see every source;
// and no change to any project unless a specific management authorization and
// the owner's approval in Aigile allow the follow-up.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/core.js";
import { dbStorage } from "../src/storage-db.js";
import { appCaller } from "./test-call.js";
import { openTestDb } from "./test-db.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aigile-improvements-"));
const db = await openTestDb(path.join(dir, "switch.db"));
const issuer = "https://aigile.example", endpoint = "/api/chatgpt/mcp";
const A = "預設專案", B = "第二專案";
// One page per stream and call, so a project with more than 100 cards is never read in full.
const call = appCaller(createApp({ db, storage: dbStorage(db), docText: "",
  config: { openJoin: "1", rateLimitPerMin: "100000", appUrl: issuer, summaryMaxPages: "1" } }));
const api = async (...args) => {
  const res = await call(...args);
  assert.ok(res.status < 300, `${args[2] ?? "GET"} ${args[1]}: ${res.status} ${res.text}`);
  return res.body;
};
try {
  const admin = await api(null, "/api/join", "POST", { name: "Admin", role: "PG" });
  const join = async name => {
    const person = await api(null, "/api/join", "POST", { name, role: "PG" });
    return { ...person, id: person.participant.participantId };
  };
  const owner = await join("Owner"), ada = await join("Ada"), bo = await join("Bo"), quiet = await join("Quiet"), rita = await join("Rita");
  const C = (await api(admin.token, "/api/projects", "POST", { name: "Hidden Lab", visibility: "private" })).id;
  const membership = (person, projects) => api(admin.token, `/api/participants/${person.id}/projects`, "PUT", { projects });
  await membership(owner, [A, B]);
  await membership(ada, [A, B]);
  await membership(bo, [A, B]);
  await membership(quiet, [A]);
  await membership(rita, [A, B]);
  let n = 0;
  const create = (project, title, fields = {}) => api(owner.token, "/api/cards", "POST", { project, title, requestId: "r" + ++n, ...fields });
  const anchor = await create(A, "Release checklist", { status: "進行中", ownerId: ada.id });
  // The same work is planned in both projects.
  const loginA = await create(A, "Build login page", { status: "進行中", ownerId: ada.id });
  const loginB = await create(B, "Build login page", { status: "待處理", ownerId: bo.id });
  // Ada carries most of the observed work; Bo some; Quiet has no card and no message.
  const adaCards = [anchor, loginA];
  for (const [project, title] of [[A, "Payment retries"], [B, "Search index"], [B, "Audit export"], [A, "Error pages"]]) {
    adaCards.push(await create(project, title, { status: "進行中", ownerId: ada.id }));
  }
  const boCard = await create(B, "Mobile layout", { status: "進行中", ownerId: bo.id });
  // Three unowned cards in both projects wait for Rita's review.
  const waiting = [];
  for (const [project, title] of [[A, "Review pricing copy"], [B, "Review data model"], [B, "Review rollout plan"]]) {
    waiting.push(await create(project, title, { status: "待確認", waitForId: rita.id }));
  }
  // Unassigned work nobody picked up in Beta.
  const unowned = [];
  for (const title of ["Translate onboarding", "Write API examples", "Update changelog"]) unowned.push(await create(B, title, { status: "待處理" }));
  // A project the owner cannot see repeats the same title.
  const insider = await join("Insider");
  await membership(insider, [C]);
  await api(insider.token, "/api/cards", "POST", { project: C, title: "Build login page", requestId: "secret", status: "進行中", ownerId: insider.id });
  // Quiet only talks in the group.
  await api(quiet.token, "/api/messages", "POST", { project: A, text: "Status update from Quiet", requestId: "quiet-1" });
  const agent = await api(owner.token, "/api/my-ais", "POST", { runtime: "external", name: "Planner", projects: [A, B] });
  const agentId = agent.participantId;

  const params = { client_id: "https://chatgpt.com/oauth/client.json", resource: issuer + endpoint,
    redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect" };
  const authorize = async scope => {
    const consent = await api(owner.token, "/api/chatgpt/consent", "POST", { decision: "allow", aiId: agentId, project: A, cardId: anchor.cardId,
      query: new URLSearchParams({ ...params, scope, response_type: "code", state: "random",
        code_challenge_method: "S256", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM" }).toString() });
    const code = new URL(consent.redirect).searchParams.get("code");
    return (await api(null, "/api/chatgpt/token", "POST", new URLSearchParams({ ...params, code,
      grant_type: "authorization_code", code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk" }), true)).access_token;
  };
  let token = await authorize("cards.read");
  const rpc = (method, p) => api(token, endpoint, "POST", { jsonrpc: "2.0", id: 1, method, params: p });
  const names = async () => (await rpc("tools/list")).result.tools.map(t => t.name);
  const tool = async (name, args = {}) => {
    const out = await rpc("tools/call", { name, arguments: args });
    assert.ok(!out.error, JSON.stringify(out.error));
    return JSON.parse(out.result.content[0].text);
  };
  const suggest = args => tool("aigile_improvement_suggestions", args);
  const of = (result, monitor) => result.suggestions.filter(s => s.monitor === monitor);
  const ids = list => list.map(c => c.cardId).sort();
  // Everything the owner and members can observe on the board, to prove nothing changed.
  const board = async () => {
    const out = [];
    for (const project of [A, B]) {
      const cards = (await api(owner.token, `/api/cards?project=${encodeURIComponent(project)}&scope=project&limit=200`)).items;
      const messages = (await api(owner.token, `/api/messages?project=${encodeURIComponent(project)}&limit=100`)).items;
      out.push(cards.map(c => [c.cardId, c.version, c.status, c.owner?.participantId ?? null]).sort(), messages.length);
    }
    return JSON.stringify(out);
  };
  const before = await board();

  // ---------- evidence-backed findings, private to the owner ----------
  const list = (await rpc("tools/list")).result.tools;
  const suggestionsTool = list.find(t => t.name === "aigile_improvement_suggestions");
  assert.ok(suggestionsTool, "the suggestions tool is offered with cards.read");
  assert.deepEqual(suggestionsTool.securitySchemes, [{ type: "oauth2", scopes: ["cards.read"] }]);
  assert.equal(suggestionsTool.annotations.readOnlyHint, true);
  const result = await suggest();
  assert.equal(result.visibility, "owner_only");
  assert.deepEqual(result.projects.map(p => p.project), [A, B]);

  const [duplicate] = of(result, "duplicateWork");
  assert.ok(duplicate, JSON.stringify(result.suggestions.map(s => s.monitor)));
  assert.deepEqual(ids(duplicate.affectedWork), [loginA.cardId, loginB.cardId].sort());
  assert.deepEqual(duplicate.affectedWork.map(c => c.project).sort(), [A, B].sort());
  assert.deepEqual(duplicate.sources.map(s => s.project).sort(), [A, B].sort());
  assert.ok(duplicate.sources.every(s => s.cardsUpdatedAt), "each source says how current it is");
  assert.ok(Date.parse(duplicate.observationWindow.from) <= Date.parse(duplicate.observationWindow.to));
  assert.ok(Array.isArray(duplicate.dataGaps));
  assert.equal(duplicate.confidence, "supported");
  assert.match(duplicate.suggestionId, /^imp_[0-9a-f]{24}$/);
  assert.equal(of(result, "duplicateWork").length, 1, "the hidden project's copy is not a third duplicate");
  const text = JSON.stringify(result);
  for (const hidden of [C, "Hidden Lab", "Insider", insider.id]) assert.ok(!text.includes(hidden), hidden);
  assert.equal(await board(), before, "a suggestion changes no card and posts nothing");
  console.log("Duplicate work across two projects comes with sources, window, affected work and gaps; the hidden project is absent");

  // Ada owns six open cards; the only other member with observed work owns two.
  const [load] = of(result, "loadImbalance");
  assert.ok(load, "load imbalance is reported");
  assert.deepEqual([load.finding.participantId, load.finding.observedOpen, load.finding.typicalOpen], [ada.id, 6, 2]);
  assert.deepEqual(ids(load.affectedWork), ids(adaCards));
  assert.deepEqual(load.finding.candidates.map(c => c.participantId), [bo.id]);
  // Quiet has no card and no message: unknown load, never an idle candidate.
  assert.ok(!JSON.stringify(load.finding).includes(quiet.id));
  assert.ok(!/idle"|"idle/i.test(JSON.stringify(result)), "nobody is labelled idle");
  const noActivity = load.dataGaps.find(g => g.reason === "no_observed_work");
  assert.ok(noActivity && noActivity.members >= 1, JSON.stringify(load.dataGaps));
  assert.ok(load.dataGaps.some(g => g.reason === "outside_scope"), "loads outside the delegation are unknown");
  console.log("Load imbalance names the observed counts and candidates; a silent member is unknown load, not idle");

  // Three cards in both projects wait on Rita.
  const [bottleneck] = of(result, "bottleneck");
  assert.ok(bottleneck, "the bottleneck is reported");
  assert.deepEqual([bottleneck.finding.participantId, bottleneck.finding.name, bottleneck.finding.waitingCards], [rita.id, "Rita", 3]);
  assert.deepEqual(ids(bottleneck.affectedWork), ids(waiting));
  // Fresh unowned cards are not a role gap until they are older than the owner's threshold (72 hours by default).
  assert.equal(of(result, "roleGap").length, 0);
  assert.equal(result.conclusion, "suggestions");
  // Cross-check every cited card against the board itself, read as the owner.
  for (const s of result.suggestions) for (const c of s.affectedWork) {
    const card = await api(owner.token, `/api/cards/${c.cardId}`);
    assert.deepEqual([card.project, card.status, card.title, card.owner?.participantId ?? null], [c.project, c.status, c.title, c.ownerId], c.cardId);
    assert.ok(s.sources.some(x => x.project === card.project), `${c.cardId} is covered by a listed source`);
  }
  console.log("A person many cards wait on is a bottleneck; young unowned work is not yet a role gap");

  // ---------- monitors: adjusted or turned off separately, by the owner only ----------
  const monitors = `/api/my-ais/${agentId}/secretary/improvement-monitors`;
  const defaults = (await api(owner.token, monitors)).monitors;
  // One settings store also holds the anomaly monitors of the coordination tools.
  const improvement = ["bottleneck", "duplicateWork", "loadImbalance", "roleGap"];
  assert.ok(improvement.every(k => Object.hasOwn(defaults, k)), JSON.stringify(Object.keys(defaults)));
  assert.ok(Object.values(defaults).every(m => m.enabled === true));
  assert.deepEqual(result.monitors, defaults, "the result says which monitors were on");
  for (const person of [ada, admin]) {
    const res = await call(person.token, monitors, "PUT", { monitors: { duplicateWork: { enabled: false } } });
    assert.ok([403, 404].includes(res.status), `${person.participant.name}: ${res.status}`);
  }
  for (const bad of [{ duplicateWork: { enabled: "no" } }, { roleGap: { minAgeHours: -1 } }, { loadImbalance: { ratio: 99 } },
    { anomaly: { enabled: false } }, { bottleneck: { minWaiting: 3, owner: "me" } }]) {
    assert.equal((await call(owner.token, monitors, "PUT", { monitors: bad })).status, 400, JSON.stringify(bad));
  }
  // Turn one monitor off and loosen another: only that monitor's output changes.
  const adjusted = await api(owner.token, monitors, "PUT", { monitors: { duplicateWork: { enabled: false }, roleGap: { minAgeHours: 0 } } });
  assert.equal(adjusted.monitors.duplicateWork.enabled, false);
  assert.equal(adjusted.monitors.roleGap.minAgeHours, 0);
  assert.equal(adjusted.monitors.roleGap.minUnassigned, 3, "other fields keep their values");
  const second = await suggest();
  assert.equal(of(second, "duplicateWork").length, 0);
  const [gap] = of(second, "roleGap");
  assert.ok(gap, "unowned work older than the new threshold is a role gap");
  assert.deepEqual([gap.sources.map(s => s.project), gap.finding.unassigned], [[B], 3]);
  assert.deepEqual(ids(gap.affectedWork), ids(unowned));
  assert.equal(of(second, "loadImbalance").length, 1);
  assert.equal(of(second, "bottleneck").length, 1);
  // Raising the threshold above Ada's load ends that finding.
  await api(owner.token, monitors, "PUT", { monitors: { loadImbalance: { minOpen: 7 } } });
  assert.equal(of(await suggest(), "loadImbalance").length, 0);
  // Every monitor off: the secretary says so instead of reporting nothing to improve.
  await api(owner.token, monitors, "PUT", { monitors: { roleGap: { enabled: false }, bottleneck: { enabled: false }, loadImbalance: { enabled: false } } });
  const off = await suggest();
  assert.deepEqual([off.conclusion, off.suggestions.length], ["monitors_off", 0]);
  await api(owner.token, monitors, "PUT", { monitors: { duplicateWork: { enabled: true }, roleGap: { enabled: true },
    bottleneck: { enabled: true }, loadImbalance: { enabled: true, minOpen: 5 } } });
  // Talking is not capacity: Quiet's message does not make Quiet a candidate.
  const restored = await suggest();
  assert.deepEqual(of(restored, "loadImbalance")[0].finding.candidates.map(c => c.participantId), [bo.id]);
  assert.equal(of(restored, "duplicateWork")[0].suggestionId, duplicate.suggestionId, "the same evidence keeps the same id");
  assert.equal(await board(), before, "monitor changes touch no project");
  console.log("The owner adjusts or turns off each monitor separately; nobody else can, and invalid settings are refused");

  // ---------- data the secretary may not use or share ----------
  const betaOnly = ["Search index", "Audit export", "Mobile layout", "Review data model", "Review rollout plan", "Translate onboarding", loginB.cardId, boCard.cardId];
  const sharing = "/api/workspace/external-sharing";
  const standard = ["projects", "cards", "workflows", "messages", "knowledge", "documents"];
  await api(admin.token, sharing, "PUT", { enabled: true, services: ["chatgpt"], projects: [A], categories: standard });
  const limited = await suggest();
  assert.deepEqual(limited.projects.map(p => p.project), [A]);
  for (const hidden of betaOnly) assert.ok(!JSON.stringify(limited).includes(hidden), hidden);
  assert.equal(of(limited, "duplicateWork").length, 0, "one side of a duplicate the policy withholds is no evidence");
  assert.ok(limited.suggestions.every(s => s.sources.every(x => x.project === A)));
  await api(admin.token, sharing, "PUT", { enabled: true, services: ["chatgpt"], projects: "all", categories: standard });
  // Out of the delegation: Beta disappears entirely.
  const delegation = `/api/my-ais/${agentId}/secretary`;
  await api(owner.token, delegation, "PUT", { preset: "Assistant", projects: [A] });
  const narrowed = await suggest();
  assert.deepEqual(narrowed.projects.map(p => p.project), [A]);
  for (const hidden of betaOnly) assert.ok(!JSON.stringify(narrowed).includes(hidden), hidden);
  await api(owner.token, delegation, "PUT", { preset: "Assistant", projects: [A, B] });
  // Delegated again, Beta stays out of this connection; a new consent brings it back.
  assert.deepEqual((await suggest()).projects.map(p => p.project), [A]);
  token = await authorize("cards.read");
  assert.deepEqual((await suggest()).projects.map(p => p.project), [A, B]);
  console.log("Projects the sharing policy withholds or the delegation leaves out give no evidence, not even a name");

  // ---------- forwarding: private by default, judged per recipient ----------
  assert.ok(!(await names()).some(n => n.startsWith("aigile_improvement_share") || n === "aigile_improvement_followup"),
    "a read-only connection cannot forward or follow up");
  const readOnlyPublish = await rpc("tools/call", { name: "aigile_improvement_share_publish",
    arguments: { suggestionId: duplicate.suggestionId, targetProject: B, previewId: "x", confirmed: true } });
  assert.equal(readOnlyPublish.result.structuredContent.error, "ACCESS_DENIED");
  token = await authorize("cards.read cards.write");
  const sharePreview = args => tool("aigile_improvement_share_preview", args);
  const sharePublish = args => tool("aigile_improvement_share_publish", args);
  const messagesIn = async (person, project) => (await api(person.token, `/api/messages?project=${encodeURIComponent(project)}&limit=100`)).items;
  const groups = async () => [(await messagesIn(owner, A)).length, (await messagesIn(owner, B)).length];
  const groupBefore = await groups();
  // Quiet reads Alpha's group but cannot see Beta, a source of the duplicate.
  const intoAlpha = await sharePreview({ suggestionId: duplicate.suggestionId, targetProject: A });
  assert.deepEqual([intoAlpha.publishable, intoAlpha.previewId, intoAlpha.text], [false, null, null]);
  assert.deepEqual(intoAlpha.sections.find(s => s.project === B), { project: B, status: "blocked", reason: "recipients_cannot_see_source", recipientsWithoutAccess: 1 });
  assert.equal((await sharePublish({ suggestionId: duplicate.suggestionId, targetProject: A, previewId: "0".repeat(40), confirmed: true })).error, "PREVIEW_STALE");
  // A target the connection may not name is refused before the tool runs, like any unknown one.
  const refused = async targetProject => JSON.stringify(await rpc("tools/call", { name: "aigile_improvement_share_preview",
    arguments: { suggestionId: duplicate.suggestionId, targetProject } }));
  assert.equal(await refused(C), JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "Access denied" } }));
  assert.equal(await refused(C), await refused("Nowhere"));
  assert.equal((await sharePreview({ suggestionId: "imp_" + "0".repeat(24), targetProject: B })).error, "SUGGESTION_STALE");
  assert.equal((await sharePreview({ suggestionId: duplicate.suggestionId, targetProject: B, note: "from my chat" })).error, "INVALID_ARGUMENTS");
  assert.deepEqual(await groups(), groupBefore, "nothing was sent");
  // Everyone in Beta's group can see both sources.
  const intoBeta = await sharePreview({ suggestionId: duplicate.suggestionId, targetProject: B });
  assert.equal(intoBeta.publishable, true, JSON.stringify(intoBeta.sections));
  for (const part of [loginA.cardId, loginB.cardId, "沒有變更任何專案"]) assert.ok(intoBeta.text.includes(part), part);
  for (const other of ["Payment retries", "Rita", C, "Hidden Lab"]) assert.ok(!intoBeta.text.includes(other), other);
  const sent = await sharePublish({ suggestionId: duplicate.suggestionId, targetProject: B, previewId: intoBeta.previewId, confirmed: true });
  assert.equal(sent.published, true);
  const resent = await sharePublish({ suggestionId: duplicate.suggestionId, targetProject: B, previewId: intoBeta.previewId, confirmed: true });
  assert.deepEqual([resent.messageId, resent.duplicate], [sent.messageId, true]);
  const posted = (await messagesIn(owner, B)).filter(m => m.messageId === sent.messageId);
  assert.deepEqual([posted.length, posted[0].author.participantId, posted[0].text], [1, agentId, intoBeta.text]);
  assert.deepEqual(await groups(), [groupBefore[0], groupBefore[1] + 1], "sent once, only to Beta");
  assert.ok(!(await call(quiet.token, `/api/messages?project=${encodeURIComponent(B)}&limit=100`)).text.includes(sent.messageId));
  // A member who cannot see Alpha joins Beta after the preview: the same preview is refused.
  const late = await join("Late");
  await membership(late, [B]);
  const again = await sharePreview({ suggestionId: duplicate.suggestionId, targetProject: B });
  assert.equal(again.publishable, false);
  assert.equal((await sharePublish({ suggestionId: duplicate.suggestionId, targetProject: B, previewId: intoBeta.previewId, confirmed: true })).error, "PREVIEW_STALE");
  await membership(late, [A, B]);
  console.log("A suggestion is forwarded only where every recipient sees every source, once, as the secretary");

  // ---------- a follow-up needs a management delegation and the owner's approval ----------
  const followup = args => tool("aigile_improvement_followup", args);
  const resume = plan => tool("aigile_resume_approval", { id: plan.id, version: plan.version });
  const decide = (plan, decision) => api(owner.token, `/api/secretary/approvals/${plan.id}`, "POST", { version: plan.version, decision });
  const cardOwner = async card => (await api(owner.token, `/api/cards/${card.cardId}`)).owner?.participantId ?? null;
  const [heavy] = of(await suggest(), "loadImbalance");
  const [payments, search, errors] = [adaCards[2], adaCards[3], adaCards[5]];
  const move = (card, requestId) => ({ suggestionId: heavy.suggestionId, cardId: card.cardId, toId: bo.id, requestId });
  const beforeFollowup = await board();
  // Assistant: proposing is all it may do.
  assert.equal((await followup(move(payments, "move-1"))).error, "MANAGEMENT_AUTHORIZATION_REQUIRED");
  // Manager, but the owner leads neither project: the owner's own rights cap the delegation.
  await api(owner.token, delegation, "PUT", { preset: "Manager", projects: [A, B] });
  assert.equal((await followup(move(payments, "move-1"))).error, "MANAGEMENT_AUTHORIZATION_REQUIRED");
  assert.equal(await board(), beforeFollowup, "refused follow-ups change nothing");
  await api(admin.token, "/api/members/matrix", "PUT", { changes: [{ id: owner.id, leaderOf: [A, B] }] });
  // Only cards the suggestion names, and only to another member of the card's project.
  assert.equal((await followup({ ...move(payments, "move-x"), cardId: boCard.cardId })).error, "NOT_AFFECTED_WORK");
  assert.equal((await followup({ ...move(payments, "move-y"), toId: insider.id })).error, "INVALID_TARGET");
  assert.equal((await followup({ ...move(payments, "move-z"), suggestionId: duplicate.suggestionId })).error, "NOT_AFFECTED_WORK");
  const plan1 = await followup(move(payments, "move-1"));
  assert.equal(plan1.state, "pending", JSON.stringify(plan1));
  assert.deepEqual([plan1.change.cardId, plan1.change.toId, plan1.change.fromId], [payments.cardId, bo.id, ada.id]);
  assert.match(plan1.reviewUrl, /\/secretary\/approval\?/);
  const plan2 = await followup(move(search, "move-2"));
  const plan3 = await followup(move(errors, "move-3"));
  assert.equal(await board(), beforeFollowup, "a plan is not a change");
  // A chat confirmation is not approval: resuming a pending plan changes nothing.
  assert.equal((await resume(plan1)).state, "pending");
  assert.equal(await cardOwner(payments), ada.id);
  // Other members cannot decide the owner's plan.
  assert.equal((await call(ada.token, `/api/secretary/approvals/${plan1.id}`, "POST", { version: plan1.version, decision: "approve" })).status, 404);
  await decide(plan1, "approve");
  const done = await resume(plan1);
  assert.deepEqual([done.state, done.result], ["completed", { cardId: payments.cardId, ownerId: bo.id }]);
  assert.equal(await cardOwner(payments), bo.id);
  assert.equal((await resume(plan1)).state, "completed", "a completed plan does not run again");
  // Approved, then the management delegation is withdrawn in Beta: the old approval cannot be used.
  await decide(plan2, "approve");
  await api(owner.token, delegation, "PUT", { preset: "Manager", projects: [A, B], overrides: { [B]: { preset: "Coordinator" } } });
  assert.equal((await resume(plan2)).state, "invalidated");
  assert.equal(await cardOwner(search), ada.id);
  // The owner rejects: nothing moves.
  await decide(plan3, "reject");
  assert.equal((await resume(plan3)).state, "rejected");
  assert.equal(await cardOwner(errors), ada.id);
  const changed = JSON.parse(await board()), was = JSON.parse(beforeFollowup);
  const diff = changed.flatMap((v, i) => Array.isArray(v) ? v.filter(c => !was[i].some(w => JSON.stringify(w) === JSON.stringify(c))) : []);
  assert.deepEqual(diff.map(c => [c[0], c[3]]), [[payments.cardId, bo.id]], "the approved reassignment is the only change");
  console.log("A follow-up needs management rights and the owner's approval in Aigile; refusal, rejection and withdrawal change nothing");

  // ---------- not enough evidence ----------
  // Beta grows past one page, so it is never read in full in one call.
  for (let i = 1; i <= 100; ++i) await create(B, `Filler task ${i}`, { status: "進行中", ownerId: bo.id });
  const partial = await suggest();
  const beta = partial.projects.find(p => p.project === B);
  assert.equal(beta.complete, false);
  assert.ok(beta.gaps.some(g => g.stream === "cards" && g.reason === "not_fully_read"), JSON.stringify(beta.gaps));
  assert.equal(partial.complete, false);
  const touchingBeta = partial.suggestions.filter(s => s.sources.some(x => x.project === B));
  assert.ok(touchingBeta.some(s => s.monitor === "loadImbalance" && s.finding.participantId === bo.id), JSON.stringify(partial.suggestions.map(s => s.monitor)));
  for (const s of touchingBeta) {
    assert.equal(s.confidence, "uncertain", s.monitor);
    assert.ok(s.dataGaps.some(g => g.project === B && g.reason === "not_fully_read"), s.monitor);
  }
  // Nothing found while a project is unread is not "nothing to improve".
  await api(owner.token, monitors, "PUT", { monitors: { duplicateWork: { enabled: false }, bottleneck: { enabled: false },
    loadImbalance: { enabled: false }, roleGap: { minUnassigned: 50 } } });
  const unsure = await suggest();
  assert.deepEqual([unsure.conclusion, unsure.suggestions.length], ["insufficient_evidence", 0]);
  assert.match(unsure.next, /incomplete/);
  await api(owner.token, delegation, "PUT", { preset: "Manager", projects: [A] });
  const clear = await suggest();
  assert.deepEqual([clear.conclusion, clear.complete], ["no_findings", true], "only a full read may report no findings");
  console.log("An unread remainder makes findings uncertain, and an empty result over it is insufficient evidence");

  // ---------- traceability ----------
  const activity = (await api(owner.token, `/api/my-ais/${agentId}/secretary/activity?limit=100`)).items;
  const kinds = new Set(activity.map(e => `${e.action}:${e.result}`));
  for (const k of ["secretary.improvement.suggest:allowed", "secretary.improvement.monitors:allowed", "secretary.improvement.preview:refused",
    "secretary.improvement.publish:allowed", "secretary.improvement.publish:duplicate", "secretary.improvement.followup:refused",
    "secretary.improvement.followup:allowed", "secretary.improvement.reassign:allowed"]) assert.ok(kinds.has(k), k);
  const executed = activity.find(e => e.action === "secretary.improvement.reassign" && e.result === "allowed");
  assert.deepEqual([executed.approvalId, executed.approval, executed.executorId], [plan1.id, "approved", agentId]);
  for (const content of ["Payment retries", "Build login page", "Rita"]) assert.ok(!JSON.stringify(activity).includes(content), content);
  console.log("Suggestions, monitor changes, shares and follow-ups are in the secretary activity, including refusals");
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
