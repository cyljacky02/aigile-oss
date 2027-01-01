// 權限名單：負責人、唯讀、專案角色、跨專案角色。第一次載入怎麼從舊資料建立、壞掉的內容、快取多久、改到一半失敗、邀請帶進來的設定、誰因此能做什麼。
// 用法：node scripts/permission-lists-contract-test.js
import assert from 'node:assert/strict';
import { createApp } from '../src/core.ts';
import { dbStorage } from '../src/storage-db.ts';
import { contractKit } from './contract-kit.mjs';
import { appCaller } from './test-call.js';

const A = '預設專案', B = '第二專案', LISTS = ['cross_roles', 'project_leaders', 'project_roles', 'read_only'];
const { now } = Date; let ahead = 0; Date.now = () => now() + ahead; const later = ms => { ahead += ms; };
const kit = await contractKit('permission-lists'), { db, call, ok, fails, person, ai, note, outcomes } = kit;
const textOf = sql => String(sql.text ?? sql).replaceAll('"', '');

/** 另一台伺服器。reads：這段期間讀了哪幾份名單 */
function server() {
  let seen = [];
  const hook = { after: null }, spied = method => async (sql, ...args) => { const text = textOf(sql); if (/^\s*select/i.test(text)) for (const key of LISTS) if (text.includes(`'${key}'`) || JSON.stringify(args).includes(`"${key}"`)) seen.push(key); const result = await db[method](sql, ...args); await hook.after?.(text, args); return result; };
  const send = appCaller(createApp({ db: { ...db, get: spied('get'), all: spied('all'), query: spied('query') }, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0' } }));
  return { hook, call: (who, url, method, body) => send(who?.token, encodeURI(url), method, body), async reads(work) { seen = []; await work(); return [...new Set(seen)].sort(); } };
}
const list = async key => { const row = await db.get('SELECT value FROM app_settings WHERE key = ?', key); return row ? JSON.parse(row.value) : null; };
const put = (key, value) => db.run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, typeof value === 'string' ? value : JSON.stringify(value));
const drop = key => db.run('DELETE FROM app_settings WHERE key = ?', key);
const matrix = (who, changes, more = {}) => call(who, '/api/members/matrix', 'PUT', { changes, ...more });
const code = ({ status, body }) => (status < 300 ? 'ok' : body.error?.code ?? status);

try {
  const boss = await kit.signIn(await person('Boss', [A, B])), lead = await person('Lead', [A]), amy = await person('Amy', [A, B]), ben = await person('Ben', [A]), po = await person('Olive', [A]), sm = await person('Sam', [A]), out = await person('Omar', [A]), gone = await person('Gone', [A]), sys = await person('Sys', [A]);
  const bot = await ai(amy, 'Bot', [A]), poBot = await ai(boss, 'PoBot', [A]); const byId = Object.fromEntries([boss, lead, amy, ben, po, sm, out, gone, sys, bot, poBot].map(({ id, name }) => [id, name]));
  /** 名單裡的 id 換成名字，順序固定 */
  const named = value => JSON.parse(JSON.stringify(value ?? null, (key, inner) => (key === 'frozen' && inner ? '<time>' : Array.isArray(inner) ? inner.map(id => byId[id] ?? id).sort() : inner)).replace(/"(p_[^"]+|a_[^"]+|[a-z]+_[A-Za-z0-9_-]{8,})"/g, (all, id) => JSON.stringify(byId[id] ?? id)));
  const saved = async what => note(what, Object.fromEntries(await Promise.all(LISTS.map(async key => [key, named(await list(key))]))));

  // ---------- 第一次載入：從舊資料建立 ----------
  await db.run("UPDATE participants SET role = ' po ' WHERE id = ?", po.id); await db.run("UPDATE participants SET role_key = 'SM', role = 'x' WHERE id = ?", sm.id); await db.run("UPDATE participants SET role = 'PO' WHERE id IN (?, ?, ?)", out.id, gone.id, boss.id); await db.run("UPDATE participants SET role_key = 'PO' WHERE id = ?", poBot.id); await db.run("UPDATE participants SET kind = 'system', role = 'PO' WHERE id = ?", sys.id);
  await db.run("UPDATE participants SET role = '一二三四五六七八九十多的' WHERE id = ?", ben.id); await db.run("UPDATE participants SET status = 'disabled' WHERE id = ?", gone.id);
  await put('cross_roles', { add: [ben.id], remove: [out.id] }); await drop('project_roles');
  const first = server(); await first.call(boss, '/api/me'); await first.call(boss, '/api/projects'); await first.call(boss, '/api/roster');
  const cross = await list('cross_roles'); assert.deepEqual(named(cross.add), ['Ben', 'Boss', 'Olive', 'PoBot', 'Sam'], '舊的 PO、SM 寫成固定名單，移除過的、停用的不算'); assert.deepEqual(cross.remove, []); assert.match(cross.frozen, /^\d{4}-/);
  const titles = await list('project_roles'); assert.deepEqual(Object.fromEntries(Object.entries(titles).map(([id, roles]) => [byId[id], roles])), { Ben: { [A]: '一二三四五六七八九十' }, Olive: { [A]: 'po' }, Sam: { [A]: 'x' }, Omar: { [A]: 'PO' } }, '人的角色帶到他加入的專案；管理員、停用的、AI 不帶'); await saved('first load');
  // 只建一次：之後改了角色也不會再加
  await db.run("UPDATE participants SET role = 'PO' WHERE id = ?", amy.id); await server().call(boss, '/api/projects'); assert.deepEqual([await list('cross_roles'), await list('project_roles')], [cross, titles]);
  // 好幾台同時第一次載入：只留下一份
  await put('cross_roles', {}); await drop('project_roles'); const together = await Promise.all(Array.from({ length: 4 }, () => server().call(boss, '/api/projects'))); assert.deepEqual(together.map(code), ['ok', 'ok', 'ok', 'ok']); assert.deepEqual(named((await list('cross_roles')).add), ['Amy', 'Boss', 'Olive', 'Omar', 'PoBot', 'Sam']); assert.equal(Object.keys(await list('project_roles')).length, 5);
  await put('cross_roles', { add: [], remove: [], frozen: 'x' }); await put('project_roles', {});

  // ---------- 內容壞掉、是 null：當成空的，不會讓網站打不開 ----------
  for (const broken of ['{', 'null', '']) { for (const key of ['read_only', 'project_leaders', 'project_roles']) await put(key, broken); const it = server(); for (const url of ['/api/me', '/api/projects', '/api/roster', '/api/members/matrix']) note(`broken ${broken} ${url}`, code(await it.call(boss, url))); assert.equal(code(await it.call(amy, '/api/messages', 'POST', { project: A, text: 'hi', requestId: `broken${broken}` })), 'ok'); }
  for (const key of ['read_only', 'project_leaders', 'project_roles']) await put(key, {}); await put('cross_roles', '{'); await server().call(boss, '/api/projects'); assert.match((await list('cross_roles')).frozen, /^\d{4}-/); await put('cross_roles', { add: [], remove: [], frozen: 'x' });

  // ---------- 快取：十秒內用現有的，管理的動作一定讀最新的 ----------
  later(60_000); await kit.app.runScheduled?.({ force: false }); const one = server(), post = (who, n) => one.call(who, '/api/messages', 'POST', { project: A, text: 'hello', requestId: `c${n}` });
  assert.equal(code(await post(amy, 1)), 'ok'); await put('read_only', { [A]: [amy.id] }); assert.equal(code(await post(amy, 2)), 'ok', '十秒內不知道別台改了'); later(9_000); assert.equal(code(await post(amy, 3)), 'ok'); later(2_000); assert.equal(code(await post(amy, 4)), 'READ_ONLY'); assert.equal(code(await post(bot, 5)), 'READ_ONLY', 'AI 跟著主人');
  await put('read_only', {}); assert.equal(code(await post(amy, 6)), 'READ_ONLY'); later(11_000); assert.equal(code(await post(amy, 7)), 'ok');
  const rename = (who, name) => one.call(who, `/api/projects/${A}`, 'PATCH', { name }); assert.equal(code(await rename(lead, 'One')), 'NOT_ADMIN'); await put('project_leaders', { [A]: [lead.id] }); assert.equal(code(await rename(lead, 'One')), 'ok', '馬上看得到新的負責人');
  await put('read_only', { [A]: [lead.id] }); assert.equal(code(await rename(lead, 'Two')), 'READ_ONLY', '馬上看得到唯讀'); await put('read_only', {}); await put('project_leaders', {}); assert.equal(code(await rename(lead, 'Two')), 'READ_ONLY', '在所有專案都唯讀的人，先被用快取的那一關擋下'); later(11_000); assert.equal(code(await rename(lead, 'Two')), 'NOT_ADMIN'); await rename(boss, A);
  // 每一頁在快取還新、過期之後各讀哪幾份名單
  for (const url of ['/api/me', '/api/projects', '/api/roster', '/api/members/matrix', '/api/cards', '/api/messages?limit=1', '/api/inbox', '/api/my-ais']) { for (const page of ['/api/me', '/api/projects', '/api/roster']) await one.call(boss, page); const fresh = await one.reads(() => one.call(boss, url)); later(11_000); note(`lists read by ${url}`, { fresh, expired: await one.reads(() => one.call(boss, url)) }); }
  await one.call(boss, '/api/me'); assert.deepEqual(await one.reads(() => one.call(boss, '/api/me')), [], '十秒內不讀');

  // ---------- 改名單：馬上生效；失敗就整個回復 ----------
  later(60_000); const set = async (who, ...changes) => matrix(who, changes);
  assert.equal((await set(boss, { id: amy.id, readOnlyIn: [A] }, { id: lead.id, leaderOf: [A], projectRoles: { [A]: 'QA' } }, { id: ben.id, crossRole: true })).status, 200); await saved('changed');
  await ok(amy, '/api/me'); await fails(403, 'READ_ONLY', amy, '/api/messages', 'POST', { project: A, text: 'x', requestId: 'r1' }); await fails(403, 'READ_ONLY', bot, '/api/messages', 'POST', { project: A, text: 'x', requestId: 'r2' }); await ok(amy, '/api/messages', 'POST', { project: B, text: 'x', requestId: 'r3' }); await ok(ben, '/api/me'); await ok(lead, '/api/me');
  const before = await Promise.all(LISTS.map(list)), { batch, query } = db; let broke = 0; const fail = (text, args) => { if (/^\s*insert into project_events/i.test(text)) { broke++; throw new Error('disk full'); } };
  db.query = async (sql, args) => { fail(textOf(sql), args); return query(sql, args); }; db.batch = async (items, ...more) => { for (const [sql] of items) fail(textOf(sql)); return batch(items, ...more); };
  await fails(500, 'INTERNAL', boss, '/api/members/matrix', 'PUT', { changes: [{ id: amy.id, readOnlyIn: [] }, { id: lead.id, leaderOf: [] }, { id: ben.id, crossRole: false }] }); Object.assign(db, { batch, query }); assert.ok(broke);
  assert.deepEqual(await Promise.all(LISTS.map(list)), before); await fails(403, 'READ_ONLY', amy, '/api/messages', 'POST', { project: A, text: 'x', requestId: 'r4' }); await ok(lead, `/api/projects/${A}`, 'PATCH', { name: A }); outcomes('ok×13 READ_ONLY×2 ok×3 INTERNAL READ_ONLY ok');

  // ---------- 全部專案都是唯讀 ----------
  await set(boss, { id: amy.id, readOnlyIn: [A, B] }); await call(amy, '/api/me/login-code'); await call(amy, '/api/me'); await call(amy, '/api/messages?limit=1'); await call(amy, '/api/notifications/ack', 'POST', { ids: [] }); await call(amy, '/api/me/notices/read', 'POST', {}); await call(amy, '/api/me/prefs', 'PUT', {}); await call(amy, '/api/messages', 'POST', { project: 'all', text: 'x', requestId: 'v1' }); await call(amy, '/api/messages', 'POST', { text: 'x', requestId: 'v2' });
  await set(boss, { id: amy.id, readOnlyIn: [B] }); await call(amy, '/api/me/login-code'); await call(amy, '/api/me/prefs', 'PUT', {}); await call(amy, '/api/messages', 'POST', { project: 'all', text: 'x', requestId: 'v3' }); outcomes('ok READ_ONLY ok×2 INVALID_REQUEST×2 READ_ONLY×3 ok CODE_NOT_STORED INVALID_REQUEST READ_ONLY');
  // 管理員在名單裡也沒用；私人專案的唯讀成員不能從錯誤知道專案存在
  await put('read_only', { [A]: [boss.id], [B]: [amy.id, ben.id] }); later(11_000); await call(boss, '/api/messages', 'POST', { project: A, text: 'x', requestId: 'b1' }); await call(boss, '/api/me/prefs', 'PUT', {});
  await db.run("UPDATE projects SET visibility = 'private' WHERE id = ?", B); await db.run('UPDATE participants SET projects = ? WHERE id = ?', A, ben.id); await put('cross_roles', { add: [], remove: [], frozen: 'x' }); await put('people_ver', 'z'); await put('projects_ver', 'z'); later(61_000);
  await call(ben, '/api/messages', 'POST', { project: B, text: 'x', requestId: 'b2' }); await call(ben, '/api/docs', 'POST', { project: B, title: 'x', text: 'x' }); await db.run("UPDATE projects SET visibility = 'workspace' WHERE id = ?", B); await put('projects_ver', 'y'); later(61_000); outcomes('ok INVALID_REQUEST PROJECT_FORBIDDEN NOT_FOUND');

  // ---------- 誰是專案的什麼：管理、檢視、角色 ----------
  await put('read_only', { [A]: [amy.id], [B]: ['p_nobody'], nowhere: [amy.id] }); await put('project_leaders', { [A]: [lead.id, amy.id], [B]: [lead.id], nowhere: [lead.id] }); await put('project_roles', { [lead.id]: { [A]: 'QA', [B]: 'not there', nowhere: 'x' }, [amy.id]: { [B]: 'PG' } }); later(11_000);
  for (const who of [boss, lead, amy, ben, bot]) { await call(who, '/api/me'); await call(who, '/api/projects'); await call(who, '/api/roster'); await call(who, `/api/projects/${A}/code`, 'PUT', { code: 'bad code' }); for (const id of [A, B]) { await call(who, `/api/projects/${id}`, 'PATCH', { name: '' }); await call(who, `/api/projects/${id}/repo`, 'PUT', { url: 'not a link' }); } } await call(boss, '/api/members/matrix'); outcomes('ok×3 INVALID_REQUEST×5 ok×3 NOT_ADMIN INVALID_REQUEST×2 NOT_ADMIN INVALID_REQUEST ok×3 NOT_ADMIN READ_ONLY INVALID_REQUEST NOT_ADMIN×2 ok×3 NOT_ADMIN×5 ok×3 NOT_ADMIN FORBIDDEN×4 NOT_FOUND');

  // ---------- 邀請帶進來的設定 ----------
  for (const key of ['read_only', 'project_leaders', 'project_roles']) await put(key, {}); later(11_000);
  const invited = async (name, body, join = {}) => { const made = await ok(boss, '/api/invites', 'POST', { name, ...body }); const joined = await ok(null, '/api/auth/invite', 'POST', { token: made.token, name, ...join }); byId[joined.participant.participantId] = name; await saved(`invited ${name}`); return { id: joined.participant.participantId, name, token: joined.token }; };
  const ivy = await invited('Ivy', { projects: [A, B], roles: { [A]: ' QA ' }, readOnly: [B] }); await call(ivy, '/api/messages', 'POST', { project: A, text: 'x', requestId: 'i1' }); await call(ivy, '/api/messages', 'POST', { project: B, text: 'x', requestId: 'i2' });
  const jon = await invited('Jon', { projects: [A], role: 'Designer of things' }); assert.deepEqual((await list('project_roles'))[jon.id], { [A]: 'Designer o' }); await call(jon, '/api/me'); await invited('Kim', { projects: [B] });
  const liz = await invited('Liz', { projects: [{ project: A, role: 'admin', title: 'TL' }, { project: B, role: 'viewer' }] }); await call(liz, `/api/projects/${A}`, 'PATCH', { name: A }); await call(liz, '/api/messages', 'POST', { project: B, text: 'x', requestId: 'i3' }); await call(liz, `/api/projects/${B}`, 'PATCH', { name: B });
  // 名單裡原本的人都還在
  assert.deepEqual(named(await list('read_only')), { [A]: [], [B]: ['Ivy', 'Liz'] }); assert.deepEqual(named(await list('project_leaders'))[A], ['Liz']);
  // 名單在接受邀請的途中被改掉：不能蓋掉別人的，請他再試一次
  const made = await ok(boss, '/api/invites', 'POST', { name: 'Max', projects: [{ project: A, role: 'viewer' }] }); await put('read_only', { [B]: [ivy.id] }); const busy = server(); busy.hook.after = async (text, args) => { if (!/^\s*select/i.test(text) || !LISTS.slice(1).every(key => text.includes(`'${key}'`) || JSON.stringify(args).includes(`"${key}"`))) return; busy.hook.after = null; await put('project_leaders', { [A]: [lead.id] }); };
  const refused = await busy.call(null, '/api/auth/invite', 'POST', { token: made.token, name: 'Max' }); assert.equal(busy.hook.after, null, '有改到'); note('changed while accepting', { status: refused.status, code: code(refused) }); await saved('Max refused');
  assert.equal(refused.status, 409); assert.equal(await db.get("SELECT 1 FROM participants WHERE name = 'Max'") ?? null, null); await call(null, '/api/auth/invite', 'POST', { token: made.token, name: 'Max' }); byId[(await db.get("SELECT id FROM participants WHERE name = 'Max'")).id] = 'Max'; await saved('Max'); outcomes('ok×3 READ_ONLY ok×8 READ_ONLY×2 ok×2');
  // ---------- 名單的內容：誰看到什麼、還沒載入過的伺服器 ----------
  const roster = async who => Object.fromEntries((await server().call(who, '/api/roster')).body.members.map(({ name, memberships }) => [name, memberships.map(({ project, role, title }) => `${project === A ? 'A' : 'B'} ${role} ${title}`.trim())]));
  await put('read_only', { [A]: [amy.id] }); await put('project_leaders', { [A]: [lead.id] }); await put('project_roles', { [lead.id]: { [A]: 'QA' }, [bot.id]: { [A]: 'ignored' } }); const seen = await roster(boss);
  assert.deepEqual([seen.Lead, seen.Amy, seen.Bot], [['A admin QA'], ['A viewer', 'B member'], ['A viewer PG']]);
  await put('cross_roles', { add: [ben.id, gone.id, sys.id, out.id], remove: [out.id], frozen: 'x' }); assert.deepEqual((await server().call(boss, '/api/projects')).body.crossRoleIds.map(id => byId[id]), ['Ben'], '停用的、系統、移除的不算'); await put('cross_roles', { add: [], remove: [], frozen: 'x' });
  // 剛啟動、還沒讀過名單，也要擋
  assert.equal((await server().call(boss, `/api/projects/${A}/dm`, 'PUT', { on: true })).status, 200);
  const doc = { title: 'x', text: 'x', requestId: 'x' }; for (const [who, url, body] of [[bot, '/api/messages', { project: A, text: 'x', requestId: 'n1' }], [bot, `/api/projects/${A}/docs`, doc], [bot, '/api/cards', { project: A, title: 'x', requestId: 'n2' }], [amy, `/api/projects/${A}/docs`, doc], [amy, '/api/dm', { aiId: bot.id, text: 'x', requestId: 'n3' }], [amy, '/api/my-ais', { projects: [A], roleKey: 'PG', role: 'PG', name: 'New', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' }]]) assert.equal(code(await server().call(who, url, 'POST', body)), 'READ_ONLY', `${who.name} ${url}`);
  // 看不到的私人專案說找不到，不說唯讀
  await put('read_only', { [B]: [ben.id] }); await db.run("UPDATE projects SET visibility = 'private' WHERE id = ?", B); note('hidden project', await Promise.all([['/api/cards', { project: B, title: 'x', requestId: 'h1' }], [`/api/projects/${B}/docs`, doc]].map(async ([url, body]) => { const { status, body: got } = await server().call(ben, url, 'POST', body); assert.equal(status, 404, url); return got; }))); await db.run("UPDATE projects SET visibility = 'workspace' WHERE id = ?", B);
  // 存好之後才失敗：記憶體裡已經是新的，也要回到原本的
  await put('read_only', {}); const late = server(), say = n => late.call(amy, '/api/messages', 'POST', { project: A, text: 'x', requestId: `l${n}` }); assert.equal(code(await say(1)), 'ok'); late.hook.after = async text => { if (/from project_descriptions/i.test(text)) { late.hook.after = null; throw new Error('disk full'); } };
  await late.call(boss, '/api/members/matrix', 'PUT', { changes: [{ id: amy.id, readOnlyIn: [A] }] }).then(({ status }) => assert.equal(status, 500)); assert.equal(late.hook.after, null); assert.deepEqual(await list('read_only'), {}); assert.equal(code(await say(2)), 'ok', '沒存成就不能擋');
  // 改專案角色：別台伺服器要知道成員資料變了
  await put('people_ver', 'same'); await ok(boss, `/api/participants/${lead.id}/project-roles`, 'PUT', { roles: { [A]: 'Dev' } }); assert.notEqual((await db.get("SELECT value FROM app_settings WHERE key = 'people_ver'")).value, 'same'); assert.equal((await list('project_roles'))[lead.id][A], 'Dev');
  // 邀請：原本的人都還在；用的是現在的名單，不是記憶體裡的；途中封存的專案略過
  const invite = body => ok(boss, '/api/invites', 'POST', { name: body.name, projects: [A, B], ...body }), join = async ({ token }, name) => { const { participant } = await ok(null, '/api/auth/invite', 'POST', { token, name }); byId[participant.participantId] = name; return participant.participantId; };
  const nia = await invite({ name: 'Nia', roles: { [A]: 'Design', [B]: 'Design' }, readOnly: [A, B] }), oz = await invite({ name: 'Oz', projects: [{ project: A, role: 'viewer', title: 'Ops' }, { project: B, role: 'admin' }] });
  await ok(boss, '/api/me'); await put('read_only', { [A]: [ben.id] }); await put('project_roles', { [ben.id]: { [A]: 'Kept' } }); await put('project_leaders', { [A]: [ben.id] }); const niaId = await join(nia, 'Nia');
  assert.deepEqual([named(await list('read_only')), await list('project_roles')], [{ [A]: ['Ben', 'Nia'], [B]: ['Nia'] }, { [ben.id]: { [A]: 'Kept' }, [niaId]: { [A]: 'Design', [B]: 'Design' } }]);
  const ozId = await join(oz, 'Oz'); assert.deepEqual([named(await list('read_only')), named(await list('project_leaders')), (await list('project_roles'))[ozId], (await list('project_roles'))[ben.id]], [{ [A]: ['Ben', 'Nia', 'Oz'], [B]: ['Nia'] }, { [A]: ['Ben'], [B]: ['Oz'] }, { [A]: 'Ops' }, { [A]: 'Kept' }]);
  const pia = await invite({ name: 'Pia', roles: { [A]: 'QA', [B]: 'QA' }, readOnly: [A, B] }); await put('project_leaders', { [B]: [lead.id] }); await ok(boss, `/api/projects/${B}/archive`, 'POST', {}); const piaId = await join(pia, 'Pia'); assert.deepEqual([(await list('project_roles'))[piaId], (await list('read_only'))[B].includes(piaId)], [{ [A]: 'QA' }, false]);
  await fails(403, 'NOT_ADMIN', lead, `/api/projects/${B}/repo`, 'PUT', { url: '' }); outcomes('ok×9 NOT_ADMIN'); // 封存的專案，負責人不能再管
  await put('read_only', {}); await put('project_leaders', {}); await put('project_roles', {});
  // 角色太長、有換行
  for (const title of ['12345678901', 'a\nb', 5, null, '  ']) await call(boss, '/api/members/matrix', 'PUT', { changes: [{ id: lead.id, projectRoles: { [A]: title } }] }); await saved('titles'); outcomes('INVALID_REQUEST×2 ok×3');
  // 其他工作區的跨專案角色：離開、停用的人不算
  await kit.signIn(boss); const { id: team } = await ok(boss, '/api/workspaces', 'POST', { name: 'Team' }), inTeam = { ...boss, headers: { 'x-aigile-workspace': team } }, crossIn = async () => (await ok(inTeam, '/api/projects')).crossRoleIds.map(id => byId[id]).toSorted(); await db.run("INSERT INTO workspace_members (workspace_id, participant_id, role) VALUES (?, ?, 'member'), (?, ?, 'member')", team, amy.id, team, lead.id); await put(`workspace_cross:${team}:${amy.id}`, '1'); await put(`workspace_cross:${team}:${lead.id}`, '1'); await put(`workspace_cross:other:${ben.id}`, '1');
  assert.deepEqual(await crossIn(), ['Amy', 'Lead']); await db.run("UPDATE workspace_members SET role = 'removed' WHERE participant_id = ?", amy.id); assert.deepEqual(await crossIn(), ['Lead']); await db.run("UPDATE participants SET status = 'disabled' WHERE id = ?", lead.id); assert.deepEqual(await crossIn(), []);
  console.log('permission-lists-contract-test：全部通過');
} finally { await kit.close(); }
