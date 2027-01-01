// 帳號和管理員：名冊、成員清單、離開、移出、停用、恢復、任免管理員、交接。預設工作區和另一個工作區都測。
// 用法：node scripts/accounts-contract-test.js
import assert from 'node:assert/strict';
import { keepSoFar } from '../src/request-transaction.ts';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('accounts-contract', { peopleCheckMs: '1' });
const { db, call, ok, fails, note, outcomes, person, ai, pushed, online } = kit;
/** 登入名稱用紀錄的行數取，先記一行才不會重複 */
const signIn = who => { note('sign in', who.name); return kit.signIn(who); };
const A = '預設專案', B = '第二專案', AT = '2026-01-01T00:00:00.000Z';
const add = async (table, row) => db.run(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`, ...Object.values(row));
const { batch: plainBatch } = db;
/** 檢查完到寫入之間，資料剛好被別人改掉 */
const interrupt = work => { db.batch = async (...args) => { db.batch = plainBatch; await work(); keepSoFar(); return plainBatch(...args); }; }; // 模擬別台伺服器剛好改了，所以這次被拒絕也要留著
try {
  const boss = await person('Boss', [A, B]), second = await person('Second', [A, B]), lead = await person('Lead', [A, B]), amy = await person('Amy', [A]), viewer = await person('Viewer', [A]), out = await person('Out', []), guest = await person('Guest', [A]);
  await ok(boss, '/api/members/matrix', 'PUT', { changes: [{ id: lead.id, leaderOf: [A] }, { id: viewer.id, readOnlyIn: [A] }] });
  const bot = await ai(amy, 'Bot', [A]), spare = await ai(amy, 'Spare', [A]);
  online.push(boss.id, second.id, amy.id);
  const everyone = { boss, second, lead, amy, viewer, out, bot, nobody: null };
  const touchPeople = () => db.run("UPDATE app_settings SET value = value || 'x' WHERE key = 'people_ver'");
  const set = async (who, columns) => { await db.run(`UPDATE participants SET ${Object.keys(columns).map(key => `${key} = ?`).join(', ')} WHERE id = ?`, ...Object.values(columns), who.id); await touchPeople(); };
  const saved = async what => note(what, {
    people: await db.all("SELECT name, status, is_admin, platform_role, projects, version, workspace_removed_at IS NOT NULL AS removed, token_expires_at = 1 AS expired, token LIKE 'h:%' AS hashed FROM participants ORDER BY rowid"),
    members: await db.all('SELECT m.workspace_id, p.name, m.role FROM workspace_members m JOIN participants p ON p.id = m.participant_id ORDER BY m.workspace_id, p.rowid'),
    audit: await db.all('SELECT workspace_id, project, actor_id, action, target_id, detail FROM audit_log ORDER BY seq'), notices: await db.all('SELECT p.name, n.kind, n.detail FROM account_notices n JOIN participants p ON p.id = n.participant_id ORDER BY n.rowid'),
    devices: await db.all('SELECT p.name, d.revoked_at IS NOT NULL AS revoked FROM devices d JOIN participants p ON p.id = d.participant_id ORDER BY d.rowid'), pairs: await db.all('SELECT p.name FROM pair_codes c JOIN participants p ON p.id = c.participant_id ORDER BY c.rowid'),
    requests: await db.all('SELECT workspace_id, name, status, decided_by, decided_reason FROM project_creation_requests ORDER BY rowid'), joins: await db.all('SELECT project, participant_id, status, reason, decided_by FROM join_requests ORDER BY rowid'),
    notifications: await db.all('SELECT id, status FROM notifications ORDER BY rowid'), cross: await db.all("SELECT key FROM app_settings WHERE key LIKE 'workspace_cross:%' ORDER BY rowid"),
  });
  const role = (who, id, level, body) => [who, `/api/participants/${id}/${level}-role`, 'PUT', body], act = (who, id, action) => [who, `/api/participants/${id}/${action}`, 'POST'];
  const lists = async () => { for (const who of Object.values(everyone)) for (const path of ['/api/roster', '/api/participants', `/api/participants?project=${A}`, '/api/participants/disabled']) await call(who, path); };

  // ---------- 誰能做什麼 ----------
  await lists();
  for (const who of [second, lead, amy, viewer, out, bot, null]) for (const args of [role(who, guest.id, 'workspace', { role: 'admin' }), role(who, guest.id, 'platform', { role: 'admin' }), act(who, guest.id, 'remove'), act(who, guest.id, 'disable'), act(who, guest.id, 'enable'), [who, '/api/admin/transfer', 'POST', { toId: guest.id }]]) await call(...args);
  await call(bot, '/api/leave', 'POST'); await call(null, '/api/leave', 'POST');
  await saved('nobody else may'); outcomes('ok×17 NOT_ADMIN ok×3 NOT_ADMIN ok×3 NOT_ADMIN ok×3 NOT_ADMIN ok×3 NOT_ADMIN ok×3 NOT_ADMIN INVALID_TOKEN×4 NOT_ADMIN×18 READ_ONLY×6 NOT_ADMIN×6 FORBIDDEN×2 NOT_ADMIN×3 FORBIDDEN INVALID_TOKEN×6 FORBIDDEN INVALID_TOKEN');
  // 還沒重新登入
  for (const args of [role(boss, second.id, 'workspace', { role: 'admin' }), role(boss, second.id, 'platform', { role: 'admin' }), act(boss, guest.id, 'disable'), [boss, '/api/admin/transfer', 'POST', { toId: second.id }]]) await call(...args);
  await signIn(boss);

  // ---------- 任免 ----------
  for (const level of ['workspace', 'platform']) {
    for (const body of [{}, { role: 'x' }, { role: level === 'platform' ? 'member' : 'none' }]) await call(...role(boss, second.id, level, body));
    for (const id of ['nope', bot.id]) await call(...role(boss, id, level, { role: 'admin' }));
    const off = level === 'platform' ? 'none' : 'member';
    for (const to of [off, 'admin', 'admin']) await call(...role(boss, second.id, level, { role: to }));
    await call(...role(boss, second.id, level, { role: off }));
    await call(...role(boss, boss.id, level, { role: off })); // 最後一位
  }
  await saved('roles'); outcomes('PASSWORD_REQUIRED×4 INVALID_REQUEST×3 NOT_FOUND×2 ok×4 LAST_WORKSPACE_ADMIN INVALID_REQUEST×3 NOT_FOUND×2 ok×4 LAST_PLATFORM_ADMIN');
  // 平台管理員不是工作區管理員時，也能任免工作區管理員；工作區管理員不能任免平台管理員
  await set(second, { is_admin: 1 }); await signIn(second);
  for (const args of [role(second, lead.id, 'platform', { role: 'admin' }), role(second, lead.id, 'workspace', { role: 'admin' }), role(second, lead.id, 'workspace', { role: 'member' }), act(second, guest.id, 'disable'), act(second, boss.id, 'remove')]) await call(...args);
  await set(second, { is_admin: 0, platform_role: 'admin' });
  for (const args of [role(second, lead.id, 'workspace', { role: 'admin' }), role(second, lead.id, 'workspace', { role: 'member' })]) await call(...args);
  await set(second, { platform_role: 'none' });
  // 剛好被別人改掉：不能改，也不能留下紀錄
  await set(second, { is_admin: 1, platform_role: 'admin' });
  interrupt(() => db.run('UPDATE participants SET is_admin = 0 WHERE id = ?', second.id)); await fails(409, 'LAST_WORKSPACE_ADMIN', ...role(boss, boss.id, 'workspace', { role: 'member' }));
  interrupt(() => db.run("UPDATE participants SET platform_role = 'none' WHERE id = ?", second.id)); await fails(409, 'LAST_PLATFORM_ADMIN', ...role(boss, boss.id, 'platform', { role: 'none' }));
  interrupt(() => db.run("UPDATE participants SET is_admin = 0, platform_role = 'none' WHERE id = ?", boss.id)); await fails(409, 'LAST_WORKSPACE_ADMIN', ...role(boss, lead.id, 'workspace', { role: 'admin' }));
  await set(boss, { is_admin: 1, platform_role: 'admin' });
  interrupt(() => db.run("UPDATE participants SET is_admin = 0, platform_role = 'none' WHERE id = ?", boss.id)); await fails(409, 'LAST_PLATFORM_ADMIN', ...role(boss, lead.id, 'platform', { role: 'admin' }));
  await set(boss, { is_admin: 1, platform_role: 'admin' });
  // 對象剛好被別人改了；別的管理員其實已經停用
  interrupt(() => db.run('UPDATE participants SET is_admin = 1 WHERE id = ?', lead.id)); await fails(409, 'LAST_WORKSPACE_ADMIN', ...role(boss, lead.id, 'workspace', { role: 'admin' }));
  interrupt(() => db.run("UPDATE participants SET platform_role = 'admin' WHERE id = ?", lead.id)); await fails(409, 'LAST_PLATFORM_ADMIN', ...role(boss, lead.id, 'platform', { role: 'admin' })); await set(lead, { is_admin: 0, platform_role: 'none' });
  await set(second, { is_admin: 1, platform_role: 'admin', status: 'disabled' });
  await fails(409, 'LAST_WORKSPACE_ADMIN', ...role(boss, boss.id, 'workspace', { role: 'member' })); await fails(409, 'LAST_PLATFORM_ADMIN', ...role(boss, boss.id, 'platform', { role: 'none' }));
  await set(second, { is_admin: 0, platform_role: 'none', status: 'active' }); await saved('raced'); outcomes('NOT_ADMIN ok×2 NOT_ADMIN×2 ok×2 LAST_WORKSPACE_ADMIN LAST_PLATFORM_ADMIN LAST_WORKSPACE_ADMIN LAST_PLATFORM_ADMIN LAST_WORKSPACE_ADMIN LAST_PLATFORM_ADMIN LAST_WORKSPACE_ADMIN LAST_PLATFORM_ADMIN');

  // ---------- 停用、恢復 ----------
  await signIn(amy); await signIn(guest);
  await add('pair_codes', { code: 'c1', participant_id: amy.id, expires_at: Date.now() + 1e9, created_at: Date.now() });
  await add('project_creation_requests', { id: 'pcr_1', workspace_id: 'default', requester_id: amy.id, request_id: 'r1', name: 'Wanted', spec: '{}', created_at: AT });
  for (const id of ['nope', bot.id, boss.id]) for (const action of ['disable', 'enable']) await call(...act(boss, id, action));
  await call(...act(boss, amy.id, 'enable')); pushed();
  await set(second, { platform_role: 'admin' }); interrupt(() => db.run("UPDATE participants SET platform_role = 'none' WHERE id = ?", boss.id)); await fails(409, 'ADMIN_REQUIRED', ...act(boss, amy.id, 'disable'));
  await set(boss, { platform_role: 'admin' }); await set(second, { platform_role: 'none' }); pushed();
  await ok(...act(boss, amy.id, 'disable')); note('pushed', pushed()); await call(...act(boss, amy.id, 'disable'));
  for (const who of [amy, bot, spare]) await call(who, '/api/me?brief=1');
  await saved('disabled'); outcomes('NOT_FOUND×4 SELF×2 ok ADMIN_REQUIRED ok×2 INVALID_TOKEN×3'); await lists();
  const twin = await person('Amy', [A]); await set(twin, { is_admin: 1 }); await call(...act(boss, amy.id, 'enable')); // 名字被用掉
  await set(twin, { name: 'Twin', is_admin: 0 });
  interrupt(() => db.run("UPDATE participants SET platform_role = 'none' WHERE id = ?", boss.id)); await fails(409, 'RECOVERY_CHANGED', ...act(boss, amy.id, 'enable')); await set(boss, { platform_role: 'admin' });
  interrupt(() => db.run("UPDATE participants SET status = 'active' WHERE id = ?", amy.id)); await fails(409, 'RECOVERY_CHANGED', ...act(boss, amy.id, 'enable')); await set(amy, { status: 'disabled' });
  await ok(...act(boss, amy.id, 'enable')); await saved('enabled'); outcomes('ok×7 NOT_ADMIN ok×3 NOT_ADMIN INVALID_TOKEN×4 ok×3 NOT_ADMIN ok×3 NOT_ADMIN INVALID_TOKEN×8 ok NAME_TAKEN RECOVERY_CHANGED×2 ok'); await call(amy, '/api/me?brief=1');
  await db.run('UPDATE devices SET revoked_at = NULL WHERE participant_id = ?', amy.id); // 當作他重新登入了
  // 不能停用最後一位管理員
  await set(second, { is_admin: 0, platform_role: 'admin' }); await signIn(second); await fails(409, 'ADMIN_REQUIRED', ...act(second, boss.id, 'disable'));
  await set(lead, { is_admin: 1 }); interrupt(() => db.run("UPDATE participants SET platform_role = 'none' WHERE id = ?", second.id)); await fails(409, 'ADMIN_REQUIRED', ...act(second, boss.id, 'disable'));
  await set(second, { platform_role: 'none' }); await set(lead, { is_admin: 0 }); await saved('admins stay'); outcomes('INVALID_TOKEN ADMIN_REQUIRED×2');

  // ---------- 交接 ----------
  for (const toId of [undefined, 'nope', bot.id, boss.id]) await call(boss, '/api/admin/transfer', 'POST', { toId });
  interrupt(() => db.run("UPDATE participants SET status = 'disabled' WHERE id = ?", second.id)); await fails(409, 'ADMIN_CHANGED', boss, '/api/admin/transfer', 'POST', { toId: second.id }); await set(second, { status: 'active' });
  interrupt(() => db.run("UPDATE participants SET is_admin = 0, platform_role = 'none' WHERE id = ?", boss.id)); await fails(409, 'ADMIN_CHANGED', boss, '/api/admin/transfer', 'POST', { toId: second.id }); await set(boss, { is_admin: 1, platform_role: 'admin' });
  await ok(boss, '/api/admin/transfer', 'POST', { toId: second.id }); await saved('handed over'); outcomes('NOT_FOUND×3 SAME_ADMIN ADMIN_CHANGED×2 ok'); await call(boss, '/api/roster');
  await set(second, { platform_role: 'none' }); await signIn(second); await ok(second, '/api/admin/transfer', 'POST', { toId: boss.id }); // 只有工作區管理員
  await set(boss, { platform_role: 'admin' }); await saved('handed back'); outcomes('ok×2');

  // ---------- 另一個工作區 ----------
  const { id: team } = await ok(boss, '/api/workspaces', 'POST', { name: 'Team' });
  const inTeam = who => ({ ...who, name: `${who.name}@team`, headers: { 'x-aigile-workspace': team } }), chief = inTeam(boss);
  for (const who of [second, amy, guest]) await ok(chief, `/api/workspaces/${team}/members`, 'POST', { participantId: who.id });
  const plan = (await ok(chief, '/api/projects', 'POST', { name: 'Plan' })).id;
  await db.run("UPDATE participants SET projects = projects || ',' || ? WHERE id IN (?, ?)", plan, amy.id, bot.id); await touchPeople();
  await ok(chief, '/api/members/matrix', 'PUT', { changes: [{ id: amy.id, crossRole: true }] });
  for (const who of [chief, inTeam(second), inTeam(amy), inTeam(bot), inTeam(lead)]) for (const path of ['/api/roster', '/api/participants']) await call(who, path);
  for (const who of [inTeam(amy), inTeam(second)]) for (const args of [role(who, guest.id, 'workspace', { role: 'admin' }), act(who, guest.id, 'remove')]) await call(...args);
  for (const id of ['nope', lead.id]) { await call(...role(chief, id, 'workspace', { role: 'admin' })); await call(...act(chief, id, 'remove')); }
  await call(...act(chief, boss.id, 'remove')); await call(chief, '/api/leave', 'POST'); await call(...role(chief, boss.id, 'workspace', { role: 'member' })); // 自己、最後一位
  for (const to of ['member', 'admin', 'admin']) await call(...role(chief, second.id, 'workspace', { role: to }));
  // 操作的人剛好被降級，或對象剛好被移出
  const member = (who, to) => db.run('UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND participant_id = ?', to, team, who.id), platformOff = () => db.run("UPDATE participants SET platform_role = 'none' WHERE id = ?", boss.id);
  const demoted = async () => { await platformOff(); await member(boss, 'member'); }, restored = async () => { await member(boss, 'admin'); await set(boss, { platform_role: 'admin' }); };
  interrupt(demoted); await fails(409, 'RECOVERY_CHANGED', ...role(chief, guest.id, 'workspace', { role: 'admin' })); await restored();
  interrupt(demoted); await fails(409, 'RECOVERY_CHANGED', ...act(chief, guest.id, 'remove')); await restored();
  interrupt(() => member(guest, 'removed')); await fails(409, 'RECOVERY_CHANGED', ...role(chief, guest.id, 'workspace', { role: 'admin' })); await member(guest, 'member');
  await call(...act(boss, boss.id, 'disable')); await set(lead, { platform_role: 'admin' }); await signIn(lead);
  interrupt(() => db.run("UPDATE workspace_members SET role = 'member' WHERE workspace_id = ? AND participant_id = ?", team, second.id)); await fails(409, 'RECOVERY_CHANGED', ...role(chief, boss.id, 'workspace', { role: 'member' }));
  await set(second, { is_admin: 1 }); await fails(409, 'ADMIN_REQUIRED', ...act(lead, boss.id, 'disable')); // 另一個工作區只剩他一位管理員
  await db.run("UPDATE workspace_members SET role = 'admin' WHERE workspace_id = ? AND participant_id = ?", team, second.id); await set(second, { is_admin: 0 }); await set(lead, { platform_role: 'none' });
  await saved('another workspace'); outcomes('ok×7 NOT_FOUND ok NOT_FOUND ok NOT_FOUND INVALID_TOKEN×2 NOT_FOUND×2 NOT_ADMIN×4 NOT_FOUND×4 SELF LAST_WORKSPACE_ADMIN×2 ok×3 RECOVERY_CHANGED×3 SELF RECOVERY_CHANGED ADMIN_REQUIRED');

  // ---------- 移出、離開 ----------
  const pending = async (id, who, project) => { await add('messages', { id: `msg_${id}`, author_id: boss.id, text: id, created_at: AT, project, workspace_id: project === plan ? team : 'default' }); await add('notifications', { id: `ntf_${id}`, recipient_id: who.id, message_id: `msg_${id}`, status: 'pending', reasons: '["mention"]', created_at: AT }); };
  const seed = async tag => { await pending(`${tag}home`, amy, A); await pending(`${tag}team`, amy, plan); await pending(`${tag}bot`, bot, A); await pending(`${tag}other`, second, A);
    for (const [workspace, project] of [['default', B], [team, plan]]) { await add('project_creation_requests', { id: `pcr_${tag}${workspace === team ? 'team' : 'home'}`, workspace_id: workspace, requester_id: amy.id, request_id: `r${tag}${project}`, name: `W${tag}`, spec: '{}', created_at: AT }); await add('join_requests', { id: `join_${tag}${workspace === team ? 'team' : 'home'}`, project, participant_id: amy.id, created_at: AT }); } };
  await seed('a'); pushed();
  interrupt(() => db.run("UPDATE workspace_members SET role = 'removed' WHERE workspace_id = ? AND participant_id = ?", team, amy.id)); await fails(409, 'RECOVERY_CHANGED', ...act(chief, amy.id, 'remove')); await db.run("UPDATE workspace_members SET role = 'member' WHERE workspace_id = ? AND participant_id = ?", team, amy.id);
  await ok(...act(chief, amy.id, 'remove')); await ok(...act(chief, amy.id, 'remove')); note('pushed', pushed()); await saved('removed from the team'); outcomes('RECOVERY_CHANGED ok×2'); await call(chief, '/api/roster'); await call(inTeam(amy), '/api/me?brief=1');
  await ok(chief, `/api/workspaces/${team}/members`, 'POST', { participantId: amy.id });
  await call(...act(boss, amy.id, 'remove')); await call(...act(boss, amy.id, 'remove')); await saved('removed from home'); outcomes('ok NOT_FOUND ok×3'); await call(boss, '/api/roster'); await call(amy, '/api/me?brief=1'); await call(inTeam(amy), '/api/me?brief=1');
  // 操作的人剛好不是管理員了；離開的人剛好被停用
  await set(second, { is_admin: 1 }); interrupt(() => db.run("UPDATE participants SET is_admin = 0, platform_role = 'none' WHERE id = ?", boss.id)); await fails(409, 'RECOVERY_CHANGED', ...act(boss, viewer.id, 'remove'));
  await set(boss, { is_admin: 1, platform_role: 'admin' }); await set(second, { is_admin: 0 }); await signIn(guest);
  interrupt(() => db.run("UPDATE participants SET status = 'disabled' WHERE id = ?", guest.id)); await fails(409, 'RECOVERY_CHANGED', guest, '/api/leave', 'POST'); await set(guest, { status: 'active' });
  // 還屬於別的工作區就不登出
  const signedIn = async who => Number((await db.get('SELECT COUNT(*) AS n FROM devices WHERE participant_id = ? AND revoked_at IS NULL', who.id)).n);
  const staying = await person('Staying', []); await signIn(staying); await ok(chief, `/api/workspaces/${team}/members`, 'POST', { participantId: staying.id }); await ok(staying, '/api/leave', 'POST'); assert.ok(await signedIn(staying));
  await ok(inTeam(guest), '/api/leave', 'POST'); await ok(guest, '/api/leave', 'POST'); assert.equal(await signedIn(guest), 0); await call(guest, '/api/me?brief=1'); // 不屬於任何工作區：裝置登出
  await call(boss, '/api/leave', 'POST'); await set(boss, { is_admin: 1 }); await call(...act(second, boss.id, 'remove'));
  await set(second, { is_admin: 1 }); interrupt(() => db.run('UPDATE participants SET is_admin = 0 WHERE id = ?', second.id)); await fails(409, 'RECOVERY_CHANGED', boss, '/api/leave', 'POST');
  await set(second, { is_admin: 1 }); await ok(boss, '/api/leave', 'POST'); await saved('left'); outcomes('ok NOT_FOUND ok RECOVERY_CHANGED×2 ok×5 INVALID_TOKEN LAST_WORKSPACE_ADMIN NOT_ADMIN RECOVERY_CHANGED ok'); await lists();
  // 沒有人標成管理員：最早加入的那位
  await db.run('UPDATE participants SET is_admin = 0'); await touchPeople(); await lists();
  assert.ok(twin);
  outcomes('ok×7 NOT_ADMIN ok×3 NOT_ADMIN NOT_FOUND×4 ok×3 NOT_ADMIN ok×3 NOT_ADMIN INVALID_TOKEN×8 ok×7 NOT_ADMIN ok×3 NOT_ADMIN NOT_FOUND×4 ok×3 NOT_ADMIN ok×3 NOT_ADMIN INVALID_TOKEN×8');
  console.log('accounts-contract-test：全部通過');
} finally {
  db.batch = plainBatch;
  await kit.close();
}
