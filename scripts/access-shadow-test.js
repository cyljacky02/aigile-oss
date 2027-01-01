// 新舊權限差異測試：隨機產生成員狀態，現行判斷與 access_grants＋access-policy 必須一致，並用實際 API 回應當第三方驗證。
import './test-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { projectAccess, roleOn } from '../src/access/access-policy.ts';
import { createAccessShadow, touchesAccess } from '../src/access/access-shadow.ts';
import { createApp } from '../src/core.ts';
import { openOrm } from '../src/db/client.ts';
import { participants } from '../src/db/schema.ts';
import { openTestDb } from './test-db.js';
import { testToken } from './test-token.js';

// ---- 規則本身 ----
const grant = (type, id, role, extra = {}) => ({ resource_type: type, resource_id: id, role, ...extra });
const secret = { id: 'p', workspace: 'w', visibility: 'private' };
const human = (...grants) => ({ kind: 'human', grants });
const all = { discover: true, read: true, write: true, manage: true };
const allows = (actor, project) => { const { via, ...rest } = projectAccess(actor, project); return rest; };
const wsAdmin = human(grant('workspace', 'w', 'admin')), platform = human(grant('platform', '*', 'admin'));
const none = { discover: false, read: false, write: false, manage: false };
for (const admin of [platform, wsAdmin, human(grant('workspace', 'w', 'member'), grant('project', 'p', 'admin'))]) assert.deepEqual(allows(admin, secret), all);
assert.deepEqual(allows(human(grant('workspace', 'w', 'member')), secret), none, '一般成員看不到私人專案');
assert.deepEqual(allows(human(grant('workspace', 'other', 'admin')), secret), none, '別區的管理員沒有權限');
assert.deepEqual(allows(human(grant('project', 'p', 'admin')), secret), none, '離開工作區後，留下的專案授權不生效');
const bot = { kind: 'ai', grants: [grant('workspace', 'w', 'member')], ownerGrants: wsAdmin.grants };
assert.equal(projectAccess(bot, secret).read, false, 'AI 不繼承主人的管理權');
assert.deepEqual(projectAccess({ kind: 'ai', grants: [grant('workspace', 'w', 'member'), grant('project', 'p', 'member')], ownerGrants: [grant('workspace', 'w', 'member')] }, secret).read, false, '主人不在專案，AI 也不行');
assert.equal(roleOn([grant('project', 'p', 'admin', { expires_at: 5 }), grant('project', 'p', 'viewer')], 'project', 'p', 9), 'viewer', '過期的授權不算');
assert.ok(touchesAccess('INSERT INTO app_settings (key, value) VALUES (?, ?)', ['project_leaders', '{}']));
assert.ok(!touchesAccess('UPDATE participants SET last_seen_at = ? WHERE projects = ?', [1, '']));

// ---- 隨機狀態 ----
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-access-shadow-'));
const db = await openTestDb(path.join(temp, 'switch.db'));
let seed = Number(process.env.ACCESS_SEED) || 20261222;
const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
const chance = p => rnd() < p, pick = values => values[Math.floor(rnd() * values.length)];
const site = 'http://localhost';
const open = () => createApp({ db, config: { accessShadow: '1', rateLimitPerMin: '1000000' } });
async function send(app, token, route, method = 'GET', body, workspace) {
  const res = await app(new Request(site + route, { method, headers: { 'Content-Type': 'application/json',
    ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(workspace ? { 'X-Aigile-Workspace': workspace } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body) }), site);
  return { status: res.status, body: await res.json() };
}
const setting = (key, value) => db.run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
try {
  let app = open();
  const root = (await send(app, null, '/api/join', 'POST', { name: 'Root' })).body;
  const rootId = root.participant.participantId, humans = [], ais = [];
  for (let i = 0; i < 6; i++) {
    const joined = (await send(app, null, '/api/join', 'POST', { name: 'Human' + i })).body;
    humans.push({ id: joined.participant.participantId, token: joined.token });
  }
  await db.run("INSERT INTO workspaces (id, name) VALUES ('ws_beta', 'Beta')");
  const projects = [];
  for (let i = 0; i < 6; i++) projects.push((await send(app, root.token, '/api/projects', 'POST', { name: 'Project' + i })).body.id);
  await db.run('UPDATE projects SET workspace_id = ? WHERE id IN (?, ?)', 'ws_beta', projects[4], projects[5]);
  await db.run('UPDATE participants SET projects = ? WHERE id = ?', projects[0], humans[0].id);
  for (const owner of humans.slice(0, 3)) {
    await db.run('UPDATE participants SET projects = ? WHERE id = ?', projects[0], owner.id);
    app = open();
    const made = await send(app, owner.token, '/api/my-ais', 'POST', { projects: [projects[0]], roleKey: 'PG', role: 'PG', name: 'Bot' + ais.length,
      duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    ais.push({ id: made.body.participantId, owner: owner.id, token: await testToken(db, made.body.participantId) });
  }
  // 用 RETURNING 改到授權的來源資料，授權列也要跟著重算
  const shadow = createAccessShadow({ db });
  await shadow.reconcile();
  assert.equal(await shadow.reconcile(), 0);
  await openOrm(shadow.db).update(participants).set({ platform_role: 'admin' }).where(eq(participants.id, humans[5].id)).returning();
  assert.equal(await shadow.reconcile(), 1);
  await shadow.db.query({ text: "UPDATE participants SET platform_role = 'none' WHERE id = $1 RETURNING id" }, [humans[5].id]);
  assert.equal(await shadow.reconcile(), 1);

  const grantsOf = async id => (await db.get('SELECT COUNT(*) AS n FROM access_grants WHERE subject_id = ?', id)).n; assert.ok(await grantsOf(humans[5].id) > 0);
  await shadow.db.batch([["UPDATE participants SET status = 'deleted' WHERE id = ?", [humans[5].id]]]); await shadow.reconcile(); assert.equal(await grantsOf(humans[5].id), 0, '刪除的人沒有授權');
  await shadow.db.batch([["UPDATE participants SET status = 'active' WHERE id = ?", [humans[5].id]]]); await shadow.reconcile();

  let decisions = 0, apiChecks = 0;
  for (let round = 0; round < 40; round++) {
    const leaders = {}, readOnly = {}, memberOf = new Map();
    for (const id of projects) await db.run('UPDATE projects SET visibility = ? WHERE id = ?', pick(['open', 'review', 'private']), id);
    for (const h of humans) {
      const mine = projects.filter(() => chance(0.5));
      memberOf.set(h.id, mine);
      await db.run('UPDATE participants SET projects = ?, is_admin = ?, platform_role = ? WHERE id = ?', mine.join(','), Number(chance(0.25)), chance(0.2) ? 'admin' : 'none', h.id);
      await db.run('DELETE FROM workspace_members WHERE participant_id = ?', h.id);
      const role = pick(['none', 'member', 'admin', 'removed']);
      if (role !== 'none') await db.run('INSERT INTO workspace_members (workspace_id, participant_id, role) VALUES (?,?,?)', 'ws_beta', h.id, role);
      for (const id of mine) { const r = rnd(); if (r < 0.25) (leaders[id] ||= []).push(h.id); else if (r < 0.5) (readOnly[id] ||= []).push(h.id); }
    }
    for (const ai of ais) {
      memberOf.set(ai.id, memberOf.get(ai.owner).filter(() => chance(0.6)));
      await db.run('UPDATE participants SET projects = ? WHERE id = ?', memberOf.get(ai.id).join(','), ai.id);
    }
    await setting('project_leaders', leaders);
    await setting('read_only', readOnly);
    app = open(); // 直接改資料庫，所以換一份沒有快取的程式
    for (const actor of [...humans, ...ais]) for (const workspace of ['default', 'ws_beta']) {
      const me = await send(app, actor.token, '/api/me', 'GET', undefined, workspace);
      if (me.status !== 200) { assert.equal(workspace, 'ws_beta'); continue; }
      assert.deepEqual(me.body.projects.filter(p => !memberOf.get(actor.id).includes(p)), [], '有權限不等於已加入');
      const rows = await db.all('SELECT * FROM access_grants WHERE subject_id IN (?, ?)', actor.id, actor.owner || '');
      const view = { kind: actor.owner ? 'ai' : 'human', grants: rows.filter(r => r.subject_id === actor.id), ownerGrants: rows.filter(r => r.subject_id === actor.owner) };
      const id = pick(workspace === 'default' ? projects.slice(0, 4) : projects.slice(4));
      const { visibility } = await db.get('SELECT visibility FROM projects WHERE id = ?', id);
      const can = projectAccess(view, { id, workspace, visibility });
      const read = await send(app, actor.token, `/api/projects/${id}/members`, 'GET', undefined, workspace);
      assert.equal(read.status, can.read ? 200 : can.discover ? 403 : 404, `round ${round} read ${JSON.stringify({ actor, can, read })}`);
      if (!actor.owner && can.read) assert.equal(read.body.canManage, can.manage, `round ${round} manage`);
      apiChecks++;
    }
    const report = await app.accessShadowReport();
    decisions += report.decisions;
    assert.deepEqual(report.differences, { policy: 0, projection: 0, staleLegacy: 0 }, `round ${round} ${JSON.stringify(report.samples.slice(0, 5))}`);
  }

  // 正向對照：授權列被改壞時，比對一定要發現並修回
  await db.run('UPDATE participants SET projects = ?, platform_role = ?, is_admin = 0 WHERE id = ?', projects[0], 'none', humans[0].id);
  await db.run("UPDATE projects SET visibility = 'private' WHERE id = ?", projects[1]);
  app = open();
  await send(app, humans[0].token, '/api/me');
  await db.run("INSERT INTO access_grants (subject_id, resource_type, resource_id, source, role, granted_at) VALUES (?, 'project', ?, 'legacy', 'admin', 'x')", humans[0].id, projects[1]);
  { const now = Date.now; Date.now = () => now() + 5_100; } // 同一人 5 秒內只比對一次，直接把時鐘往後撥，不用真的等
  await send(app, humans[0].token, '/api/me');
  const caught = await app.accessShadowReport();
  assert.ok(caught.differences.projection > 0, '沒有發現被改壞的授權');
  assert.equal(caught.differences.policy, 0);
  assert.equal(await db.get('SELECT 1 FROM access_grants WHERE subject_id = ? AND resource_id = ?', humans[0].id, projects[1]), null);

  // 人被移出專案，不論走哪條路徑，他的 AI 都要一起失去資格
  const [owner, bot] = [humans[0], ais[0]];
  await db.run("UPDATE participants SET platform_role = 'admin', is_admin = 1, projects = ? WHERE id = ?", projects.slice(0, 4).join(','), rootId);
  await setting('project_leaders', {});
  await setting('read_only', {});
  for (const [route, method, body] of [
    [`/api/projects/${projects[0]}/members/${owner.id}`, 'DELETE', {}],
    ['/api/members/matrix', 'PUT', { changes: [{ id: owner.id, projects: [projects[2]] }] }],
    [`/api/participants/${owner.id}/projects`, 'PUT', { projects: [projects[2]] }],
  ]) {
    await db.run('UPDATE participants SET projects = ? WHERE id IN (?, ?)', [projects[0], projects[2]].join(','), owner.id, bot.id);
    app = open();
    assert.equal((await send(app, root.token, route, method, body)).status, 200, route);
    assert.equal((await db.get('SELECT projects FROM participants WHERE id = ?', bot.id)).projects, projects[2], route);
  }
  await db.run("UPDATE participants SET platform_role = 'none' WHERE id = ?", rootId);

  // 報告只給平台管理員；沒開啟時不寫任何授權列
  assert.equal((await send(app, humans[0].token, '/api/platform/access-shadow')).status, 403);
  assert.deepEqual([(await send(app, humans[0].token, '/api/platform/access-shadow')).body.error.code, (await send(app, bot.token, '/api/platform/access-shadow')).body.error.code, (await send(app, null, '/api/platform/access-shadow')).status], ['NOT_ADMIN', 'FORBIDDEN', 401]);
  await db.run("UPDATE participants SET platform_role = 'admin' WHERE id = ?", rootId);
  const report = await send(open(), root.token, '/api/platform/access-shadow');
  assert.equal(report.status, 200);
  assert.deepEqual([report.body.enabled, Object.keys(report.body), report.body.checks], [true, ['enabled', 'since', 'checks', 'decisions', 'reconciled', 'differences', 'samples'], 1]);
  await db.run('DELETE FROM access_grants');
  const off = createApp({ db, config: { rateLimitPerMin: '1000000' } });
  if (!globalThis[Symbol.for('aigile.accessShadow')]) { // 全套測試開著比對跑時，關不掉
    assert.deepEqual((await send(off, root.token, '/api/platform/access-shadow')).body, { enabled: false });
    assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM access_grants')).n), 0);
  }
  console.log(`access-shadow-test: ${decisions} decisions and ${apiChecks} API responses matched; corrupted grants were caught`);
} finally {
  await db.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
