// ChatGPT secretary card writes through the private plugin MCP endpoint:
// create, update and comment with the real board as the only source of truth.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/core.js";
import { dbStorage } from "../src/storage-db.js";
import { openTestDb } from "./test-db.js";
import { appCaller } from "./test-call.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aigile-card-write-"));
const db = await openTestDb(path.join(dir, "switch.db"));
const appUrl = "https://aigile.example", mcp = "/api/chatgpt/mcp";
const start = () => appCaller(createApp({ db, storage: dbStorage(db), docText: "", config: { appUrl, openJoin: "1", rateLimitPerMin: "10000" } }));
let call = start();
const join = async name => (await call(null, "/api/join", "POST", { name, role: "PG" })).body;
const project = "預設專案", other = "第二專案";
try {
  const admin = await join("Admin"), owner = await join("Planner"), mate = await join("Mira"), outsider = await join("Otto");
  const api = async (url, method, body, user = owner) => {
    const r = await call(user.token, url, method, body);
    assert.ok(r.status < 300, `${url}: ${r.text}`);
    return r.body;
  };
  const id = owner.participant.participantId, mateId = mate.participant.participantId, outsiderId = outsider.participant.participantId;
  await api(`/api/participants/${id}/projects`, "PUT", { projects: [project, other] }, admin);
  await api(`/api/participants/${mateId}/projects`, "PUT", { projects: [project] }, admin);
  await api(`/api/participants/${outsiderId}/projects`, "PUT", { projects: [other] }, admin);
  const agent = await api("/api/my-ais", "POST", { runtime: "external", name: "Desk", projects: [project, other] });
  const aiId = agent.participantId;
  const sample = await api("/api/cards", "POST", { project, requestId: "sample", title: "Owner sample" });
  const elsewhere = await api("/api/cards", "POST", { project: other, requestId: "elsewhere", title: "Second project card" });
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
  const context = args => run("aigile_card_context", args);
  const create = args => run("aigile_card_create", args);
  const update = args => run("aigile_card_update", args);
  const comment = args => run("aigile_card_comment", args);
  const board = cardId => api(`/api/cards/${cardId}`, "GET", undefined, owner);
  const cardsTitled = async title => (await api(`/api/cards?project=${encodeURIComponent(project)}&scope=project&limit=200`, "GET", undefined, owner))
    .items.filter(c => c.title === title);
  const activity = async () => (await api(`/api/my-ais/${aiId}/secretary/activity?limit=100`, "GET", undefined, owner)).items;

  // Tool metadata follows the real side effect of each tool.
  const listed = Object.fromEntries((await tools()).map(t => [t.name, t.annotations]));
  assert.deepEqual(listed.aigile_card_context, { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true });
  assert.deepEqual(listed.aigile_card_create, { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true });
  assert.deepEqual(listed.aigile_card_update, { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: true });
  assert.deepEqual(listed.aigile_card_comment, { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true });
  console.log("Write tools carry annotations that match their side effects");

  // Create returns the real number, status and the secretary identity; retries never duplicate.
  const info = await context({});
  assert.equal(info.project, project);
  assert.equal(info.secretary.participantId, aiId);
  assert.ok(Number.isInteger(info.boardVersion));
  const input = { project, boardVersion: info.boardVersion, requestId: "create-1", title: "Release checklist", confirmed: true };
  // Either copy may claim the request first: on Postgres they run on separate connections.
  const pair = await Promise.all([create(input), create(input)]);
  const created = pair.find(r => r.cardId);
  assert.ok(created, JSON.stringify(pair));
  const concurrent = pair[1 - pair.indexOf(created)];
  assert.ok(concurrent.cardId === created.cardId || concurrent.error === "IN_PROGRESS", JSON.stringify(concurrent));
  const card = await board(created.cardId);
  assert.equal(card.title, input.title);
  assert.equal(card.createdBy.participantId, aiId);
  assert.equal(card.status, created.status);
  assert.equal(card.version, created.version);
  assert.equal(created.secretary.participantId, aiId);
  const resent = await create(input);
  assert.equal(resent.cardId, created.cardId);
  assert.equal(resent.duplicate, true);
  assert.equal((await cardsTitled(input.title)).length, 1);
  const reused = await create({ ...input, title: "Different work" });
  assert.equal(reused.error, "REQUEST_ID_REUSED");
  assert.equal((await cardsTitled("Different work")).length, 0);
  console.log("Create returns the board number, status and secretary; identical retries and reused keys add nothing");

  // Unclear targets are never guessed.
  // The connection serves every delegated project; a project it does not serve is never guessed.
  // ...and is refused like any project the connection may not name.
  assert.equal((await rpc("tools/call", { name: "aigile_card_create", arguments: { ...input, requestId: "create-2", project: "no-such-project" } })).error?.code, -32001);
  assert.equal((await create({ ...input, requestId: "create-3", boardVersion: info.boardVersion + 1 })).error, "VERSION_CONFLICT");
  const missing = await context({ project, cardId: elsewhere.cardId });
  assert.equal(missing.error, "NOT_FOUND");
  assert.ok(!JSON.stringify(missing).includes("Second project card"));
  // An unknown number is refused like a card in a project the connection may not name.
  assert.equal((await rpc("tools/call", { name: "aigile_card_context", arguments: { cardId: "MAIN-99999" } })).error?.code, -32001);
  assert.equal((await create({ ...input, requestId: "create-4", title: undefined })).error, "CLARIFY");
  console.log("Another project, a stale board, an unknown number or missing fields need clarification");

  // Update the secretary's own card with the current version; retries replay the result.
  const fresh = await context({ cardId: created.cardId });
  assert.equal(fresh.version, card.version);
  assert.equal(fresh.editable, true);
  const change = { project, cardId: created.cardId, version: fresh.version, requestId: "update-1", next: "Draft the list", confirmed: true };
  const updated = await update(change);
  assert.equal(updated.version, fresh.version + 1, JSON.stringify(updated));
  assert.equal((await board(created.cardId)).next, "Draft the list");
  const replay = await update(change);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.version, updated.version);
  assert.equal((await board(created.cardId)).version, updated.version);
  // Board status follows the existing AI rule: only the responsible AI may move it.
  const moved = await update({ ...change, requestId: "update-status", version: updated.version, next: undefined, status: "進行中" });
  assert.equal(moved.error, "ACCESS_DENIED");
  assert.equal(moved.code, "NOT_CARD_OWNER");
  assert.equal((await board(created.cardId)).version, updated.version);
  console.log("Updates of the secretary's own card need the current version and replay on retry");

  // A newer human edit wins: the secretary sees the latest state and must reconfirm.
  await api(`/api/cards/${created.cardId}`, "PATCH", { version: updated.version, title: "Release checklist v2" }, owner);
  const late = await update({ ...change, requestId: "update-2", version: updated.version, title: "Overwrite attempt" });
  assert.equal(late.error, "VERSION_CONFLICT");
  assert.equal(late.latest.title, "Release checklist v2");
  assert.equal(late.latest.version, updated.version + 1);
  assert.equal((await board(created.cardId)).title, "Release checklist v2");
  console.log("A version conflict returns the latest state and keeps the other update");

  // Another member's card changes only after the owner approves this exact change in Aigile.
  const before = await board(sample.cardId);
  const foreignChange = { project, cardId: sample.cardId, version: before.version, requestId: "update-3", title: "Renamed by approval", confirmed: true };
  const foreign = await update(foreignChange);
  assert.equal(foreign.error, "APPROVAL_REQUIRED", JSON.stringify(foreign));
  assert.equal(foreign.approval.state, "pending");
  assert.ok(foreign.approval.reviewUrl.includes(foreign.approval.id));
  assert.deepEqual(await board(sample.cardId), before);
  assert.equal((await update(foreignChange)).approval.id, foreign.approval.id);
  const resume = plan => run("aigile_resume_approval", { id: plan.id, version: plan.version });
  assert.equal((await resume(foreign.approval)).state, "pending");
  assert.deepEqual(await board(sample.cardId), before);
  const decide = (plan, decision, user = owner) => call(user.token, `/api/secretary/approvals/${plan.id}`, "POST", { decision, version: plan.version });
  assert.equal((await decide(foreign.approval, "approve", mate)).status, 404);
  assert.equal((await decide(foreign.approval, "approve")).status, 200);
  const [applied, again] = await Promise.all([resume(foreign.approval), resume(foreign.approval)]);
  assert.equal(applied.state === "completed" ? applied.result.title : again.result.title, "Renamed by approval");
  const renamed = await board(sample.cardId);
  assert.equal(renamed.title, "Renamed by approval");
  assert.equal(renamed.version, before.version + 1);
  assert.equal((await resume(foreign.approval)).result.version, renamed.version);
  assert.equal((await board(sample.cardId)).version, renamed.version);
  assert.ok(renamed.log.some(l => l.by?.participantId === aiId && l.text.includes("標題")), JSON.stringify(renamed.log));
  assert.ok(!before.log.some(l => l.by?.participantId === aiId));
  console.log("An approved change to another member's card is applied once, as the secretary");

  // A newer edit or a rejection voids the plan; nothing is overwritten.
  const stale = await update({ ...foreignChange, requestId: "update-4", version: renamed.version, title: "Stale approval" });
  await api(`/api/cards/${sample.cardId}`, "PATCH", { version: renamed.version, next: "Owner edited meanwhile" }, owner);
  assert.equal((await decide(stale.approval, "approve")).status, 403);
  assert.notEqual((await resume(stale.approval)).state, "completed");
  const rejected = await update({ ...foreignChange, requestId: "update-5", version: renamed.version + 1, title: "Rejected title" });
  assert.equal((await decide(rejected.approval, "reject")).status, 200);
  assert.equal((await resume(rejected.approval)).state, "rejected");
  const untouched = await board(sample.cardId);
  assert.equal(untouched.title, "Renamed by approval");
  assert.equal(untouched.next, "Owner edited meanwhile");
  console.log("Changing another member's card waits for verified approval and changes nothing");

  // Comments are project group messages on the card; recipients must be allowed to see them.
  const latest = await context({ cardId: created.cardId });
  const people = (await context({})).members;
  assert.ok(people.some(m => m.name === "Mira" && m.mention.startsWith("@Mira·")));
  assert.ok(!people.some(m => m.name === "Otto" || m.name === "Desk"));
  const mira = people.find(m => m.name === "Mira").mention;
  const note = { project, cardId: created.cardId, version: latest.version, requestId: "comment-1", text: `${mira} @Otto the list is ready for review`, confirmed: true };
  const posted = await comment(note);
  assert.ok(posted.messageId, JSON.stringify(posted));
  assert.equal((await comment(note)).messageId, posted.messageId);
  const thread = (await api(`/api/messages?project=${encodeURIComponent(project)}&limit=50`, "GET", undefined, owner)).items
    .filter(m => m.text === note.text);
  assert.equal(thread.length, 1);
  assert.equal(thread[0].authorId ?? thread[0].author?.participantId, aiId);
  const inbox = async user => (await api("/api/notifications?limit=50", "GET", undefined, user)).items.filter(n => n.messageId === posted.messageId);
  assert.equal((await inbox(mate)).length, 1);
  assert.equal((await inbox(outsider)).length, 0);
  assert.equal((await comment({ ...note, requestId: "comment-2", text: "[接單] taking this", version: latest.version })).error, "CLARIFY");
  assert.equal((await comment({ ...note, requestId: "comment-3", version: latest.version - 1 })).error, "VERSION_CONFLICT");
  console.log("Comments reach only project members, are idempotent and cannot change formal state");

  // The owner's sharing choice is enforced before anything leaves Aigile.
  const sharing = categories => api(`/api/my-ais/${aiId}/external-sharing`, "PUT", { categories });
  await sharing(["projects", "cards"]);
  assert.ok(!(await tools()).some(t => t.name === "aigile_card_comment"));
  const quiet = await comment({ ...note, requestId: "comment-4", text: "Unshared comment" });
  assert.equal(quiet.error, "ACCESS_DENIED");
  assert.equal((await api(`/api/messages?project=${encodeURIComponent(project)}&limit=50`, "GET", undefined, owner)).items
    .filter(m => m.text === "Unshared comment").length, 0);
  await sharing(["projects"]);
  assert.equal((await call(token, mcp, "POST", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);
  await sharing(["projects", "cards", "messages"]);
  console.log("Sharing restrictions hide the tools and block writes");

  // An attempt that stopped before recording its outcome: a create resumes on
  // Aigile's own request key, an update is never repeated and reports the latest state.
  const crash = requestId => db.run("UPDATE secretary_requests SET state = 'pending', result = NULL, updated_at = ? WHERE agent_id = ? AND request_id = ?",
    new Date(Date.now() - 10 * 60_000).toISOString(), aiId, requestId);
  await crash("create-1");
  const resumed = await create(input);
  assert.equal(resumed.cardId, created.cardId);
  assert.equal(resumed.duplicate, true);
  assert.equal((await cardsTitled("Release checklist v2")).length, 1);
  const current = await board(created.cardId);
  await crash("update-1");
  const unknown = await update(change);
  assert.equal(unknown.error, "WRITE_UNCONFIRMED");
  assert.equal(unknown.latest.version, current.version);
  assert.equal((await update(change)).error, "WRITE_UNCONFIRMED");
  assert.equal((await board(created.cardId)).version, current.version);
  console.log("An interrupted create resumes once; an interrupted update is reported as unconfirmed");

  // Observer and read-only limits apply on the next call and leave the board unchanged.
  const secretary = body => api(`/api/my-ais/${aiId}/secretary`, "PUT", body);
  await secretary({ preset: "Observer", projects: [project, other] });
  const observerTools = (await tools()).map(t => t.name);
  assert.ok(observerTools.includes("aigile_card_context"));
  assert.ok(!["aigile_card_create", "aigile_card_update", "aigile_card_comment"].some(n => observerTools.includes(n)));
  const observed = await create({ ...input, requestId: "create-5", title: "Observer attempt", boardVersion: info.boardVersion });
  assert.equal(observed.error, "ACCESS_DENIED");
  assert.equal((await cardsTitled("Observer attempt")).length, 0);
  await secretary({ preset: "Assistant", projects: [project, other] });
  await api("/api/members/matrix", "PUT", { changes: [{ id, readOnlyIn: [project] }] }, admin);
  assert.equal((await create({ ...input, requestId: "create-6", title: "Read-only attempt" })).error, "ACCESS_DENIED");
  assert.equal((await cardsTitled("Read-only attempt")).length, 0);
  await api("/api/members/matrix", "PUT", { changes: [{ id, readOnlyIn: [] }] }, admin);
  console.log("Observer and read-only owners cannot write through the secretary");

  // Every write attempt is attributed to the secretary in the owner's activity history.
  const history = await activity();
  const seen = action => history.filter(e => e.action === "secretary." + action).map(e => e.result);
  assert.ok(seen("card.create").includes("allowed"));
  assert.ok(seen("card.create").includes("duplicate"));
  assert.ok(seen("card.create").includes("refused"));
  assert.ok(seen("card.update").includes("failed"));
  assert.ok(seen("comment").includes("allowed"));
  assert.ok(history.every(e => e.agentId === aiId && e.ownerId === id));
  assert.ok(!JSON.stringify(history).includes("Overwrite attempt"));
  console.log("Allowed, duplicate, refused and failed writes are in the activity history without content");

  // The formal record survives a restart and the end of the ChatGPT connection.
  call = start();
  await api(`/api/my-ais/${aiId}/disconnect`, "POST", {});
  assert.equal((await call(token, mcp, "POST", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);
  assert.equal((await board(created.cardId)).title, "Release checklist v2");
  assert.equal((await api(`/api/messages?project=${encodeURIComponent(project)}&limit=50`, "GET", undefined, owner)).items
    .filter(m => m.text === note.text).length, 1);
  console.log("Cards and comments stay in Aigile after disconnecting ChatGPT");

  // Without the write scope the plugin stays read-only.
  token = await connect("cards.read");
  assert.ok(!(await tools()).some(t => t.name === "aigile_card_create"));
  console.log("A read-only grant lists no write tools");
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
