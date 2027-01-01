// 專案的流程設定（src/flow/settings/flow-settings.ts）、要先問的事（src/flow/settings/project-approval-rules.ts）、跟 AI 討論流程（src/flow/ai/flow-ai.ts）、
// 流程步驟指定的技能（src/flow/flow-skills.ts）、卡片範本（src/cards/card-templates.ts）：
// 誰能看能改、先檢查哪一項、內容要對、存進資料庫的樣子、版本和衝突、兩個人同時存、兩台伺服器同時存、對話的上限和過期、什麼不給看。
// 標「現況」的是看起來怪、但搬的時候要先照舊的行為。模型是假的（config.cloudFetch），不連外面。
// 其他測試已經驗過、這裡不重複的：
//   流程套到卡片、鎖版、換版：workflow-settings-sync-test、project-approvals-test、flow-v2-test、flow-atomic-writes-test
//   流程範本的內容：flow-templates-test、flow-templates-api-test；角色看專案角色：workflow-project-role-test；技能的回報：workflow-skill-test
//   要先問的事叫醒 AI、同步到本機規則檔：project-approval-rules-test；不用問的效果：commit-waiver-test、flow-close-waiver-test
//   AI 提的流程轉成步驟：flow-proposal-roundtrip-test、flow-proposal-save-test；用範本建卡：card-templates-test
// 用法：node scripts/flow-settings-contract-test.js
import assert from 'node:assert/strict';
import { createApp } from '../src/core.ts';
import { dbStorage } from '../src/storage-db.ts';
import { contractKit } from './contract-kit.mjs';
import { appCaller } from './test-call.js';

const A = '預設專案', B = '第二專案', SECOND = 1000, MINUTE = 60_000, DAY = 86_400_000, KEY = 'sk-contract-secret-0001';
// 時鐘停住，只有 later() 會動；從台灣時間中午開始，才不會剛好跨日
let clock = Math.floor(Date.now() / DAY) * DAY + 4 * 60 * MINUTE; Date.now = () => clock; const later = ms => { clock += ms; };
/** 假的模型：answers 排好每一次怎麼回，asked 記下收到什麼 */
const answers = [], asked = [];
const cloudFetch = async (url, init) => { asked.push({ url, headers: init.headers, body: JSON.parse(init.body) }); const next = answers.shift(); assert.ok(next, '沒排好的模型呼叫'); const { status = 200, body } = typeof next === 'function' ? await next() : next; return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }); };
const config = { peopleCheckMs: '1', masterKey: 'contract-master', cloudFetch };
const kit = await contractKit('flow-settings', config), { db, call, ok, person, ai } = kit;
const said = ({ status, body }) => (status < 300 ? 'ok' : `${status} ${body.error.code}`), why = ({ status, body }) => (status < 300 ? 'ok' : body.error.message);
const all = async calls => { const got = []; for (const one of calls) got.push(said(await one())); return got; };
const refresh = async () => { later(10); await db.run("UPDATE app_settings SET value = value || 'x' WHERE key IN ('people_ver', 'projects_ver')"); };
const ISO = '<time>', plain = value => JSON.parse(JSON.stringify(value).replace(/"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, `"${ISO}"`)); // 紀錄的時間用真的時鐘，不能逐字比
const setting = async key => { const row = await db.get('SELECT value FROM app_settings WHERE key = ?', key); return row && plain(JSON.parse(row.value)); };
const putSetting = (key, value) => db.run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
const events = async (project = A) => (await db.all('SELECT text FROM project_events WHERE project_id = ? ORDER BY id', project)).map(each => each.text);
const raw = async (who, method, path, body) => { const response = await kit.app(new Request(`http://localhost${encodeURI(path)}`, { method, headers: { authorization: `Bearer ${who.token}` }, body }), 'http://localhost'); return `${response.status} ${(await response.json()).error?.code}`; };
const printError = console.error, quiet = async work => { console.error = () => {}; try { return await work(); } finally { console.error = printError; } };
const P = `/api/projects/${A}`, WF = `${P}/workflow`, RULES = `${P}/approval-rules`, CARDS = `${P}/card-templates`, AI = `${P}/flow-ai`;

// ---------- 流程 ----------
const approval = { required: false, count: 1, allowAuthor: false, eligibleIds: [] };
const step = (id, more = {}) => ({ id, name: id.toUpperCase(), action: 'custom', assignee: { kind: 'role', id: 'PG' }, dependsOn: [], completion: 'manual', skipWhen: 'never', approval, ...more });
const v2 = (id, more = {}) => step(id, { version: 2, when: 'always', conditions: { before: [], pass: [] }, ...more });
const flow = (id, steps, more = {}) => ({ id, name: id, emergency: false, isDefault: false, cardTypes: [], steps, ...more });
const flows = list => ({ mode: 'configured', flows: list, repositories: [] });
const revision = async (who, path = WF) => (await ok(who, path)).revision;
/** 用現在的版本存 */
const save = async (who, body, path = WF) => call(who, path, 'PUT', { baseRevision: (await call(who, path)).body.revision, ...body });

try {
  const boss = await kit.signIn(await person('Boss', [A, B])), lead = await person('Lead', [A]), amy = await person('Amy', [A]), viewer = await person('Viewer', [A, B]), outsider = await person('Outsider', [B]);
  const bot = await ai(lead, 'Bot', [A]);
  await ok(boss, `${P}/members/${lead.id}`, 'PUT', { role: 'admin' }); await ok(boss, `${P}/members/${viewer.id}`, 'PUT', { role: 'viewer' }); await refresh();

  // ==================== 誰能用哪一支 ====================
  // 順序：站台管理員、專案負責人、成員、唯讀、不在專案裡、負責人的 AI、沒登入。能改的人送空的內容，所以得到的是內容不對
  const everyone = [boss, lead, amy, viewer, outsider, bot, null], LOGIN = '401 INVALID_TOKEN', NO = '403 FORBIDDEN', BAD = '400 INVALID_REQUEST', GONE = '404 NOT_FOUND', RO = '403 READ_ONLY', OFF = '409 FLOW_V2_OFF';
  const access = async table => { for (const [line, ...expected] of table) { const [method, path] = line.split(' '); assert.deepEqual(await all(everyone.map(who => () => call(who, P + path, method, method === 'GET' || method === 'DELETE' ? undefined : {}))), [...expected, LOGIN], line); } };
  await access([
    ['GET /workflow', 'ok', 'ok', 'ok', 'ok', NO, 'ok'],
    ['PUT /workflow', '409 REVISION_CONFLICT', '409 REVISION_CONFLICT', NO, RO, NO, NO],
    ['GET /flow-warning', 'ok', 'ok', 'ok', 'ok', NO, 'ok'],
    ['PUT /flow-warning', BAD, BAD, NO, RO, NO, NO],
    ['PUT /flow-v2', BAD, BAD, NO, RO, NO, NO],
    ['GET /workflow/templates', 'ok', 'ok', 'ok', 'ok', NO, 'ok'],
    // 只算草稿、不存，所以成員、唯讀、AI 都能用
    ['POST /workflow/templates/draft', BAD, BAD, BAD, BAD, NO, BAD],
    ['POST /workflow/copy-v2', BAD, BAD, BAD, BAD, NO, BAD],
    ['GET /approval-rules', 'ok', 'ok', 'ok', 'ok', GONE, 'ok'],
    ['PUT /approval-rules', BAD, BAD, '403 NOT_ADMIN', '403 NOT_ADMIN', GONE, '403 NOT_ADMIN'],
    ['GET /card-templates', 'ok', 'ok', 'ok', 'ok', '403 PROJECT_FORBIDDEN', 'ok'],
    ['POST /card-templates', BAD, BAD, NO, NO, '403 PROJECT_FORBIDDEN', NO],
    ['PATCH /card-templates/x', GONE, GONE, NO, NO, '403 PROJECT_FORBIDDEN', NO],
    ['POST /card-templates/x/restore', BAD, BAD, NO, NO, '403 PROJECT_FORBIDDEN', NO],
    ['DELETE /card-templates/x', GONE, GONE, NO, NO, '403 PROJECT_FORBIDDEN', NO],
    // 新版沒開：先說沒開，才看能不能改
    ...['GET /flow-ai', 'POST /flow-ai/reset', 'GET /flow-ai/history', 'GET /flow-ai/history/x', 'DELETE /flow-ai/history', 'POST /flow-ai/cancel', 'POST /flow-ai/imported', 'POST /flow-ai/saved', 'POST /flow-ai/message'].map(line => [line, OFF, OFF, OFF, OFF, NO, OFF]),
  ]);
  // 專案不存在：流程說沒權限，其他說找不到
  assert.deepEqual(await all(['workflow', 'flow-warning', 'workflow/templates', 'flow-ai', 'approval-rules', 'card-templates'].map(path => () => call(boss, `/api/projects/nope/${path}`))), [NO, NO, NO, NO, GONE, GONE]);

  // ==================== 讀流程、內容要對 ====================
  const empty = await ok(amy, WF); assert.deepEqual(Object.keys(empty), ['project', 'revision', 'mode', 'flows', 'repositories', 'reviewCandidates', 'flowV2', 'canEditFlows']);
  assert.deepEqual({ ...empty, reviewCandidates: null }, { project: A, revision: 0, mode: 'auto', flows: [], repositories: [], reviewCandidates: null, flowV2: false, canEditFlows: [] });
  assert.deepEqual(empty.reviewCandidates.toSorted((a, b) => (a.id < b.id ? -1 : 1)), [boss, lead, amy, bot].map(({ id }) => ({ id, human: id !== bot.id, family: id })).toSorted((a, b) => (a.id < b.id ? -1 : 1)), '唯讀的人不能審');
  assert.equal(await setting(`workflow:${A}`), null, '讀不會存');
  const one = (more, flowMore) => flows([flow('main', [step('a', more)], flowMore)]);
  const bad = {
    'no mode': [{ flows: [], repositories: [] }, 'Unknown workflow option'], 'no flows': [{ mode: 'auto', repositories: [] }, 'Invalid workflow list'], '41 flows': [flows(Array.from({ length: 41 }, (_, i) => flow(`f${i}`, []))), 'Invalid workflow list'],
    'flow null': [flows([null]), 'Expected a workflow object'], 'flow id': [flows([flow('a b', [])]), 'Invalid stable ID'], 'flow twice': [flows([flow('a', []), flow('a', [])]), 'Duplicate workflow entry'], 'flow name': [flows([flow('a', [], { name: ' ' })]), 'Invalid workflow name or identifier'], 'long name': [flows([flow('a', [], { name: 'x'.repeat(101) })]), 'Invalid workflow name or identifier'],
    'not boolean': [flows([flow('a', [], { isDefault: 1 })]), 'Expected a boolean'], 'two defaults': [flows([flow('a', [], { isDefault: true }), flow('b', [], { isDefault: true })]), 'Card type or default matches multiple workflows'], 'same card type': [flows([flow('a', [], { cardTypes: ['工作'] }), flow('b', [], { cardTypes: ['工作'] })]), 'Card type or default matches multiple workflows'],
    'step twice': [flows([flow('a', [step('x'), step('x')])]), 'Duplicate workflow entry'], 'step action': [one({ action: 'nope' }), 'Unknown workflow option'], 'old review': [one({ action: 'review' }), 'Review is now a step setting: turn on "Needs review" on the step to be reviewed'],
    'order': [flows([flow('a', [step('p', { action: 'pushBranch' }), step('c', { action: 'commit' })])]), 'Invalid system step order'], 'no approval': [one({ approval: null }), 'Missing approval or assignee'], 'no assignee': [one({ assignee: null }), 'Missing approval or assignee'], 'unknown role': [one({ assignee: { kind: 'role', id: 'Nope' } }), 'Unknown project assignee'], 'read-only assignee': [one({ assignee: { kind: 'person', id: viewer.id } }), 'Unknown project assignee'], 'outsider': [one({ assignee: { kind: 'person', id: outsider.id } }), 'Unknown project assignee'],
    'AI approves': [one({ approval: { ...approval, eligibleIds: [bot.id] } }), 'Approval requires active human project members'], 'too many approvers': [one({ approval: { ...approval, required: true, count: 4 } }), 'Insufficient eligible human approvers'], 'count 0': [one({ approval: { ...approval, count: 0 } }), 'Insufficient eligible human approvers'],
    'unconfirmed commit': [one({ action: 'commit' }), 'Human approval requires project-name confirmation and is mandatory in emergencies'], 'emergency commit': [{ ...one({ action: 'commit' }, { emergency: true }), confirmProjectName: A }, 'Human approval requires project-name confirmation and is mandatory in emergencies'],
    'version 3': [one({ version: 3 }), 'Unknown step version'], 'no completion': [one({ completion: undefined }), 'Unknown workflow option'], 'written system': [one({ action: 'develop', completion: 'written' }), 'System steps cannot use a written completion condition'], 'written empty': [one({ completion: 'written' }), 'Written completion condition is required (up to 100 characters)'], 'long notes': [one({ notes: 'x'.repeat(301) }), 'Step notes must be up to 300 characters'],
    'batch review': [one({ scope: 'batch', review: {} }), 'Only per-card steps can require review'], 'review need': [one({ review: { need: 3 } }), 'Review needs 1 or 2 passes'], 'review roles': [one({ review: { who: 'roles', roles: [] } }), 'Pick reviewer roles from this project'], 'review members': [one({ review: { who: 'members', members: [amy.id], need: 2 } }), 'Insufficient eligible reviewers'],
    'loop': [flows([flow('a', [step('x', { dependsOn: ['y'] }), step('y', { dependsOn: ['x'] })])]), 'Unknown prerequisite or dependency cycle'], 'missing step': [one({ dependsOn: ['zz'] }), 'Unknown prerequisite or dependency cycle'], 'editors': [one({}, { editors: [5] }), 'Flow editors must be participant IDs'],
    'repository': [{ ...one({}), repositories: [{ url: 'https://github.com/x/y' }] }, 'Unknown project repository'], 'type default': [{ ...one({}), typeDefaults: { 工作: 'main' } }, 'Unknown workflow for a card type'], 'type': [{ ...one({}), typeDefaults: { 決策: null } }, 'Unknown card type for a workflow default'],
    'skill': [flows([flow('a', [v2('x', { skills: [{ name: 'nope' }] })])]), 'Only published workflow skills and their available versions can be used'], 'skill twice': [flows([flow('a', [v2('x', { skills: [{ name: 'n' }, { name: 'n' }] })])]), 'Duplicate workflow skill'], 'skill version': [flows([flow('a', [v2('x', { skills: [{ name: 'n', version: 0 }] })])]), 'Invalid workflow skill version'],
    'connection': [flows([flow('a', [v2('x', { auto: { type: 'api', conn: 'con_x', timeoutMin: 5 } })])]), 'Unknown connection'], 'script': [flows([flow('a', [v2('x', { auto: { type: 'script', script: 'scr_x', timeoutMin: 5 } })])]), 'Unknown script'],
  };
  for (const [what, [body, message]] of Object.entries(bad)) assert.equal(why(await call(lead, WF, 'PUT', { baseRevision: 0, ...body })), message, what);
  assert.deepEqual([await setting(`workflow:${A}`), (await events()).filter(text => text.startsWith('流程設定'))], [null, []], '都沒有存');
  // 哪個先檢查：JSON、是不是物件、版本、內容
  assert.deepEqual([await raw(boss, 'PUT', WF, '{'), await raw(boss, 'PUT', WF, '[]'), await raw(boss, 'PUT', WF, 'null'), await raw(boss, 'PUT', WF, '{"mode":"x"}'), await raw(amy, 'PUT', WF, '{')], [BAD, BAD, BAD, '409 REVISION_CONFLICT', NO], '沒權限的不會看內容');

  // ==================== 存、版本、衝突 ====================
  const first = await save(lead, one({ name: ' A ', assignees: [{ kind: 'role', id: 'PG' }, { kind: 'person', id: amy.id }], extra: 'x' }, { isDefault: true, editors: [amy.id, amy.id, bot.id, 'p_none'], extra: 'x' })); assert.equal(said(first), 'ok');
  const main = { id: 'main', name: 'main', emergency: false, isDefault: true, cardTypes: [], editors: [amy.id], steps: [{ id: 'a', name: 'A', action: 'custom', scope: 'card', dependsOn: [], assignee: { kind: 'role', id: 'PG' }, assignees: [{ kind: 'role', id: 'PG' }, { kind: 'person', id: amy.id }], completion: 'manual', skipWhen: 'never', approval }] };
  assert.deepEqual(first.body, { project: A, revision: 1, mode: 'configured', flows: [main], repositories: [], reviewUpgraded: true }, '不認得的欄位丟掉；能改的人只留人類成員');
  const stored = await setting(`workflow:${A}`); assert.deepEqual(Object.keys(stored), ['definition', 'retired', 'changeId']); assert.deepEqual([stored.definition, stored.retired], [first.body, []]); assert.equal((await events()).at(-1), '流程設定 v1');
  assert.ok((await ok(amy, '/api/messages?limit=5')).items.some(each => each.text === '[通知] Lead 已更新專案流程（v1）。'), '發通知給全專案');
  // 版本不對：舊的、太新的、沒帶、字串都不收，也沒有改到
  for (const baseRevision of [0, 2, undefined, '1', null]) assert.equal(said(await call(lead, WF, 'PUT', { ...one({}), baseRevision })), '409 REVISION_CONFLICT'); assert.deepEqual(await setting(`workflow:${A}`), stored);
  // 兩個人、兩台伺服器同時存：只有一個成功
  const twin = createApp({ db, storage: dbStorage(db), docStorage: kit.docs, docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0', ...config } }), other = appCaller(twin), onTwin = (who, path, method, body) => other(who.token, encodeURI(path), method, body);
  const oneWins = async (writes, code) => assert.deepEqual((await Promise.all(writes)).map(said).toSorted(), [code, 'ok'].toSorted());
  const version = name => ({ ...flows([{ ...main, name }]), baseRevision: 1 }); await oneWins([call(boss, WF, 'PUT', version('one')), onTwin(lead, WF, 'PUT', version('two'))], '409 REVISION_CONFLICT');
  assert.equal(await revision(lead), 2); assert.equal((await events()).filter(text => text.startsWith('流程設定 v')).length, 2, '輸的那個沒有留紀錄'); assert.equal((await onTwin(lead, WF)).body.revision, 2, '另一台馬上讀得到');
  // 第一次存也一樣（還沒有那一列）
  await oneWins([call(boss, `/api/projects/${B}/workflow`, 'PUT', { ...flows([]), baseRevision: 0 }), onTwin(boss, `/api/projects/${B}/workflow`, 'PUT', { ...flows([]), baseRevision: 0 })], '409 REVISION_CONFLICT');
  // 拿掉的步驟代號不能再用；一直記著
  assert.equal(said(await save(lead, flows([{ ...main, steps: [step('b')] }]))), 'ok'); assert.deepEqual((await setting(`workflow:${A}`)).retired, ['main/a']); assert.equal(why(await save(lead, flows([main]))), 'Retired step ID cannot be reused'); assert.equal(said(await save(lead, flows([{ ...main, id: 'other' }, { ...main, isDefault: false, steps: [step('b')] }]))), 'ok', '別條流程可以用同樣的步驟代號');
  // 現況：整條流程拿掉再加回來（同樣的代號，例如復原誤刪）也存不了
  assert.equal(said(await save(lead, flows([{ ...main, steps: [step('b')] }]))), 'ok'); assert.equal(why(await save(lead, flows([{ ...main, steps: [step('b')] }, { ...main, id: 'other', isDefault: false }]))), 'Retired step ID cannot be reused');
  // 不用人同意的動作：要打專案名稱，寫進紀錄；開回來也寫
  const commit = required => flows([flow('ship', [step('c', { action: 'commit', approval: { ...approval, required } })])]); assert.equal(why(await save(lead, { ...commit(false), confirmProjectName: '預設' })), 'Human approval requires project-name confirmation and is mandatory in emergencies'); assert.equal(said(await save(lead, { ...commit(false), confirmProjectName: A })), 'ok'); assert.match((await events()).at(-1), /^流程設定 v\d+（「ship」提交不用人同意）$/); assert.equal(said(await save(lead, commit(true))), 'ok'); assert.match((await events()).at(-1), /（「ship」提交改回要人同意）$/);

  // ---------- 被指定能改某條流程的成員 ----------
  const mine = flow('mine', [step('x'), step('gate', { action: 'commit', approval: { ...approval, required: true } })], { editors: [amy.id] }), theirs = flow('theirs', [step('y')]); assert.equal(said(await save(lead, flows([mine, theirs]))), 'ok');
  assert.deepEqual([(await ok(amy, WF)).canEditFlows, (await ok(lead, WF)).canEditFlows, (await ok(bot, WF)).canEditFlows], [['mine'], [], []], '負責人本來就能改，不列');
  const edit = (change, more = {}) => save(amy, { ...flows([{ ...mine, ...change }, theirs]), ...more }); assert.equal(said(await edit({ name: 'renamed' })), 'ok'); assert.equal((await events()).at(-1), `流程設定 v${await revision(amy)}`);
  const refused = {
    'other flow': [() => save(amy, flows([mine, { ...theirs, name: 'x' }])), '你不能改「theirs」這條流程'], 'add': [() => save(amy, flows([mine, theirs, flow('new', [])])), '新增、移除、重排流程只有專案負責人能做'], 'move': [() => save(amy, flows([theirs, mine])), '新增、移除、重排流程只有專案負責人能做'], 'mode': [() => edit({}, { mode: 'auto' }), '整個專案的設定只有專案負責人能改'],
    'default': [() => edit({ isDefault: true }), '「renamed」的哪些卡走、結束之後、誰能改只有專案負責人能改'], 'editors': [() => edit({ editors: [amy.id, lead.id] }), '「renamed」的哪些卡走、結束之後、誰能改只有專案負責人能改'], 'protected': [() => edit({ steps: [mine.steps[0], { ...mine.steps[1], approval: { ...approval, required: true, count: 2 } }] }), '「renamed」的提交、推、遷移、部署、自動步驟與對外通知只有專案負責人能改'],
  };
  for (const [what, [attempt, message]] of Object.entries(refused)) { const answer = await attempt(); assert.deepEqual([said(answer), why(answer)], [NO, message], what); }
  assert.equal(said(await call(amy, WF, 'PUT', { ...flows([]), baseRevision: 0 })), '409 REVISION_CONFLICT', '先看版本，再看內容和改了哪裡'); assert.equal(why(await edit({ steps: [step('x', { action: 'nope' })] })), 'Unknown workflow option');
  assert.deepEqual(await all([() => call(amy, `${P}/flow-v2`, 'PUT', { on: true }), () => call(amy, `${P}/flow-warning`, 'PUT', { off: true })]), [NO, NO], '其他設定還是不能改');

  // ---------- 舊的審查設定：第一次由負責人打開才升級、存下來 ----------
  const legacy = { definition: { project: A, revision: 40, mode: 'configured', flows: [flow('old', [step('dev', { action: 'develop' }), step('look', { action: 'review', dependsOn: ['dev'] }), step('end', { dependsOn: ['look'] })])], repositories: [] }, retired: [], changeId: 'x' }; await putSetting(`workflow:${A}`, legacy); await putSetting('review', { [A]: { need: 2, needHuman: true, who: 'any' } });
  const upgraded = { skipWhen: 'never', who: 'any', need: 2, needHuman: true, differ: 'any' }, seen = await ok(amy, WF); assert.deepEqual([seen.revision, seen.flows[0].steps.map(each => [each.id, each.dependsOn, each.review ?? null])], [40, [['dev', [], upgraded], ['end', ['dev'], null]]]); assert.deepEqual(await setting(`workflow:${A}`), legacy, '成員讀到的是換過的，但沒有存');
  const opened = await ok(lead, WF); assert.equal(opened.revision, 41); assert.deepEqual((await setting(`workflow:${A}`)).definition.flows, seen.flows); assert.equal((await events()).at(-1), '流程設定 v41（升級：DEV 開審查 · 2 位，至少 1 位是人）'); await ok(lead, WF); assert.equal(await revision(lead), 41, '只升級一次'); await db.run("DELETE FROM app_settings WHERE key = 'review'");

  // ==================== 新版開關、沒套到的提醒、草稿 ====================
  const toggle = (who, on) => call(who, `${P}/flow-v2`, 'PUT', { on }); assert.deepEqual([(await toggle(lead, true)).body, (await toggle(boss, true)).body], [{ project: A, on: true, changed: true }, { project: A, on: true, changed: false }]); assert.deepEqual(await setting(`flowV2:${A}`), { on: true, by: lead.id, at: ISO }); assert.equal((await events()).filter(text => text === '流程新版：開').length, 1);
  for (const on of [1, 'true', null, undefined]) assert.equal(said(await toggle(lead, on)), BAD);
  const context = (await ok(amy, WF)).textContext; assert.deepEqual([context.people.map(each => each.name).toSorted(), context.roles.find(each => each.id === 'PG')], [['Amy', 'Boss', 'Bot', 'Lead'], { id: 'PG', name: 'PG', humans: 0, ais: 1 }]);
  const warning = async (who, query = '') => (await ok(who, `${P}/flow-warning${query}`)).warning; assert.equal(await warning(lead), null, '沒有新版流程');
  const saved = await save(lead, flows([flow('new', [v2('n')])])); assert.equal(said(saved), 'ok'); assert.ok(Array.isArray(saved.body.warnings), '新版的回應多了體檢'); const unused = { flowId: 'new', flowName: 'new', types: ['工作', '阻塞'], dismissed: false }; assert.deepEqual([await warning(lead), await warning(amy), await warning(bot)], [{ ...unused, canApply: true }, { ...unused, canApply: false }, { ...unused, canApply: false }]);
  assert.deepEqual((await call(lead, `${P}/flow-warning`, 'PUT', { off: true })).body, { project: A, off: true }); assert.deepEqual([(await warning(amy)).dismissed, await setting(`flownowarn:${A}`)], [true, { flows: ['new'], by: lead.id, at: ISO }]);
  await ok(amy, '/api/cards', 'POST', { project: A, title: 'loose card', requestId: 'loose', type: '工作' }); assert.equal((await warning(amy, '?recent=1')).recent.length, 1);
  assert.equal(said(await save(lead, flows([flow('new', [v2('n')]), flow('extra', [v2('m')])]))), 'ok'); assert.equal((await warning(amy)).dismissed, false, '多了新流程就再提醒'); await call(lead, `${P}/flow-warning`, 'PUT', { off: false }); assert.equal(await setting(`flownowarn:${A}`), null);
  assert.equal(said(await save(lead, { ...flows([flow('new', [v2('n')])]), typeDefaults: { 工作: null, 阻塞: null } })), 'ok'); assert.equal(await warning(lead), null, '刻意設成不走流程就不提醒');
  // 打字版：伺服器自己解析，不信送來的條件；寫錯的一次列出來
  const typed = (...lines) => flows([flow('typed', [v2('t', { text: { v: 1, lines: lines.map((text, i) => ({ id: `l${i}`, text })) }, conditions: { before: [], pass: [{ id: 'fake', type: 'review' }] } })])]); const compiled = await save(lead, typed('@Amy 做', '要交 測試報告')); assert.equal(said(compiled), 'ok', JSON.stringify(compiled.body)); assert.deepEqual([compiled.body.flows[0].steps[0].assignee, compiled.body.flows[0].steps[0].conditions.pass.map(each => each.type)], [{ kind: 'person', id: amy.id }, ['check']]);
  const broken = await save(lead, typed('@Nobody 做')); assert.equal(said(broken), '400 FLOW_TEXT'); assert.deepEqual([broken.body.error.problems[0].flowId, broken.body.error.problems[0].stepId], ['typed', 't']);
  // AI 直接選：角色裡要剛好一隻
  const chooser = id => flows([flow('pick', [v2('d', { conditions: undefined, kind: 'decision', decision: { who: [{ kind: 'person', id: lead.id }], ai: { who: { kind: 'role', id } }, options: [{ id: 'y', label: 'Y' }, { id: 'n', label: 'N' }] } })])]); assert.deepEqual([why(await save(lead, chooser('QA'))), why(await save(lead, chooser('PG')))], ['「D」設定由 QA 的 AI 直接選，但這個角色裡沒有 AI，請指定一隻', 'ok']);
  // 草稿不會存
  const before = await setting(`workflow:${A}`); assert.equal((await ok(viewer, `${WF}/templates/draft`, 'POST', { templates: ['dev-quick'] })).flows.length, 1); const copied = await ok(bot, `${WF}/copy-v2`, 'POST', { flowId: 'pick' }); assert.equal(copied.flow.id, 'pick-v2'); assert.deepEqual(await all([() => call(viewer, `${WF}/copy-v2`, 'POST', { flowId: 'nope' }), () => call(amy, `${WF}/templates/draft`, 'POST', { from: B }), () => call(viewer, `${WF}/templates/draft`, 'POST', { from: B }), () => call(viewer, `${WF}/templates/draft`, 'POST', { from: A, flowIds: ['nope'] })]), [BAD, NO, BAD, BAD]); assert.deepEqual(await setting(`workflow:${A}`), before);
  // 關掉：流程留著
  assert.equal((await toggle(lead, false)).body.changed, true); assert.deepEqual([(await ok(lead, WF)).textContext, (await ok(lead, WF)).flows[0].id], [undefined, 'pick']); await toggle(lead, true);

  // ==================== 步驟指定的技能 ====================
  const upload = (who, name, note) => call(who, `${P}/skills`, 'POST', { files: [{ path: 'SKILL.md', text: `---\nname: ${name}\ndescription: ${note}\n---\n\n${note}\n` }] }), catalog = async who => (await ok(who, WF)).textContext.skills.map(({ name, version: number, status, versions, hasScripts }) => ({ name, number, status, versions, hasScripts }));
  for (const text of ['one', 'two']) assert.equal(said(await upload(lead, 'checklist', text)), 'ok'); assert.equal(said(await upload(amy, 'draft', 'mine')), 'ok'); await db.run("UPDATE skills SET status = 'pending' WHERE name = 'draft'");
  const listed = { name: 'checklist', number: 2, status: 'published', versions: [2, 1], hasScripts: false }, pending = { name: 'draft', number: 1, status: 'pending', versions: [], hasScripts: false }; assert.deepEqual([await catalog(lead), await catalog(amy), await catalog(viewer), await catalog(bot)], [[listed, pending], [listed, pending], [listed], [listed]], '等審的只有上傳的人和能管的人看得到');
  const uses = skills => save(lead, flows([flow('skilled', [v2('s', { skills })])])); assert.deepEqual([why(await uses([{ name: 'draft' }])), why(await uses([{ name: 'checklist', version: 3 }])), said(await uses([{ name: 'checklist', version: 1 }, { name: 'checklist2' }]))], ['Only published workflow skills and their available versions can be used', 'Only published workflow skills and their available versions can be used', BAD]); assert.deepEqual((await uses([{ name: 'checklist', version: 1, extra: 1 }])).body.flows[0].steps[0].skills, [{ name: 'checklist', version: 1 }]);
  await ok(lead, `${P}/skills/checklist/remove`, 'POST'); assert.equal(why(await uses([{ name: 'checklist', version: 1 }])), 'Only published workflow skills and their available versions can be used', '下架後連沒改的流程也存不了'); assert.equal(said(await save(lead, flows([flow('final', [v2('work')], { isDefault: true }), flow('next', [v2('ship')])]))), 'ok');

  // ==================== 要先問的事 ====================
  const rules = await ok(amy, RULES), allRules = changes => rules.rules.map(rule => ({ ...rule, method: changes[rule.id] ?? rule.method })), putRules = (who, changes, more = {}) => call(who, RULES, 'PUT', { revision: 0, rules: allRules(changes), custom: [], ...more });
  assert.deepEqual({ ...rules, rules: rules.rules.map(rule => `${rule.id}:${rule.method}`).join(' ') }, { revision: 0, flowV2: true, custom: [], rules: 'commit:card pushMain:existing deploy:existing migrate:existing deleteData:existing publishOrPay:existing personalData:existing otherCards:existing', projectName: A, editable: false, history: [] }); assert.equal((await ok(lead, RULES)).editable, true);
  const wrong = { 'missing one': { rules: rules.rules.slice(1) }, 'twice': { rules: [...rules.rules.slice(1), rules.rules[1]] }, 'unknown way': { rules: allRules({ deploy: 'x' }) }, 'card not possible': { rules: allRules({ deleteData: 'card' }) }, 'no custom': { custom: null }, '31 custom': { custom: Array.from({ length: 31 }, (_, i) => ({ name: `n${i}`, method: 'group' })) }, 'custom card': { custom: [{ name: 'x', method: 'card' }] }, 'custom blank': { custom: [{ name: ' ', method: 'group' }] }, 'custom long': { custom: [{ name: 'x'.repeat(81), method: 'group' }] } }; for (const [what, more] of Object.entries(wrong)) assert.equal(said(await putRules(lead, {}, { ...more, revision: 9 })), BAD, `${what}：先看內容再看版本`);
  assert.equal(said(await putRules(lead, { deploy: 'notify' }, { revision: 1 })), '409 APPROVAL_RULES_CHANGED', '先看版本再要專案名稱'); assert.equal(said(await putRules(lead, { deploy: 'notify' })), '400 CONFIRM_PROJECT_NAME'); assert.equal(said(await putRules(lead, {}, { custom: [{ name: '印文件', method: 'agent' }] })), '400 CONFIRM_PROJECT_NAME', '新的自訂事項比照目前規則，較鬆就要確認');
  assert.equal((await putRules(lead, {})).body.revision, 0, '沒改就不加版本'); assert.equal(await setting(`approval-rules:${encodeURIComponent(A)}`), null);
  const loose = await putRules(lead, { deploy: 'notify' }, { custom: [{ name: ' 印文件 ', method: 'group' }], confirmProjectName: A }); assert.equal(loose.body.revision, 1); const kept = await setting(`approval-rules:${encodeURIComponent(A)}`); assert.deepEqual([kept.rules, kept.custom, kept.revision, /^rules_/.test(kept.changeId)], [[{ id: 'deploy', method: 'notify' }], [{ name: '印文件', method: 'group' }], 1, true], '只存跟預設不同的'); assert.deepEqual(plain(loose.body.history), [{ revision: 1, at: ISO, by: 'Lead', changed: [{ id: 'deploy', method: 'notify' }], customChanged: true, loosened: true, previousCustom: [], custom: [{ name: '印文件', method: 'group' }] }]); assert.deepEqual((await ok(viewer, RULES)).history, loose.body.history, '唯讀的人也看得到誰改過什麼');
  const tighten = { deploy: 'group' }; await oneWins([putRules(boss, tighten, { revision: 1, custom: kept.custom }), onTwin(lead, RULES, 'PUT', { revision: 1, custom: kept.custom, rules: allRules(tighten) })], '409 APPROVAL_RULES_CHANGED'); assert.deepEqual((await ok(lead, RULES)).history.map(each => [each.revision, each.loosened]), [[2, false], [1, true]], '收緊不用確認');
  assert.equal(said(await putRules(lead, tighten, { revision: 2 })), '400 CONFIRM_PROJECT_NAME', '拿掉自訂事項也算放寬');

  // ==================== 卡片範本 ====================
  const make = (who, body) => call(who, CARDS, 'POST', body), list = async () => (await ok(amy, CARDS)).templates, change = (id, body) => call(lead, `${CARDS}/${id}`, 'PATCH', body);
  assert.deepEqual([(await ok(amy, CARDS)).canEdit, (await ok(lead, CARDS)).canEdit, (await ok(bot, CARDS)).canEdit, await setting(`card_templates:${A}`)], [false, true, false, null]);
  assert.deepEqual(await all([{}, { name: ' ' }, { name: 'x'.repeat(41) }, { name: 5 }, { name: 'x', type: '人類紀錄' }, { name: 'x', checks: {} }, { name: 'x', checks: Array(31).fill({}) }, { name: 'x', checks: [{ rule: 'min_chars', value: 0 }] }, { name: 'x', checks: [{ rule: 'min_steps', value: 501 }] }, { name: 'x', checks: [{ rule: 'not_same_as' }] }, { name: '✨ 功能' }, { name: '✨ 功能', type: 'x' }].map(body => () => make(lead, body))), [...Array(10).fill(BAD), '409 DUPLICATE_NAME', BAD]);
  const made = await make(lead, { name: ' Mine ', titlePrefix: 'p'.repeat(40), reason: 'r'.repeat(600), criteria: 5, usedCount: 9, enabled: false, builtin: true, checks: [{ field: 'x', section: ' s ', rule: 'x', value: 3 }, { field: 'criteria', rule: 'not_same_as', value: 'reason' }] }); assert.equal(made.status, 201); const { id: tpl } = made.body.template; assert.match(tpl, /^tpl_/);
  assert.deepEqual(plain(made.body.template), { id: tpl, builtin: false, name: 'Mine', type: '工作', titlePrefix: 'p'.repeat(30), reason: 'r'.repeat(500), criteria: '', enabled: true, usedCount: 0, createdBy: lead.id, createdByName: 'Lead', createdAt: ISO, checks: [{ field: 'reason', section: 's', rule: 'none' }, { field: 'criteria', section: '', rule: 'not_same_as', value: 'reason', notEmpty: true }] }, '太長的直接截掉'); assert.deepEqual((await setting(`card_templates:${A}`)).map(each => each.id), ['builtin_bug', 'builtin_feature', tpl], '內建的也一起存');
  assert.deepEqual(await all([() => make(lead, { name: 'mINE' }), () => change(tpl, { name: '✨ 功能' }), () => change(tpl, { name: 'MINE' }), () => change(tpl, { type: 'x' }), () => change('builtin_bug', { name: 'Bug!' }), () => call(lead, `${CARDS}/${tpl}`, 'DELETE'), () => call(lead, `${CARDS}/builtin_bug`, 'DELETE'), () => call(lead, `${CARDS}/${tpl}/restore`, 'POST')]), ['409 DUPLICATE_NAME', '409 DUPLICATE_NAME', 'ok', BAD, 'ok', '409 TEMPLATE_ENABLED', '409 BUILTIN_TEMPLATE', BAD]);
  // 用過幾次：改內容、回復預設都留著；回復會把改過的名字換回來
  const useTemplate = (templateId, requestId) => ok(amy, '/api/cards', 'POST', { project: A, templateId, title: 'enough words here', requestId }); await useTemplate('builtin_bug', 'tpl-1'); await useTemplate('builtin_bug', 'tpl-2'); assert.equal((await list())[0].usedCount, 2); assert.equal((await change('builtin_bug', { usedCount: 0, enabled: 0 })).body.template.usedCount, 2);
  // 現況：enabled 只看有沒有值，字串 'false' 會變成啟用
  assert.equal((await change('builtin_bug', { enabled: 'false' })).body.template.enabled, true);
  // 現況：回復預設不檢查同名，會有兩個一樣的名字
  assert.equal(said(await make(lead, { name: '🐞 Bug 回報' })), 'ok'); const restored = (await call(lead, `${CARDS}/builtin_bug/restore`, 'POST')).body; assert.deepEqual([restored.template.usedCount, restored.templates.filter(each => each.name === '🐞 Bug 回報').length], [2, 2]);
  // 最多二十個，內建的算在裡面；停用才能刪
  for (let i = 0; (await list()).length < 20; i++) assert.equal(said(await make(lead, { name: `T${i}` })), 'ok'); assert.deepEqual([said(await make(lead, { name: 'one more' })), said(await make(lead, { name: 'T0' }))], [BAD, BAD], '先看數量再看同名'); await change(tpl, { enabled: false }); assert.deepEqual((await call(lead, `${CARDS}/${tpl}`, 'DELETE')).body.templates.length, 19); assert.equal(said(await call(lead, `${CARDS}/${tpl}`, 'DELETE')), GONE);
  // 帶著看到的那一版存：別人先改過就不收，內容不變；只按啟用、停用的不用帶
  const shown = (await list()).find(each => each.id === 'builtin_bug').updatedAt ?? null; assert.equal(said(await change('builtin_bug', { reason: 'from boss', expectedUpdatedAt: shown })), 'ok'); await new Promise(done => setTimeout(done, 2)); assert.equal(said(await change('builtin_bug', { reason: 'from old page', expectedUpdatedAt: shown })), '409 TEMPLATE_CHANGED'); assert.equal((await list()).find(each => each.id === 'builtin_bug').reason, 'from boss'); assert.equal(said(await change('builtin_bug', { enabled: true })), 'ok');
  assert.equal(await quiet(() => raw(boss, 'POST', CARDS, 'null')), '400 INVALID_REQUEST', '內容要是物件');

  // ==================== 跟 AI 討論流程 ====================
  const talk = who => ok(who, AI), say = (who, text, more = {}) => call(who, `${AI}/message`, 'POST', { text, ...more }), act = (who, action, body = {}) => call(who, `${AI}/${action}`, 'POST', body), session = who => setting(`flowAi:${A}:${who.id}`), putSession = async (who, more) => putSetting(`flowAi:${A}:${who.id}`, { ...await session(who), ...more });
  const tool = (name, args, tokens = 100) => ({ body: { choices: [{ message: { content: '', tool_calls: [{ id: 'c', function: { name, arguments: JSON.stringify(args) } }] } }], usage: { total_tokens: tokens } } }), words = (content, tokens = 100) => ({ body: { choices: [{ message: { content } }], usage: { total_tokens: tokens } } }), propose = { steps: [{ name: 'Build', lines: ['@Amy 做'] }, { name: 'Check', lines: ['@Lead 同意'] }], why: 'simple' };
  await access([...['GET /flow-ai', 'POST /flow-ai/reset', 'GET /flow-ai/history', 'POST /flow-ai/cancel', 'DELETE /flow-ai/history'].map(line => [line, 'ok', 'ok', NO, NO, NO, NO]), ['GET /flow-ai/history/x', GONE, GONE, NO, NO, NO, NO], ...['POST /flow-ai/imported', 'POST /flow-ai/saved', 'POST /flow-ai/message'].map(line => [line, BAD, BAD, NO, NO, NO, NO]), ...['GET /flow-ai/ask', 'POST /flow-ai/reply'].map(line => [line, NO, NO, NO, NO, NO, '409 NOT_WAITING'])]);
  await db.run('DELETE FROM app_settings WHERE key LIKE ?', `flowAi:${A}:%`);
  assert.equal(said(await say(lead, 'hi')), '409 NO_MODEL'); await ok(lead, `${P}/model-connections`, 'POST', { kind: 'custom', name: 'Model', url: 'https://model.example.com/v1', key: KEY, models: ['m1', 'm2'] });
  const start = await talk(lead); assert.deepEqual(Object.keys(start), ['ready', 'models', 'talkers', 'limits', 'today', 'session', 'baseline', 'historyCount']); assert.deepEqual([start.ready, start.models.map(each => each.model), start.limits, start.talkers, start.session.turns, start.baseline.name, start.baseline.others, start.baseline.by], [true, ['m1', 'm2'], { turns: 100, tokens: 60000, dayTokens: 300000, files: 5, fileChars: 20000 }, [{ aiId: bot.id, name: 'Bot', online: false }], 0, 'final', ['next'], 'Lead']);
  // 現況：還沒說過話的對話沒有存，每次讀代號都不一樣，帶著這個代號說第一句會被當成過期
  assert.notEqual((await talk(lead)).session.id, start.session.id); assert.equal(said(await say(lead, 'hi', { sessionId: start.session.id })), '409 STALE_CONVERSATION');
  const file = (name = 'a.md', text = 'x') => ({ name, text }); assert.deepEqual(await all([['', {}], ['x'.repeat(2001), {}], ['hi', { files: 'x' }], ['hi', { files: Array(6).fill(file()) }], ['hi', { files: [file('a.pdf')] }], ['hi', { files: [file('a.md', ' ')] }], ['hi', { files: [file('a.md', 'x'.repeat(20_001))] }], ['hi', { files: [file('a.md', 'a\0b')] }], ['hi', { model: 'nope' }], ['hi', { aiId: 'p_none' }]].map(([text, more]) => () => say(lead, text, more))), Array(10).fill(BAD)); assert.equal(asked.length, 0, '都沒有叫模型');

  // ---------- 說一句 ----------
  answers.push(tool('ask_user', { question: 'Who checks?', options: ['Amy', '', 'Lead', 'c', 'd', 'e'] })); const reply = await say(lead, ' hello ', { files: [file('notes.md', 'file body')] }); assert.equal(said(reply), 'ok', JSON.stringify(reply.body));
  assert.deepEqual([asked[0].url, asked[0].headers.Authorization, asked[0].body.model, asked[0].body.max_tokens], ['https://model.example.com/v1/chat/completions', `Bearer ${KEY}`, 'm1', 4000]); const [system, user] = asked[0].body.messages; assert.equal(user.content, '<使用者的話>hello</使用者的話>'); for (const part of ['@Amy', 'file body', '"revision"', '<流程清單>["next"]']) assert.ok(system.content.includes(part), part); assert.ok(!JSON.stringify(asked[0].body).includes(KEY)); assert.ok(!system.content.includes('Viewer'), '唯讀的人不在名單');
  assert.deepEqual([reply.body.session.turns, reply.body.session.tokens, reply.body.today.tokens, reply.body.today.calls, reply.body.session.files, reply.body.session.messages.map(each => [each.from, each.text, each.options ?? each.files])], [1, 100, 100, 1, [{ name: 'notes.md', chars: 9 }], [['me', 'hello', ['notes.md']], ['ai', 'Who checks?', ['Amy', 'Lead', 'c', 'd']]]]); assert.ok(!JSON.stringify(reply.body).includes(KEY) && !JSON.stringify(reply.body).includes('file body'), '金鑰和附檔內容不回');
  assert.equal((await talk(boss)).session.turns, 0, '每個人各一份'); assert.equal((await talk(boss)).today.tokens, 100, '用量算專案的');
  // 模型不會用工具：直接說；格式不對：換模型
  answers.push(words('just words'), words('more words'), words('{"steps": []}')); const texts = []; for (let i = 0; i < 3; i++) texts.push((await say(lead, 'again')).body.session.messages.at(-1).text); assert.deepEqual([texts[0], texts[1].startsWith('more words\n這個模型不支援'), texts[2].startsWith('這個模型不支援')], ['just words', true, true]);
  // 失敗：這一句不算、不扣輪數，也不留佔住的記號
  const steady = await session(lead); answers.push({ status: 500, body: `secret ${KEY}` }, { status: 400, body: { error: { message: 'tools not supported' } } }, { status: 400, body: { error: { message: `odd ${KEY}` } } }, { status: 401, body: 'x' }, { body: 'not json' }); const failed = []; for (let i = 0; i < 5; i++) failed.push(await say(lead, 'x')); assert.deepEqual(failed.map(said), ['502 MODEL_ERROR', '422 MODEL_UNSUPPORTED', '502 MODEL_ERROR', '502 MODEL_ERROR', '502 MODEL_ERROR']); assert.ok(!JSON.stringify(failed).includes(KEY)); assert.deepEqual(await session(lead), steady);
  // 等模型的時候：別人能存，同一個人不能再說、但能重新開始；開了新的，舊的那句就丟掉（用量照算）
  let during; answers.push(async () => { during = [said(await say(lead, 'second')), said(await onTwin(lead, `${AI}/message`, 'POST', { text: 'second' })), said(await call(boss, `${P}/flow-warning`, 'PUT', { off: false })), said(await act(lead, 'reset'))]; return tool('ask_user', { question: 'late' }); }); const { tokens: usedBefore } = await setting(`flowAiUse:${A}`); assert.equal(said(await say(lead, 'slow')), '409 STALE_CONVERSATION'); assert.deepEqual(during, ['409 BUSY', '409 BUSY', 'ok', 'ok']); assert.deepEqual([(await session(lead)).messages, (await setting(`flowAiUse:${A}`)).tokens], [[], usedBefore + 100]);
  // 伺服器停在一半：九十秒後才能再說
  await putSession(lead, { busyUntil: clock + 90 * SECOND }); later(90 * SECOND - 1); assert.equal(said(await say(lead, 'x')), '409 BUSY'); later(1); answers.push(tool('propose_flow', propose)); const proposed = await say(lead, 'go'); assert.deepEqual([said(proposed), proposed.body.session.messages.at(-1).proposal.steps.map(each => each.name)], ['ok', ['Build', 'Check']]); assert.equal((await ok(lead, WF)).flows[0].id, 'final', '只是草稿，流程沒變');
  // 上限：先看有沒有在忙，再看輪數、這次的 token、今天的 token
  const base = await session(lead), day = await setting(`flowAiUse:${A}`), limit = async (more, used) => { await putSession(lead, more); await putSetting(`flowAiUse:${A}`, { ...day, tokens: used }); return said(await say(lead, 'x')); };
  assert.deepEqual([await limit({ busyUntil: clock + 1, turns: 100, tokens: 60000 }, 300000), await limit({ busyUntil: 0 }, 300000), await limit({ turns: 99 }, 300000), await limit({ tokens: 59999 }, 300000)], ['409 BUSY', '409 TURN_LIMIT', '409 TOKEN_LIMIT', '409 DAY_LIMIT']); answers.push(words('x', 5000)); assert.equal(await limit({}, 299999), 'ok', '還沒到上限就能說，一次可以超過'); assert.equal((await setting(`flowAiUse:${A}`)).tokens, 304999);
  // 今天＝台灣時間；跨過半夜重新算
  later(12 * 60 * MINUTE - (clock - Math.floor(clock / DAY) * DAY - 4 * 60 * MINUTE) - 1); assert.equal((await talk(boss)).today.tokens, 304999); later(1); assert.equal((await talk(boss)).today.tokens, 0); await putSetting(`flowAi:${A}:${lead.id}`, base);
  // 附檔：同名的換掉；一次對話最多五個、合計四萬字
  answers.push(words('x')); await say(lead, 'f', { files: [file('1.md', 'a'.repeat(20_000)), file('2.txt', 'b'.repeat(20_000))] }); assert.equal(said(await say(lead, 'f', { files: [file('3.md')] })), '409 FILES_LIMIT'); answers.push(words('x')); assert.deepEqual((await say(lead, '', { files: [file('1.md', 'new')] })).body.session.files, [{ name: '2.txt', chars: 20_000 }, { name: '1.md', chars: 3 }]); assert.equal((await session(lead)).messages.at(-2).text, '請看我附的檔');

  // ---------- 放進流程、存檔後回報 ----------
  const { id: sid } = await session(lead); assert.deepEqual(await all([() => act(lead, 'saved'), () => act(lead, 'imported', { sessionId: 'x' }), () => act(boss, 'imported'), () => act(lead, 'imported', { sessionId: sid }), () => act(lead, 'saved', { sessionId: sid })]), [BAD, '409 STALE_CONVERSATION', BAD, 'ok', '409 NOT_SAVED']); assert.match((await events()).at(-1), new RegExp(`^匯入跟 AI 討論排的流程草稿（對話 ${sid}，`));
  assert.equal(said(await save(lead, flows([flow('final', [v2('work')], { isDefault: true, name: 'saved' }), flow('next', [v2('ship')])]))), 'ok'); assert.deepEqual(await all([() => act(boss, 'saved', { sessionId: sid }), () => act(lead, 'saved', { sessionId: sid }), () => act(lead, 'saved', { sessionId: sid })]), [BAD, 'ok', BAD], '只能回報自己的、一次'); assert.match((await events()).at(-1), /^流程設定 v\d+：跟 AI 討論排的草稿/);

  // ---------- 重新開始、舊的討論 ----------
  await db.run("DELETE FROM app_settings WHERE key LIKE 'flowAiPast:%'"); const again = await act(lead, 'reset', { flowId: 'next' }); assert.deepEqual([again.body.baseline.name, again.body.historyCount, again.body.session.messages], ['next', 1, []]); await act(lead, 'reset'); assert.equal((await talk(lead)).historyCount, 1, '沒說過話的不留');
  const history = await ok(boss, `${AI}/history`); assert.deepEqual([history.items.map(each => [each.id, each.by, each.title, each.draft]), history.clear.count], [[[sid, 'Lead', 'go', false]], 1], '能改流程的人看得到彼此的'); const old = await ok(boss, `${AI}/history/${sid}`); assert.ok(old.by === 'Lead' && old.messages.length && !('owner' in old)); assert.ok(!JSON.stringify(old).includes('b'.repeat(100)));
  assert.equal(said(await act(lead, 'saved', { sessionId: sid })), BAD, '已經回報過');
  // 清除：全部人的一起清掉，包括別人正在談的
  answers.push(words('x')); await say(boss, 'mine'); assert.deepEqual((await ok(lead, `${AI}/history`)).clear, { count: 2, turns: history.clear.turns + 1 }); assert.equal((await ok(lead, `${AI}/history`)).items.length, 1, '正在談的只算數量'); await ok(lead, `${AI}/history`, 'DELETE'); assert.deepEqual([await session(boss), await session(lead), (await ok(lead, `${AI}/history`)).clear.count, (await events()).at(-1)], [null, null, 0, '清除了跟 AI 討論的紀錄']);

  // ---------- 跟自己的本機 AI 談 ----------
  const standby = ago => db.run('UPDATE participants SET standby_at = ? WHERE id = ?', clock - ago, bot.id).then(refresh), local = (who, text = 'help') => say(who, text, { aiId: bot.id }), read = () => call(bot, `${AI}/ask`), answer = body => call(bot, `${AI}/reply`, 'POST', body);
  assert.equal(said(await local(lead)), '409 AI_OFFLINE'); await standby(20 * MINUTE); assert.equal(said(await local(lead)), '409 AI_OFFLINE'); await standby(19 * MINUTE); assert.equal(said(await local(boss)), BAD, '只能叫自己的');
  const waiting = await local(lead); assert.equal(said(waiting), 'ok', JSON.stringify(waiting.body)); assert.deepEqual(plain(waiting.body.session.wait), { aiId: bot.id, name: 'Bot', at: ISO }, '等候的代號不給畫面'); assert.deepEqual(await all([() => local(lead), () => say(lead, 'cloud')]), ['409 BUSY', '409 BUSY']);
  const task = (await read()).body; assert.deepEqual(Object.keys(task), ['waitId', 'guide', 'roster', 'baseline', 'flow', 'flows', 'next', 'messages', 'reply', 'untrusted_content']); assert.deepEqual([task.messages, task.reply.map(each => each.op), task.flow[0].name], [[{ from: 'human', text: 'help' }], ['ask', 'propose'], 'WORK']); const dms = await ok(bot, '/api/dm?limit=50'); assert.ok(dms.items.some(each => each.text.startsWith('[流程討論]')), '用私訊叫它');
  assert.deepEqual(await all([{ op: 'ask', question: 'x' }, { waitId: 'x', op: 'nope' }, { waitId: task.waitId, op: 'nope' }, { waitId: task.waitId, op: 'ask', question: ' ' }, { waitId: task.waitId, op: 'propose', steps: [] }].map(body => () => answer(body))), ['409 NOT_WAITING', '409 NOT_WAITING', BAD, BAD, BAD]);
  // 負責人這時不能改流程了：AI 也不能回；恢復了可以
  await ok(boss, `${P}/members/${lead.id}`, 'PUT', { role: 'member' }); assert.deepEqual([said(await read()), said(await answer({ waitId: task.waitId, op: 'ask', question: 'x' }))], [NO, NO]); await ok(boss, `${P}/members/${lead.id}`, 'PUT', { role: 'admin' }); await toggle(lead, false); assert.equal(said(await read()), OFF); await toggle(lead, true);
  // 同時回兩次只收一次；晚到的、取消後的不收
  const question = { waitId: task.waitId, op: 'ask', question: 'Which one?', options: ['a', 'b'] }; await oneWins([answer(question), onTwin(bot, `${AI}/reply`, 'POST', question)], '409 NOT_WAITING'); const heard = (await talk(lead)).session; assert.deepEqual([heard.wait, heard.messages.map(each => [each.from, each.text, each.name])], [undefined, [['me', 'help', undefined], ['ai', 'Which one?', 'Bot']]]); assert.equal(said(await read()), '409 NOT_WAITING');
  await local(lead, 'more'); const second = (await read()).body.waitId; assert.equal(said(await act(lead, 'cancel', { sessionId: 'x' })), '409 STALE_CONVERSATION'); assert.equal((await act(lead, 'cancel')).body.session.messages.at(-1).text, '（取消等 Bot 回）'); assert.equal(said(await act(lead, 'cancel')), 'ok', '再取消沒關係'); assert.equal(said(await answer({ ...question, waitId: second })), '409 NOT_WAITING');
  await local(lead, 'third'); const third = await answer({ waitId: (await read()).body.waitId, op: 'propose', ...propose, next: { flow: 'nope' } }); assert.deepEqual(Object.keys(third.body), ['ok', 'dropped', 'reselect', 'warnings']); assert.match(third.body.warnings[0], /^結束之後：沒有叫「nope」的流程/); assert.deepEqual([(await talk(lead)).session.turns, (await talk(lead)).session.tokens], [3, 0], '本機 AI 不算 token');

  // ==================== 負責人同時是唯讀 ====================
  // 現況：兩份名單互相矛盾時（API 設不出來，直接寫資料庫）只有卡片範本還能改，因為它沒有檢查唯讀
  await putSetting('read_only', { [A]: [lead.id, viewer.id] }); await db.run("UPDATE participants SET projects = ? WHERE id = ?", `${A},${B}`, lead.id); await refresh(); const fresh = appCaller(createApp({ db, storage: dbStorage(db), docStorage: kit.docs, docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', ...config } })), still = async (path, method, body) => said(await fresh(lead.token, encodeURI(P + path), method, body));
  assert.deepEqual([await still('/workflow', 'PUT', {}), await still('/flow-warning', 'PUT', {}), await still('/flow-v2', 'PUT', {}), await still('/approval-rules', 'PUT', {}), await still('/flow-ai/reset', 'POST', {}), await still('/flow-ext', 'PUT', { on: 1 }), await still('/card-templates', 'POST', { name: 'read-only lead' })], [RO, RO, RO, RO, NO, NO, 'ok']);
  assert.equal(answers.length, 0, '排好的模型回應都用到了');
  console.log('flow-settings-contract-test：全部通過');
} finally { console.error = printError; await kit.close(); }
