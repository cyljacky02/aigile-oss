// 備份與匯入（src/backup*.ts）：誰能用、檢查的順序、每張表每一欄原樣搬過去、哪些不帶、分頁大小、壞掉的備份、
// 匯入到一半失敗或重來、匯入時別人在寫、兩個伺服器一起用、收尾時改了什麼。backup-test 走一遍真的使用流程，這裡看細節。
// 標「現況」的是看起來怪、但搬的時候要先照舊的行為。
// 用法：node scripts/backup-contract-test.js
import assert from 'node:assert/strict';
import { createApp } from '../src/core.ts';
import { dbStorage } from '../src/storage-db.ts';
import { APP_VERSION } from '../src/version.ts';
import { keepSoFar } from '../src/request-transaction.ts';
import { contractKit } from './contract-kit.mjs';
import { appCaller } from './test-call.js';
import { testToken } from './test-token.js';

const A = '預設專案', docId = 'doc_kept', AT = '2026-03-01T00:00:00.000Z', LOG = process.env.CONTRACT_LOG;
const HEAD = { format: 'aigile-backup', formatVersion: 1, appVersion: APP_VERSION };
const CONFIG = { peopleCheckMs: '1', projectsCheckMs: '1' };
const said = ({ status, body }) => (status < 300 ? 'ok' : `${status} ${body.error.code}`);
const kits = [];
/** 一個站。serve()：同一個資料庫的另一個伺服器 */
async function site(name, config = {}) {
  const kit = await contractKit(`backup-${name}`, { ...CONFIG, ...config }), { db } = kit;
  kits.push([name, kit]);
  const add = (table, row) => db.run(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`, ...Object.values(row));
  const count = async (table, where = 'TRUE', ...args) => (await db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, ...args)).n;
  const setting = async key => (await db.get('SELECT value FROM app_settings WHERE key = ?', key))?.value ?? null;
  const refresh = async () => { await db.run("INSERT INTO app_settings (key, value) VALUES ('people_ver', 'x'), ('projects_ver', 'x') ON CONFLICT (key) DO UPDATE SET value = app_settings.value || 'x'"); await new Promise(resolve => setTimeout(resolve, 5)); };
  const begin = (who, more = {}) => kit.call(who, '/api/admin/restore/begin', 'POST', { ...HEAD, ...more });
  const rows = (who, table, list, restoreId) => kit.call(who, '/api/admin/restore/rows', 'POST', { table, rows: list, restoreId });
  const doc = (who, id, bytes, restoreId) => kit.call(who, `/api/admin/restore/doc?id=${id}${restoreId ? `&restoreId=${restoreId}` : ''}`, 'POST', bytes);
  const finish = (who, body = {}) => kit.call(who, '/api/admin/restore/finish', 'POST', body);
  const serve = (more = {}) => {
    const send = appCaller(createApp({ db, storage: dbStorage(db), docStorage: kit.docs, docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0', ...CONFIG, ...config, ...more } }));
    return (who, url, method = 'GET', body) => send(who?.token, encodeURI(url), method, body, body instanceof Uint8Array);
  };
  /** 下一批帶有這個值的寫入，送出前先做 work */
  const beforeWrite = (value, work) => {
    const { batch } = db; let isDone = false;
    db.batch = async (statements, ...rest) => {
      if (statements.some(([, args]) => args.some(arg => typeof arg === 'string' && arg.includes(value)))) { db.batch = batch; isDone = true; await work(); keepSoFar(); } // 模擬別台伺服器做的，這次被拒絕也要留著
      return batch.call(db, statements, ...rest);
    };
    return () => { db.batch = batch; assert.ok(isDone, `沒有遇到 ${value}`); };
  };
  return { ...kit, add, count, setting, refresh, begin, rows, doc, finish, serve, beforeWrite };
}
/** 跟網頁一樣：先拿清單，再一頁一頁拿 */
async function exportAll({ ok }, who, files = 1) {
  const info = await ok(who, `/api/admin/backup?files=${files}`), tables = {}, pages = {};
  for (const { name, count } of info.tables) {
    tables[name] = []; pages[name] = [];
    for (let after = 0; after != null;) {
      const page = await ok(who, `/api/admin/backup/rows?table=${name}&after=${after}&files=${files}`);
      assert.deepEqual(Object.keys(page), ['table', 'rows', 'next']);
      tables[name].push(...page.rows); pages[name].push(page.rows.length); after = page.next;
    }
    if (name !== 'app_settings') assert.equal(tables[name].length, count, name);
  }
  return { info, tables, pages };
}
async function importTables(target, who, tables, restoreId) {
  for (const [table, list] of Object.entries(tables)) for (let i = 0; i < list.length; i += 200) {
    const answer = await target.rows(who, table, list.slice(i, i + 200), restoreId);
    assert.equal(answer.status, 200, `${table} ${JSON.stringify(answer.body)}`);
  }
}

try {
  // ==================== 匯出 ====================
  const a = await site('a'), { db, ok, call, add } = a;
  const boss = await a.person('Boss', [A]), home = await a.person('Home', [A]), lead = await a.person('Lead', [A]), amy = await a.person('Amy', [A]), reader = await a.person('Reader', [A]), bot = await a.ai(boss, 'Bot', [A]);
  await db.run('UPDATE participants SET is_admin = 1 WHERE id = ?', home.id);
  await add('app_settings', { key: 'project_leaders', value: JSON.stringify({ [A]: [lead.id] }) }); await add('app_settings', { key: 'read_only', value: JSON.stringify({ [A]: [reader.id], 第二專案: [reader.id] }) }); await a.refresh();
  const ROUTES = [['/api/admin/backup/status'], ['/api/admin/backup'], ['/api/admin/backup/rows?table=nope'], ['/api/admin/backup/doc?id='],
    ['/api/admin/restore/begin', 'POST', {}], ['/api/admin/restore/rows', 'POST', {}], ['/api/admin/restore/doc', 'POST', {}], ['/api/admin/restore/finish', 'POST', {}]];
  const sweep = async (kit, who) => { const answers = []; for (const route of ROUTES) answers.push(said(await kit.call(who, ...route))); return answers; };
  const notAdmin = ['403 NOT_ADMIN', '403 NOT_ADMIN', '403 NOT_ADMIN', '403 NOT_ADMIN', '403 NOT_ADMIN', '409 NOT_RESTORING', '409 NOT_RESTORING', '409 NOT_RESTORING'];
  const allowed = ['ok', 'ok', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '409 NOT_RESTORING', '409 NOT_RESTORING', '409 NOT_RESTORING'];
  assert.deepEqual(await sweep(a, boss), allowed); assert.deepEqual(await sweep(a, home), allowed, '工作區管理員，站上只有一個工作區');
  assert.deepEqual(await sweep(a, amy), notAdmin); assert.deepEqual(await sweep(a, lead), notAdmin, '負責人');
  const readOnly = await sweep(a, reader); a.note('read only', readOnly); assert.deepEqual(readOnly.slice(0, 4), notAdmin.slice(0, 4)); assert.ok(readOnly.every(answer => answer !== 'ok'));
  assert.deepEqual(await sweep(a, bot), ROUTES.map(() => '403 FORBIDDEN'), 'AI'); assert.deepEqual([...new Set(await sweep(a, null))], ['401 INVALID_TOKEN']);

  // ---------- 每張表放資料：每個文字欄位都是有空白的 JSON，搬過去一個字都不能變 ----------
  const { tables: listed } = await ok(boss, '/api/admin/backup?files=1'), columns = {};
  for (const { name } of listed) columns[name] = await db.all("SELECT column_name AS name, data_type AS type, is_identity AS identity FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? AND column_name <> 'rowid' ORDER BY ordinal_position", name);
  const filled = (table, more = {}) => ({ ...Object.fromEntries(columns[table].map(({ name, type }) => [name, type === 'bigint' ? 7 : type === 'bytea' ? new Uint8Array([0, 255, 128, 10]) : `{ "${table}" : "${name}" }`])), ...more });
  const card = (await ok(boss, '/api/cards', 'POST', { project: A, title: 'First', requestId: 'one' })), second = await ok(boss, '/api/cards', 'POST', { project: A, title: 'Second', requestId: 'two' });
  const [{ seq: one }, { seq: two }] = await db.all('SELECT seq FROM cards ORDER BY seq'); assert.ok(card.cardId && second.cardId);
  const said1 = await ok(boss, '/api/messages', 'POST', { project: A, text: 'Hello', requestId: 'hi', recipientIds: [amy.id] });
  await ok(boss, `/api/cards/${card.cardId}/notes`, 'POST', { text: 'Note' }); const note = (await db.get('SELECT MAX(id) AS id FROM card_log')).id;
  const FILL = {
    workspaces: null, participants: null, app_settings: null, // 下面自己放
    projects: { id: 'prj_filled', name: 'Filled', workspace_id: 'default', visibility: 'private', archived: 1, deleted_at: null, purged_at: null },
    project_statuses: { id: 9001, project: 'prj_filled' }, project_identity_claims: { project_id: 'prj_filled' },
    workspace_members: { workspace_id: 'ws_x', participant_id: boss.id, role: 'admin' }, project_creation_requests: { status: 'rejected' },
    messages: { seq: 9002, id: 'msg_filled', workspace_id: 'default', deleted_at: null, purged_at: null }, notifications: { id: 'ntf_filled', status: 'acked' },
    cards: { seq: 9003, project: 'prj_filled', status: '已封存', status_id: null, parent_seq: one, release_card_seq: one }, card_log: { card_seq: one }, card_links: { from_seq: one, to_seq: two, kind: 'related' },
    docs: { id: docId, project: A, deleted_at: null }, card_attachments: { doc_id: docId, card_seq: one, note_id: note, human_only: 1 }, card_reviews: { ev: 'void' },
    files: { id: 'file_filled', message_id: null }, file_chunks: { file_id: 'file_filled' }, file_audit: { file_id: null },
    human_intro_notices: { message_id: said1.messageId }, human_intro_profile_notices: { notification_id: 'ntf_filled', author_id: boss.id },
  };
  await db.run("INSERT INTO workspaces (id, name, create_projects) VALUES ('ws_x', 'X', 'approval')");
  for (const { name } of listed) if (FILL[name] !== null) await add(name, filled(name, FILL[name])).catch(error => { throw new Error(`${name}：${error.message}`); });
  await add('docs', filled('docs', { id: 'doc_deleted', project: A })); await add('file_chunks', filled('file_chunks', { file_id: 'skillpack_1' })); await add('file_chunks', filled('file_chunks', { file_id: 'skillpackX1' }));
  await add('avatar_proposals', filled('avatar_proposals', { id: 'avp_empty', data: null })); await a.docs.put(`docs/${docId}`, new Uint8Array([1, 2, 0, 255]));
  const LOCAL = ['olink:x', 'repokeys:x', 'must_change_cred:x', 'relogin:x', 'unblockq:x', 'lock:x', 'flowExt:x', 'flowExtStat:x', 'launcherScripts:x', 'rescue_scope:x', 'restore_doc_object:x', 'restore_parent:x', 'restore_generation', 'project_claims_activation', 'update_check'];
  for (const key of LOCAL) await add('app_settings', { key, value: `local ${key}` });
  for (const key of ['olink', 'xolink:x', 'flowV2:x', 'update_check2']) await add('app_settings', { key, value: `kept ${key}` });
  await db.run('UPDATE cards SET parent_seq = ?, release_card_seq = ? WHERE seq = ?', two, two, one); // 母卡、發布卡比子卡晚建
  await a.refresh();

  const full = await exportAll(a, boss);
  assert.deepEqual(Object.keys(full.info), ['format', 'formatVersion', 'appVersion', 'exportedAt', 'includeFiles', 'tables', 'docs', 'empty', 'restoring']);
  assert.deepEqual([full.info.format, full.info.formatVersion, full.info.appVersion, full.info.includeFiles, full.info.empty, full.info.restoring], ['aigile-backup', 1, APP_VERSION, true, false, false]);
  assert.deepEqual(full.info.docs, [docId], '刪掉的文件沒有本體');
  assert.equal(full.info.tables.map(({ name }) => name).join(' '), 'workspaces projects project_statuses project_templates project_identity_claims project_descriptions project_events audit_log app_settings participants workspace_members project_creation_requests project_preferences ai_state messages message_recipients notifications dms decision_resolutions cards card_log card_msgs card_links suggestions avatars avatar_proposals skills skill_allows skill_installs skill_syncs skill_uses join_requests doc_folders docs card_attachments files file_audit file_chunks kb_chunks kb_pages human_intro_fields human_intro_suggestions human_intro_notices human_intro_profile_notices card_reviews review_change_sets ai_models model_connections cloud_agents approvals card_steps batches batch_versions card_exceptions card_flows card_step_events card_sizes', '順序也是匯入的順序');
  const DROPPED = { participants: ['token', 'token_expires_at'], model_connections: ['key_enc', 'key_last4', 'status', 'last_test', 'last_test_at', 'notified_at'], cloud_agents: ['token_enc'] };
  const BINARY = { avatars: ['data'], avatar_proposals: ['data'], file_chunks: ['data'] };
  for (const [name, list] of Object.entries(full.tables)) {
    if (name === 'app_settings') continue;
    const wanted = (await db.all(`SELECT * FROM ${name} ORDER BY rowid`)).map(row => Object.fromEntries(columns[name].filter(column => !DROPPED[name]?.includes(column.name)).map(column => [column.name, BINARY[name]?.includes(column.name) && row[column.name] ? { $b64: Buffer.from(row[column.name]).toString('base64') } : row[column.name]])));
    assert.equal(JSON.stringify(list), JSON.stringify(wanted), `${name}：值、型別、欄位順序都跟資料庫一樣`);
    assert.ok(list.length, name);
  }
  assert.deepEqual(full.tables.avatars[0].data, { $b64: 'AP+ACg==' }); assert.equal(full.tables.avatar_proposals.find(row => row.id === 'avp_empty').data, null);
  const settings = full.tables.app_settings.map(({ key }) => key); assert.deepEqual(settings.filter(key => LOCAL.includes(key) || key === 'people_ver'), []); assert.deepEqual(['olink', 'xolink:x', 'flowV2:x', 'update_check2', 'read_only'].filter(key => !settings.includes(key)), []);
  assert.equal(await a.setting('people_ver') !== null, true, '站上有，只是不帶');
  a.note('exported', full.tables);

  // 不含附件：四張表不帶，技能包還是帶（名稱要完全對上，底線不是萬用字元）
  const slim = await exportAll(a, boss, 0); assert.deepEqual(full.info.tables.map(({ name }) => name).filter(name => !slim.tables[name]), ['docs', 'card_attachments', 'files', 'kb_chunks']);
  assert.deepEqual([slim.info.docs, slim.info.includeFiles, slim.tables.file_chunks.map(row => row.file_id)], [[], false, ['skillpack_1']]); assert.equal(slim.info.tables.find(({ name }) => name === 'file_chunks').count, 1);
  assert.equal((await ok(boss, '/api/admin/backup?files=true')).includeFiles, false, '只認 files=1');
  const rowsOf = query => call(boss, `/api/admin/backup/rows?${query}`);
  assert.deepEqual([said(await rowsOf('table=docs')), said(await rowsOf('table=docs&files=1')), said(await rowsOf('table=devices&files=1')), said(await rowsOf('table=credentials&files=1')), said(await rowsOf('')), said(await rowsOf('table=messages;drop'))], ['400 INVALID_REQUEST', 'ok', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '400 INVALID_REQUEST']);
  for (const after of ['-5', 'abc', '', '0']) assert.equal((await rowsOf(`table=cards&after=${after}`)).body.rows.length, 3, after);
  assert.equal((await rowsOf('table=cards&after=1abc')).body.rows.length, 2, '現況：開頭的數字算數');

  // 文件本體
  const docOf = async query => { const response = await a.app(new Request(`http://localhost/api/admin/backup/doc?${query}`, { headers: { authorization: `Bearer ${boss.token}` } }), 'http://localhost'); return [response.status, response.headers.get('content-type'), response.headers.get('cache-control'), [...new Uint8Array(await response.arrayBuffer())]]; };
  assert.deepEqual(await docOf(`id=${docId}`), [200, 'application/octet-stream', 'no-store', [1, 2, 0, 255]]);
  assert.deepEqual([said(await call(boss, '/api/admin/backup/doc?id=../x')), said(await call(boss, '/api/admin/backup/doc?id=missing'))], ['400 INVALID_REQUEST', '404 NOT_FOUND']);
  const bare = appCaller(createApp({ db, docText: '', config: CONFIG }));
  assert.deepEqual([(await bare(boss.token, '/api/admin/backup/doc?id=../x')).status, (await bare(boss.token, '/api/admin/backup?files=1')).body.docs], [503, []], '沒有文件區');

  // ---------- 一頁幾列 ----------
  const many = async (name, n, more) => { for (let i = 0; i < n; i++) await add(name, filled(name, more(i))); };
  await many('skills', 8, i => ({ id: `s${i}`, name: `n${i}` })); await many('avatar_proposals', 9, i => ({ id: `p${i}` })); await many('avatars', 40, i => ({ participant_id: `v${i}` })); await many('kb_pages', 99, i => ({ id: `k${i}`, title: `t${i}` }));
  await db.run("INSERT INTO skill_allows (ai_id, skill_id, by_id, at) SELECT 'x', 'k' || n, 'x', 'x' FROM generate_series(1, 1000) n"); await db.run("INSERT INTO app_settings (key, value) SELECT 'olink:' || n, 'x' FROM generate_series(1, 700) n");
  const { pages } = await exportAll(a, boss); assert.deepEqual([pages.skills, pages.avatar_proposals, pages.avatars, pages.kb_pages, pages.skill_allows, pages.file_chunks], [[4, 4, 1], [5, 5, 1], [20, 20, 1], [50, 50], [500, 500, 1], [1, 1, 1]]);
  assert.ok(pages.app_settings.length === 2 && pages.app_settings[0] < 500, '不帶的也算一頁的列數');

  // ==================== 匯入 ====================
  // ---------- 開始之前的檢查，照順序 ----------
  const b = await site('b'), chief = await b.signIn(await b.person('Boss', [A])), digest = 'AB'.repeat(32);
  assert.deepEqual((await b.ok(chief, '/api/admin/backup/status')), { empty: true, restoring: false });
  assert.deepEqual(await sweep(b, chief), allowed);
  const refuse = async more => { const { status, body } = await b.begin(chief, more); return `${status} ${body.error.code}`; };
  const [major, minor] = APP_VERSION.split('.').map(Number), newer = `${major}.${minor + 1}.0`;
  assert.deepEqual([await refuse({ format: 'x', backupDigest: 1 }), await refuse({ formatVersion: 2 }), await refuse({ backupDigest: digest.slice(1), appVersion: newer }), await refuse({ backupDigest: null }), await refuse({ appVersion: newer }), await refuse({ appVersion: `${major + 1}.0.0` }), await refuse({ appVersion: '1.99.0' }), await refuse({ appVersion: undefined })],
    ['400 INVALID_REQUEST', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '400 BACKUP_TOO_NEW', '400 BACKUP_TOO_NEW', '400 BACKUP_TOO_OLD', '400 BACKUP_TOO_OLD']);
  // 空站：有任何一種東西就不是
  for (const [table, row] of [['messages', { id: 'm', author_id: 'x', text: 'x', request_id: 'x', created_at: AT }], ['dms', { id: 'd', human_id: 'x', ai_id: 'x', from_id: 'x', text: 'x', request_id: 'x', created_at: AT }], ['skills', { id: 's', project: A, name: 'x', version: 1, files: '[]', sha256: 'x', size: 1, status: 'x', uploaded_by: 'x', uploaded_at: AT }],
    ['cards', { uid: 'c', title: 'x', status: '待處理', created_by: 'x', created_at: AT, updated_at: AT }], ['docs', { id: 'd', project: A, name: 'x', ext: 'x', mime: 'x', size: 1, sha256: 'x', uploader_id: 'x', created_at: AT, updated_at: AT }]]) {
    await b.add(table, row); assert.equal((await b.ok(chief, '/api/admin/backup/status')).empty, false, table); assert.equal((await b.ok(chief, '/api/admin/backup')).empty, false, table); assert.equal(said(await b.begin(chief)), '409 NOT_EMPTY', table);
    await b.db.run(`DELETE FROM ${table}`);
  }
  await b.db.run("UPDATE participants SET name = 'Boss' WHERE id = ?", chief.id);
  // 檢查完、寫入前剛好有人加入：不能清掉他
  let restored = b.beforeWrite('匯入中', () => b.db.run("INSERT INTO participants (id, kind, name, role, code, token, token_expires_at, status, created_at, updated_at) VALUES ('p_late', 'human', 'Late', '', 'LATE', 'x', 1, 'active', ?, ?)", AT, AT));
  assert.equal(said(await b.begin(chief)), '409 NOT_EMPTY'); restored(); assert.equal(await b.count('participants', "id = 'p_late'"), 1); await b.db.run("DELETE FROM participants WHERE id = 'p_late'");
  for (const table of ['messages', 'dms', 'cards', 'skills', 'docs']) { // 寫入的那一句也會再看一次：另一條連線剛好寫進來
    const more = table === 'cards' ? { uid: 'late', status: '待處理' } : { id: 'late' }, shape = await b.db.all("SELECT column_name AS name, data_type AS type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? AND is_nullable = 'NO' AND column_default IS NULL AND is_identity = 'NO' AND column_name <> 'rowid'", table);
    const row = { ...Object.fromEntries(shape.map(({ name, type }) => [name, type === 'bigint' ? 1 : 'x'])), ...more };
    restored = b.beforeWrite('匯入中', () => b.db.pool.query(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row))); assert.equal(said(await b.begin(chief)), '409 NOT_EMPTY', table); restored(); assert.equal(await b.count(table), 1, table); await b.db.run(`DELETE FROM ${table}`);
  }

  // 另一個伺服器剛好先開始了：不能蓋掉它的回合
  restored = b.beforeWrite('匯入中', () => b.db.pool.query("INSERT INTO app_settings (key, value) VALUES ('restore_state', '{\"by\":\"p_other\"}')")); assert.equal(said(await b.begin(chief)), '409 RESTORE_CHANGED'); restored(); assert.equal(await b.setting('restore_state'), '{"by":"p_other"}'); await b.db.run("DELETE FROM app_settings WHERE key = 'restore_state'");
  // 還有寫入正在做（拿著共用的還原鎖）：等它結束才清空
  const writer = await b.db.pool.connect(); await writer.query('BEGIN'); await writer.query('SELECT pg_advisory_xact_lock_shared(764138, hashtext(current_schema()))'); let isStarted = false; const waiting = b.begin(chief).then(answer => { isStarted = true; return answer; });
  while (!await b.db.get('SELECT 1 FROM pg_stat_activity WHERE ? = ANY(pg_blocking_pids(pid)) LIMIT 1', writer.processID)) { assert.ok(!isStarted, '沒有等進行中的寫入'); await new Promise(resolve => setTimeout(resolve, 10)); }
  await writer.query('COMMIT'); writer.release(); assert.equal(said(await waiting), 'ok'); await b.db.run("DELETE FROM app_settings WHERE key = 'restore_state'"); await b.db.run("INSERT INTO workspaces (id) VALUES ('default')"); await b.db.run("INSERT INTO projects (id, name, created_at) VALUES (?, ?, 'x')", A, A); await b.db.run("UPDATE participants SET name = 'Boss' WHERE id = ?", chief.id); await b.refresh();

  // ---------- 開始 ----------
  await b.add('pair_codes', { code: '1', participant_id: 'gone', created_at: 1, expires_at: 1 }); await b.add('pair_codes', { code: '2', participant_id: chief.id, created_at: 1, expires_at: 1 });
  for (const table of ['credentials', 'devices', 'directory_identities', 'account_notices']) b.note(`${table} before`, await b.count(table));
  await b.add('devices', { id: 'dev_gone', participant_id: 'gone', token_hash: 'x', created_at: 1, expires_at: 1 }); const revision = async () => (await b.db.get("SELECT revision FROM workspaces WHERE id = 'default'"))?.revision ?? null; assert.ok(await revision() !== null);
  const begun = await b.begin(chief, { backupDigest: digest }), first = begun.body.restoreId; assert.deepEqual(begun.body, { ok: true, restoreId: first }); assert.match(first, /^restore_/);
  const state = JSON.parse(await b.setting('restore_state')); assert.deepEqual(Object.keys(state), ['id', 'by', 'at', 'name', 'code', 'appVersion', 'backupDigest']); assert.deepEqual([state.id, state.by, state.name, state.appVersion, state.backupDigest], [first, chief.id, 'Boss', APP_VERSION, digest.toLowerCase()]);
  const me = await b.db.get('SELECT name, code FROM participants WHERE id = ?', chief.id); assert.deepEqual(me, { name: `Boss#匯入中${chief.id.slice(-6)}`, code: `R${chief.id.slice(-7)}` });
  assert.deepEqual([await b.count('projects'), await b.count('workspaces'), await b.count('pair_codes'), await b.count('devices', "participant_id = 'gone'"), await b.count('devices', 'participant_id = ?', chief.id) > 0, await b.count('credentials')], [0, 0, 1, 0, true, 1], '新站自動建的清掉，自己的登入留著');
  assert.deepEqual(await b.ok(chief, '/api/admin/backup/status'), { empty: true, restoring: true, restoreId: first, backupDigest: digest.toLowerCase() });
  assert.equal((await b.ok(chief, '/api/admin/backup')).restoring, true);
  // 期間：自己只能看和繼續匯入
  assert.deepEqual([said(await b.call(chief, '/api/me')), said(await b.call(chief, '/api/messages', 'POST', { text: 'x', requestId: 'x' })), said(await b.call(chief, '/api/admin/demo', 'POST', {})), said(await b.call(null, '/api/join', 'POST', { name: 'New' }))], ['ok', '503 RESTORE_IN_PROGRESS', '503 RESTORE_IN_PROGRESS', '503 RESTORE_IN_PROGRESS']);

  // ---------- 資料列：檢查 ----------
  const send = async (table, list, id = first) => said(await b.rows(chief, table, list, id));
  assert.deepEqual([await send('nope', 'x', 'restore_old'), await send('nope', 'x'), await send('devices', []), await send('participants', 'x'), await send('messages', Array(1001).fill({ unknown: 1 })), await send('messages', [null]), await send('messages', ['x']), await send('messages', []), await send('messages', Array(1000).fill({ unknown: 1 }))],
    ['409 RESTORE_CHANGED', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '400 INVALID_REQUEST', 'ok', 'ok']);
  assert.equal(said(await b.rows(chief, 'messages', [], undefined)), 'ok', '舊網頁不帶 restoreId'); assert.equal(said(await b.rows(chief, 'messages', [], null)), '409 RESTORE_CHANGED');
  const asked = { id: 'pcr_1', workspace_id: 'default', requester_id: 'p', request_id: 'r', name: 'n', created_at: AT, spec: '{}' };
  for (const bad of [{ id: ' ' }, { workspace_id: null }, { requester_id: 1 }, { request_id: undefined }, { name: '' }, { created_at: '' }, { status: 'x' }, { status: null }, { spec: {} }, { spec: '[]' }, { spec: 'null' }, { spec: '1' }, { spec: '{' }]) assert.equal(await send('project_creation_requests', [{ ...asked, ...bad }]), '400 BACKUP_ROW_INVALID', JSON.stringify(bad));
  for (const status of ['pending', 'approved', 'rejected', 'withdrawn', 'cancelled']) assert.equal(await send('project_creation_requests', [{ ...asked, id: status, request_id: status, name: status, status }]), 'ok');
  assert.equal(await b.count('project_creation_requests'), 5); await b.db.run('DELETE FROM project_creation_requests');
  // 不認得的欄位、內部流水號、登入用的欄位都略過；已經有的不動，設定則蓋掉
  const person = { id: 'p_x', kind: 'human', name: 'X', role: '', code: 'XXXX', status: 'active', created_at: AT, updated_at: AT };
  assert.deepEqual((await b.rows(chief, 'participants', [{ ...person, token: 'stolen', token_expires_at: 9e15, rowid: 5, extra: 'x', 'name"; DROP': 1 }, { ...person, id: chief.id, name: 'Me' }], first)).body, { table: 'participants', inserted: 1 });
  const { token, token_expires_at, name: kept } = await b.db.get("SELECT * FROM participants WHERE id = 'p_x'"); assert.match(token, /^h:rs_t_\w{16}t_\w{16}$/); assert.deepEqual([token_expires_at, kept, (await b.db.get('SELECT name FROM participants WHERE id = ?', chief.id)).name], [1, 'X', me.name]);
  await send('participants', [{ ...person, name: 'Changed' }]); assert.equal((await b.db.get("SELECT name FROM participants WHERE id = 'p_x'")).name, 'X');
  assert.deepEqual((await b.rows(chief, 'app_settings', [{ key: 'theme', value: '1' }, { key: 'theme', value: '2' }, { key: 5, value: 'x' }, { value: 'x' }, ...LOCAL.map(key => ({ key, value: 'x' })), { key: 'restore_state', value: 'x' }, { key: 'people_ver', value: 'x' }], first)).body, { table: 'app_settings', inserted: 2 });
  assert.equal(await b.setting('theme'), '2'); for (const key of LOCAL) assert.equal(await b.setting(key), null, key); assert.equal(JSON.parse(await b.setting('restore_state')).id, first);
  for (const [table, dropped] of Object.entries(DROPPED).slice(1)) { const [row] = full.tables[table]; await send(table, [{ ...row, ...Object.fromEntries(dropped.map(name => [name, 'stolen'])) }]); const saved = await b.db.get(`SELECT * FROM ${table}`); b.note(`${table} saved`, saved); assert.ok(!Object.values(saved).includes('stolen'), table); }
  // 圖片：壞掉的內容
  assert.deepEqual([await send('avatars', [{ participant_id: 'v1', mime: 'x', updated_at: AT, data: { $b64: 'AP8=' } }]), await send('avatars', [{ participant_id: 'v2', mime: 'x', updated_at: AT, data: {} }]), await send('avatars', [{ participant_id: 'v3', mime: 'x', updated_at: AT, data: { $b64: '*' } }])], ['ok', 'ok', '500 INTERNAL']);
  assert.deepEqual((await b.db.all('SELECT data FROM avatars ORDER BY participant_id')).map(({ data }) => [...data]), [[0, 255], []]);
  // 值照原樣交給資料庫：清單、物件、小數
  await send('skill_allows', [{ ai_id: ['a', 'b'], skill_id: { c: 1 }, by_id: true, at: 5 }]); b.note('odd values', await b.db.all('SELECT * FROM skill_allows')); assert.deepEqual(await b.db.all('SELECT * FROM skill_allows'), [{ ai_id: '{"a","b"}', skill_id: '{"c":1}', by_id: 'true', at: '5' }]);
  await send('project_preferences', [{ participant_id: 'x', project: 'x', starred: 1.6 }]); assert.equal((await b.db.get('SELECT starred FROM project_preferences')).starred, 2);
  // 做到一半壞掉：這一次全部不算，也還能繼續
  const good = i => ({ ai_id: `bulk${i}`, skill_id: 'x', by_id: 'x', at: 'x' });
  assert.equal(await send('skill_allows', [...Array.from({ length: 200 }, (_, i) => good(i)), { ai_id: 'bad' }]), '500 INTERNAL'); assert.equal(await b.count('skill_allows', "ai_id LIKE 'bulk%'"), 0);
  assert.equal((await b.rows(chief, 'skill_allows', Array.from({ length: 200 }, (_, i) => good(i)), first)).body.inserted, 200); assert.equal(await b.count('skill_allows', "ai_id LIKE 'bulk%'"), 200);
  assert.equal(said(await b.call(chief, '/api/admin/restore/rows', 'POST', { table: 'messages', rows: [], pad: 'x'.repeat(6 * 1024 * 1024) })), '413 PAYLOAD_TOO_LARGE');
  // 卡片：母卡先記著；舊備份沒有順序，用更新時間補
  const old = { type: '工作', title: 'x', status: '待處理', created_by: 'p_x', project: A, created_at: AT, updated_at: AT };
  assert.deepEqual((await b.rows(chief, 'cards', [{ ...old, seq: 1, uid: 'c1', parent_seq: 3 }, { ...old, seq: 2, uid: 'c2', parent_seq: 99 }, { ...old, seq: 3, uid: 'c3', board_order: 5 }], first)).body, { table: 'cards', inserted: 5 });
  assert.deepEqual(await b.db.all('SELECT seq, parent_seq, board_order FROM cards ORDER BY seq'), [{ seq: 1, parent_seq: null, board_order: Date.parse(AT) * 1000 }, { seq: 2, parent_seq: null, board_order: Date.parse(AT) * 1000 }, { seq: 3, parent_seq: null, board_order: 5 }]); assert.deepEqual([await b.setting('restore_parent:1'), await b.setting('restore_parent:2'), await b.setting('restore_parent:3')], ['3', '99', null]);
  const late = said(await b.rows(chief, 'cards', [{ ...old, seq: 4, uid: 'c4', release_card_seq: 5 }, { ...old, seq: 5, uid: 'c5' }], first)); b.note('release card later than its cards', late); assert.equal(late, 'ok', '發布卡通常比它的卡片晚建'); assert.deepEqual([(await b.db.get('SELECT release_card_seq FROM cards WHERE seq = 4')).release_card_seq, await b.setting('restore_release:4')], [null, '5']);

  // ---------- 文件本體 ----------
  const doc = { project: A, name: 'x', ext: 'x', mime: 'x', size: 1, sha256: 'x', uploader_id: 'p_x', created_at: AT, updated_at: AT }; await send('docs', [{ ...doc, id: 'd1' }, { ...doc, id: 'd2', deleted_at: AT }]);
  const put = async (id, bytes = [1], restoreId = first) => said(await b.doc(chief, id, new Uint8Array(bytes), restoreId)), objects = () => [...b.docs.map.keys()].filter(key => key.startsWith('restore-docs/'));
  assert.deepEqual([await put('../x', [1], 'restore_old'), await put('../x'), await put(''), await put('missing'), await put('d1', [1, 2], null), await put('d1', [])], ['409 RESTORE_CHANGED', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '400 INVALID_REQUEST', 'ok', 'ok']);
  assert.equal(objects().length, 1, '重送時舊的檔案刪掉'); assert.equal(await b.setting('restore_doc_object:d1'), objects()[0]); assert.equal(await put('d1', [9, 9]), 'ok');
  assert.equal(await put('d2'), '500 INTERNAL', '現況：已刪除的文件'); assert.equal(objects().length, 1, '沒存成的檔案刪掉');
  assert.deepEqual([said(await b.doc(chief, 'd1', new Uint8Array(25 * 1024 * 1024 + 1), first)), (await b.doc(chief, 'd1', new Uint8Array(25 * 1024 * 1024 + 1), first)).body.error.message], ['413 FILE_TOO_LARGE', '單一文件超過 25 MB']);
  const { put: store } = b.docs; b.docs.put = async () => { throw new Error('disk full'); }; assert.equal(await put('d1'), '500 INTERNAL'); b.docs.put = store; assert.equal(await b.setting('restore_doc_object:d1'), objects()[0]);
  const noDocs = appCaller(createApp({ db: b.db, docText: '', config: CONFIG })); assert.equal((await noDocs(chief.token, '/api/admin/restore/doc?id=../x', 'POST', new Uint8Array([1]), true)).body.error.code, 'DOCS_DISABLED');
  // 同一份文件，另一次上傳先存好了
  const { put: plain } = b.docs; b.docs.put = async (...args) => { b.docs.put = plain; await plain(...args); assert.equal(await put('d1', [7]), 'ok'); keepSoFar(); }; assert.equal(await put('d1', [8]), '409 RESTORE_CHANGED'); assert.deepEqual([objects().length, [...b.docs.map.get(objects()[0])]], [1, [7]], '先存好的留著');

  // ---------- 別人 ----------
  await send('participants', [{ ...person, id: 'p_admin', name: 'Other admin', code: 'OTHR', is_admin: 1, platform_role: 'admin' }]); const other = { name: 'Other admin', token: await testToken(b.db, 'p_admin') }; await b.db.run("UPDATE participants SET token_expires_at = 9000000000000 WHERE id = 'p_admin'"); await b.db.run("INSERT INTO workspaces (id) VALUES ('default')");
  const byOther = [said(await b.begin(other)), said(await b.begin(other, { format: 'x' })), said(await b.rows(other, 'nope', [], first)), said(await b.doc(other, 'd1', new Uint8Array([1]), first)), said(await b.finish(other)), said(await b.call(other, '/api/me')), said(await b.call(other, '/api/admin/backup'))];
  assert.deepEqual(byOther, ['409 RESTORE_BY_OTHER', '400 INVALID_REQUEST', '409 NOT_RESTORING', '409 NOT_RESTORING', '409 NOT_RESTORING', '503 RESTORE_IN_PROGRESS', '503 RESTORE_IN_PROGRESS']); assert.deepEqual(await b.ok(other, '/api/admin/backup/status'), { empty: false, restoring: true });

  // ---------- 重來 ----------
  const during = (value, work) => b.beforeWrite(value, work); let next = null; const restart = async () => { next = (await b.begin(chief)).body.restoreId; assert.ok(next); };
  // 上一回合的資料列、文件、收尾，寫入前回合剛好換了
  restored = during('raced-row', restart); assert.equal(await send('skill_allows', [{ ...good(0), ai_id: 'raced-row' }]), '409 RESTORE_CHANGED'); restored(); assert.equal(await b.count('skill_allows'), 0); assert.deepEqual(objects(), [], '上一回合的檔案刪掉'); assert.equal((await b.db.get('SELECT name FROM participants WHERE id = ?', chief.id)).name, me.name, '名字不會越加越長');
  assert.equal(JSON.parse(await b.setting('restore_state')).name, 'Boss'); assert.deepEqual(await b.ok(chief, '/api/admin/backup/status'), { empty: true, restoring: true, restoreId: next, backupDigest: null });
  await b.rows(chief, 'docs', [{ ...doc, id: 'd1' }], next); restored = during('restore-docs/', restart); assert.equal(await put('d1', [1], next), '409 RESTORE_CHANGED'); restored(); assert.deepEqual(objects(), []);
  restored = during('匯入中', async () => { await b.db.run("UPDATE app_settings SET value = '{\"by\":\"p_admin\"}' WHERE key = 'restore_state'"); }); assert.equal(said(await b.begin(chief)), '409 RESTORE_CHANGED'); restored(); await b.db.run("DELETE FROM app_settings WHERE key = 'restore_state'");
  await b.db.run("INSERT INTO app_settings (key, value) VALUES ('restore_state', '{')"); assert.equal((await b.ok(chief, '/api/admin/backup/status')).restoring, false, '壞掉的標記當作沒有'); await b.db.run("UPDATE app_settings SET value = 'null' WHERE key = 'restore_state'"); assert.equal((await b.ok(chief, '/api/admin/backup/status')).restoring, false); await b.db.run("DELETE FROM app_settings WHERE key = 'restore_state'");
  // 已經匯了卡片關聯、附件才重來
  const third = (await b.begin(chief)).body.restoreId; await b.rows(chief, 'cards', [{ ...old, seq: 1, uid: 'c1' }, { ...old, seq: 2, uid: 'c2' }], third); assert.equal(said(await b.rows(chief, 'card_links', [{ ...full.tables.card_links[0], from_seq: 1, to_seq: 2 }], third)), 'ok');
  const again = said(await b.begin(chief)); b.note('restart after links', again); assert.equal(again, 'ok', '匯了卡片關聯也能重來'); assert.notEqual((await b.ok(chief, '/api/admin/backup/status')).restoreId, third); assert.deepEqual([await b.count('cards'), await b.count('card_links')], [0, 0]);

  // ==================== 收尾 ====================
  // 兩個伺服器同時開始：後面那個算數，前面那個的回合就過期
  const serverTwo = b.serve(), both = await Promise.all([b.begin(chief), serverTwo(chief, '/api/admin/restore/begin', 'POST', HEAD)]); assert.deepEqual(both.map(said), ['ok', 'ok']); const current = JSON.parse(await b.setting('restore_state')).id, stale = both.map(({ body }) => body.restoreId).find(id => id !== current); assert.ok(both.some(({ body }) => body.restoreId === current));
  assert.equal((await serverTwo(chief, '/api/admin/restore/rows', 'POST', { table: 'messages', rows: [], restoreId: stale })).body.error.code, 'RESTORE_CHANGED');
  // 在第二個伺服器匯入、在第二個伺服器結束，第一個伺服器也看得到
  const tables = Object.fromEntries(Object.entries(full.tables).map(([name, list]) => [name, name === 'cards' ? list.toSorted((x, y) => (x.release_card_seq ? 1 : 0) - (y.release_card_seq ? 1 : 0)) : list]));
  const ways = { rows: (who, table, list, restoreId) => serverTwo(who, '/api/admin/restore/rows', 'POST', { table, rows: list, restoreId }) }; await importTables(ways, chief, tables, current);
  assert.equal((await serverTwo(chief, `/api/admin/restore/doc?id=${docId}&restoreId=${current}`, 'POST', new Uint8Array([1, 2, 0, 255]))).status, 200);
  // 收尾會處理的：申請還算不算數、附件屬於哪個工作區
  const ask = (id, more) => ({ ...asked, id, request_id: id, name: id, requester_id: amy.id, status: 'pending', ...more }), people = (id, more) => ({ ...person, id, name: id, code: id.toUpperCase(), ...more });
  await b.rows(chief, 'participants', [people('p_off', { status: 'disabled' }), people('p_out', { workspace_removed_at: 1 }), people('p_deleted', { status: 'deleted' }), people('p_ws', {}), people('p_wsgone', {}), people('p_ai', { kind: 'ai', owner_id: boss.id })], current); await b.rows(chief, 'workspace_members', [{ workspace_id: 'ws_x', participant_id: 'p_ws', role: 'member' }, { workspace_id: 'ws_x', participant_id: 'p_wsgone', role: 'removed' }], current); await b.db.run("UPDATE workspaces SET create_projects = 'approval' WHERE id = 'default'"); await b.rows(chief, 'workspaces', [{ id: 'ws_closed', name: 'Closed', create_projects: 'admins' }], current);
  await b.rows(chief, 'project_creation_requests', [ask('keep_home'), ask('keep_ws', { workspace_id: 'ws_x', requester_id: 'p_ws' }), ask('no_ws', { workspace_id: 'ws_none' }), ask('no_person', { requester_id: 'nobody' }), ask('by_ai', { requester_id: 'p_ai' }), ask('closed', { workspace_id: 'ws_closed', requester_id: 'p_off' }), ask('off', { requester_id: 'p_off' }), ask('out', { requester_id: 'p_out' }), ask('deleted', { requester_id: 'p_deleted' }), ask('ws_out', { workspace_id: 'ws_x' }), ask('ws_gone', { workspace_id: 'ws_x', requester_id: 'p_wsgone' }), ask('done', { status: 'approved', requester_id: 'nobody' })], current);
  await b.db.run("INSERT INTO messages (id, author_id, text, request_id, workspace_id, created_at) VALUES ('m_ws', 'x', 'x', 'm_ws', 'ws_x', ?)", AT); const file = { uploader_id: 'x', name: 'x', ext: 'x', mime: 'x', size: 1, sha256: 'x', declared: 1, created_at: AT, expires_at: 1 }; await b.rows(chief, 'files', [{ ...file, id: 'f_moved', message_id: 'm_ws' }, { ...file, id: 'f_lost', message_id: 'none', workspace_id: 'ws_k' }, { ...file, id: 'f_free', workspace_id: 'ws_k' }], current); await b.db.run("INSERT INTO projects (id, name, workspace_id, created_at) VALUES ('prj_ws', 'W', 'ws_x', ?)", AT); await b.rows(chief, 'docs', [{ ...doc, id: 'd_ws', project: 'prj_ws' }], current);
  await b.rows(chief, 'file_audit', ['f_moved', 'd_ws', 'gone', null].map((file_id, i) => ({ id: `fa${i}`, file_id, action: 'x', at: AT, workspace_id: 'ws_old' })), current);
  await b.db.run('UPDATE participants SET last_seen_at = 5, standby_at = 5'); await b.add('account_notices', { id: 'an1', participant_id: chief.id, kind: 'x', created_at: 1 });
  // 收尾前回合換了：整批不算
  restored = b.beforeWrite(current, async () => { await b.db.run("UPDATE app_settings SET value = value || ' ' WHERE key = 'restore_state'"); }); assert.equal(said(await b.finish(chief, { restoreId: current })), '409 RESTORE_CHANGED'); restored(); assert.equal(await b.count('audit_log', "action = 'backup.restore'"), 0); await b.db.run("UPDATE app_settings SET value = RTRIM(value) WHERE key = 'restore_state'");
  assert.equal(said(await b.finish(chief, { restoreId: stale })), '409 RESTORE_CHANGED');
  // 壞在最後一句之前：什麼都沒變，還能再收尾
  await b.db.run("ALTER TABLE devices ADD CONSTRAINT stop_here CHECK (participant_id <> '" + boss.id + "')"); assert.equal(said(await b.finish(chief)), '500 INTERNAL'); assert.deepEqual([JSON.parse(await b.setting('restore_state')).id, await b.count('participants', 'id = ?', chief.id), await b.count('project_creation_requests', "status = 'cancelled'"), await b.count('app_settings', "key LIKE 'restore_parent:%'")], [current, 1, 0, 2]); await b.db.run('ALTER TABLE devices DROP CONSTRAINT stop_here');
  const ended = await serverTwo(chief, '/api/admin/restore/finish', 'POST', { restoreId: current }); assert.equal(ended.status, 200, JSON.stringify(ended.body));
  const kinds = async kind => await b.count('participants', 'kind = ?', kind); b.note('finished', ended.body); assert.deepEqual([ended.body.ok, ended.body.admin, Object.keys(ended.body)], [true, { participantId: boss.id, name: 'Boss' }, ['ok', 'admin', 'humans', 'ais']]); assert.deepEqual([ended.body.humans, ended.body.ais], [await kinds('human'), await kinds('ai')]);
  const decided = Object.fromEntries((await b.db.all('SELECT id, status, decided_reason, decided_at FROM project_creation_requests ORDER BY rowid')).map(row => [row.id, `${row.status} ${row.decided_reason} ${!!row.decided_at}`])); b.note('requests', decided);
  assert.deepEqual(Object.fromEntries(Object.entries(decided).filter(([id]) => /^[a-z]+(_[a-z]+)?$/.test(id))), { keep_home: 'pending null false', keep_ws: 'pending null false', no_ws: 'cancelled restore_invalid true', no_person: 'cancelled restore_invalid true', by_ai: 'cancelled restore_invalid true', closed: 'cancelled policy_changed true', off: 'cancelled account_disabled true', out: 'cancelled workspace_member_removed true', deleted: 'cancelled workspace_member_removed true', ws_out: 'cancelled workspace_member_removed true', ws_gone: 'cancelled workspace_member_removed true', done: 'approved null false' });
  const { detail, target_id, actor_id, workspace_id, project } = await b.db.get("SELECT * FROM audit_log WHERE action = 'backup.restore'"); assert.deepEqual([detail, target_id, actor_id, workspace_id, project], ['{"cancelledRequests":9}', current, boss.id, 'default', null]);
  assert.deepEqual([await b.setting('restore_state'), await b.setting('restore_generation'), await b.count('app_settings', "key LIKE 'restore_parent:%'")], [null, current, 0]);
  assert.deepEqual(await b.db.all('SELECT seq, parent_seq, release_card_seq FROM cards ORDER BY seq'), await db.all('SELECT seq, parent_seq, release_card_seq FROM cards ORDER BY seq')); assert.ok(await b.count('cards', 'release_card_seq > seq') > 0); assert.equal(await b.count('app_settings', "key LIKE 'restore_parent:%' OR key LIKE 'restore_release:%'"), 0, '暫存的都清掉'); assert.ok(await b.count('cards', 'parent_seq IS NOT NULL') === 2);
  assert.deepEqual(Object.fromEntries((await b.db.all("SELECT id, workspace_id FROM files WHERE id LIKE 'f\\_%'")).map(row => [row.id, row.workspace_id])), { f_moved: 'ws_x', f_lost: 'ws_k', f_free: 'ws_k' }); assert.deepEqual((await b.db.all("SELECT workspace_id FROM file_audit WHERE id LIKE 'fa_' ORDER BY id")).map(row => row.workspace_id), ['ws_x', 'ws_x', 'ws_old', 'ws_old']);
  // 登入跟著我走；其他人要重設；在線是舊站的狀態
  assert.deepEqual([await b.count('participants', 'id = ?', chief.id), await b.count('credentials', 'participant_id = ?', boss.id), await b.count('devices', 'participant_id = ?', boss.id) > 0, await b.count('account_notices', 'participant_id = ?', chief.id)], [0, 1, true, 0]);
  const relogin = (await b.db.all("SELECT key FROM app_settings WHERE key LIKE 'relogin:%'")).map(({ key }) => key.slice(8)).toSorted(); assert.deepEqual(relogin, (await b.db.all("SELECT id FROM participants WHERE kind = 'human' AND status = 'active' AND id <> ?", boss.id)).map(({ id }) => id).toSorted()); assert.ok(relogin.includes(amy.id) && !relogin.includes('p_off'));
  assert.deepEqual((await b.db.all('SELECT DISTINCT standby_at FROM participants WHERE id <> ?', boss.id)).map(row => row.standby_at), [0]); assert.equal(await b.count('participants', 'last_seen_at <> 0 AND id <> ?', boss.id), 0); const { is_admin, platform_role } = await b.db.get('SELECT is_admin, platform_role FROM participants WHERE id = ?', boss.id); assert.deepEqual([is_admin, platform_role], [1, 'admin']);
  assert.equal((await b.ok(chief, '/api/me')).participantId, boss.id, '第一個伺服器也認得'); assert.equal((await b.ok(chief, `/api/projects`)).items.some(item => item.id === A), true); assert.equal(said(await b.finish(chief)), '409 NOT_RESTORING');
  const fresh = await b.ok(chief, '/api/cards', 'POST', { project: A, title: 'After', requestId: 'after' }); assert.ok(fresh.cardId); assert.equal((await b.db.get('SELECT MAX(seq) AS seq FROM cards')).seq, 9004, '編號接在後面');
  // 搬過去的每張表都一樣
  const CHANGED = ['participants', 'app_settings', 'audit_log', 'workspaces', 'workspace_members', 'project_creation_requests', 'files', 'file_audit', 'cards', 'card_log', 'messages', 'projects', 'project_events', 'docs', 'model_connections', 'cloud_agents'];
  for (const [name, list] of Object.entries(full.tables)) { const saved = new Set((await b.db.all(`SELECT * FROM ${name}`)).map(row => JSON.stringify(Object.entries(row).filter(([key]) => !DROPPED[name]?.includes(key)).map(([key, value]) => [key, value instanceof Uint8Array ? Buffer.from(value).toString('base64') : value])))); if (!CHANGED.includes(name)) assert.equal(saved.size, list.length, name); if (['participants', 'app_settings', 'workspaces', 'files', 'cards'].includes(name)) continue; for (const row of list) assert.ok(saved.has(JSON.stringify(Object.entries(row).map(([key, value]) => [key, value?.$b64 ?? value]))), `${name} ${JSON.stringify(row)}`); }

  // ==================== 備份裡沒有人類；很舊的備份 ====================
  const c = await site('c', { peopleCheckMs: '600000', projectsCheckMs: '600000' }), only = await c.person('Only', [A]), { code } = await c.db.get('SELECT code FROM participants WHERE id = ?', only.id); assert.equal(said(await c.begin(only, { appVersion: '2.0.0' })), 'ok'); await c.rows(only, 'workspaces', [{ id: 'ws_far', name: 'Far' }]); assert.equal(said(await c.call(only, '/api/admin/backup')), '403 BACKUP_SCOPE'); assert.equal(said(await c.begin(only, { appVersion: "2.0.0" })), 'ok', '匯進別的工作區之後，開始的人還是可以重來');
  await c.ok(only, '/api/participants'); // 成員先讀進記憶體，收尾之後要重讀
  await c.rows(only, 'projects', [{ id: 'prj_old', name: 'Old', created_at: AT }]); await c.rows(only, 'participants', [people('p_off', { status: 'disabled' })]);
  const alone = await c.finish(only); assert.deepEqual(alone.body, { ok: true, admin: { participantId: only.id, name: 'Only' }, humans: 2, ais: 0 }, '馬上看得到匯進來的人'); c.note('no human', alone.body); assert.deepEqual(await c.db.get('SELECT name, code FROM participants WHERE id = ?', only.id), { name: 'Only', code }); assert.equal(await c.count('workspaces', "id = 'default'"), 1); assert.equal(await c.count('app_settings', "key LIKE 'relogin:%'"), 0); assert.equal((await c.db.get("SELECT actor_id FROM audit_log WHERE action = 'backup.restore'")).actor_id, only.id);
  c.note('old project', await c.db.get("SELECT * FROM projects WHERE id = 'prj_old'"));
  console.log('backup-contract-test：全部通過');
} finally {
  for (const [name, kit] of kits) { if (LOG) process.env.CONTRACT_LOG = `${LOG}.${name}`; await kit.close(); }
}
