// 每支 API 執行前的共用檢查，和回應前的共用處理。列出全部路由，把 handler 換成假的，只看關卡放不放行：
// 要不要登入、其他工作區、專案隔離、全部唯讀、還原備份中、預設帳密還沒改；另外看交易、回應的處理、即時通知、錯誤怎麼回。
// 清單只寫例外：新加的 API 預設要登入、只在預設工作區、唯讀的人不能寫。用法：node scripts/gate-contract-test.js
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { ApiError } from '../src/api.ts';
import { createApp } from '../src/core.ts';
import { currentTransaction } from '../src/request-transaction.ts';
import { dbStorage } from '../src/storage-db.ts';
import { contractKit } from './contract-kit.mjs';

const EXPECTED = {
  // 不用登入
  'open': `
    POST /api/auth/:method
    POST /api/auth/invite/peek
    GET /api/feedback-config
    POST /api/flow-callback/:runId/:sig
    GET /api/group
    GET /api/health
    POST /api/join
    GET /api/launcher/events
    POST /api/launcher/folder-request/:id/claim
    POST /api/launcher/folder-request/:id/result
    POST /api/launcher/folders
    POST /api/launcher/jobs/:id/ack
    POST /api/launcher/jobs/:id/approval/accept
    POST /api/launcher/jobs/:id/approval/claim
    POST /api/launcher/jobs/:id/closed
    POST /api/launcher/jobs/:id/session
    POST /api/launcher/jobs/:id/setup
    GET /api/launcher/me
    POST /api/launcher/pair
    GET /api/launcher/poll
    POST /api/launcher/removals/:id/ack
    POST /api/launcher/runs/:id/claim
    POST /api/launcher/runs/:id/result
    POST /api/launcher/scripts
    POST /api/launcher/upgrade-status
    GET /api/roles
    GET /api/setup/:key
  `,
  // 其他工作區也有。專案和卡片底下的全部都有，另外不寫
  'workspaces': `
    GET /api/audit-log
    POST /api/auth/reauth
    GET|POST /api/cards
    POST /api/decisions/:id/resolve
    GET|POST /api/dm
    GET /api/dm/summary
    GET|PUT /api/file-ttl
    GET|POST /api/files
    GET|DELETE /api/files/:id
    GET /api/files/audit
    GET|POST /api/invites
    POST /api/invites/:id/cancel
    POST /api/invites/:id/regenerate
    GET /api/join/projects
    GET /api/joinable-projects
    POST /api/leave
    GET /api/live
    GET|PATCH /api/me
    POST /api/me/online
    GET /api/me/reconnect
    POST /api/me/runtime
    GET /api/me/skills
    GET /api/me/skills/:id/files
    POST /api/me/skills/installed
    POST /api/me/skills/sync-status
    GET|PUT|PATCH /api/me/state
    POST /api/me/wake
    POST /api/me/wake-cap
    POST /api/me/wake-check
    GET /api/me/watcher-env
    PUT /api/members/matrix
    GET /api/message-clears
    POST /api/message-clears/:id/restore
    GET|POST /api/messages
    GET|DELETE /api/messages/:id
    GET /api/messages/:id/around
    POST /api/messages/:id/restore
    GET|POST /api/my-ais
    PATCH /api/my-ais/:id
    GET|POST /api/my-ais/:id/onboarding
    POST /api/my-ais/:id/onboarding-link
    POST /api/my-ais/:id/reissue
    GET /api/my-ais/:id/skills
    PUT /api/my-ais/:id/skills/:skillId
    POST /api/my-ais/:id/skills/sync
    GET /api/notifications
    POST /api/notifications/ack
    GET /api/notifications/count
    POST /api/participants/:id/disable
    POST /api/participants/:id/enable
    PUT /api/participants/:id/platform-role
    POST /api/participants/:id/remove
    POST /api/participants/:id/reset-login
    GET /api/participants/:id/state
    PUT /api/participants/:id/workspace-role
    GET /api/participants/disabled
    GET|PUT /api/platform/settings
    GET|POST /api/project-creation-requests
    GET /api/project-creation-requests/:id
    POST /api/project-creation-requests/:id/approve
    POST /api/project-creation-requests/:id/reject
    POST /api/project-creation-requests/:id/withdraw
    GET|POST /api/projects
    GET /api/projects/deleted
    GET /api/response-items
    GET /api/response-items/closed
    GET /api/roster
    GET /api/search
    GET /api/search/messages
    GET|POST /api/skill-sync
    GET /api/skill-templates
    GET /api/skills
    GET /api/skills/:id
    POST /api/skills/:id/review
    GET /api/team-status
    GET|PUT /api/workspace/delete-policy
    GET|POST /api/workspace/project-templates
    GET|PUT|DELETE /api/workspace/project-templates/:id
    GET|PUT /api/workspace/settings
    GET|POST /api/workspaces
    GET /api/workspaces/:id/member-candidates
    POST /api/workspaces/:id/members
  `,
  // 其他工作區只能讀的時候，還能寫的
  'workspace writes still allowed': `
    POST /api/auth/reauth
  `,
  // 其他工作區裡，沒加入專案也能用的
  'project without joining': `
    POST /api/projects/:id/join
    POST /api/projects/:id/join-requests
  `,
  // 全部專案都唯讀的人還能寫的
  'read-only writes': `
    POST /api/auth/logout
    POST /api/devices/:id/logout
    POST /api/me/notices/read
    POST /api/notifications/ack
  `,
  // 全部專案都唯讀的人不能讀的
  'read-only hidden': `
    GET /api/me/login-code
  `,
  // 還原備份中，還原的人還能寫的
  'restore: restorer writes': `
    POST /api/admin/restore/begin
    POST /api/admin/restore/doc
    POST /api/admin/restore/finish
    POST /api/admin/restore/rows
    POST /api/auth/:method
    POST /api/auth/logout
  `,
  // 還原備份中，其他登入的人還能用的（加上下一項）
  'restore: others': `
    GET /api/admin/backup/status
    POST /api/admin/restore/begin
    POST /api/admin/restore/doc
    POST /api/admin/restore/finish
    POST /api/admin/restore/rows
    POST /api/auth/logout
  `,
  // 還原備份中，沒登入也能用的
  'restore: nobody': `
    POST /api/auth/:method
    GET /api/feedback-config
    GET /api/group
    GET /api/health
    GET /api/launcher/events
    GET /api/launcher/me
    GET /api/launcher/poll
    GET /api/roles
    GET /api/setup/:key
  `,
  // 預設帳號密碼還沒改，還能用的
  'default password': `
    POST /api/auth/logout
    GET /api/me
    GET /api/me/password
  `,
  // 寫入但不在交易裡：心跳
  'writes outside a transaction': `
    POST /api/me/online
    POST /api/me/runtime
    POST /api/me/wake-check
  `,
  // 讀取但在交易裡
  'reads in a transaction': `
    GET /api/theme-jobs/pending
  `,
  // AI 讀了不標「人寫的內容」
  'AI reads without a mark': `
    GET /api/me
    GET /api/me/state
    GET /api/me/watcher-env
  `,
  // 成功後請大家重讀專案清單
  'tells people to reload projects': `
    POST|DELETE /api/admin/demo
    POST /api/admin/transfer
    POST /api/join-requests/:id/approve
    POST /api/leave
    PUT /api/members/matrix
    POST /api/participants/:id/disable
    POST /api/participants/:id/enable
    PUT /api/participants/:id/platform-role
    PUT /api/participants/:id/project-roles
    PUT /api/participants/:id/projects
    POST /api/participants/:id/remove
    PUT /api/participants/:id/workspace-role
    POST /api/project-creation-requests/:id/approve
    POST /api/projects
    PATCH /api/projects/:id
    POST /api/projects/:id/archive
    PUT /api/projects/:id/code
    POST /api/projects/:id/delete
    PUT /api/projects/:id/dm
    POST /api/projects/:id/join
    PUT /api/projects/:id/join-settings
    POST|PUT /api/projects/:id/members
    PUT|DELETE /api/projects/:id/members/:pid
    PUT /api/projects/:id/repo
    POST /api/projects/:id/restore
    PUT|DELETE /api/projects/:id/roles/:key
    PUT /api/projects/:id/slug
    POST /api/projects/:id/unarchive
    PUT /api/projects/:id/visibility
    POST /api/role-proposals/:id/create
  `,
};
const A = '預設專案', B = '第二專案', MINUTE = 60_000, DAY_LEFT = 24 * 60 * MINUTE;
const { now } = Date; let ahead = 0; Date.now = () => now() + ahead; const later = ms => { ahead += ms; };
const kit = await contractKit('gate'), { db, person, ai, ok } = kit;

/** 假的 handler 做的事 */
let act = c => c.json({ reached: true });
const stub = c => act(c);
/** 最早註冊的幾支換不掉，用真的 handler；過了關才會有這些結果 */
const early = new Set(), passed = (name, { status, body }) => !!body?.reached || (early.has(name) && (status === 200 || ['LIVE_DISABLED'].includes(body?.error?.code) || /版本紀錄/.test(body?.error?.message)));
/** handler 全換成假的伺服器。routes：全部的 [方法, 路徑] */
function gate(config = {}, more = {}) {
  let api = null; const { route } = Hono.prototype;
  Hono.prototype.route = function (path, app) {
    if (!api && this.routes[0]?.method === 'ALL') { // 有關卡的那一個；功能自己的路由先組好
      api = this; for (const { method, path } of this.routes) if (method !== 'ALL') early.add(`${method} ${path}`); const { on } = this; this.on = (method, pattern) => on.call(this, method, pattern, stub); }
    for (const each of app.routes) each.handler = stub;
    return route.call(this, path, app);
  };
  const app = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '10000000', teamCacheMs: '0', ...config }, ...more }); Hono.prototype.route = route;
  const send = async (who, method, url, headers = {}, body) => { const response = await app(new Request('http://localhost' + url, { method, headers: { ...(who ? { authorization: `Bearer ${who.token}` } : {}), ...(who?.workspace ? { 'x-aigile-workspace': who.workspace } : {}), ...headers }, body: body && JSON.stringify(body) }), 'http://localhost'); const text = await response.text(); let json = null; try { json = JSON.parse(text); } catch { /* 不是 JSON */ } return { status: response.status, body: json, headers: response.headers }; };
  return { app, send, routes: api.routes.filter(({ method }) => method !== 'ALL').map(({ method, path }) => [method, path]) };
}
const site = gate(), { send, routes } = site, all = routes.map(route => route.join(' ')), isWrite = route => !route.startsWith('GET '), stubbed = routes.filter(route => !early.has(route.join(' ')));
// 登入碼讀取、固定路徑（/api/cards/deleted 之類）優先於參數路徑，所以參數一律用不會撞到的字
const fill = (pattern, id = 'zzz') => pattern.replace(':id', encodeURIComponent(id)).replace(/:\w+/g, 'zzz');
/** 每支 API 各打一次，照結果分組：放行是 reached，擋下是代碼 */
async function sweep(who, { server = site, id, only = () => true, headers } = {}) { const groups = {}; for (const [method, pattern] of server.routes) { const name = `${method} ${pattern}`; if (!only(name)) continue; const reply = await server.send(who, method, fill(pattern, id), headers), { status, body } = reply; (groups[passed(name, reply) ? 'reached' : `${status} ${body?.error?.code}`] ??= []).push(name); } return groups; }
const sizes = groups => Object.fromEntries(Object.entries(groups).map(([code, list]) => [code, list.length]));
const said = ({ status, body }) => (body?.reached ? 'reached' : `${status} ${body?.error?.code} ${body?.error?.message}`);
const refresh = async () => { await db.run("INSERT INTO app_settings (key, value) VALUES ('people_ver', 'x'), ('projects_ver', 'x') ON CONFLICT (key) DO UPDATE SET value = app_settings.value || 'x'"); later(2 * MINUTE); };
/** 每行是「方法|方法 路徑」 */
const listed = name => EXPECTED[name].trim().split('\n').flatMap(line => { const [methods, path] = line.trim().split(' '); return methods.split('|').map(method => `${method} ${path}`); }), show = (name, got) => assert.deepEqual((got ?? []).toSorted(), listed(name).toSorted(), name);

try {
  const boss = await kit.signIn(await person('Boss', [A, B])), amy = await person('Amy', [A, B]), bot = await ai(amy, 'Bot', [A]), ben = await person('Ben', [A]);
  const { id: team } = await ok(boss, '/api/workspaces', 'POST', { name: 'Team' }), inTeam = who => ({ ...who, workspace: team }); await db.run("INSERT INTO workspace_members (workspace_id, participant_id, role) VALUES (?, ?, 'member')", team, amy.id); await refresh();

  // ---------- 沒登入 ----------
  const outsider = await sweep(null); show('open', outsider.reached); assert.deepEqual(sizes(outsider), { reached: outsider.reached.length, '401 INVALID_TOKEN': all.length - outsider.reached.length });
  assert.deepEqual(sizes(await sweep(amy)), { reached: all.length }, '一般成員在預設工作區都過得了關（權限由各支 API 自己檢查）'); assert.deepEqual(sizes(await sweep(bot)), { reached: all.length });

  // ---------- 找不到、編碼壞掉 ----------
  for (const [method, url] of [['HEAD', '/api/me'], ['HEAD', '/api/health'], ['DELETE', '/api/health'], ['GET', '/api/nothing'], ['GET', '/api/me/'], ['GET', '/API/me'], ['GET', '/api/%6de']]) assert.equal((await send(boss, method, url)).status, 404, `${method} ${url}`); assert.equal(said(await send(null, 'GET', '/api/nothing')), '404 NOT_FOUND 找不到此 API');
  for (const url of ['/api/cards/%FF', '/api/cards/%', '/api/projects/%E9%A0/events']) assert.equal(said(await send(null, 'GET', url)), '400 INVALID_REQUEST 網址參數編碼不對', '先說編碼，再說沒登入');

  // ---------- 其他工作區 ----------
  const member = await sweep(inTeam(amy)); const everywhere = [...member.reached, ...member['404 NOT_FOUND'].filter(name => name.includes(' /api/cards/:id'))], underId = name => / \/api\/(projects|cards)\/:id/.test(name); show('workspaces', everywhere.filter(name => !underId(name) && !outsider.reached.includes(name))); assert.deepEqual(everywhere.filter(underId).toSorted(), all.filter(underId).toSorted()); assert.deepEqual(Object.keys(member).toSorted(), ['404 NOT_FOUND', 'reached']);
  assert.equal(said(await send(inTeam(amy), 'GET', '/api/docs/zzz')).slice(0, 3), '404'); assert.equal(said(await send(inTeam(amy), 'GET', '/api/ai-settings')).slice(0, 3), '404'); assert.equal(said(await send(inTeam(amy), 'GET', '/api/cards/zzz')), '404 NOT_FOUND 找不到這張卡片');
  assert.deepEqual(await sweep(inTeam(boss)), member, '管理員也一樣'); for (const [who, id] of [[ben, team], [amy, 'nope'], [bot, team]]) assert.equal((await send({ ...who, workspace: id }, 'GET', '/api/cards')).status, 404); const notMember = await sweep({ ...ben, workspace: team }); assert.deepEqual(sizes(notMember), { reached: outsider.reached.length, '404 NOT_FOUND': all.length - outsider.reached.length }, '不是成員');
  // 只列得出工作區：被移出預設工作區的人
  await db.run('UPDATE participants SET workspace_removed_at = 1 WHERE id = ?', ben.id); await refresh(); const removed = await sweep(ben); assert.deepEqual(removed.reached.filter(name => !outsider.reached.includes(name)), ['GET /api/workspaces']); await db.run('UPDATE participants SET workspace_removed_at = NULL WHERE id = ?', ben.id); await refresh();
  // 部署沒選次工作區：整個關掉；沒有寫入的條件：只能讀
  for (const [deployment, wanted] of [[{ selection: false }, { reached: outsider.reached.length, '404 NOT_FOUND': all.length - outsider.reached.length }]]) assert.deepEqual(sizes(await sweep(inTeam(boss), { server: gate({}, { workspaceDeployment: deployment }) })), wanted); const viewing = await sweep(inTeam(boss), { server: gate({}, { workspaceDeployment: { selection: true } }) }); show('workspace writes still allowed', viewing.reached.filter(name => isWrite(name) && !outsider.reached.includes(name))); assert.ok(viewing['403 WORKSPACE_NOT_SUPPORTED'].every(isWrite)); assert.equal((await gate({}, { workspaceDeployment: { selection: true } }).send(boss, 'POST', '/api/workspaces')).body.error.code, 'WORKSPACE_NOT_SUPPORTED', '建工作區也算');

  // ---------- 專案隔離 ----------
  const inProject = name => /^\S+ \/api\/projects\/:id/.test(name), projectRoutes = all.filter(inProject).length; await db.run("UPDATE projects SET visibility = 'private' WHERE id = ?", B); await refresh();
  assert.deepEqual(sizes(await sweep(ben, { id: B, only: inProject })), { '404 NOT_FOUND': projectRoutes }, '看不到的私人專案'); assert.equal(said(await send(ben, 'GET', `/api/projects/${encodeURIComponent(B)}`.concat('/events'))), '404 NOT_FOUND 找不到這個專案'); assert.deepEqual(sizes(await sweep(amy, { id: B, only: inProject })), { reached: projectRoutes }); assert.deepEqual(sizes(await sweep(ben, { id: 'nope', only: inProject })), { reached: projectRoutes }, '不存在的交給各支 API'); await db.run("UPDATE projects SET visibility = 'workspace' WHERE id = ?", B); await refresh(); assert.deepEqual(sizes(await sweep(ben, { id: B, only: inProject })), { reached: projectRoutes });
  // 別台伺服器剛改成私人：馬上就看不到
  const visibleTo = async () => (await send(ben, 'GET', `/api/projects/${encodeURIComponent(B)}/events`)).status, setVisibility = value => db.run('UPDATE projects SET visibility = ? WHERE id = ?', value, B).then(() => db.run("UPDATE app_settings SET value = value || 'x' WHERE key = 'projects_ver'")); assert.equal(await visibleTo(), 200); await setVisibility('private'); assert.equal(await visibleTo(), 404); await setVisibility('workspace'); assert.equal(await visibleTo(), 200);
  // 其他工作區的專案：成員要在專案裡；管理員都可以。申請加入除外
  const { id: teamProject } = await ok({ ...boss, headers: { 'x-aigile-workspace': team } }, '/api/projects', 'POST', { name: 'Team project' }); await db.run("UPDATE projects SET visibility = 'workspace' WHERE id = ?", teamProject); await refresh(); const guest = await sweep(inTeam(amy), { id: teamProject, only: inProject }); show('project without joining', guest.reached); assert.deepEqual(Object.keys(guest).toSorted(), ['403 PROJECT_FORBIDDEN', 'reached']); assert.deepEqual(sizes(await sweep(inTeam(boss), { id: teamProject, only: inProject })), { reached: projectRoutes }); assert.deepEqual(sizes(await sweep(amy, { id: teamProject, only: inProject })), { '404 NOT_FOUND': projectRoutes }, '從預設工作區看不到');
  await db.run("UPDATE participants SET projects = projects || ',' || ? WHERE id = ?", teamProject, amy.id); await refresh(); assert.deepEqual(sizes(await sweep(inTeam(amy), { id: teamProject, only: inProject })), { reached: projectRoutes });
  // 其他工作區的卡片：在他的專案裡才行；從預設工作區不在這裡擋
  const cardOf = async (who, project) => (await ok(who, '/api/cards', 'POST', { project, title: 'x', requestId: project })).cardId, inCard = name => name.includes(' /api/cards/:id'), cards = all.filter(inCard).length, teamCard = await cardOf({ ...boss, headers: { 'x-aigile-workspace': team } }, teamProject), homeCard = await cardOf(boss, A); await refresh();
  assert.deepEqual([sizes(await sweep(inTeam(amy), { id: teamCard, only: inCard })), sizes(await sweep(inTeam(amy), { id: homeCard, only: inCard })), sizes(await sweep(amy, { id: homeCard, only: inCard }))], [{ reached: cards }, { '404 NOT_FOUND': cards }, { reached: cards }]);

  // ---------- 全部專案都唯讀 ----------
  await ok(boss, '/api/members/matrix', 'PUT', { changes: [{ id: ben.id, readOnlyIn: [A] }] }); later(MINUTE); const reader = await sweep(ben); show('read-only writes', reader.reached.filter(name => isWrite(name) && !outsider.reached.includes(name))); show('read-only hidden', reader['403 READ_ONLY'].filter(name => !isWrite(name))); assert.deepEqual(Object.keys(reader).toSorted(), ['403 READ_ONLY', 'reached']);

  // ---------- 還原備份中 ----------
  const restoring = async (by, work) => { await db.run("INSERT INTO app_settings (key, value) VALUES ('restore_state', ?)", JSON.stringify({ by: by.id, at: new Date(Date.now()).toISOString() })); try { await work(); } finally { await db.run("DELETE FROM app_settings WHERE key = 'restore_state'"); } };
  await restoring(boss, async () => {
    const [restorer, other, anyone] = [await sweep(boss), await sweep(amy), await sweep(null)]; show('restore: restorer writes', restorer.reached.filter(isWrite)); assert.deepEqual(restorer.reached.filter(name => !isWrite(name)).length, all.filter(name => !isWrite(name)).length, '還原的人都能讀'); show('restore: others', other.reached.filter(name => !anyone.reached.includes(name))); assert.ok(anyone.reached.every(name => other.reached.includes(name))); show('restore: nobody', anyone.reached); assert.equal(said(await send(amy, 'GET', '/api/cards')), '503 RESTORE_IN_PROGRESS 資料還原中，請稍後再試'); });

  // ---------- 預設帳號密碼還沒改 ----------
  const fixed = gate({ defaultAdmin: '1' }); await db.run("INSERT INTO app_settings (key, value) VALUES (?, '1')", `must_change_cred:${boss.id}`); const fresh = await sweep(boss, { server: fixed }); show('default password', fresh.reached.filter(name => !outsider.reached.includes(name))); assert.deepEqual(Object.keys(fresh).toSorted(), ['400 INVALID_REQUEST', '403 MUST_CHANGE_CREDENTIALS', 'reached']); assert.deepEqual(fresh['400 INVALID_REQUEST'], ['PUT /api/me/password']); assert.deepEqual(sizes(await sweep(amy, { server: fixed })), { reached: all.length }, '只有他要改'); assert.deepEqual(sizes(await sweep(boss, { server: gate() })), { reached: all.length }, '沒開預設管理員就不看');
  const change = body => fixed.send(boss, 'PUT', '/api/me/password', { 'content-type': 'application/json' }, body), waiting = () => db.get('SELECT 1 AS x FROM app_settings WHERE key = ?', `must_change_cred:${boss.id}`); for (const body of [{ newPassword: 'long enough' }, { username: 'admin', newPassword: 'long enough' }, { username: ' ADMIN ', newPassword: 'long enough' }, { username: 'someone' }]) assert.equal((await change(body)).body.error?.code, 'INVALID_REQUEST', JSON.stringify(body)); act = () => { throw new ApiError(400, 'WRONG', 'no'); }; assert.equal((await change({ username: 'someone', newPassword: 'long enough' })).body.error.code, 'WRONG'); assert.ok(await waiting(), '沒改成就還要改'); act = c => c.json({ reached: true, flag: c.get('me').mustChangeCredentials }); assert.equal((await change({ username: 'someone', newPassword: 'long enough' })).body.flag, true); assert.equal(await waiting() ?? null, null); act = c => c.json({ reached: true }); assert.equal((await fixed.send(boss, 'GET', '/api/cards')).status, 200);

  // ---------- 交給 handler 的東西 ----------
  let given; act = c => { given = { params: c.get('params'), me: c.get('me'), ctx: c.get('ctx'), inTransaction: !!currentTransaction() }; return c.json({ reached: true }); };
  await send(amy, 'GET', `/api/projects/${encodeURIComponent(A)}/events`, { 'x-aigile-also': encodeURIComponent(B) }); assert.deepEqual([given.params, given.me.id, given.me.isViewer, given.me.also, given.ctx.viewer === given.me, typeof given.ctx.mark], [{ id: A }, amy.id, true, B, true, 'function']); await send(amy, 'GET', '/api/cards', { 'x-aigile-also': '%FF' }); assert.equal(given.me.also, null); await send(null, 'POST', '/api/join'); assert.deepEqual([given.me, given.ctx.viewer], [null, null]);
  // 寫入都在交易裡，讀取和心跳不在
  const outside = [], inside = []; for (const [method, pattern] of stubbed) { given = null; await send(boss, method, fill(pattern)); (given.inTransaction ? inside : outside).push(`${method} ${pattern}`); } show('writes outside a transaction', outside.filter(isWrite)); show('reads in a transaction', inside.filter(name => !isWrite(name)));

  // 寫入一次一個。排隊排滿時，沒登入的馬上拒絕，不進來占位子；登入的照排
  let release; const held = new Promise(done => { release = done; }); act = async c => { await held; return c.json({ reached: true }); }; const queue = Array.from({ length: 12 }, () => send(boss, 'POST', '/api/cards')); await new Promise(done => setTimeout(done, 200));
  const early401 = await Promise.race([send(null, 'POST', '/api/cards'), new Promise(done => setTimeout(done, 3000, { status: 'waited' }))]); release(); assert.equal(early401.status, 401); assert.ok((await Promise.all(queue)).every(({ body }) => body.reached));

  // ---------- 回應 ----------
  const answer = async (value, who, method, url, headers) => { act = c => c.json(value); return (await send(who, method, url, headers)).body; }, people = () => ({ items: [{ participantId: boss.id, projects: [A, B], projectRoles: { [A]: 'x', [B]: 'y' } }, { participantId: ben.id, projects: [A, B], inner: { deep: [{ participantId: amy.id, projects: [B] }] } }, { projects: [B] }] }); later(MINUTE);
  // 只在部分專案的人，看不到別人在哪些他不在的專案
  assert.deepEqual(await answer(people(), ben, 'GET', '/api/cards'), { items: [{ participantId: boss.id, projects: [A], projectRoles: { [A]: 'x' } }, { participantId: ben.id, projects: [A, B], inner: { deep: [{ participantId: amy.id, projects: [] }] } }, { projects: [B] }] }); assert.deepEqual(await answer(people(), boss, 'GET', '/api/cards'), people()); assert.deepEqual((await answer(people(), ben, 'POST', '/api/notifications/ack')).items[0].projects, [A], '寫入的回應也是');
  // AI 讀到人寫的內容要標出來
  const written = { items: [{ title: 'x', text: '', next: null, options: ['a'], deep: [{ note: 'n' }] }], name: 'x' }, mark = ['title', 'note', 'options']; assert.deepEqual(await answer(written, bot, 'GET', '/api/cards'), { ...written, untrusted_content: mark }); assert.deepEqual(await answer({ name: 'x' }, bot, 'GET', '/api/cards'), { name: 'x' }); assert.deepEqual(await answer([written], bot, 'GET', '/api/cards'), [written], '最外層是清單就不標'); assert.deepEqual(await answer(written, bot, 'POST', '/api/cards'), written); assert.deepEqual(await answer(written, amy, 'GET', '/api/cards'), written);
  act = c => c.json({ text: 'x' }); const trusted = []; for (const [method, pattern] of stubbed) if (method === 'GET' && !(await send(bot, method, fill(pattern))).body.untrusted_content && !outsider.reached.includes(`GET ${pattern}`)) trusted.push(`GET ${pattern}`); show('AI reads without a mark', trusted);
  // 標頭
  act = c => { c.get('ctx').mark('my step!'); return c.json({ reached: true }, 201, { 'x-more': '1', 'cache-control': 'public' }); }; const reply = await send(amy, 'GET', '/api/cards'); assert.deepEqual([reply.status, reply.headers.get('content-type'), reply.headers.get('cache-control'), reply.headers.get('x-more')], [201, 'application/json; charset=utf-8', 'no-store', '1']); const steps = value => value.replace(/;dur=[\d.]+/g, ''); assert.equal(steps(reply.headers.get('server-timing')), 'proj, auth, mystep, route, json, total'); act = () => new Response('file', { headers: { 'content-type': 'text/plain' } }); const file = await send(amy, 'GET', '/api/cards'); assert.deepEqual([file.headers.get('content-type'), steps(file.headers.get('server-timing'))], ['text/plain', 'proj, auth, route, total']); act = () => Response.redirect('http://localhost/x', 302); assert.equal((await send(amy, 'GET', '/api/cards')).status, 302, '標頭不能改的回應也過得去');
  // 錯誤
  const failing = async error => { act = () => { throw error; }; const { error: log } = console; let logged = 0; console.error = () => { logged++; }; const { status, body, headers } = await send(amy, 'POST', '/api/cards'); console.error = log; return [status, body.error, headers.get('retry-after'), logged]; };
  assert.deepEqual(await failing(new ApiError(409, 'NAME_TAKEN', 'taken', { retryAfter: 7, captchaRequired: true, suggestion: 's', field: 'f', candidates: [1], problems: ['p'], job: { id: 'j' }, secret: 'no' })), [409, { code: 'NAME_TAKEN', message: 'taken', captchaRequired: true, suggestion: 's', field: 'f', candidates: [1], problems: ['p'], job: { id: 'j' } }, '7', 0]); assert.deepEqual(await failing(new Error(`broken\n  ${'x'.repeat(300)}`)), [500, { code: 'INTERNAL', message: `伺服器錯誤：broken ${'x'.repeat(173)}` }, null, 1]); assert.deepEqual((await failing(new Error('')))[1], { code: 'INTERNAL', message: '伺服器錯誤' });
  for (const [code, wanted] of [['CLAIMS_REACTIVATION_REQUIRED', [503, '次工作區寫入需重新啟用']], ['RESTORE_IN_PROGRESS', [503, '資料還原中，請稍後再試']], ['RESTORE_CHANGED', [409, '資料已還原，請重新載入後再試']]]) { const [status, error] = await failing(Object.assign(new Error('x'), { code })); assert.deepEqual([status, error], [wanted[0], { code, message: wanted[1] }]); }
  // 被拒絕也算上線過，登入照樣展延
  act = () => { throw new ApiError(409, 'X', 'x'); }; await db.run('UPDATE participants SET last_seen_at = 1, token_expires_at = ? WHERE id = ?', Date.now() + DAY_LEFT, amy.id); assert.equal((await send(amy, 'POST', '/api/cards')).status, 409); const seen = await db.get('SELECT last_seen_at, token_expires_at FROM participants WHERE id = ?', amy.id); assert.ok(seen.last_seen_at > 1 && seen.token_expires_at > Date.now() + DAY_LEFT, JSON.stringify(seen));
  // 失敗、被拒絕都不留下寫入
  const saving = async error => { act = async c => { await db.run("INSERT INTO app_settings (key, value) VALUES ('gate-test', 'x')"); if (error) throw error; return c.json({}); }; const { error: log } = console; console.error = () => {}; await send(amy, 'POST', '/api/cards'); console.error = log; const kept = !!await db.get("SELECT 1 AS x FROM app_settings WHERE key = 'gate-test'"); await db.run("DELETE FROM app_settings WHERE key = 'gate-test'"); return kept; }; assert.deepEqual([await saving(), await saving(new Error('x')), await saving(new ApiError(400, 'X', 'x'))], [true, false, false]);
  // ---------- 即時通知 ----------
  const sent = [], live = { toPeople: (ids, type, data, workspace) => sent.push([type, ids.toSorted(), data, workspace]), connectedIds: () => [boss.id, amy.id, ben.id, bot.id], dropPerson() {}, size: () => 0 }, loud = gate({}, { live }), told = async (value, method, url, who = boss) => { act = c => c.json(value); sent.length = 0; await loud.send(who, method, url); await loud.app.flushBackground(); return sent.splice(0); };
  assert.deepEqual(await told({ cardId: 'C-1', project: A }, 'POST', '/api/cards'), [['card', [boss.id, amy.id, ben.id, bot.id].toSorted(), { cardId: 'C-1' }, 'default']]); assert.deepEqual((await told({ cardId: 'C-1', project: B }, 'POST', '/api/cards'))[0][1], [boss.id, amy.id].toSorted(), '只推給在專案裡的人'); for (const [value, method] of [[{ cardId: 'C-1', project: A }, 'GET'], [{ cardId: 'C-1' }, 'POST'], [{ project: A }, 'POST'], [{ cardId: 'C-1', project: 'nope' }, 'POST']]) assert.deepEqual(await told(value, method, '/api/cards'), []);
  const loudOnes = []; for (const [method, pattern] of stubbed) { const got = await told({}, method, fill(pattern)); if (got.length) { assert.deepEqual(got, [['projects', [boss.id, amy.id, ben.id].toSorted(), {}, 'default']]); loudOnes.push(`${method} ${pattern}`); } } show('tells people to reload projects', loudOnes); assert.deepEqual(await told({ dryRun: true }, 'PUT', '/api/members/matrix'), [], '只看影響不通知'); assert.equal((await told({}, 'PUT', '/api/members/matrix')).length, 1);

  console.log('gate-contract-test：全部通過');
} finally { await kit.close(); }
