import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/core.js";
import { dbStorage } from "../src/storage-db.js";
import { openTestDb } from "./test-db.js";
import { appCaller } from "./test-call.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aigile-activity-"));
const file = path.join(dir, "switch.db");
let db = await openTestDb(file);
const app = () => appCaller(createApp({ db, storage: dbStorage(db), docText: "", config: { openJoin: "1", rateLimitPerMin: "10000" } }));
let call = app();
const join = async name => (await call(null, "/api/join", "POST", { name, role: "PG" })).body;
const a = "預設專案", b = "第二專案";
try {
  const admin = await join("AdminUser"), owner = await join("Owner"), other = await join("Other");
  const ownerId = owner.participant.participantId;
  const member = projects => call(admin.token, `/api/participants/${ownerId}/projects`, "PUT", { projects });
  assert.equal((await member([a, b])).status, 200);
  const ai = await call(owner.token, "/api/my-ais", "POST", { name: "Planner", runtime: "external", projects: [a, b] });
  const agentId = ai.body.participantId, url = `/api/my-ais/${agentId}/secretary`, activity = url + "/activity";
  const create = (project, requestId, extra = {}) => call(owner.token, url + "/cards", "POST", { project, title: "private-discussion", requestId, ...extra });
  const read = async () => {
    const res = await call(owner.token, activity);
    assert.equal(res.status, 200, res.text);
    assert.doesNotMatch(res.text, /private-discussion|sensitive-key/);
    return res.body;
  };
  const grants = { preset: "Assistant", projects: [a, b], overrides: { [b]: { preset: "Observer" } } };
  assert.equal((await call(owner.token, url, "PUT", grants)).status, 200);
  const card = await create(a, "sensitive-key");
  assert.equal(card.status, 201, card.text);
  assert.equal((await create(b, "private-discussion")).status, 403);
  await db.close();
  db = await openTestDb(file);
  call = app();
  const [denied, allowed] = (await read()).items.filter(row => row.action === "secretary.card.create");
  for (const row of [allowed, denied]) {
    assert.equal(row.ownerId, ownerId);
    assert.equal(row.executorId, agentId);
    assert.equal(row.source, "interactive");
    assert.ok(Number.isFinite(Date.parse(row.at)));
    assert.equal(row.approval, "not_required");
    assert.equal(row.basis, "delegation");
  }
  assert.equal(allowed.project, a);
  assert.equal(allowed.result, "allowed");
  assert.equal(allowed.before, null);
  assert.deepEqual(allowed.after, { cardId: card.body.cardId });
  assert.equal(denied.project, b);
  assert.equal(denied.result, "refused");
  assert.equal(denied.after, null);
  assert.equal((await call(other.token, activity)).status, 403);
  assert.equal((await call(admin.token, activity)).status, 200);
  assert.doesNotMatch((await call(admin.token, "/api/audit-log")).text, /private-discussion|sensitive-key/);
  console.log("Restart preserves attributable, content-free allowed and refused activity for the owner and admin");
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
