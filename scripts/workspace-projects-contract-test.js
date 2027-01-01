// 工作區、建案政策、建立專案的申請（src/projects/workspaces.ts、src/projects/project-requests.ts）：誰能用、檢查的順序、清單的範圍和分頁、寫入當下重查資格、
// 同一個申請重送、核准和拒絕搶在一起。workspace-admission-test 走一遍真的使用流程，這裡看細節。
// 用法：node scripts/workspace-projects-contract-test.js
import assert from 'node:assert/strict';
import { keepSoFar } from '../src/request-transaction.ts';
import { contractKit } from './contract-kit.mjs';

const A = '預設專案', ASKS = '/api/project-creation-requests', SETTINGS = '/api/workspace/settings', WORKSPACES = '/api/workspaces';
const said = ({ status, body }) => (status < 300 ? 'ok' : `${status} ${body.error.code}`);
const NOT_ADMIN = '403 NOT_ADMIN', FORBIDDEN = '403 FORBIDDEN', INVALID = '400 INVALID_REQUEST', NOT_FOUND = '404 NOT_FOUND', NO_LOGIN = '401 INVALID_TOKEN';
const kit = await contractKit('workspace-projects', { peopleCheckMs: '1', projectsCheckMs: '1' }), { db, call, ok, person, ai, note, online } = kit;
const refresh = async () => { await db.run("INSERT INTO app_settings (key, value) VALUES ('people_ver', 'x'), ('projects_ver', 'x') ON CONFLICT (key) DO UPDATE SET value = app_settings.value || 'x'"); await new Promise(resolve => setTimeout(resolve, 5)); };
const set = async (someone, column, value) => { await db.run(`UPDATE participants SET ${column} = ? WHERE id = ?`, value, someone.id); await refresh(); };
const member = (workspace, someone, role, display_name = null) => db.run('INSERT INTO workspace_members (workspace_id, participant_id, role, display_name) VALUES (?, ?, ?, ?) ON CONFLICT (workspace_id, participant_id) DO UPDATE SET role = excluded.role, display_name = excluded.display_name', workspace, someone.id, role, display_name);
const inside = (who, workspace) => ({ ...who, name: `${who.name}@${workspace.slice(0, 2)}`, headers: { 'x-aigile-workspace': workspace } });
/** 每個人做同一件事的結果 */
const each = async (people, ...request) => { const answers = []; for (const who of people) answers.push(said(await call(who, ...request))); return answers; };
/** 帶有這個值的寫入送出前，先做 work */
const beforeWrite = (value, work) => {
  const { batch } = db; let isDone = false;
  db.batch = async (statements, ...rest) => { if (!isDone && statements.some(([, args]) => args.includes(value))) { isDone = true; await work(); keepSoFar(); } return batch.call(db, statements, ...rest); };
  return () => { db.batch = batch; assert.ok(isDone, `沒有遇到 ${value}`); };
};
const revision = async id => (await db.get('SELECT revision FROM workspaces WHERE id = ?', id)).revision;

try {
  const boss = await person('Boss', [A]), home = await person('Home', [A]), lead = await person('Lead', [A]), amy = await person('Amy', [A]), reader = await person('Reader', [A]), ben = await person('Ben', []), bot = await ai(boss, 'Bot', [A]);
  await set(home, 'is_admin', 1); await db.run("INSERT INTO app_settings (key, value) VALUES ('project_leaders', ?), ('read_only', ?)", JSON.stringify({ [A]: [lead.id] }), JSON.stringify({ [A]: [reader.id], 第二專案: [reader.id] })); await refresh();
  const everyone = [boss, home, lead, amy, reader, bot, null]; online.push(...[boss, home, amy].map(({ id }) => id));

  // ==================== 工作區 ====================
  const create = (who, body) => call(who, WORKSPACES, 'POST', body);
  assert.deepEqual(await each(everyone, WORKSPACES, 'POST', { name: '' }), [INVALID, NOT_ADMIN, NOT_ADMIN, NOT_ADMIN, '403 READ_ONLY', FORBIDDEN, NO_LOGIN]);
  for (const name of [undefined, 5, '  ', 'x'.repeat(61), '😀'.repeat(61), 'a\nb', 'a\rb']) assert.equal(said(await create(boss, { name })), INVALID, JSON.stringify(name));
  assert.deepEqual([said(await create(boss, { name: '預設工作區' })), said(await create(boss, { name: 'Beta' }))], ['409 DUPLICATE_WORKSPACE', '403 PASSWORD_REQUIRED'], '先看名稱再驗證身分');
  await db.run("UPDATE workspaces SET name = 'Main' WHERE id = 'default'"); await kit.signIn(boss);
  const { status, body: beta } = await create(boss, { name: ' Beta ' }); assert.deepEqual([status, beta], [201, { id: beta.id, name: 'Beta', role: 'admin' }]); assert.match(beta.id, /^ws_/);
  assert.deepEqual(await db.get('SELECT name, create_projects FROM workspaces WHERE id = ?', beta.id), { name: 'Beta', create_projects: 'admins' }); assert.deepEqual(await db.all('SELECT participant_id, role, display_name FROM workspace_members WHERE workspace_id = ?', beta.id), [{ participant_id: boss.id, role: 'admin', display_name: null }]);
  assert.deepEqual([said(await create(boss, { name: 'BETA' })), said(await create(boss, { name: 'main' })), said(await create(boss, { name: '預設工作區' })), said(await create(boss, { name: '😀'.repeat(60) }))], ['409 DUPLICATE_WORKSPACE', '409 DUPLICATE_WORKSPACE', 'ok', 'ok']);
  await db.run("DELETE FROM workspace_members WHERE workspace_id <> ?", beta.id); await db.run("DELETE FROM workspaces WHERE id NOT IN ('default', ?)", beta.id); await db.run("INSERT INTO workspaces (id, name) VALUES ('ws_a', 'Alpha'), ('ws_b', 'Alpha'), ('ws_none', '')");
  // 寫到一半失敗：兩句都不算
  await db.run("ALTER TABLE workspace_members ADD CONSTRAINT stop_here CHECK (role <> 'admin') NOT VALID"); assert.equal(said(await create(boss, { name: 'Half' })), '500 INTERNAL'); assert.equal(await db.get("SELECT id FROM workspaces WHERE name = 'Half'"), null); await db.run('ALTER TABLE workspace_members DROP CONSTRAINT stop_here');

  // ---------- 清單 ----------
  await member(beta.id, amy, 'member', 'Amy B'); await member('ws_b', amy, 'admin'); await member('ws_a', amy, 'removed'); await member(beta.id, ben, 'removed'); await refresh();
  const list = who => ok(who, WORKSPACES), names = async who => (await list(who)).items.map(({ id, name, role, joined }) => [id === beta.id ? 'beta' : id, name, role, joined ?? true].join(' '));
  assert.deepEqual(await names(boss), ['default Main admin true', 'ws_none  admin false', 'ws_a Alpha admin false', 'ws_b Alpha admin false', 'beta Beta admin true'], '平台管理員看得到全部，標出沒加入的');
  assert.deepEqual([await names(amy), await names(home), await names(ben), await names(bot)], [['default Main member true', 'ws_b Alpha admin true', 'beta Beta member true'], ['default Main admin true'], ['default Main member true'], ['default Main member true', 'beta Beta admin true']]);
  for (const who of [boss, amy, bot]) note('workspaces', await list(who)); assert.deepEqual([(await list(boss)).canCreate, (await list(amy)).canCreate, (await list(inside(amy, beta.id))).currentWorkspaceId === beta.id, (await list(amy)).currentWorkspaceId], [true, false, true, 'default']);
  await set(boss, 'workspace_removed_at', 1); assert.equal((await names(boss))[0], 'default Main admin false'); await set(boss, 'workspace_removed_at', null);
  await set(ben, 'workspace_removed_at', 1); assert.deepEqual([await names(ben), said(await call(ben, '/api/me'))], [[], NOT_FOUND], '離開之後只能列清單'); await set(ben, 'workspace_removed_at', null);
  await db.run("DELETE FROM workspaces WHERE id = 'default'"); assert.equal((await names(amy))[0], 'default 預設工作區 member true'); await db.run("INSERT INTO workspaces (id, name) VALUES ('default', 'Main')");

  // ---------- 選工作區 ----------
  const enter = async (who, workspace) => { const answer = await call(inside(who, workspace), '/api/me'); return said(answer) === 'ok' ? answer.body.name : said(answer); };
  assert.deepEqual([await enter(amy, beta.id), await enter(amy, 'ws_b'), await enter(amy, 'ws_a'), await enter(amy, 'ws_nope'), await enter(amy, 'x y'), await enter(amy, 'x'.repeat(81)), await enter(amy, 'default')], ['Amy B', 'Amy', NOT_FOUND, NOT_FOUND, NOT_FOUND, NOT_FOUND, 'Amy']);
  assert.deepEqual([await enter(boss, 'ws_a'), await enter(boss, 'ws_nope'), await enter(boss, 'x y'), await enter(home, beta.id), await enter(bot, beta.id), await enter(bot, 'default')], ['Boss', NOT_FOUND, NOT_FOUND, NOT_FOUND, NOT_FOUND, 'Bot']);
  await member(beta.id, boss, 'admin', 'Boss B'); assert.equal(await enter(boss, beta.id), 'Boss B'); await member(beta.id, boss, 'removed', 'Boss B'); assert.equal(await enter(boss, beta.id), 'Boss', '移除之後不用那裡的名字'); await member(beta.id, boss, 'admin');
  await db.run('UPDATE participants SET workspace_id = ? WHERE id = ?', beta.id, bot.id); await refresh(); assert.deepEqual([await enter(bot, beta.id), await enter(bot, 'default')], ['Bot', NOT_FOUND]); await db.run("UPDATE workspace_members SET role = 'removed', display_name = 'X' WHERE participant_id = ?", boss.id); assert.equal(await enter(bot, beta.id), NOT_FOUND, 'AI 看主人的資格'); await member(beta.id, boss, 'admin', 'Boss B'); assert.equal(await enter(bot, beta.id), 'Bot', '不會用主人的名字'); await member(beta.id, boss, 'admin'); await db.run("UPDATE participants SET workspace_id = 'default' WHERE id = ?", bot.id); await refresh();

  // ---------- 加人 ----------
  const chief = inside(boss, beta.id), people = `${WORKSPACES}/${beta.id}/member-candidates`, joining = `${WORKSPACES}/${beta.id}/members`;
  assert.deepEqual([(await ok(boss, people)).items, (await ok(chief, `${WORKSPACES}/default/member-candidates`)).items, (await ok(home, `${WORKSPACES}/default/member-candidates`)).items, said(await call(inside(amy, beta.id), people))], [[], [], [], NOT_ADMIN]);
  await set(lead, 'status', 'disabled'); const candidates = (await ok(chief, people)).items; note('candidates', candidates); assert.deepEqual(candidates, (await db.all("SELECT id AS \"participantId\", name, kind AS \"memberType\", role FROM participants WHERE name IN ('Ben', 'Home', 'Reader') ORDER BY name"))); await set(lead, 'status', 'active');
  const join = (who, participantId, url = joining) => call(who, url, 'POST', { participantId });
  assert.deepEqual([said(await join(boss, ben.id)), said(await join(home, ben.id, `${WORKSPACES}/default/members`)), said(await join(inside(amy, beta.id), ben.id)), said(await join(chief, 'nope')), said(await join(chief)), said(await join(chief, bot.id))], [NOT_FOUND, NOT_FOUND, NOT_ADMIN, NOT_FOUND, NOT_FOUND, NOT_FOUND]);
  await set(ben, 'status', 'disabled'); assert.equal(said(await join(chief, ben.id)), NOT_FOUND); await set(ben, 'status', 'active');
  const added = await join(chief, ben.id); assert.deepEqual([added.status, added.body], [200, { ok: true, participantId: ben.id, role: 'member' }]); await join(chief, ben.id); await join(chief, home.id); await join(chief, amy.id);
  assert.deepEqual((await db.all("SELECT workspace_id, actor_id, target_id, project, detail FROM audit_log WHERE action = 'workspace.member_add' ORDER BY rowid")), [ben, home].map(({ id }) => ({ workspace_id: beta.id, actor_id: boss.id, target_id: id, project: null, detail: '{}' })), '已經在的不再記一次');
  assert.deepEqual((await db.all('SELECT participant_id, role FROM workspace_members WHERE workspace_id = ? ORDER BY rowid', beta.id)).map(row => `${row.participant_id === boss.id ? 'boss' : 'x'} ${row.role}`).toSorted(), ['boss admin', 'x member', 'x member', 'x member']);
  await member('ws_a', ben, 'removed'); let undo = beforeWrite('workspace.member_add', () => member('ws_a', ben, 'admin')); await ok(inside(boss, 'ws_a'), `${WORKSPACES}/ws_a/members`, 'POST', { participantId: ben.id }); undo(); assert.equal((await db.get("SELECT role FROM workspace_members WHERE workspace_id = 'ws_a' AND participant_id = ?", ben.id)).role, 'admin', '剛好被設成管理員，不會降回成員');

  // ==================== 建案政策 ====================
  assert.deepEqual((await each(everyone, SETTINGS)), ['ok', 'ok', 'ok', 'ok', 'ok', 'ok', NO_LOGIN]); assert.deepEqual([await ok(home, SETTINGS), await ok(amy, SETTINGS), await ok(bot, SETTINGS), await ok(inside(amy, 'ws_b'), SETTINGS)], [{ createProjects: 'admins', canManage: true }, { createProjects: 'admins', canManage: false }, { createProjects: 'admins', canManage: false }, { createProjects: 'admins', canManage: true }]);
  assert.deepEqual(await each(everyone, SETTINGS, 'PUT', { createProjects: 'x' }), [INVALID, INVALID, NOT_ADMIN, NOT_ADMIN, '403 READ_ONLY', NOT_ADMIN, NO_LOGIN]); assert.equal(said(await call(home, SETTINGS, 'PUT', {})), INVALID);
  const policy = async (createProjects, who = home) => { const answer = await ok(who, SETTINGS, 'PUT', { createProjects }); await refresh(); return answer; }, before = await revision('default'); kit.pushed();
  assert.deepEqual(await policy('approval'), { createProjects: 'approval', canManage: true }); assert.equal(await revision('default'), before + 1); note('told', kit.pushed()); assert.equal((await db.get('SELECT create_projects FROM workspaces WHERE id = ?', beta.id)).create_projects, 'admins', '只改自己的工作區');

  // ==================== 申請 ====================
  const ask = (who, more = {}) => call(who, ASKS, 'POST', { requestId: `r-${more.name}`, name: 'P', ...more });
  assert.deepEqual(await each([amy, bot, reader, null], ASKS, 'POST', {}), [INVALID, FORBIDDEN, '403 READ_ONLY', NO_LOGIN]);
  await policy('members'); assert.equal(said(await ask(amy, { requestId: '' })), '409 CREATION_REQUESTS_CLOSED', '先看政策'); await policy('approval');
  for (const bad of [{ requestId: undefined }, { requestId: ' ' }, { requestId: 5 }, { requestId: 'x'.repeat(129) }, { reason: 'x'.repeat(501) }, { name: '' }, { name: 'a,b' }, { visibility: 'x' }, { code: 'toolong' }, { code: 'MAIN' }, { statuses: 'x' }, { statuses: [] }]) assert.match(said(await ask(amy, bad)), /^400 INVALID|^409 CODE_TAKEN/, JSON.stringify(bad));
  kit.pushed(); const revisionBefore = await revision('default'), one = await ask(amy, { requestId: ' r1 ', name: ' One ', reason: ' why ', code: 'one', slug: ' One-Site ' }); assert.equal(one.status, 201);
  assert.deepEqual(one.body, { id: one.body.id, requestId: 'r1', requesterId: amy.id, name: 'One', reason: 'why', visibility: 'review', code: 'ONE', slug: 'One-Site', status: 'pending', projectId: null, createdAt: one.body.createdAt, decidedAt: null, decidedBy: null, decidedReason: null }); assert.match(one.body.id, /^pcr_/);
  assert.equal((await db.get('SELECT spec FROM project_creation_requests WHERE id = ?', one.body.id)).spec, '{"visibility":"review","code":"ONE","slug":"One-Site"}'); assert.equal(await revision('default'), revisionBefore + 1); const told = kit.pushed(); note('told', told); assert.deepEqual(told.map(({ type }) => type), ['project-creation-requests']);
  // 重送
  const repeat = await ask(amy, { requestId: 'r1', name: 'One', reason: 'why', code: 'ONE', slug: 'One-Site' }); assert.deepEqual([repeat.status, repeat.body], [200, one.body]); assert.deepEqual(kit.pushed(), [], '重送不再通知');
  for (const more of [{ name: 'Two' }, { reason: 'other' }, { visibility: 'open' }]) assert.equal(said(await ask(amy, { requestId: 'r1', name: 'One', reason: 'why', code: 'ONE', slug: 'One-Site', ...more })), '409 REQUEST_ID_REUSED');
  assert.deepEqual([said(await ask(amy, { requestId: 'r2', name: 'One' })), said(await ask(ben, { requestId: 'r1', name: 'One' }))], ['409 REQUEST_PENDING', 'ok'], '別人可以用一樣的名稱和代號'); assert.equal((await db.get("SELECT COUNT(*) AS n FROM project_creation_requests")).n, 2);
  const columns = [{ name: '待處理', category: '待處理', color: 'gray' }, { name: '進行中', category: '進行中', color: 'blue' }, { name: '已完成', category: '已完成', color: 'green' }]; const full = await ask(amy, { requestId: 'full', name: 'Full', visibility: 'private', slug: 5, statuses: columns }); assert.deepEqual([full.body.visibility, full.body.slug, full.body.statuses, 'code' in full.body], ['private', '5', columns, false]);
  // 寫入當下政策改了、人離開了
  for (const [name, work, back] of [['Closing', () => db.run("UPDATE workspaces SET create_projects = 'admins' WHERE id = 'default'"), () => db.run("UPDATE workspaces SET create_projects = 'approval' WHERE id = 'default'")], ...[['Leaving', 'workspace_removed_at', 1, null], ['Off', 'status', 'disabled', 'active'], ['Moved', 'workspace_id', beta.id, 'default'], ['Kind', 'kind', 'ai', 'human']].map(([label, column, value, old]) => [label, () => db.run(`UPDATE participants SET ${column} = ? WHERE id = ?`, value, amy.id), () => set(amy, column, old)])]) {
    undo = beforeWrite(name, work); assert.equal(said(await ask(amy, { requestId: name, name })), '409 CREATION_REQUESTS_CLOSED', name); undo(); await back(); assert.equal(await db.get('SELECT id FROM project_creation_requests WHERE request_id = ?', name), null, name);
  }
  await policy('approval', chief); const amyB = inside(amy, beta.id); for (const [name, work] of [['LeavingB', () => member(beta.id, amy, 'removed', 'Amy B')], ['OffB', () => db.run("UPDATE participants SET status = 'disabled' WHERE id = ?", amy.id)]]) { undo = beforeWrite(name, work); assert.equal(said(await ask(amyB, { requestId: name, name })), '409 CREATION_REQUESTS_CLOSED', name); undo(); await member(beta.id, amy, 'member', 'Amy B'); await set(amy, 'status', 'active'); }

  // ---------- 看 ----------
  const view = (who, id) => call(who, `${ASKS}/${id}`); assert.deepEqual([said(await view(amy, one.body.id)), said(await view(home, one.body.id)), said(await view(ben, one.body.id)), said(await view(lead, one.body.id)), said(await view(bot, one.body.id)), said(await view(chief, one.body.id)), said(await view(home, 'pcr_x'))], ['ok', 'ok', NOT_FOUND, NOT_FOUND, FORBIDDEN, NOT_FOUND, NOT_FOUND]);
  const items = async (who, query = '') => { const { status, body } = await call(who, `${ASKS}${query}`); return status === 200 ? body : `${status} ${body.error.code}`; };
  assert.deepEqual([await items(amy, '?scope=x'), await items(amy, '?state=x'), await items(amy, '?scope=review&limit=0'), await items(home, '?limit=0'), await items(home, '?limit=101'), await items(home, '?limit=1.5'), await items(home, '?limit=x'), await items(home, '?cursor='), await items(home, '?cursor=***'), await items(home, `?cursor=${btoa('[1]').replace(/=/g, '')}`), await items(bot)], [INVALID, INVALID, NOT_ADMIN, INVALID, INVALID, INVALID, INVALID, INVALID, INVALID, INVALID, FORBIDDEN]);
  for (const bad of [['x', 'pcr_x'], [1, 'pcr_x'], ['2026-01-01', 'x'], ['2026-01-01', 5], ['2026-01-01', 'pcr_x', 1], { 0: '2026-01-01' }]) assert.equal(await items(home, `?cursor=${btoa(JSON.stringify(bad)).replace(/=+$/, '')}`), INVALID, JSON.stringify(bad));
  const titles = async (who, query) => (await items(who, query)).items.map(({ name, requesterId }) => `${name} ${requesterId === amy.id ? 'amy' : 'ben'}`).toSorted();
  assert.deepEqual([await titles(amy), await titles(home), await titles(home, '?scope=mine'), await titles(ben), await titles(home, '?scope=review')], [['Full amy', 'One amy'], ['Full amy', 'One amy', 'One ben'], [], ['One ben'], ['Full amy', 'One amy', 'One ben']]);
  const shape = await items(home, '?scope=review'); assert.deepEqual([Object.keys(shape), shape.canReview, shape.nextCursor, shape.pendingTotal], [['items', 'canReview', 'nextCursor', 'pendingTotal'], true, null, 3]); assert.deepEqual(Object.keys(await items(amy)), ['items', 'canReview', 'nextCursor']); assert.equal((await items(amy)).canReview, false);
  // 分頁：新的在前，同一時間照編號
  await db.run("INSERT INTO project_creation_requests (id, workspace_id, requester_id, request_id, name, spec, status, created_at) SELECT 'pcr_p' || LPAD(n::text, 3, '0'), 'default', ?, 'p' || n, 'p' || n, '{}', CASE WHEN n % 2 = 0 THEN 'rejected' ELSE 'withdrawn' END, '2020-01-01T00:00:0' || n / 40 || '.000Z' FROM generate_series(1, 130) n", amy.id);
  const walk = async (who, query) => { const ids = [], sizes = []; for (let cursor = ''; cursor !== null;) { const page = await items(who, `?${query}${cursor && `&cursor=${cursor}`}`); assert.ok(page.items, JSON.stringify(page)); ids.push(...page.items.map(({ id }) => id)); sizes.push(page.items.length); cursor = page.nextCursor; if (cursor) assert.match(cursor, /^[A-Za-z0-9_-]+$/); } return { ids, sizes }; };
  const wanted = async (condition = 'TRUE') => (await db.all(`SELECT id FROM project_creation_requests WHERE workspace_id = 'default' AND ${condition} ORDER BY created_at DESC, id DESC`)).map(({ id }) => id);
  const pages = { all: await walk(home, 'limit=30'), mine: await walk(amy, 'scope=mine'), plain: await walk(amy, ''), rejected: await walk(home, 'state=rejected&limit=33'), review: await walk(home, 'scope=review&limit=100'), exact: await walk(home, 'scope=review&state=pending&limit=3') };
  assert.deepEqual(Object.values(pages).map(({ sizes }) => sizes), [[30, 30, 30, 30, 13], [50, 50, 32], [100, 32], [33, 32], [100, 33], [3]]); assert.deepEqual([pages.all.ids, pages.rejected.ids, pages.review.ids, pages.mine.ids], [await wanted(), await wanted("status = 'rejected'"), await wanted(), await wanted(`requester_id = '${amy.id}'`)]);
  // 待審清單：政策關了就沒有；沒有資料也有總數；要你處理的清單用同一份
  assert.deepEqual([(await items(home, '?scope=review&state=approved')).items, (await items(home, '?scope=review&state=approved')).pendingTotal], [[], 3]); const todo = async who => (await ok(who, '/api/response-items')).items.filter(item => JSON.stringify(item).includes('pcr_')).length; assert.deepEqual([await todo(home), await todo(amy)], [3, 0]); note('response items', (await ok(home, '/api/response-items')).items.filter(item => JSON.stringify(item).includes('pcr_')));
  await db.run("UPDATE workspaces SET create_projects = 'admins' WHERE id = 'default'"); const closed = await items(home, '?scope=review&state=pending'); assert.deepEqual([closed.items, closed.pendingTotal, (await titles(home, '?scope=review&limit=3')).length, (await items(home, '?state=pending')).items.length, await todo(home)], [[], 0, 3, 3, 0]); await db.run("UPDATE workspaces SET create_projects = 'approval' WHERE id = 'default'");

  // ---------- 撤回、拒絕 ----------
  const decide = (who, id, action, body = {}) => call(who, `${ASKS}/${id}/${action}`, 'POST', body), fresh = async (name, who = amy) => (await ask(who, { requestId: name, name })).body.id;
  assert.deepEqual([said(await decide(home, one.body.id, 'withdraw')), said(await decide(ben, one.body.id, 'withdraw')), said(await decide(bot, one.body.id, 'withdraw')), said(await decide(ben, one.body.id, 'reject')), said(await decide(amy, one.body.id, 'reject')), said(await decide(home, 'pcr_x', 'reject'))], [NOT_FOUND, NOT_FOUND, FORBIDDEN, NOT_FOUND, NOT_ADMIN, NOT_FOUND]);
  for (const reason of [undefined, null, 5, ' ', 'x'.repeat(501)]) assert.equal(said(await decide(home, one.body.id, 'reject', { reason })), INVALID);
  kit.pushed(); const revisionNow = await revision('default'), refused = await decide(home, one.body.id, 'reject', { reason: ` ${'x'.repeat(500)} ` }); assert.deepEqual([refused.status, refused.body.status, refused.body.decidedBy, refused.body.decidedReason, !!refused.body.decidedAt], [200, 'rejected', home.id, 'x'.repeat(500), true]); assert.equal(await revision('default'), revisionNow + 1); assert.equal(kit.pushed('project-creation-requests').length, 1);
  assert.deepEqual([said(await decide(home, one.body.id, 'reject', { reason: 'x' })), said(await decide(amy, one.body.id, 'withdraw')), said(await decide(home, one.body.id, 'reject'))], ['409 REQUEST_DECIDED', '409 REQUEST_DECIDED', INVALID]);
  const back = await decide(amy, full.body.id, 'withdraw'); assert.deepEqual([back.body.status, back.body.decidedBy, back.body.decidedReason], ['withdrawn', amy.id, null]);
  // 寫入當下資格沒了：不算
  const w = await fresh('W'); undo = beforeWrite('withdrawn', () => db.run('UPDATE participants SET workspace_removed_at = 1 WHERE id = ?', amy.id)); assert.equal(said(await decide(amy, w, 'withdraw')), '409 REQUEST_DECIDED'); undo(); await set(amy, 'workspace_removed_at', null); assert.equal((await db.get('SELECT status FROM project_creation_requests WHERE id = ?', w)).status, 'pending');
  for (const [column, value, old] of [['is_admin', 0, 1], ['status', 'disabled', 'active'], ['workspace_removed_at', 1, null], ['workspace_id', beta.id, 'default'], ['kind', 'ai', 'human']]) { undo = beforeWrite('rejected', () => db.run(`UPDATE participants SET ${column} = ? WHERE id = ?`, value, home.id)); assert.equal(said(await decide(home, w, 'reject', { reason: 'x' })), '409 REQUEST_DECIDED', column); undo(); await set(home, column, old); }
  await set(home, 'platform_role', 'admin'); undo = beforeWrite('rejected', () => db.run('UPDATE participants SET is_admin = 0 WHERE id = ?', home.id)); assert.equal(said(await decide(home, w, 'reject', { reason: 'x' })), 'ok', '還是平台管理員'); undo(); await set(home, 'platform_role', 'none'); await set(home, 'is_admin', 1);
  // 其他工作區：看那裡的角色
  const wb = (await ask(amyB, { requestId: 'WB', name: 'WB' })).body.id, benB = inside(ben, beta.id); await member(beta.id, ben, 'admin'); await refresh();
  for (const [name, work] of [['role', () => member(beta.id, ben, 'member')], ['status', () => db.run("UPDATE participants SET status = 'disabled' WHERE id = ?", ben.id)]]) { undo = beforeWrite('rejected', work); assert.equal(said(await decide(benB, wb, 'reject', { reason: 'x' })), '409 REQUEST_DECIDED', name); undo(); await member(beta.id, ben, 'admin'); await set(ben, 'status', 'active'); }
  undo = beforeWrite('withdrawn', () => member(beta.id, amy, 'removed', 'Amy B')); assert.equal(said(await decide(amyB, wb, 'withdraw')), '409 REQUEST_DECIDED'); undo(); await member(beta.id, amy, 'member', 'Amy B'); assert.equal(said(await decide(benB, wb, 'reject', { reason: 'x' })), 'ok');

  // ---------- 核准 ----------
  const go = await fresh('Go'); assert.deepEqual([said(await decide(amy, go, 'approve')), said(await decide(bot, go, 'approve')), said(await decide(home, 'pcr_x', 'approve')), said(await decide(home, w, 'approve'))], [NOT_ADMIN, FORBIDDEN, NOT_FOUND, '409 REQUEST_DECIDED']);
  await set(amy, 'status', 'disabled'); assert.equal(said(await decide(home, go, 'approve')), '409 APPLICANT_GONE'); await set(amy, 'status', 'active'); await set(amy, 'workspace_removed_at', 1); assert.equal(said(await decide(home, go, 'approve')), NOT_FOUND, '申請的人離開了'); await set(amy, 'workspace_removed_at', null);
  kit.pushed(); const approved = await decide(home, go, 'approve'); assert.deepEqual([approved.status, approved.body.status, approved.body.decidedBy, 'duplicate' in approved.body], [200, 'approved', home.id, false]); assert.ok(kit.pushed('project-creation-requests').length >= 1); const made = await db.get('SELECT name, created_by, workspace_id FROM projects WHERE id = ?', approved.body.projectId); assert.deepEqual(made, { name: 'Go', created_by: amy.id, workspace_id: 'default' }); assert.deepEqual((await decide(home, go, 'approve')).body, { ...approved.body, duplicate: true });
  // 核准的那一刻：別人先核准了、政策關了、審核的人或申請的人沒資格了
  const raced = async (name, work) => { const id = await fresh(name); undo = beforeWrite('project.creation_approve', () => work(id)); const answer = await decide(home, id, 'approve'); undo(); return [answer.status, answer.body.error?.code ?? answer.body.status, !!answer.body.duplicate, !!(await db.get('SELECT id FROM projects WHERE name = ?', name))]; };
  assert.deepEqual(await raced('Twice', id => db.run("UPDATE project_creation_requests SET status = 'approved', project_id = 'prj_x' WHERE id = ?", id)), [200, 'approved', true, false]);
  assert.deepEqual(await raced('Shut', () => db.run("UPDATE workspaces SET create_projects = 'admins' WHERE id = 'default'")), [409, 'RECOVERY_CHANGED', false, false]); await db.run("UPDATE workspaces SET create_projects = 'approval' WHERE id = 'default'");
  assert.deepEqual(await raced('Demoted', () => db.run('UPDATE participants SET is_admin = 0 WHERE id = ?', home.id)), [409, 'RECOVERY_CHANGED', false, false]); await set(home, 'is_admin', 1);
  assert.deepEqual(await raced('Both', async id => { await db.run('UPDATE participants SET is_admin = 0 WHERE id = ?', home.id); await db.run("UPDATE project_creation_requests SET status = 'approved' WHERE id = ?", id); }), [409, 'RECOVERY_CHANGED', false, false], '沒資格的人不告訴他核准了'); await set(home, 'is_admin', 1);
  assert.deepEqual(await raced('Quit', () => db.run('UPDATE participants SET workspace_removed_at = 1 WHERE id = ?', amy.id)), [409, 'RECOVERY_CHANGED', false, false]); await set(amy, 'workspace_removed_at', null);

  // ---------- 改政策會取消還在等的 ----------
  await policy('approval'); const waiting = await db.all("SELECT id FROM project_creation_requests WHERE status = 'pending' AND workspace_id = 'default'"); assert.ok(waiting.length > 1); const inBeta = (await ask(amyB, { requestId: 'WB2', name: 'WB2' })).body.id; await policy('members');
  assert.deepEqual(await db.all("SELECT DISTINCT status, decided_reason, decided_by, decided_at IS NOT NULL AS decided FROM project_creation_requests WHERE id = ANY(?)", waiting.map(({ id }) => id)), [{ status: 'cancelled', decided_reason: '工作區政策已改變', decided_by: home.id, decided: 1 }]); assert.deepEqual([(await db.get('SELECT status FROM project_creation_requests WHERE id = ?', inBeta)).status, (await db.get('SELECT status FROM project_creation_requests WHERE id = ?', go)).status], ['pending', 'approved']);
  assert.equal(said(await call(amy, '/api/projects', 'POST', { name: 'By Amy' })), 'ok'); await policy('admins'); assert.deepEqual([said(await call(amy, '/api/projects', 'POST', { name: 'No' })), said(await call(bot, '/api/projects', 'POST', { name: 'No' })), said(await call(home, '/api/projects', 'POST', { name: 'By Home' }))], [NOT_ADMIN, FORBIDDEN, 'ok']);
  // 帳號停用的決定者只剩編號
  await db.run("UPDATE project_creation_requests SET decided_by = NULL, decided_account_id = 'acc_1' WHERE id = ?", go); assert.equal((await view(home, go)).body.decidedBy, 'acc_1');
  note('requests', await db.all("SELECT * FROM project_creation_requests WHERE id NOT LIKE 'pcr\\_p%' ORDER BY rowid")); note('audit', await db.all('SELECT * FROM audit_log ORDER BY rowid')); note('members', await db.all('SELECT * FROM workspace_members ORDER BY rowid'));
  console.log('workspace-projects-contract-test：全部通過');
} finally { await kit.close(); }
