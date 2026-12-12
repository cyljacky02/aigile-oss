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
  const read = project => call(owner.token, url + '/cards?project=' + encodeURIComponent(project));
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
  const observed = await call(admin.token, '/api/cards', 'POST', { project: b, title: 'Observed', requestId: 'visible' });
  assert.equal(observed.status, 201);
  const list = await read(b);
  assert.equal(list.status, 200, list.text);
  assert.deepEqual(list.body.items.map(item => item.title), ['Observed']);
  assert.ok(!list.text.includes('Delegated'));
  const board = await call(admin.token, `/api/cards/${result.body.cardId}`);
  assert.equal(board.body.project, a);
  assert.equal(board.body.createdBy.participantId, ai);
  assert.ok(!(await call(admin.token, "/api/cards?project=" + encodeURIComponent(b))).text.includes("Forbidden"));
  console.log("Assistant creates as the AI; the Observer override is read-only after restart");

  const manager = { preset: 'Manager', projects: [a, b] };
  assert.equal((await put(manager)).status, 200);
  const role = readOnlyIn => call(admin.token, '/api/members/matrix', 'PUT', { changes: [{ id, readOnlyIn }] });
  assert.equal((await role([b])).status, 200);
  const limited = await get();
  assert.deepEqual(limited.effective[b], ['read', 'summary', 'monitor']);
  assert.equal((await card(b, 'After downgrade')).status, 403);
  assert.equal((await card(a, 'Still allowed')).status, 201);
  for (const extra of [{ type: '人類紀錄' }, { ownerId: id }, { approval: true }, { messageIds: ['other'] }]) {
    assert.equal((await card(a, 'Human only', extra)).status, 403);
  }
  assert.equal((await call(admin.token, url, 'PUT', manager)).status, 404);
  assert.equal((await call(admin.token, url + '/cards', 'POST', { project: a, title: 'No', requestId: 'no' })).status, 404);
  assert.equal((await call(owner.token, `/api/my-ais/${ai}/disable`, 'POST')).status, 200);
  assert.deepEqual((await get()).effective[a], []);
  assert.equal((await card(a, 'Disabled')).status, 403);
  assert.equal((await call(owner.token, `/api/my-ais/${ai}/enable`, 'POST')).status, 200);
  assert.equal((await role([])).status, 200);
  const custom = { preset: 'Custom', actions: ['read'], projects: [a, b], overrides: { [b]: { preset: 'Coordinator' } } };
  assert.equal((await put(custom)).status, 200);
  assert.deepEqual((await get()).effective[a], ['read']);
  assert.ok((await get()).effective[b].includes('remind'));
  assert.equal((await card(a, 'Custom refusal')).status, 403);
  assert.equal((await card(b, 'Custom success')).status, 201);
  for (const invalid of [{ preset: 'Unknown' }, { preset: ['Manager'] }, { actions: ['approve'] }, { actions: ['deploy'] }, { overrides: { [a]: { preset: 'Custom' } } }]) {
    assert.equal((await put({ ...custom, ...invalid })).status, 400);
  }
  assert.equal((await member([b])).status, 200);
  assert.ok(!JSON.stringify(await get()).includes(a));
  assert.equal((await card(b, 'Delegated')).status, 403, 'replay cannot reveal a card in a lost project');
  assert.equal((await card(a, 'Removed')).status, 403);
  assert.equal((await read(a)).status, 403);
  assert.equal((await put(manager)).status, 403);
  console.log('Owner, membership, role, identity and Custom limits apply at execution');

  const policy = (token, enabled) => call(token, '/api/workspace/secretary-policy', 'PUT', { enabled });
  assert.equal((await policy(owner.token, true)).status, 403);
  assert.equal((await policy(admin.token, false)).status, 200);
  assert.equal((await put({ ...manager, projects: [b] })).status, 200);
  assert.deepEqual((await get()).effective[b], []);
  assert.equal((await read(b)).status, 403);
  assert.equal((await card(b, 'Policy denied')).status, 403);
  assert.equal((await policy(admin.token, true)).status, 200);
  assert.equal((await card(b, 'Policy allowed')).status, 201);
  console.log('Workspace policy takes precedence over Manager');

  const adminAgent = await call(admin.token, '/api/my-ais', 'POST', { runtime: 'external', name: 'Secretary', projects: [a] });
  const adminPath = `/api/my-ais/${adminAgent.body.participantId}/secretary`;
  const select = opts => call(admin.token, adminPath, 'PUT', { preset: 'Assistant', ...opts });
  const add = async name => (await call(admin.token, '/api/projects', 'POST', { name, visibility: 'private' })).body.id;
  const current = await select({ projects: 'all' });
  assert.equal(current.status, 200, current.text);
  assert.deepEqual(new Set(current.body.projects), new Set([a, b]));
  const create = project => call(admin.token, adminPath + '/cards', 'POST', { project, requestId: project, title: 'Work' });
  assert.equal((await create(b)).status, 201);
  const later = await add('PrivateLater');
  assert.ok(later);
  assert.equal((await create(later)).status, 403);
  const hidden = await get();
  assert.deepEqual(hidden.available.map(p => p.id), [b]);
  assert.ok(!JSON.stringify(hidden).includes('PrivateLater') && !JSON.stringify(hidden).includes(later));
  const forged = await put({ preset: 'Manager', projects: [later] });
  assert.equal(forged.status, 403);
  assert.ok(!forged.text.includes(later));
  assert.equal((await select({ projects: [a], includeFuture: 'true' })).status, 400);
  assert.equal((await select({ projects: [a], includeFuture: true })).status, 200);
  assert.equal((await create(b)).status, 403);
  assert.equal((await create(later)).status, 403);
  const future = await add('FutureIncluded');
  assert.ok(future);
  assert.equal((await create(future)).status, 201);
  assert.equal((await select({ projects: [] })).status, 200);
  assert.equal((await create(future)).status, 403);
  assert.equal((await create(await add('FutureExcluded'))).status, 403);
  console.log('Current projects are a snapshot; only explicit opt-in includes future projects');
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
