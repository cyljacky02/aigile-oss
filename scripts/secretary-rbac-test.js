// Exercise delegation through the owner API, then check the board independently.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/core.js";
import { dbStorage } from "../src/storage-db.js";
import { openTestDb } from "./test-db.js";
import { appCaller } from "./test-call.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aigile-secretary-"));
const db = await openTestDb(path.join(dir, "switch.db"));
const app = () => appCaller(createApp({ db, storage: dbStorage(db), docText: "", config: { openJoin: "1", rateLimitPerMin: "10000" } }));
let call = app();
const join = async name => (await call(null, "/api/join", "POST", { name, role: "PG" })).body;
const a = "預設專案", b = "第二專案";

try {
  const admin = await join("AdminUser"), owner = await join("Owner");
  const id = owner.participant.participantId;
  const member = projects => call(admin.token, `/api/participants/${id}/projects`, "PUT", { projects });
  assert.equal((await member([a, b])).status, 200);
  const created = await call(owner.token, "/api/my-ais", "POST", { runtime: "external", name: "Planner", projects: [a, b] });
  assert.equal(created.status, 201);
  const ai = created.body.participantId, url = `/api/my-ais/${ai}/secretary`;
  const get = async () => (await call(owner.token, url)).body;
  const put = body => call(owner.token, url, "PUT", body);
  const card = (project, title, extra = {}) => call(owner.token, url + "/cards", "POST", { project, requestId: title, title, ...extra });
  const initial = await get();
  assert.equal(initial.preset, "Assistant");
  assert.equal((await put({ preset: "Assistant", projects: [a, b], overrides: { [b]: { preset: "Observer" } } })).status, 200);
  call = app();
  const view = await get();
  assert.ok(view.effective[a].includes("card.create"));
  assert.ok(view.effective[b].includes("read"));
  assert.ok(!view.effective[b].includes("card.create"));
  const result = await card(a, "Delegated");
  assert.equal(result.status, 201, result.text);
  assert.equal((await card(b, "Forbidden")).status, 403);
  const board = await call(admin.token, `/api/cards/${result.body.cardId}`);
  assert.equal(board.body.project, a);
  assert.equal(board.body.createdBy.participantId, ai);
  assert.ok(!(await call(admin.token, "/api/cards?project=" + encodeURIComponent(b))).text.includes("Forbidden"));
  console.log("Assistant creates as the AI; the Observer override is read-only after restart");
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
