// 重設登入：等於能接管別人的帳號，所以誰能重設誰要完全固定。名冊上的按鈕、發連結、用連結，三個地方的判斷要一致。
// 用法：node scripts/reset-login-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const A = '預設專案', MINUTE = 60_000, DAY = 86_400_000, PASS = 'correct horse';
const { now } = Date; let ahead = 0; Date.now = () => now() + ahead; const later = ms => { ahead += ms; };
const kit = await contractKit('reset-login', { peopleCheckMs: '1', authFailLimit: '100000' }), { db, call, ok, person, ai } = kit;
const said = ({ status, body }) => (status < 300 ? 'ok' : `${status} ${body.error.code}`), set = ({ id }, column, value) => db.run(`UPDATE participants SET ${column} = ? WHERE id = ?`, value, id);
const refresh = async () => { await db.run("UPDATE app_settings SET value = value || 'x' WHERE key IN ('people_ver', 'projects_ver')"); await new Promise(done => setTimeout(done, 5)); };
const reset = (who, target, body = {}) => call(who, `/api/participants/${target.id}/reset-login`, 'POST', body), peek = async token => (await call(null, '/api/auth/invite/peek', 'POST', { token })).body, use = (token, body = {}) => call(null, '/api/auth/invite', 'POST', { token, ...body });

try {
  const boss = await kit.signIn(await person('Boss', [A])), admin = await person('Admin', [A]), amy = await person('Amy', [A]), ben = await person('Ben', [A]), multi = await person('Multi', [A]), company = await person('Company', [A]), other = await person('OtherAdmin', [A]), bot = await ai(amy, 'Bot', [A]);
  await set(admin, 'is_admin', 1); await set(other, 'is_admin', 1); const { id: team } = await ok(boss, '/api/workspaces', 'POST', { name: 'Team' }), { id: third } = await ok(boss, '/api/workspaces', 'POST', { name: 'Third' }), inTeam = who => ({ ...who, headers: { 'x-aigile-workspace': team } });
  /** 帳號屬於 Team 的人 */
  const local = async (name, role = 'member') => { const one = await person(name, []); await set(one, 'workspace_id', team); await db.run('INSERT INTO workspace_members (workspace_id, participant_id, role) VALUES (?, ?, ?)', team, one.id, role); return one; }, join = ({ id }, workspace, role = 'member') => db.run('INSERT INTO workspace_members (workspace_id, participant_id, role) VALUES (?, ?, ?) ON CONFLICT (workspace_id, participant_id) DO UPDATE SET role = excluded.role', workspace, id, role);
  const lead = await local('TeamAdmin', 'admin'), tess = await local('Tess'), second = await local('TeamAdmin2', 'admin'), both = await local('Both'); await join(both, third); await join(multi, team); await db.run("INSERT INTO directory_identities (scope, directory_id, participant_id, display_name, confirmed_at) VALUES ('s', 'd1', ?, 'Company', ?)", company.id, Date.now()); await refresh();

  // ---------- 誰能重設誰 ----------
  const everyone = { boss, admin, other, amy, ben, multi, company, bot, lead, tess, second, both, nobody: { id: 'p_nobody' } };
  /** 名冊說能重設的人；真的發連結的結果要一樣 */
  async function matrix(who) {
    const roster = await call(who, '/api/roster'), shown = roster.status < 300 ? roster.body.members.filter(({ canResetLogin }) => canResetLogin).map(({ participantId }) => participantId) : [], result = {};
    for (const [name, target] of Object.entries(everyone)) {
      if (target.id === who.id && who.deviceOnly) continue;
      const before = await db.get('SELECT token FROM participants WHERE id = ?', target.id), devices = await db.all('SELECT * FROM devices WHERE participant_id = ?', target.id), credentials = await db.all('SELECT * FROM credentials WHERE participant_id = ?', target.id), answer = said(await reset(who, target)); (result[answer] ??= []).push(name);
      if (answer === 'ok') { await db.run('UPDATE participants SET token = ? WHERE id = ?', before.token, target.id); for (const { id, revoked_at } of devices) await db.run('UPDATE devices SET revoked_at = ? WHERE id = ?', revoked_at, id); for (const row of credentials) await db.run('INSERT INTO credentials (participant_id, username, pwd_hash, updated_at) VALUES (?, ?, ?, ?)', row.participant_id, row.username, row.pwd_hash, row.updated_at); await refresh(); }
      else assert.equal((await db.get('SELECT token FROM participants WHERE id = ?', target.id))?.token, before?.token, `${name} 沒被動到`);
      if (roster.status < 300) assert.equal(shown.includes(target.id), answer === 'ok', `${who.name} → ${name}：名冊和實際要一樣`);
    }
    return result;
  }
  const HOME = '400 RESET_SELF', NO = '403 NOT_ADMIN', GONE = '404 NOT_FOUND';
  assert.deepEqual(await matrix(boss), { [HOME]: ['boss'], ok: ['admin', 'other', 'amy', 'ben', 'multi'], [NO]: ['company'], [GONE]: ['bot', 'lead', 'tess', 'second', 'both', 'nobody'] }, '平台管理員在預設工作區');
  assert.deepEqual(await matrix(admin), { [NO]: ['boss', 'multi', 'company'], [HOME]: ['admin'], ok: ['other', 'amy', 'ben'], [GONE]: ['bot', 'lead', 'tess', 'second', 'both', 'nobody'] }, '工作區管理員：不能動平台管理員、也在別區的人');
  assert.deepEqual(await matrix(amy), { [NO]: Object.keys(everyone) }, '一般成員都不行'); assert.deepEqual(await matrix(bot), { '403 FORBIDDEN': Object.keys(everyone) });
  assert.deepEqual(await matrix(inTeam(boss)), { [HOME]: ['boss'], [GONE]: ['admin', 'other', 'amy', 'ben', 'company', 'bot', 'nobody'], ok: ['multi', 'lead', 'tess', 'second', 'both'] }, '平台管理員在 Team'); assert.deepEqual(await matrix(inTeam(lead)), { [NO]: ['boss', 'multi', 'both'], [GONE]: ['admin', 'other', 'amy', 'ben', 'company', 'bot', 'nobody'], [HOME]: ['lead'], ok: ['tess', 'second'] }, 'Team 管理員：帳號屬於這區、而且只在這區的人'); assert.deepEqual(await matrix(inTeam(tess)), { [NO]: Object.keys(everyone) });
  // 停用、被移出的人
  const only = async (who, target) => said(await reset(who, target)); await set(ben, 'status', 'disabled'); await refresh(); assert.equal(await only(boss, ben), GONE); await set(ben, 'status', 'active'); await set(ben, 'workspace_removed_at', 1); await refresh(); assert.equal(await only(boss, ben), GONE); await set(ben, 'workspace_removed_at', null); await join(tess, team, 'removed'); await refresh(); assert.equal(await only(inTeam(lead), tess), GONE); await join(tess, team); await join(both, third, 'removed'); await refresh(); assert.equal(await only(inTeam(lead), both), 'ok', '離開別區之後就可以'); await join(both, third); await refresh();
  // 舊備份沒有標管理員：最早加入的人算
  await db.run('UPDATE participants SET is_admin = 0, platform_role = ?', 'none'); await refresh(); assert.equal(await only(boss, amy), 'ok'); assert.equal(await only(admin, amy), NO); await set(boss, 'is_admin', 1); await set(admin, 'is_admin', 1); await set(other, 'is_admin', 1); await set(boss, 'platform_role', 'admin'); await refresh();

  // ---------- 重設會做什麼 ----------
  const code = async who => { const token = `code-${who.name}-${Math.random()}`; const { hashOf } = await import('./test-token.js'); await db.run('UPDATE participants SET token = ? WHERE id = ?', hashOf(token), who.id); return { ...who, token }; }, amyCode = await code(amy); await refresh(); await ok(amyCode, '/api/me/password', 'PUT', { username: 'amy1', newPassword: PASS }); const amyPhone = { ...amy, token: (await ok(null, '/api/auth/password', 'POST', { username: 'amy1', password: PASS })).token }; await ok(amyPhone, '/api/devices/pair-code', 'POST', {}); await db.run("INSERT INTO app_settings (key, value) VALUES (?, '1')", `relogin:${amy.id}`);
  const link = await ok(admin, `/api/participants/${amy.id}/reset-login`, 'POST', { ttl: '1h' }); assert.deepEqual([link.invite.kind, link.invite.name, link.invite.ttl, link.invite.status, link.url], ['reset', 'Amy', '1h', '有效', `http://localhost/invite/${link.token}`]); const left = async table => Number((await db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE participant_id = ?`, amy.id)).n); assert.deepEqual([said(await call(amyCode, '/api/me')), said(await call(amyPhone, '/api/me')), said(await call(null, '/api/auth/password', 'POST', { username: 'amy1', password: PASS })), await left('credentials'), await left('pair_codes'), await db.get('SELECT 1 AS x FROM app_settings WHERE key = ?', `relogin:${amy.id}`) ?? null], ['401 INVALID_TOKEN', '401 INVALID_TOKEN', '400 LOGIN_FAILED', 0, 0, null], '所有登入都失效'); assert.equal(said(await call(bot, '/api/me')), 'ok', '他的 AI 不受影響');
  assert.equal(await db.get('SELECT 1 AS x FROM invites WHERE token_hash = ?', link.token) ?? null, null, '不存原文'); const logged = await db.get("SELECT * FROM audit_log WHERE action = 'workspace.login_reset' AND actor_id = ? ORDER BY at DESC LIMIT 1", admin.id); assert.equal(logged?.target_id ?? logged?.target, link.invite.id, '有稽核紀錄');
  const again = await ok(admin, `/api/participants/${amy.id}/reset-login`, 'POST', {}); assert.equal(again.invite.ttl, '24h'); assert.deepEqual([(await peek(link.token)).valid, (await peek(again.token)).valid], [false, true], '再重設一次，舊連結失效'); for (const ttl of ['2h', 5, 'toString']) assert.equal(said(await reset(admin, amy, { ttl })), '400 INVALID_REQUEST');

  // ---------- 用連結 ----------
  const seen = await peek(again.token); assert.deepEqual([seen.kind, seen.name, seen.inviterName, seen.workspace.id, seen.projects], ['reset', 'Amy', 'Admin', 'default', []]); const back = await use(again.token, { name: 'Ignored', username: 'amy2', password: PASS, passwordAgain: PASS }); assert.equal(said(back), 'ok'); assert.deepEqual([back.body.participant.participantId, back.body.participant.name], [amy.id, 'Amy'], '還是原本的帳號，不能改名'); assert.equal(said(await call({ token: back.body.token }, '/api/me')), 'ok'); assert.equal(said(await call(null, '/api/auth/password', 'POST', { username: 'amy2', password: PASS })), 'ok'); assert.deepEqual([said(await use(again.token)), (await peek(again.token)).valid], ['400 INVITE_INVALID', false], '只能用一次');
  // 發了之後，條件不成立了：連結就不能用；恢復了又可以
  const fresh = async (who, target) => (await ok(who, `/api/participants/${target.id}/reset-login`, 'POST', {})).token, works = async token => [(await peek(token)).valid, said(await use(token))], refused = [false, '400 INVITE_INVALID'];
  const changes = { '發的人不是管理員了': [() => set(admin, 'is_admin', 0), () => set(admin, 'is_admin', 1)], '發的人停用': [() => set(admin, 'status', 'disabled'), () => set(admin, 'status', 'active')], '發的人被移出': [() => set(admin, 'workspace_removed_at', 1), () => set(admin, 'workspace_removed_at', null)], '他變成平台管理員': [() => set(ben, 'platform_role', 'admin'), () => set(ben, 'platform_role', 'none')], '他加入別的工作區': [() => join(ben, team), () => db.run('DELETE FROM workspace_members WHERE participant_id = ?', ben.id)], '他連結了公司帳號': [() => db.run("INSERT INTO directory_identities (scope, directory_id, participant_id, display_name, confirmed_at) VALUES ('s', 'd2', ?, 'x', 1)", ben.id), () => db.run('DELETE FROM directory_identities WHERE participant_id = ?', ben.id)], '他停用': [() => set(ben, 'status', 'disabled'), () => set(ben, 'status', 'active')], '他被移出': [() => set(ben, 'workspace_removed_at', 1), () => set(ben, 'workspace_removed_at', null)] };
  const token = await fresh(admin, ben); for (const [what, [change, undo]] of Object.entries(changes)) { await change(); await refresh(); assert.deepEqual(await works(token), refused, what); await undo(); await refresh(); assert.equal((await peek(token)).valid, true, `${what}：恢復後`); } assert.equal(said(await use(token)), 'ok');
  // 平台管理員發的，不受工作區限制；過期
  const wide = await fresh(boss, multi); assert.equal((await peek(wide)).valid, true); later(DAY + MINUTE); assert.deepEqual(await works(wide), refused, '過期'); await kit.signIn(boss);
  // 其他工作區的連結
  const teamLink = await fresh(inTeam(lead), tess); const teamSeen = await peek(teamLink); assert.deepEqual([teamSeen.kind, teamSeen.workspace.id, teamSeen.name, teamSeen.groupName], ['reset', team, 'Tess', 'Team']); assert.equal(said(await use(teamLink)), 'ok');
  // 兩個人同時用同一個連結
  const shared = await fresh(admin, amy); assert.deepEqual((await Promise.all([use(shared), use(shared), use(shared)])).map(said).toSorted(), ['400 INVITE_INVALID', '400 INVITE_INVALID', 'ok']);
  // 重新產生、取消：只有還能重設他的人可以
  const id = (await ok(admin, `/api/participants/${ben.id}/reset-login`, 'POST', {})).invite.id, manage = (who, action) => call(who, `/api/invites/${id}/${action}`, 'POST', {}); const renewed = await manage(other, 'regenerate'); assert.equal((await peek(renewed.body.token)).inviterName, 'OtherAdmin', '算新的人發的'); await join(ben, team); await refresh(); assert.deepEqual([said(await manage(other, 'regenerate')), said(await manage(other, 'cancel')), said(await manage(company, 'cancel')), said(await manage(boss, 'cancel'))], [NO, NO, NO, 'ok']); assert.equal((await peek(renewed.body.token)).valid, false);
  console.log('reset-login-contract-test：全部通過');
} finally { await kit.close(); }
