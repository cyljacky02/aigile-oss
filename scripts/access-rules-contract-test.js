// 誰是管理員、看得到誰、能不能管理，以及請求大小、MCP 的工作區、排程和即時通知的時機：core 接起來的規則裡，別的測試沒碰到的。
// 用法：node scripts/access-rules-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';
import { createApp } from '../src/core.ts';
import { dbStorage } from '../src/storage-db.ts';
import { appCaller } from './test-call.js';

const A = '預設專案', B = '第二專案', AT = '2026-01-01T00:00:00.000Z';
const RealDate = Date; let clock = RealDate.now();
globalThis.Date = class extends RealDate { constructor(...args) { if (args.length) super(...args); else super(clock); } static now() { return clock; } };
const kit = await contractKit('access-rules', { peopleCheckMs: '1', projectsCheckMs: '1' }), { db, person, ai, call, ok, fails } = kit;
/** 直接改了資料庫：讓成員、專案、權限名單的快取都重讀 */
async function refresh() {
  await db.run("INSERT INTO app_settings (key, value) VALUES ('people_ver', 'x'), ('projects_ver', 'x') ON CONFLICT (key) DO UPDATE SET value = app_settings.value || 'x'");
  clock += 15_000;
}
const set = async (who, values) => { const names = Object.keys(values); await db.run(`UPDATE participants SET ${names.map(name => `${name} = ?`).join(', ')} WHERE id = ?`, ...Object.values(values), who.id); };
const setting = (key, value) => db.run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
const addProject = (id, more = {}) => { const row = { id, name: id, created_at: AT, ...more }, names = Object.keys(row); return db.run(`INSERT INTO projects (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`, ...Object.values(row)); };
const people = async who => (await ok(who, '/api/participants')).items;

try {
  const boss = await person('Boss', [A, B]), amy = await person('Amy', [A, B]), ben = await person('Ben', [A]), cat = await person('Cat', [A]);
  const bot = await ai(amy, 'Bot', [A]);

  // ---------- 誰是管理員 ----------
  /** 能改群組名稱的人 */
  async function admins() {
    const found = [];
    for (const who of [boss, amy, ben, bot]) { const { status, body } = await call(who, '/api/group', 'PUT', { name: 'Team' }); if (status === 200) found.push(who.name); else assert.equal(body.error.code, 'NOT_ADMIN', who.name); }
    return found;
  }
  assert.deepEqual(await admins(), ['Boss']);
  await db.run('UPDATE participants SET is_admin = 0, platform_role = \'none\''); await set(amy, { created_at: '2025-01-01T00:00:00.000Z' }); await refresh();
  assert.deepEqual(await admins(), ['Amy'], '都沒有標記：最早加入的那一位');
  await set(bot, { is_admin: 1, platform_role: 'admin' }); await refresh();
  assert.deepEqual(await admins(), ['Amy'], 'AI 有標記也不算');
  await set(ben, { is_admin: 1, status: 'disabled' }); await refresh();
  const disabled = await call(ben, '/api/me'); assert.equal(disabled.status, 401);
  assert.equal((await call(amy, '/api/group', 'PUT', { name: 'Team' })).status, 200, '停用的管理員不算，還是退回最早加入的');
  await set(ben, { status: 'active', workspace_removed_at: AT }); await refresh();
  assert.equal((await call(amy, '/api/group', 'PUT', { name: 'Team' })).status, 200, '離開的管理員不算');
  await set(ben, { is_admin: 0, workspace_removed_at: null }); await set(bot, { is_admin: 0, platform_role: 'none' }); await set(boss, { is_admin: 1, platform_role: 'admin' }); await refresh();
  assert.deepEqual(await admins(), ['Boss']);

  // ---------- 看得到誰 ----------
  const newt = await person('Newt', []), po = await person('Po', [B]);
  await refresh();
  const names = async who => (await people(who)).map(({ name }) => name).sort().join(' ');
  const plain = await names(cat); assert.ok(!/Newt|Po\b/.test(plain), `不是負責人，看不到還沒有專案的人和別的專案的人：${plain}`);
  await setting('project_leaders', { [A]: [ben.id] }); await setting('cross_roles', { add: [po.id], remove: [], frozen: AT }); await refresh();
  assert.match(await names(ben), /Newt/, '負責人看得到還沒有專案的人'); assert.match(await names(cat), /Po/, '有跨專案角色的人，不同專案也看得到'); assert.doesNotMatch(await names(cat), /Newt/);

  // ---------- 能不能管理 ----------
  const manages = async (who, project = A) => (await ok(who, '/api/projects')).items.find(({ id }) => id === project)?.canManage;
  assert.deepEqual([await manages(ben), await manages(cat), await manages(boss)], [true, false, true]);
  await setting('read_only', { [A]: [ben.id] }); await refresh();
  assert.equal(await manages(ben), false, '唯讀的負責人不能管理');
  await setting('read_only', {}); await setting('project_leaders', { [A]: [ben.id, bot.id], [B]: [ben.id] }); await refresh();
  assert.equal(await manages(ben), true); assert.notEqual(await manages(ben, B), true, '不在專案裡的負責人不能管理');
  assert.equal((await ok(bot, `/api/projects/${A}/statuses`)).canManage, false, '名單裡有 AI 也不能管理');
  await fails(403, 'FORBIDDEN', bot, `/api/projects/${A}/kb/settings`, 'PUT', { aiId: null });

  // ---------- 別的工作區的專案 ----------
  await db.run("INSERT INTO workspaces (id, name) VALUES ('ws_team', 'Team')");
  await addProject('prj_team', { workspace_id: 'ws_team' }); await addProject('prj_old', { archived: 1 });
  await set(bot, { projects: [A, 'prj_team'].join(',') }); await refresh();
  assert.deepEqual((await people(boss)).find(({ name }) => name === 'Bot').projects, [A], 'AI 只算自己工作區的專案');
  const shared = await call(boss, '/api/admin/model-connections'); assert.equal(shared.status, 200, JSON.stringify(shared.body));
  assert.ok(!JSON.stringify(shared.body).includes('prj_team'), '雲端模型的總覽沒有別的工作區的專案');
  await db.run("INSERT INTO cards (uid, title, project, created_by, created_at, updated_at, status) VALUES ('uid_old', 'Old card', 'prj_old', ?, ?, ?, '待處理')", amy.id, AT, AT);
  await set(boss, { projects: A }); await refresh();
  assert.ok(!JSON.stringify(await ok({ ...boss, headers: { 'x-aigile-also': 'prj_old' } }, '/api/cards')).includes('Old card'), '正開著的專案封存了，就不列');

  // ---------- 新專案自動加入有跨專案角色的人 ----------
  const gone = await person('Gone', [A]); await setting('cross_roles', { add: [po.id, gone.id], remove: [], frozen: AT }); await set(gone, { workspace_removed_at: AT }); await refresh();
  await ok(boss, '/api/projects', 'POST', { name: 'Fresh' }); await refresh();
  const joined = await db.all("SELECT name, projects FROM participants WHERE projects LIKE '%prj_%'"), { id: fresh } = await db.get("SELECT id FROM projects WHERE name = 'Fresh'");
  assert.deepEqual(joined.filter(row => row.projects.includes(fresh)).map(row => row.name).sort(), ['Boss', 'Po'], '離開的人不會被加進去');

  // ---------- 大小 ----------
  await ok(boss, '/api/messages?limit=100'); await fails(400, 'INVALID_REQUEST', boss, '/api/messages?limit=101'); await fails(400, 'INVALID_REQUEST', boss, '/api/messages?limit=0');
  await fails(413, 'PAYLOAD_TOO_LARGE', { ...boss, headers: { 'content-length': '999999999' } }, '/api/messages', 'POST', { text: 'x' });
  const rpc = (who, more = {}) => call(who, '/api/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/list', ...more });
  const big = await rpc(bot, { extra: 'x'.repeat(256 * 1024) }); assert.deepEqual([big.status, big.body.error.code], [413, -32600]);

  // ---------- MCP 的工作區 ----------
  assert.equal((await rpc(bot)).status, 200); assert.equal((await rpc({ ...bot, headers: { 'x-aigile-workspace': 'ws_team' } })).status, 404, 'AI 不能換到別的工作區');

  // ---------- 排程：其他工作區沒開放寫入就不清 ----------
  const expired = (id, workspace) => db.run('INSERT INTO messages (id, author_id, text, workspace_id, created_at, deleted_at, deleted_by, purge_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', id, boss.id, 'expired', workspace, AT, AT, boss.id, AT);
  await expired('msg_home', 'default'); await expired('msg_team', 'ws_team');
  const textOf = async id => (await db.get('SELECT text FROM messages WHERE id = ?', id)).text;
  const closed = createApp({ db, storage: dbStorage(db), docText: '', config: {}, workspaceDeployment: { selection: false, claimActivation: null } });
  await closed.runScheduled({ force: true }); assert.deepEqual([await textOf('msg_home'), await textOf('msg_team')], ['', 'expired']);

  // ---------- 即時通知：提交之後才推 ----------
  const seen = []; // 推的當下，別條連線讀不讀得到那則訊息
  const watching = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', teamCacheMs: '0' }, live: { connectedIds: () => [amy.id], dropPerson() {}, size: () => 1, lastEventAt: () => null,
    toPeople(ids, type, data) { if (type === 'message') seen.push(db.pool.query('SELECT 1 FROM messages WHERE id = $1', [data.id]).then(({ rows }) => rows.length)); } } });
  const sent = await appCaller(watching)(boss.token, '/api/messages', 'POST', { project: A, text: 'hello', requestId: 'live-order', recipientIds: [amy.id] }); assert.equal(sent.status, 201, sent.text);
  await watching.flushBells(); await watching.flushBackground(); for (let i = 0; i < 50 && !seen.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(await Promise.all(seen), [1]); void newt;
} finally { await kit.close(); }
console.log('access-rules-contract-test：全部通過');
