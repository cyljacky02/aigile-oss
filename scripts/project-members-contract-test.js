// 專案成員：加入、移出、角色、唯讀、負責人、跨專案角色，和「成員與權限」一次存很多人。
// 用法：node scripts/project-members-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('project-members-contract', { peopleCheckMs: '1' });
const { db, call, ok, note, outcomes, person, ai, pushed, online } = kit;
const A = '預設專案', B = '第二專案', C = '第三專案';
try {
  await db.run('INSERT INTO projects (id, name, archived, created_at) VALUES (?, ?, 0, ?)', C, C, '2026-01-01T00:00:02.000Z');
  const boss = await person('Boss', [A, B, C]), lead = await person('Lead', [A, B]), amy = await person('Amy', [A, B]), ben = await person('Ben', [A]), viewer = await person('Viewer', [A]), fresh = await person('Fresh', []), po = await person('Po', [A, B, C]), other = await person('Other', [B]);
  const bot = await ai(amy, 'Bot', [A, B]), mini = await ai(amy, 'Mini', [A]), bens = await ai(ben, 'Bens', [A]);
  await db.run("INSERT INTO app_settings (key, value) VALUES ('cross_roles', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", JSON.stringify({ add: [po.id], remove: [], frozen: '2026-01-01T00:00:00.000Z' }));
  await db.run("INSERT INTO app_settings (key, value) VALUES ('people_ver', 'x'), ('projects_ver', 'x') ON CONFLICT (key) DO UPDATE SET value = 'y'"); await new Promise(done => setTimeout(done, 5));
  const secret = (await ok(boss, '/api/projects', 'POST', { name: 'Secret', visibility: 'private' })).id, old = (await ok(boss, '/api/projects', 'POST', { name: 'Old' })).id;
  await ok(boss, `/api/projects/${old}/archive`, 'POST'); online.push(boss.id, lead.id);
  const everyone = [lead, amy, viewer, fresh, bot, null];
  const matrix = (who, changes, more = {}) => call(who, '/api/members/matrix', 'PUT', { changes, ...more });
  let count = 0;
  const card = async (project, ownerId, status = '進行中') => { const made = await ok(boss, '/api/cards', 'POST', { project, title: `Card ${++count}`, requestId: `c${count}`, ownerId }); await db.run('UPDATE cards SET status = ? WHERE seq = ?', status, Number(made.legacyId.slice(2)) - 100); };
  const saved = async what => note(what, {
    people: await db.all('SELECT name, projects, version FROM participants ORDER BY rowid'), cards: await db.all('SELECT title, project, status, owner_id, version FROM cards ORDER BY seq'), log: await db.all('SELECT card_seq, by_id, via, text FROM card_log ORDER BY id'),
    settings: await db.all("SELECT key, value FROM app_settings WHERE key IN ('cross_roles', 'read_only', 'project_leaders', 'project_roles') ORDER BY key"), events: await db.all('SELECT project_id, actor_id, text FROM project_events ORDER BY id'), messages: await db.all('SELECT project, text FROM messages ORDER BY seq'),
  });
  const members = async (who, project) => call(who, `/api/projects/${project}/members`), member = (project, who) => `/api/projects/${project}/members${who ? `/${who.id ?? who}` : ''}`;
  await ok(boss, '/api/members/matrix', 'PUT', { changes: [{ id: lead.id, leaderOf: [A] }, { id: viewer.id, readOnlyIn: [A] }] });

  // ---------- 誰能做什麼 ----------
  for (const who of [boss, ...everyone]) for (const project of [A, B, secret, old, 'nope']) await members(who, project);
  const actions = project => [['PUT', `/api/participants/${ben.id}/projects`, { projects: [A, B] }], ['PUT', `/api/participants/${ben.id}/project-roles`, { roles: { [project]: 'QA' } }], ['PUT', member(project), { memberIds: [ben.id] }], ['POST', member(project), { participantId: fresh.id }],
    ['PUT', member(project, ben), { role: 'viewer' }], ['DELETE', member(project, ben), {}], ['PUT', '/api/members/matrix', { changes: [{ id: ben.id, projects: [A, B] }] }], ['PUT', '/api/members/matrix', { project, changes: [{ id: fresh.id, included: true }] }], ['PUT', '/api/members/matrix', { changes: [{ id: ben.id, crossRole: true }] }]];
  for (const who of everyone) for (const [method, url, body] of [...actions(B), ...actions(secret).slice(3, 6)]) await call(who, url, method, body);
  for (const project of [old, 'nope']) for (const [method, url, body] of actions(project).slice(2, 6)) await call(boss, url, method, body);
  await saved('nobody else may'); outcomes('ok×19 NOT_FOUND ok×2 NOT_FOUND PROJECT_FORBIDDEN NOT_FOUND ok×2 NOT_FOUND PROJECT_FORBIDDEN NOT_FOUND ok PROJECT_FORBIDDEN NOT_FOUND PROJECT_FORBIDDEN NOT_FOUND PROJECT_FORBIDDEN×2 NOT_FOUND PROJECT_FORBIDDEN NOT_FOUND ok×2 NOT_FOUND PROJECT_FORBIDDEN NOT_FOUND INVALID_TOKEN×5 NOT_ADMIN INVALID_REQUEST NOT_ADMIN×4 NOT_PROJECT_LEADER NOT_ADMIN NOT_PROJECT_LEADER NOT_FOUND×3 NOT_ADMIN INVALID_REQUEST NOT_ADMIN×7 NOT_FOUND×3 READ_ONLY×9 NOT_FOUND×3 NOT_ADMIN INVALID_REQUEST NOT_ADMIN×7 NOT_FOUND×3 NOT_ADMIN FORBIDDEN NOT_ADMIN FORBIDDEN×3 NOT_ADMIN×3 NOT_FOUND×3 INVALID_TOKEN×12 PROJECT_ARCHIVED×4 NOT_FOUND×4');

  // ---------- 一個人的專案 ----------
  await card(A, amy.id); await card(B, amy.id, '待確認'); await card(B, amy.id, '已完成'); await card(B, bot.id, '受阻'); await card(A, bot.id); await card(B, lead.id);
  const projects = (who, list, more = {}) => call(boss, `/api/participants/${who.id ?? who}/projects`, 'PUT', { projects: list, ...more });
  for (const list of [undefined, 'x', [], ['nope'], [old], [A, A]]) await projects(ben, list);
  await projects('nope', [A]); await projects(po, [A]); await projects(bens, [A, B]); await projects(bot, []);
  await ok(boss, `/api/participants/${amy.id}/project-roles`, 'PUT', { roles: { [A]: 'PG', [B]: 'QA' } });
  for (const dryRun of [true, false]) await projects(amy, [A], { dryRun }); // 她的 AI 跟著移出，卡片退回，角色清掉
  assert.deepEqual([await db.get('SELECT projects FROM participants WHERE id = ?', amy.id), await db.get('SELECT projects FROM participants WHERE id = ?', bot.id)].map(row => row.projects), [A, A]); assert.deepEqual((await db.all('SELECT owner_id FROM cards ORDER BY seq')).map(row => row.owner_id), [amy.id, null, amy.id, null, bot.id, lead.id]);
  await saved('one person'); outcomes('ok×6 INVALID_REQUEST×5 ok NOT_FOUND CROSS_ROLE_FIXED OWNER_NOT_IN_PROJECT INVALID_REQUEST ok×3'); await projects(amy, [A, B, C]); await projects(bot, [A, C]); await call(bot, '/api/me?brief=1');
  const twin = await person('Ben2', [B]); await db.run("UPDATE participants SET name = 'Ben' WHERE id = ?", twin.id); await db.run("UPDATE app_settings SET value = 'z' WHERE key = 'people_ver'"); await new Promise(done => setTimeout(done, 5));
  await projects(ben, [A, B]); await call(boss, member(B), 'POST', { participantId: ben.id }); await matrix(boss, [{ id: ben.id, crossRole: true }]); // 同名
  await matrix(boss, [{ id: ben.id, projects: [A, B] }, { id: twin.id, projects: [] }]); await matrix(boss, [{ id: ben.id, projects: [A] }]); // 一進一出可以

  // ---------- 角色 ----------
  const roles = (who, target, body) => call(who, `/api/participants/${target.id ?? target}/project-roles`, 'PUT', body);
  for (const body of [{}, { roles: [] }, { roles: { [B]: 'QA' } }, { roles: { [A]: 'x'.repeat(11) } }, { roles: { [A]: 'a\nb' } }, { roles: { [A]: ' QA ' } }, { roles: { [A]: 'QA' } }, { roles: { [A]: '' } }]) await roles(boss, ben, body);
  await roles(boss, bot, { roles: { [A]: 'QA' } }); await roles(ben, ben, { roles: { [A]: 'PG' } }); await roles(lead, ben, { roles: { [A]: 'UX' } }); await roles(lead, amy, { roles: { [B]: 'UX' } }); await roles(ben, amy, { roles: { [A]: 'UX' } });

  // ---------- 專案的成員 ----------
  const add = (who, project, body) => call(who, member(project), 'POST', body), edit = (who, project, target, body) => call(who, member(project, target), 'PUT', body), drop = (who, project, target, body = {}) => call(who, member(project, target), 'DELETE', body);
  for (const body of [{}, { participantIds: [] }, { participantIds: [5] }, { participantId: 'nope' }, { participantId: ben.id }, { participantId: fresh.id, role: 'x' }, { participantId: fresh.id, role: 'viewer' }, { participantIds: [other.id, other.id, po.id] }, { participantIds: [other.id], role: 'admin' }]) await add(lead, A, body);
  await add(boss, B, { participantId: mini.id }); await add(boss, B, { participantId: bens.id }); await add(boss, C, { participantId: bot.id, role: 'viewer' });
  for (const role of [undefined, 'x', 'admin', 'admin', 'viewer', 'member']) await edit(lead, A, other, { role });
  for (const role of ['viewer', 'admin']) for (const target of [boss, po, bot, 'nope', twin]) await edit(lead, A, target, { role });
  await edit(boss, A, po, { role: 'member' }); await edit(lead, A, lead, { role: 'viewer' }); await edit(lead, A, other, { role: 'member' }); // 負責人把自己改成唯讀，之後就不能管了
  await edit(boss, A, lead, { role: 'admin' }); await card(A, amy.id); await card(A, bot.id);
  for (const dryRun of [true, false]) await edit(lead, A, amy, { role: 'viewer', dryRun }); // 她和 AI 的卡退回
  await members(boss, A); await call(bot, '/api/messages', 'POST', { project: A, text: 'x', requestId: 'ro' }); await saved('read only'); outcomes('ok×4 NAME_TAKEN×3 ok×2 INVALID_REQUEST×5 ok×3 NOT_FOUND ok×2 NOT_PROJECT_LEADER×2 INVALID_REQUEST×3 NOT_FOUND ALREADY_MEMBER INVALID_REQUEST ok ALREADY_MEMBER ok×2 OWNER_NOT_IN_PROJECT ALREADY_MEMBER INVALID_REQUEST×2 ok×4 NOT_ADMIN ok INVALID_REQUEST NOT_FOUND NOT_MEMBER NOT_ADMIN ok INVALID_REQUEST NOT_FOUND NOT_MEMBER ok×2 READ_ONLY ok×6 READ_ONLY'); await edit(lead, A, amy, { role: 'member' });
  for (const target of [boss, lead, po, 'nope', twin]) await drop(lead, A, target);
  await card(A, amy.id); for (const dryRun of [true, false]) await drop(lead, A, amy, { dryRun }); await drop(lead, A, amy); await members(boss, A);
  pushed(); await add(lead, A, { participantId: amy.id }); note('pushed', pushed()); await add(boss, A, { participantId: bot.id }); await saved('members'); outcomes('ok NOT_ADMIN NOT_PROJECT_LEADER×2 NOT_FOUND NOT_MEMBER ok×3 NOT_MEMBER ok×3');

  // ---------- 整份名單 ----------
  const list = (memberIds, more = {}) => call(boss, member(B), 'PUT', { memberIds, ...more });
  await list('x'); await list([]); await list([lead.id, boss.id, po.id, amy.id], { dryRun: true }); await db.run("UPDATE participants SET projects = projects || ',' || ? WHERE id = ?", A, other.id); await list([boss.id, po.id, lead.id, ben.id]);
  const reload = async () => { await db.run("UPDATE app_settings SET value = value || 'x' WHERE key = 'people_ver'"); await new Promise(done => setTimeout(done, 5)); };
  await db.run('UPDATE participants SET projects = ? WHERE id IN (?, ?)', `${A},${B}`, mini.id, other.id); await reload();
  for (const dryRun of [true, false]) await list([boss.id, po.id, lead.id, ben.id, bens.id], { dryRun }); await members(boss, B); await saved('whole list'); outcomes('INVALID_REQUEST NEEDS_ONE_PROJECT×3 ok×3');

  // ---------- 成員與權限 ----------
  for (const changes of [undefined, 'x', [{ id: 'nope', projects: [A] }], [{ id: bot.id, projects: [] }], [{ id: bot.id, leaderOf: [A] }], [{ id: bot.id, readOnlyIn: [A] }], [{ id: bot.id, projectRoles: { [A]: 'QA' } }], [{ id: boss.id, crossRole: true }], [{ id: boss.id, crossRole: false }], [{ id: boss.id, readOnlyIn: [A] }], [{ id: lead.id, readOnlyIn: [A] }], [{ id: fresh.id, leaderOf: [B] }], [{ id: fresh.id, readOnlyIn: [B] }], [{ id: fresh.id, projectRoles: { [C]: 'QA' } }], [{ id: ben.id, leaderOf: [A], readOnlyIn: [A] }], []]) await matrix(boss, changes);
  await matrix(boss, [{ id: po.id, crossRole: false }]); await matrix(boss, [{ id: po.id, projects: [A] }]); await matrix(boss, [{ id: po.id, crossRole: true }]); await matrix(boss, [{ id: po.id, projects: [A] }]);
  await card(A, ben.id); await card(A, bens.id);
  const full = [{ id: fresh.id, projects: [A, B], leaderOf: [B], projectRoles: { [A]: 'PO', [B]: 'QA' } }, { id: ben.id, projects: [A], readOnlyIn: [A] }, { id: lead.id, projects: [A, B], leaderOf: [A, B] }];
  await matrix(boss, full, { dryRun: true }); await saved('dry run'); outcomes('INVALID_REQUEST×2 NOT_FOUND NEEDS_ONE_PROJECT INVALID_REQUEST×3 ok ADMIN_CROSS_ROLE INVALID_REQUEST×2 LEADER_NOT_MEMBER INVALID_REQUEST×3 ok×4 CROSS_ROLE_FIXED ok×3'); await matrix(boss, full);
  // 一次存的每一種都真的存進去了
  const setting = async key => JSON.parse((await db.get('SELECT value FROM app_settings WHERE key = ?', key)).value), projectsOf = async who => (await db.get('SELECT projects FROM participants WHERE id = ?', who.id)).projects;
  assert.deepEqual([await projectsOf(fresh), await projectsOf(ben)], [`${A},${B}`, A]);
  assert.deepEqual([(await setting('project_leaders'))[B].sort(), (await setting('read_only'))[A], (await setting('project_roles'))[fresh.id]], [[fresh.id, lead.id].sort(), [viewer.id, fresh.id, ben.id], { [A]: 'PO', [B]: 'QA' }]);
  assert.deepEqual((await db.all("SELECT status, owner_id FROM cards ORDER BY seq DESC LIMIT 2")).map(row => [row.status, row.owner_id]), [['待處理', null], ['待處理', null]], '唯讀的人和他的 AI，手上的卡退回');
  await saved('saved together'); outcomes('ok');
  await matrix(boss, [{ id: fresh.id, projects: [A] }, { id: ben.id, projects: [] }]); assert.ok(!(await setting('project_leaders'))[B].includes(fresh.id) && !(await setting('read_only'))[A].includes(ben.id)); assert.deepEqual((await setting('project_roles'))[fresh.id], { [A]: 'PO' }); await saved('leader and read only go too'); outcomes('ok');
  // 負責人只能動自己的專案
  await matrix(boss, [{ id: lead.id, leaderOf: [A] }]);
  for (const changes of [[{ id: ben.id, projects: [A] }], [{ id: amy.id, projects: [A, B] }], [{ id: boss.id, projects: [B, C] }], [{ id: lead.id, projects: [B] }], [{ id: ben.id, projects: [A], leaderOf: [A] }], [{ id: po.id, projects: [B] }], [{ id: ben.id, projectRoles: { [A]: 'UX' } }], [{ id: lead.id, projectRoles: { [B]: 'UX' } }], [{ id: other.id, readOnlyIn: [A, B] }], [{ id: ben.id, readOnlyIn: [A] }], [{ id: ben.id, projects: [] }]]) await matrix(lead, changes);
  for (const [project, changes] of [[A, [{ id: ben.id, included: true, readOnly: true }]], [A, [{ id: ben.id, included: false }]], [B, [{ id: ben.id, included: true }]], [5, []], ['nope', []], [A, [{ id: 'nope', included: true }]], [A, [null]]]) await matrix(lead, changes, { project });
  await saved('by the leader'); outcomes('ok×2 NOT_PROJECT_LEADER×5 ok NOT_PROJECT_LEADER×2 ok×4 NOT_ADMIN INVALID_REQUEST NOT_FOUND×2 INVALID_REQUEST');
  // 看不到的私人專案：不能加人進去，也不會被順手移出
  await db.run('UPDATE participants SET projects = projects || ? WHERE id IN (?, ?)', `,${secret}`, amy.id, bot.id); await db.run("UPDATE app_settings SET value = value || 'x' WHERE key = 'people_ver'"); await new Promise(done => setTimeout(done, 5));
  await ok(boss, '/api/members/matrix', 'PUT', { changes: [{ id: amy.id, leaderOf: [secret], readOnlyIn: [] }] });
  for (const changes of [[{ id: amy.id, projects: [A] }], [{ id: ben.id, projects: [A, secret] }], [{ id: ben.id, leaderOf: [secret] }], [{ id: ben.id, readOnlyIn: [secret] }], [{ id: amy.id, projectRoles: { [secret]: 'QA' } }]]) await matrix(lead, changes);
  // 移出 A 時，看不到的私人專案要留著
  const rest = (await projectsOf(amy)).split(',').filter(id => id !== A && id !== secret);
  await matrix(lead, [{ id: amy.id, projects: rest }]); assert.deepEqual((await projectsOf(amy)).split(',').sort(), [...rest, secret].sort()); assert.ok((await projectsOf(bot)).includes(secret));
  // 改 A 的權限，別的專案的負責人、唯讀照舊
  await ok(boss, '/api/members/matrix', 'PUT', { changes: [{ id: fresh.id, projects: [A, B, C], leaderOf: [B], readOnlyIn: [C] }] }); await ok(lead, member(A, fresh), 'PUT', { role: 'viewer' });
  assert.ok((await setting('project_leaders'))[B].includes(fresh.id)); const readOnly = await setting('read_only'); assert.deepEqual([A, B, C].map(id => readOnly[id].includes(fresh.id)), [true, false, true]);
  // 負責人不能動另一位管理員
  await db.run('UPDATE participants SET is_admin = 1, projects = ? WHERE id = ?', `${A},${B}`, other.id); await db.run('UPDATE participants SET is_admin = 1 WHERE id = ?', boss.id); await reload();
  await matrix(lead, [{ id: other.id, projects: [B] }]); await db.run('UPDATE participants SET is_admin = 0 WHERE id = ?', other.id); await reload();
  await saved('private project'); outcomes('ok NOT_PROJECT_LEADER NOT_FOUND×4 ok×3 NOT_PROJECT_LEADER');

  // ---------- 另一個工作區：只能設跨專案角色 ----------
  await kit.signIn(boss); const { id: team } = await ok(boss, '/api/workspaces', 'POST', { name: 'Team' }), inTeam = who => ({ ...who, name: `${who.name}@team`, headers: { 'x-aigile-workspace': team } }), chief = inTeam(boss);
  for (const who of [ben, amy]) await ok(chief, `/api/workspaces/${team}/members`, 'POST', { participantId: who.id });
  const plan = (await ok(chief, '/api/projects', 'POST', { name: 'Plan' })).id; await ok(chief, '/api/projects', 'POST', { name: 'Hidden', visibility: 'private' });
  for (const changes of [undefined, [], [{ id: ben.id }], [{ id: ben.id, crossRole: true, projects: [] }], [{ id: ben.id, crossRole: true }, { id: ben.id, crossRole: false }], [{ id: lead.id, crossRole: true }], [{ id: boss.id, crossRole: false }]]) await matrix(chief, changes);
  await matrix(inTeam(ben), [{ id: ben.id, crossRole: true }]); await matrix(chief, [{ id: ben.id, crossRole: true }, { id: amy.id, crossRole: true }]); await matrix(chief, [{ id: ben.id, crossRole: true }]); await matrix(chief, [{ id: amy.id, crossRole: false }]);
  await add(chief, plan, { participantId: lead.id }); await members(chief, plan); await call(chief, member(plan), 'PUT', { memberIds: [boss.id] });
  await saved('another workspace'); outcomes('ok×5 INVALID_REQUEST×5 NOT_FOUND ADMIN_CROSS_ROLE NOT_ADMIN ok×3 NOT_FOUND ok NEEDS_ONE_PROJECT'); note('cross', { settings: await db.all("SELECT key FROM app_settings WHERE key LIKE 'workspace_cross:%' ORDER BY rowid"), audit: await db.all("SELECT workspace_id, actor_id, target_id, detail FROM audit_log WHERE action = 'workspace.cross_role' ORDER BY seq") });
  assert.ok(count);
  console.log('project-members-contract-test：全部通過');
} finally {
  await kit.close();
}
