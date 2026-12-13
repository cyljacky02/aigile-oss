// Standing rules: preview and clarification, owner-only management in Aigile,
// Aigile-owned schedule and event checks across restarts, no duplicate reports,
// runs that are not "done" without a result, and revocation that stops rules.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/core.js";
import { dbStorage } from "../src/storage-db.js";
import { appCaller } from "./test-call.js";
import { openTestDb } from "./test-db.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aigile-rules-"));
const file = path.join(dir, "switch.db");
let db = await openTestDb(file);
const issuer = "https://aigile.example", endpoint = "/api/chatgpt/mcp";
const a = "預設專案", b = "第二專案";
let app, call;
const start = () => {
  app = createApp({ db, storage: dbStorage(db), docText: "", config: { openJoin: "1", rateLimitPerMin: "100000", appUrl: issuer } });
  call = appCaller(app);
};
start();
const api = async (...args) => {
  const res = await call(...args);
  assert.ok(res.status < 300, `${args[2] ?? "GET"} ${args[1]}: ${res.status} ${res.text}`);
  return res.body;
};
const minutes = n => n * 60_000;
try {
  const owner = await api(null, "/api/join", "POST", { name: "Owner", role: "PO" });
  const ownerId = owner.participant.participantId;
  const dev = await api(null, "/api/join", "POST", { name: "Dev", role: "PG" });
  const devId = dev.participant.participantId;
  await api(owner.token, `/api/participants/${devId}/projects`, "PUT", { projects: [a] });
  const agent = await api(owner.token, "/api/my-ais", "POST", { runtime: "external", name: "Planner", projects: [a, b] });
  const agentId = agent.participantId;
  const secretary = `/api/my-ais/${agentId}/secretary`, rules = secretary + "/rules";
  const blockedCard = await api(owner.token, "/api/cards", "POST", { project: a, title: "Waiting on vendor", requestId: "c1", status: "受阻" });
  await api(owner.token, "/api/cards", "POST", { project: a, title: "Open work", requestId: "c2", status: "進行中" });
  await api(owner.token, "/api/cards", "POST", { project: b, title: "Other project", requestId: "c3", status: "受阻" });

  // "每個工作日上午九點整理進度" without a time zone is ambiguous: ask, never guess.
  const vague = await api(owner.token, rules + "/preview", "POST", { project: a, trigger: { type: "schedule", days: "weekdays" }, action: "summary" });
  assert.equal(vague.needsClarification, true);
  assert.deepEqual(vague.questions.map(q => q.field).sort(), ["timezone", "trigger.time"]);
  assert.equal(vague.previewId, undefined);
  const badZone = await api(owner.token, rules + "/preview", "POST", { project: a, trigger: { type: "schedule", days: "weekdays", time: "09:00" }, timezone: "Taipei", action: "summary" });
  assert.deepEqual(badZone.questions.map(q => [q.field, q.reason]), [["timezone", "invalid"]]);
  assert.equal((await call(owner.token, rules + "/preview", "POST", { project: a, cron: "* * * * *" })).status, 400);

  const weekday = { project: a, trigger: { type: "schedule", days: "weekdays", time: "09:00" }, timezone: "Asia/Taipei", action: "summary" };
  const preview = await api(owner.token, rules + "/preview", "POST", weekday);
  assert.equal(preview.needsClarification, false);
  assert.equal(preview.allowed, true);
  assert.deepEqual(preview.rule.trigger, { type: "schedule", days: [1, 2, 3, 4, 5], time: "09:00" });
  assert.deepEqual([preview.rule.notify, preview.rule.timeoutMinutes, preview.rule.onTimeout, preview.rule.project, preview.rule.timezone],
    [["owner"], 60, "notify_owner", a, "Asia/Taipei"]);
  assert.equal(preview.nextRuns.length, 3);
  for (const run of preview.nextRuns) {
    // Taipei has no daylight saving: 09:00 local is always 01:00 UTC, Monday to Friday.
    assert.match(run.at, /T01:00:00\.000Z$/);
    assert.match(run.local, / 09:00$/);
    const [y, m, d] = run.local.slice(0, 10).split("-").map(Number);
    assert.ok(![0, 6].includes(new Date(Date.UTC(y, m - 1, d)).getUTCDay()), run.local);
  }
  // New York shifts with daylight saving, so 09:00 local is 13:00 or 14:00 UTC.
  const ny = await api(owner.token, rules + "/preview", "POST", { ...weekday, timezone: "America/New_York" });
  assert.ok(ny.nextRuns.every(r => /T1[34]:00:00\.000Z$/.test(r.at)), JSON.stringify(ny.nextRuns));
  console.log("Preview shows trigger, project, time zone, next runs, notify target and timeout; vague input asks first");

  // Saving needs the exact previewed rule; a changed field needs a new preview.
  assert.equal((await call(owner.token, rules, "POST", weekday)).status, 409);
  assert.equal((await call(owner.token, rules, "POST", { ...weekday, timezone: "UTC", previewId: preview.previewId })).status, 409);
  const daily = { project: a, name: "Morning digest", trigger: { type: "schedule", days: "daily", time: "09:00" }, timezone: "Asia/Taipei", action: "summary" };
  const dailyPreview = await api(owner.token, rules + "/preview", "POST", daily);
  const created = await call(owner.token, rules, "POST", { ...daily, previewId: dailyPreview.previewId });
  assert.equal(created.status, 201, created.text);
  const rule = created.body;
  assert.deepEqual([rule.status, rule.effective, rule.source, rule.name], ["active", true, "aigile", "Morning digest"]);
  const again = await call(owner.token, rules, "POST", { ...daily, previewId: dailyPreview.previewId });
  assert.deepEqual([again.status, again.body.id, again.body.duplicate], [200, rule.id, true]);
  assert.equal((await api(owner.token, rules)).items.length, 1);

  // Other members, including a workspace admin, cannot read or rewrite the owner's rules.
  for (const [method, suffix, body] of [["GET", "", undefined], ["POST", "/preview", daily], ["PATCH", "/" + rule.id, { version: rule.version, timezone: "UTC" }],
    ["POST", `/${rule.id}/pause`, {}], ["DELETE", "/" + rule.id, undefined]]) {
    const res = await call(dev.token, rules + suffix, method, body);
    assert.ok([403, 404].includes(res.status), `${method} ${suffix}: ${res.status}`);
  }
  assert.equal((await api(owner.token, rules)).items[0].status, "active");
  console.log("Owner creates a rule after preview; retries do not duplicate; other members cannot see or change it");

  // Aigile is the clock: a run inside the time limit is generated and delivered to the owner once.
  const slot = Date.parse(rule.nextRuns[0].at);
  await app.runRules({ now: slot + minutes(3) });
  await app.runRules({ now: slot + minutes(4) });
  const inbox = async () => (await api(owner.token, "/api/notifications")).items.filter(n => n.sender?.system && n.preview.startsWith("[規則] 「Morning digest」 "));
  let notes = await inbox();
  assert.equal(notes.length, 1);
  assert.match(notes[0].preview, /未完成 2 張，受阻 1 張/);
  assert.ok(notes[0].preview.includes(blockedCard.cardId));
  assert.doesNotMatch(notes[0].preview, /Other project|Waiting on vendor/);
  let runs = (await api(owner.token, `${rules}/${rule.id}/runs`)).items;
  assert.deepEqual(runs.map(r => [r.state, r.slot]), [["delivered", new Date(slot).toISOString()]]);
  assert.deepEqual([runs[0].digest.complete, runs[0].digest.blockedCount, runs[0].digest.blocked], [true, 1, [blockedCard.cardId]]);

  // A restart and a second process see the same stored rule and do not report the slot again.
  await db.close();
  db = await openTestDb(file);
  start();
  const second = createApp({ db, storage: dbStorage(db), docText: "", config: { openJoin: "1", appUrl: issuer } });
  await Promise.all([app.runRules({ now: slot + minutes(5) }), second.runRules({ now: slot + minutes(5) })]);
  assert.equal((await inbox()).length, 1);
  // The next day's slot fires once after the restart.
  const next = Date.parse(rule.nextRuns[1].at);
  await Promise.all([app.runRules({ now: next + minutes(1) }), second.runRules({ now: next + minutes(1) })]);
  assert.equal((await inbox()).length, 2);
  console.log("Rules survive a restart; concurrent and repeated checks report each slot once");

  // Down past the time limit: the slot is recorded as missed, not sent late.
  const third = Date.parse(rule.nextRuns[2].at);
  await app.runRules({ now: third + minutes(90) });
  assert.equal((await inbox()).length, 2);
  runs = (await api(owner.token, `${rules}/${rule.id}/runs`)).items;
  assert.equal(runs[0].state, "missed");

  // Pause, edit with a version check, resume: no runs while paused, none for slots before the resume.
  let current = await api(owner.token, `${rules}/${rule.id}/pause`, "POST", {});
  assert.equal(current.status, "paused");
  const fourth = third + 86_400_000;
  await app.runRules({ now: fourth + minutes(1) });
  assert.equal((await api(owner.token, `${rules}/${rule.id}/runs`)).items.length, 3);
  // Move the rule about twelve hours ahead so no real-time check below reaches its slot.
  const soon = new Date(Date.now() + 12 * 3600_000), pad = n => String(n).padStart(2, "0");
  const moved = { type: "schedule", days: "daily", time: `${pad((soon.getUTCHours() + 8) % 24)}:${pad(soon.getUTCMinutes())}` };
  assert.equal((await call(owner.token, `${rules}/${rule.id}`, "PATCH", { version: rule.version, trigger: moved })).status, 409);
  current = await api(owner.token, `${rules}/${rule.id}`, "PATCH", { version: current.version, trigger: moved });
  assert.deepEqual([current.trigger.time, current.timezone, current.name], [moved.time, "Asia/Taipei", "Morning digest"]);
  assert.equal((await call(owner.token, `${rules}/${rule.id}`, "PATCH", { version: current.version, timezone: "Mars/Base" })).status, 400);
  current = await api(owner.token, `${rules}/${rule.id}/resume`, "POST", {});
  assert.equal(current.status, "active");
  assert.ok(current.nextRuns[0].at.endsWith(`T${pad(soon.getUTCHours())}:${pad(soon.getUTCMinutes())}:00.000Z`), current.nextRuns[0].at);
  console.log("Missed slots are recorded, not sent late; pause, versioned edit and resume work in Aigile");

  // ChatGPT: natural-language rules arrive as structured fields, are previewed, then confirmed.
  const params = { client_id: "https://chatgpt.com/oauth/client.json", resource: issuer + endpoint,
    redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect" };
  const authorize = async scope => {
    const consent = await api(owner.token, "/api/chatgpt/consent", "POST", { decision: "allow", aiId: agentId, project: a, cardId: blockedCard.cardId,
      query: new URLSearchParams({ ...params, scope, response_type: "code", state: "s", code_challenge_method: "S256",
        code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM" }).toString() });
    const code = new URL(consent.redirect).searchParams.get("code");
    return (await api(null, "/api/chatgpt/token", "POST", new URLSearchParams({ ...params, code,
      grant_type: "authorization_code", code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk" }), true)).access_token;
  };
  const readOnlyToken = await authorize("cards.read");
  const rpc = async (token, method, params) => (await call(token, endpoint, "POST", { jsonrpc: "2.0", id: 1, method, params })).body;
  const names = async token => (await rpc(token, "tools/list")).result.tools.map(t => t.name).filter(n => n.startsWith("aigile_rule"));
  assert.deepEqual(await names(readOnlyToken), ["aigile_rule_preview", "aigile_rules", "aigile_rule_runs"]);
  const watch = { name: "Blocked watch", trigger: { type: "event", event: "card.blocked" }, action: "blocked", notify: ["agent"], timeoutMinutes: 30 };
  const early = (await rpc(readOnlyToken, "tools/call", { name: "aigile_rule_preview", arguments: watch })).result.structuredContent;
  assert.equal((await rpc(readOnlyToken, "tools/call", { name: "aigile_rule_create", arguments: { ...watch, previewId: early.previewId } })).error.code, -32602);
  const token = await authorize("cards.read cards.write events.subscribe");
  const tools = (await rpc(token, "tools/list")).result.tools;
  assert.deepEqual(tools.filter(t => t.name.startsWith("aigile_rule")).map(t => [t.name, t.annotations.readOnlyHint]),
    [["aigile_rule_preview", true], ["aigile_rule_create", false], ["aigile_rules", true], ["aigile_rule_runs", true], ["aigile_rule_run_complete", false]]);
  const tool = async (name, args) => (await rpc(token, "tools/call", { name, arguments: args })).result.structuredContent;
  const asked = await tool("aigile_rule_preview", { trigger: { type: "event" }, action: "blocked" });
  assert.deepEqual(asked.questions.map(q => q.field), ["trigger.event"]);
  assert.ok(asked.questions[0].hint);
  // A project the connection may not name is refused before the tool runs, like any unknown one.
  assert.equal((await rpc(token, "tools/call", { name: "aigile_rule_preview", arguments: { project: "no-such-project", trigger: { type: "event", event: "card.blocked" }, action: "blocked" } })).error.code, -32001);
  const shown = await tool("aigile_rule_preview", watch);
  assert.deepEqual([shown.rule.project, shown.rule.notify, shown.rule.timeoutMinutes, shown.rule.onTimeout], [a, ["agent"], 30, "notify_owner"]);
  assert.equal((await tool("aigile_rule_create", { ...watch, previewId: "rp_wrong" })).error.code, "PREVIEW_REQUIRED");
  const saved = await tool("aigile_rule_create", { ...watch, previewId: shown.previewId });
  assert.equal(saved.status, "active");
  assert.equal((await tool("aigile_rule_create", { ...watch, previewId: shown.previewId })).duplicate, true);
  const listed = (await api(owner.token, rules)).items.find(r => r.id === saved.ruleId);
  assert.deepEqual([listed.source, listed.name, listed.trigger.event], ["chatgpt", "Blocked watch", "card.blocked"]);
  console.log("ChatGPT previews, asks about vague conditions and saves only the confirmed rule; Aigile lists it");

  // Another member blocks a card. The condition is checked by Aigile, once per blocked episode.
  const later = Date.now() + minutes(1);
  const newlyBlocked = await api(dev.token, "/api/cards", "POST", { project: a, title: "Blocked by dev", requestId: "c4", status: "受阻" });
  await app.runRules({ now: later });
  await app.runRules({ now: later + minutes(1) });
  let pending = await tool("aigile_rule_runs", {});
  assert.equal(pending.items.length, 1);
  assert.equal(pending.items[0].digest.cardId, newlyBlocked.cardId);
  assert.equal(pending.items[0].ruleName, "Blocked watch");
  assert.doesNotMatch(JSON.stringify(pending), /Blocked by dev|Waiting on vendor/);
  // Reading the run is not a result: it stays pending.
  assert.equal((await tool("aigile_rule_runs", {})).items.length, 1);
  const handled = await tool("aigile_rule_run_complete", { runId: pending.items[0].runId, outcome: "done" });
  assert.deepEqual(handled, { runId: pending.items[0].runId, state: "completed" });
  assert.equal((await tool("aigile_rule_run_complete", { runId: pending.items[0].runId, outcome: "done" })).duplicate, true);
  await app.runRules({ now: later + minutes(2) });
  assert.equal((await tool("aigile_rule_runs", {})).items.length, 0);

  const second2 = await api(owner.token, "/api/cards", "POST", { project: a, title: "Second block", requestId: "c5", status: "受阻" });
  await app.runRules({ now: later + minutes(3) });
  pending = await tool("aigile_rule_runs", {});
  assert.deepEqual(pending.items.map(i => i.digest.cardId), [second2.cardId]);

  // No result before the time limit: never marked delivered or done; the owner is told and a late result is refused.
  const overdue = pending.items[0].runId;
  await app.runRules({ now: later + minutes(40) });
  const timeouts = (await api(owner.token, "/api/notifications")).items.filter(n => n.sender?.system && n.preview.includes("沒有收到外部代理的處理結果"));
  assert.equal(timeouts.length, 1);
  const late = await tool("aigile_rule_run_complete", { runId: overdue, outcome: "done" });
  assert.deepEqual([late.error.code, late.error.state], ["RUN_CLOSED", "timed_out"]);
  const watchRuns = (await api(owner.token, `${rules}/${saved.ruleId}/runs`)).items;
  assert.deepEqual(watchRuns.map(r => r.state).sort(), ["completed", "timed_out"]);
  console.log("Event rules fire once per blocked card; a run is done only with a result; overdue runs go back to the owner");

  // Clearing a condition withdraws its unhandled reminder.
  const third3 = await api(owner.token, "/api/cards", "POST", { project: a, title: "Third block", requestId: "c6", status: "受阻" });
  await app.runRules({ now: later + minutes(41) });
  await api(owner.token, `/api/cards/${third3.cardId}`, "PATCH", { status: "進行中", version: third3.version });
  await app.runRules({ now: later + minutes(42) });
  assert.equal((await tool("aigile_rule_runs", {})).items.length, 0);
  assert.ok((await api(owner.token, `${rules}/${saved.ruleId}/runs`)).items.some(r => r.state === "resolved"));

  // Deleting the chat connection does not stop Aigile's rules.
  await api(owner.token, `/api/my-ais/${agentId}/disconnect`, "POST", {});
  const sinceResume = Date.parse(current.nextRuns[0].at);
  await app.runRules({ now: sinceResume + minutes(2) });
  assert.equal((await inbox()).length, 3);
  console.log("A cleared condition is not chased; rules keep running after the ChatGPT connection is removed");

  // Activity shows active rules and their changes with owner, executor and basis.
  let activity = await api(owner.token, secretary + "/activity");
  assert.deepEqual(activity.work.filter(w => w.state === "rule").map(w => w.workId).sort(), [rule.id, saved.ruleId].sort());
  const actions = activity.items.map(i => i.action);
  for (const action of ["secretary.rule.create", "secretary.rule.pause", "secretary.rule.resume", "secretary.rule.update", "secretary.rule.run", "secretary.rule.timeout", "secretary.rule.result"]) {
    assert.ok(actions.includes(action), action);
  }
  const fromChat = activity.items.find(i => i.action === "secretary.rule.create" && i.workId === saved.ruleId);
  assert.deepEqual([fromChat.executorId, fromChat.basis, fromChat.ownerId], [agentId, "consent", ownerId]);
  const run = activity.items.find(i => i.action === "secretary.rule.run");
  assert.deepEqual([run.basis, run.source, run.executorId], ["rule", "background", agentId]);
  assert.doesNotMatch(JSON.stringify(activity.items), /Waiting on vendor|Morning digest/);

  // A rule grants nothing: revoking the delegation suspends it, and restoring rights does not restart it.
  await api(owner.token, secretary + "/activity/revoke", "POST", {});
  const shownAfter = (await api(owner.token, rules)).items.find(r => r.id === rule.id);
  assert.equal(shownAfter.effective, false);
  const after = sinceResume + 86_400_000;
  await app.runRules({ now: after + minutes(1) });
  assert.equal((await inbox()).length, 3);
  let listing = (await api(owner.token, rules)).items;
  assert.deepEqual(listing.map(r => [r.status, r.reason]), [["suspended", "permission"], ["suspended", "permission"]]);
  assert.ok((await api(owner.token, "/api/notifications")).items.some(n => n.sender?.system && n.preview.includes("已停用")));
  await api(owner.token, secretary, "PUT", { preset: "Assistant", projects: [a, b] });
  await app.runRules({ now: after + minutes(2) });
  assert.equal((await inbox()).length, 3);
  assert.ok((await api(owner.token, rules)).items.every(r => r.status === "suspended"));
  activity = await api(owner.token, secretary + "/activity");
  assert.ok(activity.items.some(i => i.action === "secretary.rule.suspend" && i.result === "refused"));
  // Only the owner can restart it, with a fresh confirmation.
  assert.ok([403, 404].includes((await call(dev.token, `${rules}/${rule.id}/resume`, "POST", {})).status));
  const resumed = await api(owner.token, `${rules}/${rule.id}/resume`, "POST", {});
  assert.deepEqual([resumed.status, resumed.effective], ["active", true]);
  console.log("Revocation suspends rules and their work; restored rights need the owner to resume");

  // Narrowing the delegation below the rule's action is refused at preview, resume and run time.
  await api(owner.token, secretary, "PUT", { preset: "Custom", actions: ["read", "monitor"], projects: [a, b] });
  assert.equal((await api(owner.token, rules + "/preview", "POST", daily)).allowed, false);
  const refusedPreview = await api(owner.token, rules + "/preview", "POST", daily);
  assert.equal((await call(owner.token, rules, "POST", { ...daily, previewId: refusedPreview.previewId })).status, 403);
  const resumedSlot = Date.parse(resumed.nextRuns[0].at);
  await app.runRules({ now: resumedSlot + minutes(1) });
  assert.equal((await inbox()).length, 3);
  assert.equal((await api(owner.token, rules)).items.find(r => r.id === rule.id).status, "suspended");

  // Delete removes the rule; no later runs.
  await api(owner.token, `${rules}/${rule.id}`, "DELETE");
  await api(owner.token, `${rules}/${saved.ruleId}`, "DELETE");
  assert.deepEqual((await api(owner.token, rules)).items, []);
  assert.equal((await call(owner.token, `${rules}/${rule.id}/runs`)).status, 404);
  listing = (await api(owner.token, secretary + "/activity")).work.filter(w => w.state === "rule");
  assert.deepEqual(listing, []);
  console.log("Narrowed delegation blocks the rule's action; deleted rules stop and leave only audit history");
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
