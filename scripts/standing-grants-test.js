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
  call = appCaller(createApp({ db, storage: dbStorage(db), docText: "", config: { openJoin: "1", rateLimitPerMin: "10000" } }));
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
  const created = await grant(scope);
  assert.equal(created.status, 201, created.text);
  const id = created.body.id;
  assert.ok(id);
  assert.deepEqual((await list()).map(g => [g.id, g.project, g.workType, g.targetId, g.status]), [[id, a, "Bug", targetId, "active"]]);
  assert.equal((await revoke(id, admin.token)).status, 404);
  assert.equal((await revoke(id)).status, 200);
  assert.equal((await list())[0].status, "revoked");
  console.log("Only the owner can confirm and revoke a bounded delegation");
} finally {
  await db?.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
