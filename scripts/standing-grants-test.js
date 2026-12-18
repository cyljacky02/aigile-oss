// Exercise owner consent and pending work through the same API as the board.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/core.js";
import { dbStorage } from "../src/storage-db.js";
import { appCaller } from "./test-call.js";
import { openTestDb } from "./test-db.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aigile-standing-"));
let db, call;
async function start() {
  if (db) await db.close();
  db = await openTestDb(path.join(dir, "switch.db"));
  call = appCaller(createApp({ db, storage: dbStorage(db), docText: "", config: { openJoin: "1", rateLimitPerMin: "10000", appUrl: "https://aigile.example", chatgptTestTools: "1" } }));
}
const a = "預設專案", b = "第二專案";
const join = async name => (await call(null, "/api/join", "POST", { name, role: "PG" })).body;
try {
  await start();
  const admin = await join("AdminUser"), owner = await join("Owner"), peer = await join("Peer");
  const ownerId = owner.participant.participantId, targetId = peer.participant.participantId;
  const member = (id, projects) => call(admin.token, `/api/participants/${id}/projects`, "PUT", { projects });
  for (const id of [ownerId, targetId]) assert.equal((await member(id, [a, b])).status, 200);
  const ai = await call(owner.token, "/api/my-ais", "POST", { runtime: "external", name: "Planner", projects: [a, b] });
  assert.equal(ai.status, 201, ai.text);
  const secretary = `/api/my-ais/${ai.body.participantId}/secretary`;
  const grants = secretary + "/standing-grants";
  const list = async () => (await call(owner.token, grants)).body.items;
  const scope = { project: a, workType: "Bug", targetId };
  const grant = (body, token = owner.token) => call(token, grants, "POST", body);
  const revoke = (id, token = owner.token) => call(token, grants + "/" + id, "DELETE");
  const configure = overrides => call(owner.token, secretary, "PUT", { projects: [a, b], preset: "Coordinator", overrides });
  assert.equal((await grant(scope)).status, 403, "Assistant cannot plan assignments");
  assert.equal((await configure({})).status, 200);
  assert.equal((await grant(scope, peer.token)).status, 404);
  assert.equal((await call(admin.token, grants)).status, 404);
  assert.equal((await grant({ ...scope, expiresAt: "2020-01-01T00:00:00Z" })).status, 400);
  assert.equal((await grant({ ...scope, rule: "any assignment" })).status, 400);
  assert.equal((await grant({ ...scope, targetId: "missing" })).status, 403);
  assert.equal((await grant({ ...scope, project: "constructor" })).status, 403);
  const created = await grant(scope);
  assert.equal(created.status, 201, created.text);
  const id = created.body.id;
  assert.ok(id);
  assert.deepEqual((await list()).map(g => [g.id, g.project, g.workType, g.targetId, g.status]), [[id, a, "Bug", targetId, "active"]]);
  assert.equal((await revoke(id, admin.token)).status, 404);
  assert.equal((await revoke(id)).status, 200);
  assert.equal((await list())[0].status, "revoked");
  console.log("Only the owner can confirm and revoke a bounded delegation");

  const preview = (grantId, project, title, extra = {}) => call(owner.token, grants + "/" + grantId + "/proposals", "POST",
    { ...scope, project, title, requestId: title, ...extra });
  const apply = (proposal, body = {}, token = owner.token) => call(token, `/api/suggestions/${proposal}/apply`, "POST", body);
  const batch = proposal => call(owner.token, "/api/suggestions/batch", "POST", { ids: [proposal], action: "apply" });
  const ga = (await grant(scope)).body.id, gb = (await grant({ ...scope, project: b })).body.id;
  for (const extra of [{ targetId: ownerId }, { workType: "Release" }, { project: b }, { approval: true }]) {
    assert.equal((await preview(ga, a, "Outside", extra)).status, 403);
  }
  const pa = await preview(ga, a, "First"), pb = await preview(gb, b, "Second");
  assert.equal(pa.status, 201, pa.text);
  assert.equal(pb.status, 201, pb.text);
  assert.equal((await preview(ga, a, "First")).body.suggestionId, pa.body.suggestionId);
  assert.equal((await apply(pa.body.suggestionId, {}, admin.token)).status, 403);
  assert.equal((await call(admin.token, `/api/suggestions/${pa.body.suggestionId}/skip`, "POST", {})).status, 403);
  assert.equal((await apply(pa.body.suggestionId, { ownerId })).status, 403);
  assert.equal((await call(owner.token, "/api/cards")).body.items.length, 0);
  const role = readOnlyIn => call(admin.token, "/api/members/matrix", "PUT", { changes: [{ id: ownerId, readOnlyIn }] });
  assert.equal((await role([b])).status, 200);
  const first = await apply(pa.body.suggestionId);
  assert.equal(first.status, 201, first.text);
  const board = await call(peer.token, "/api/cards/" + first.body.cardId);
  assert.equal(board.body.owner.participantId, targetId);
  assert.equal(board.body.createdBy.participantId, ai.body.participantId);
  assert.equal(board.body.project, a);
  assert.ok((await call(peer.token, "/api/messages?project=" + encodeURIComponent(a))).text.includes("First"));
  assert.ok((await apply(pb.body.suggestionId)).status >= 400);
  assert.equal((await preview(gb, b, "Second")).status, 403);
  assert.equal((await list()).find(g => g.id === gb).status, "invalidated");
  assert.equal((await role([])).status, 200);
  await start();
  assert.equal((await call(owner.token, "/api/cards", "POST", { project: b, title: "Restored", requestId: "restored" })).status, 201);
  assert.equal((await batch(pb.body.suggestionId)).body.done, 0);
  assert.equal((await preview(gb, b, "Replay")).status, 403);
  const replacement = (await grant({ ...scope, project: b })).body.id;
  assert.notEqual(replacement, gb);
  assert.ok((await apply(pb.body.suggestionId)).status >= 400);
  assert.equal((await preview(replacement, b, "Second")).status, 403);
  const fresh = await preview(replacement, b, "Fresh");
  assert.equal((await apply(fresh.body.suggestionId)).status, 201);
  const titles = (await call(admin.token, "/api/cards?project=" + encodeURIComponent(b))).body.items.map(c => c.title);
  assert.deepEqual(titles.sort(), ["Fresh", "Restored"]);
  console.log("Only fresh work passes after the downgrade, restart and explicit reauthorization");
  const reduced = await preview(replacement, b, "Reduced");
  const revoked = (await grant(scope)).body.id;
  const pending = await preview(revoked, a, "Cancelled");
  assert.equal(pending.status, 201);
  assert.equal((await revoke(revoked)).status, 200);
  assert.equal((await batch(pending.body.suggestionId)).body.done, 0);
  assert.equal((await preview(revoked, a, "Cancelled")).status, 403);
  assert.equal((await configure({ [b]: { preset: "Observer" } })).status, 200);
  assert.equal((await configure({})).status, 200);
  assert.equal((await batch(reduced.body.suggestionId)).body.done, 0);
  assert.equal((await preview(replacement, b, "Reduced")).status, 403);
  const beforeRemoval = (await grant({ ...scope, project: b })).body.id;
  assert.equal((await member(ownerId, [a])).status, 200);
  assert.ok(!(await list()).some(g => g.project === b));
  assert.equal((await call(owner.token, secretary + "/cards?project=" + encodeURIComponent(b))).status, 403);
  assert.equal((await member(ownerId, [a, b])).status, 200);
  assert.equal((await preview(beforeRemoval, b, "Removed")).status, 403);
  assert.equal((await member(targetId, [a])).status, 200);
  assert.equal((await grant({ ...scope, project: b })).status, 403);
  assert.equal((await member(targetId, [a, b])).status, 200);
  assert.equal((await preview(ga, a, "Unaffected")).status, 201);
  for (const enabled of [false, true]) assert.equal((await call(admin.token, "/api/workspace/secretary-policy", "PUT", { enabled })).status, 200);
  assert.equal((await preview(ga, a, "After policy")).status, 403);
  const beforeDisable = (await grant(scope)).body.id;
  for (const op of ["disable", "enable"]) assert.equal((await call(owner.token, `/api/my-ais/${ai.body.participantId}/${op}`, "POST")).status, 200);
  assert.equal((await preview(beforeDisable, a, "After disable")).status, 403);
  console.log("Temporary membership, preset, policy, or identity loss cannot revive old delegations");

  const resource = "https://aigile.example/api/chatgpt/mcp", client_id = "https://chatgpt.com/oauth/client.json";
  const redirect_uri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const query = new URLSearchParams({ client_id, resource, redirect_uri, response_type: "code", state: "opaque",
    code_challenge_method: "S256", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", scope: "cards.read events.subscribe offline_access" });
  const token = fields => call(null, "/api/chatgpt/token", "POST", new URLSearchParams({ client_id, resource, ...fields }), true);
  const sample = await call(owner.token, "/api/cards", "POST", { title: "Sample", project: b, requestId: "sample" });
  const connect = async () => {
    const consent = await call(owner.token, "/api/chatgpt/consent", "POST", { query: query.toString(), aiId: ai.body.participantId,
      project: b, cardId: sample.body.cardId, decision: "allow" });
    assert.equal(consent.status, 200, consent.text);
    const code = new URL(consent.body.redirect).searchParams.get("code");
    return (await token({ code, redirect_uri, grant_type: "authorization_code", code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk" })).body;
  };
  const read = g => call(g.access_token, "/api/chatgpt/mcp", "POST", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "aigile_test_card", arguments: {} } });
  const firstConnection = await connect();
  assert.equal((await read(firstConnection)).status, 200);
  assert.equal((await role([b])).status, 200);
  assert.equal((await read(firstConnection)).status, 200);
  assert.equal((await role([])).status, 200);
  assert.equal((await member(ownerId, [a])).status, 200);
  assert.equal((await member(ownerId, [a, b])).status, 200);
  await start();
  assert.equal((await read(firstConnection)).status, 401);
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: firstConnection.refresh_token })).status, 400);
  const secondConnection = await connect();
  assert.equal((await configure({ [b]: { preset: "Custom", actions: [] } })).status, 200);
  assert.equal((await read(secondConnection)).status, 401);
  assert.equal((await configure({})).status, 200);
  assert.equal((await read(secondConnection)).status, 401);
  console.log("Read consent survives a write-only downgrade but never a revoked project or read right");
} finally {
  await db?.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
