// 驗收測試：管理員一鍵備份匯出與匯入
// 1. 匯出：整個群組資料（成員、專案、訊息、卡片、決策、技能、設定）一個檔，有版本號；分頁拿，不會一次全讀
// 2. 不含 Token、密碼雜湊、裝置登入、登入碼、邀請、AI 接入連結
// 3. 匯入只在空站可用：先預覽（清單有數量）、再確認；版本太新或不是備份檔就擋；中途失敗可以重來
// 4. 附件（訊息附件、專案文件）可選擇不含；技能包一定帶
// 5. 匯入後：資料一樣、匯入的人登入（密碼、裝置）改掛到備份裡的管理員、AI 的舊 Token 不能用
// 6. 每張資料表都要決定匯不匯出（新增資料表忘了放清單會失敗）
// 用法：node scripts/backup-test.js
import { keepSoFar } from '../src/request-transaction.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { createApp } from '../src/core.ts';
import { openTestDb, tableNames } from './test-db.js';
import { dbStorage } from '../src/storage-db.ts';
import { memStorage } from '../src/storage-memory.ts';
import { EXPORT_TABLES, SKIP_TABLES } from '../src/backup/backup-tables.ts';
import { RESCUE_SCOPE_SQL } from '../src/restore-write-guard.ts';
import { APP_VERSION } from '../src/version.ts';
import { testToken } from './test-token.js';
const databases = [];

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-backup-'));
const site = async (name, config = {}) => {
  const db = await openTestDb(path.join(dataDir, name + '.db'), { legacyProjects: false });
  databases.push(db);
  const docs = memStorage();
  const app = createApp({ db, storage: dbStorage(db), docStorage: docs, docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0', peopleCheckMs: '1', ...config } });
  const call = async (token, p, method = 'GET', body, raw) => {
    const r = await app(new Request('http://localhost' + encodeURI(p), { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(raw ? {} : { 'Content-Type': 'application/json' }) }, body: raw ?? (body ? JSON.stringify(body) : undefined) }), 'http://localhost');
    const ct = r.headers.get('content-type') || '';
    return { status: r.status, body: ct.includes('json') ? await r.json() : new Uint8Array(await r.arrayBuffer()) };
  };
  return { db, docs, call, app };
};
const b64 = u8 => Buffer.from(u8).toString('base64');
const enc = s => new TextEncoder().encode(s);
let n = 0;
const rid = () => 'bk' + ++n;

// 跟網頁做的一樣：先拿清單，一張表一頁一頁拿，文件一份一份拿
async function exportAll(s, tok, files) {
  const info = (await s.call(tok, `/api/admin/backup?files=${files ? 1 : 0}`)).body;
  const out = { format: info.format, formatVersion: info.formatVersion, appVersion: info.appVersion, exportedAt: info.exportedAt, includeFiles: info.includeFiles, tables: {}, docs: [] };
  let pages = 0;
  for (const t of info.tables) {
    out.tables[t.name] = [];
    for (let after = 0; ;) {
      const r = await s.call(tok, `/api/admin/backup/rows?table=${t.name}&after=${after}&files=${files ? 1 : 0}`);
      assert.equal(r.status, 200, t.name + JSON.stringify(r.body));
      out.tables[t.name].push(...r.body.rows); pages++;
      if (r.body.next == null) break;
      after = r.body.next;
    }
  }
  for (const id of info.docs) out.docs.push({ id, b64: b64((await s.call(tok, `/api/admin/backup/doc?id=${id}`)).body) });
  return { info, backup: out, pages };
}
async function importAll(s, tok, bk) {
  let r = await s.call(tok, '/api/admin/restore/begin', 'POST', { format: bk.format, formatVersion: bk.formatVersion, appVersion: bk.appVersion });
  if (r.status !== 200) return r;
  for (const [t, rows] of Object.entries(bk.tables)) {
    for (let i = 0; i < rows.length; i += 200) {
      r = await s.call(tok, '/api/admin/restore/rows', 'POST', { table: t, rows: rows.slice(i, i + 200) });
      assert.equal(r.status, 200, t + JSON.stringify(r.body));
    }
  }
  for (const d of bk.docs) assert.equal((await s.call(tok, `/api/admin/restore/doc?id=${d.id}`, 'POST', null, Buffer.from(d.b64, 'base64'))).status, 200);
  return s.call(tok, '/api/admin/restore/finish', 'POST');
}

try {
  // 6. 每張表都有歸屬
  const A = await site('a');
  const all = await tableNames(A.db);
  for (const t of all) assert.ok(EXPORT_TABLES.includes(t) || SKIP_TABLES.includes(t), `資料表 ${t} 要放進 EXPORT_TABLES 或 SKIP_TABLES`);

  // ---- 站 A：做一些資料 ----
  const liu = (await A.call(null, '/api/join', 'POST', { name: '王小明', role: 'PO' })).body; // 第一位＝管理員
  const pj = (await A.call(liu.token, '/api/me')).body.projects[0];
  assert.equal((await A.call(liu.token, '/api/projects/' + pj, 'PATCH', { description: '團隊測試' })).status, 200);
  for (const body of [{ starred: true }, { visit: true }]) {
    assert.equal((await A.call(liu.token, '/api/projects/' + pj + '/preference', 'PUT', body)).status, 200);
  }
  const preference = await A.db.get('SELECT * FROM project_preferences WHERE participant_id = ? AND project = ?', liu.participant.participantId, pj);
  assert.ok(preference.starred && preference.visited_at);
  assert.equal((await A.call(liu.token, '/api/me/password', 'PUT', { username: 'boss', newPassword: 'pass-word-1', newPasswordAgain: 'pass-word-1' })).status, 200);
  const chen = (await A.call(null, '/api/join', 'POST', { name: '陳大文', role: 'PG' })).body;
  assert.equal((await A.call(liu.token, '/api/workspace/settings', 'PUT', { createProjects: 'approval' })).status, 200);
  const currentRequest = await A.call(chen.token, '/api/project-creation-requests', 'POST', { requestId: 'valid-request', name: '有效申請' });
  assert.equal(currentRequest.status, 201);
  await A.db.batch([
    ["INSERT INTO workspaces (id, name, create_projects) VALUES ('ws_closed','關閉後','admins')", []],
    ["INSERT INTO workspaces (id, name, create_projects) VALUES ('ws_left','其他區','approval')", []],
    ...[['request-orphan', 'ws_missing'], ['request-closed', 'ws_closed'], ['request-left', 'ws_left']].map(([id, workspace]) => [
      'INSERT INTO project_creation_requests (id, workspace_id, requester_id, request_id, name, spec, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, workspace, chen.participant.participantId, id, id, '{}', '2026-01-01T00:00:00.000Z'],
    ]),
  ]);
  assert.equal((await A.call(liu.token, '/api/admin/backup')).body.error.code, 'BACKUP_SCOPE');
  for (const workspace of ['ws_closed', 'ws_left']) {
    await A.db.run("INSERT INTO workspace_members (workspace_id, participant_id, role) VALUES (?, ?, 'admin')",
      workspace, liu.participant.participantId);
  }
  const ai = (await A.call(liu.token, '/api/my-ais', 'POST', { projects: [pj], roleKey: 'PG', role: 'PG', name: '小明的PG', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body;
  const aiTok = (await testToken(A.db, ai.participantId));
  for (let i = 0; i < 620; i++) await A.db.run("INSERT INTO messages (id, author_id, text, request_id, project, created_at) VALUES (?,?,?,?,?,?)", 'msg_bulk' + i, liu.participant.participantId, '第 ' + i + ' 則', 'bulk' + i, pj, new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString());
  const m = (await A.call(aiTok, '/api/messages', 'POST', { requestId: rid(), project: pj, text: '[完成] 做好了' })).body;
  assert.ok(m.messageId, JSON.stringify(m));
  const card = (await A.call(liu.token, '/api/cards', 'POST', { requestId: rid(), project: pj, title: '登入頁', ownerId: ai.participantId })).body;
  assert.ok(card.cardId, JSON.stringify(card));
  const dec = (await A.call(liu.token, '/api/cards', 'POST', { requestId: rid(), project: pj, type: '決策', title: '要不要上線', question: '？', options: ['上線', '先不要'], deciderId: liu.participant.participantId })).body;
  assert.ok(dec.cardId, JSON.stringify(dec));
  // 子卡比母卡早建（流水號比較小）：匯入時母卡還不在，不能因此失敗
  await A.db.run('UPDATE cards SET parent_seq = (SELECT MAX(seq) FROM cards) WHERE seq = (SELECT MIN(seq) FROM cards)');
  const sk = await A.call(liu.token, `/api/projects/${pj}/skills`, 'POST', { files: [{ path: 'SKILL.md', text: '---\nname: rules\ndescription: 規則\n---\n規則\n' }] });
  assert.equal(sk.status, 201, JSON.stringify(sk.body));
  const pack = await A.call(liu.token, `/api/projects/${pj}/skills`, 'POST', { files: [{ path: '.claude-plugin/plugin.json', text: '{"name":"demo-pack"}' }, { path: 'skills/a/SKILL.md', text: '---\nname: a\ndescription: a\n---\na\n' }] });
  assert.equal(pack.status, 201, JSON.stringify(pack.body));
  const doc = await A.call(liu.token, `/api/projects/${pj}/docs?name=spec.md&declared=true&kb=1`, 'POST', null, enc('# 規格\n內容'));
  assert.equal(doc.status, 201, JSON.stringify(doc.body));
  await A.app.flushBackground(); // 知識庫：等背景抽字做完
  const kbDocId = doc.body.docId || doc.body.doc?.docId || doc.body.items?.[0]?.docId;
  const kbPage = await A.call(aiTok, `/api/projects/${pj}/kb/pages`, 'POST', { kind: 'source', title: '規格摘要', summary: '規格一頁', body: '規格的重點〔spec.md › 規格〕', sources: [kbDocId] });
  assert.equal(kbPage.status, 201, '知識頁：' + JSON.stringify(kbPage.body));
  const att = await A.call(liu.token, `/api/files?name=note.txt&declared=true&project=${pj}`, 'POST', null, enc('附件內容'));
  assert.equal(att.status, 201, JSON.stringify(att.body));
  await A.db.run("INSERT INTO app_settings (key, value) VALUES ('olink:p_x', '{\"h\":\"secret\"}')");

  // 只有管理員能匯出
  assert.equal((await A.call(chen.token, '/api/admin/backup')).status, 403, '非管理員不能匯出');
  assert.equal((await A.call(aiTok, '/api/admin/backup')).status, 403, 'AI 不能匯出');

  // 1、2、4. 匯出（含附件）
  const { info, backup, pages } = await exportAll(A, liu.token, true);
  assert.equal(info.appVersion, APP_VERSION, '有版本號');
  assert.equal(info.format, 'aigile-backup');
  assert.equal(info.empty, false);
  assert.ok(pages > EXPORT_TABLES.length, '分頁拿（訊息 600 多則不是一次）');
  assert.equal(backup.tables.messages.length, (await A.db.get('SELECT COUNT(*) AS n FROM messages')).n, '訊息全部');
  assert.ok(backup.tables.messages.length > 620);
  for (const t of ['participants', 'projects', 'messages', 'cards', 'skills', 'app_settings', 'docs', 'files', 'kb_chunks', 'kb_pages']) assert.ok(backup.tables[t]?.length, '有 ' + t);
  for (const t of SKIP_TABLES) assert.equal(backup.tables[t], undefined, '不帶 ' + t);
  const text = JSON.stringify(backup);
  for (const tok of [liu.token, chen.token, aiTok]) assert.ok(!text.includes(tok), '不含 Token');
  assert.ok(!/pbkdf2/.test(text), '不含密碼雜湊');
  assert.ok(!backup.tables.participants.some(p => 'token' in p), '成員不帶 token 欄');
  assert.ok(!backup.tables.app_settings.some(s => s.key.startsWith('olink:')), '不帶 AI 接入連結');
  assert.equal(backup.docs.length, 1, '文件本體');
  assert.ok(backup.tables.file_chunks.some(c => c.file_id.startsWith('skillpack_')), '技能包本體');
  assert.ok(backup.tables.file_chunks.some(c => c.file_id.startsWith('file_')), '附件本體');
  // 不含附件：沒有 files、docs，但技能包還在
  const noFiles = (await exportAll(A, liu.token, false)).backup;
  assert.equal(noFiles.tables.files, undefined); assert.equal(noFiles.tables.docs, undefined); assert.equal(noFiles.docs.length, 0);
  assert.equal(noFiles.tables.kb_chunks, undefined, '不含附件：文件抽出的文字也不帶'); assert.equal(noFiles.tables.kb_pages?.length, 1, '不含附件：知識頁照樣帶');
  assert.ok(noFiles.tables.file_chunks.every(c => c.file_id.startsWith('skillpack_')) && noFiles.tables.file_chunks.length, '不含附件時只帶技能包');

  // 3. 不是空站不能匯入
  assert.equal((await A.call(liu.token, '/api/admin/restore/begin', 'POST', backup)).body.error?.code, 'NOT_EMPTY');

  // ---- 站 B：新站，管理員同名（要能避開撞名）----
  const B = await site('b');
  const me = (await B.call(null, '/api/join', 'POST', { name: '王小明', role: 'PO' })).body;
  assert.equal((await B.call(me.token, '/api/me/password', 'PUT', { username: 'newboss', newPassword: 'pass-word-2', newPasswordAgain: 'pass-word-2' })).status, 200);
  const dev = (await B.call(null, '/api/auth/password', 'POST', { username: 'newboss', password: 'pass-word-2' })).body.token;
  const projectBeforeRestore = (await B.call(dev, '/api/me')).body.projects[0];
  const emptyDocs = await B.call(dev, `/api/projects/${projectBeforeRestore}/docs`);
  assert.equal(emptyDocs.status, 200);
  assert.equal(emptyDocs.body.workspaceUsedBytes, 0);
  assert.ok(String(dev).startsWith('dv_'), '裝置登入');
  const bInfo = (await B.call(dev, '/api/admin/backup')).body;
  assert.equal(bInfo.empty, true, '新站是空站（可匯入）');
  assert.equal((await B.call(dev, '/api/admin/restore/begin', 'POST', { ...backup, format: 'x' })).status, 400, '不是備份檔');
  assert.equal((await B.call(dev, '/api/admin/restore/begin', 'POST', { ...backup, appVersion: '9.0.0' })).body.error?.code, 'BACKUP_TOO_NEW');
  assert.equal((await B.call(dev, '/api/admin/restore/rows', 'POST', { table: 'messages', rows: [] })).body.error?.code, 'NOT_RESTORING', '沒開始不能送資料');
  // 中途失敗：送一半就停，再從頭來一次
  const legacyStart = await B.call(dev, '/api/admin/restore/begin', 'POST', backup);
  assert.equal(legacyStart.status, 200);
  assert.deepEqual((await B.call(dev, '/api/admin/backup/status')).body, {
    empty: true, restoring: true, restoreId: legacyStart.body.restoreId, backupDigest: null,
  });
  assert.equal((await B.call(dev, '/api/admin/restore/rows', 'POST', { table: 'participants', rows: backup.tables.participants })).status, 200);
  assert.equal((await B.call(dev, '/api/admin/restore/rows', 'POST', { table: 'devices', rows: [{}] })).status, 400, '不收登入用的表');
  const goodRequest = backup.tables.project_creation_requests.find(row => row.id === currentRequest.body.id);
  const invalid = await B.call(dev, '/api/admin/restore/rows', 'POST', { table: 'project_creation_requests', rows: [goodRequest, { ...goodRequest, status: null }] });
  assert.equal(invalid.body.error?.code, 'BACKUP_ROW_INVALID');
  assert.equal((await B.db.get('SELECT COUNT(*) AS n FROM project_creation_requests')).n, 0);
  const fin = await importAll(B, dev, backup);
  assert.equal(fin.status, 200, JSON.stringify(fin.body));
  assert.equal(fin.body.admin.name, '王小明', '管理員是備份裡的');
  const requests = Object.fromEntries((await B.db.all('SELECT id, status, decided_reason FROM project_creation_requests'))
    .map(row => [row.id, [row.status, row.decided_reason]]));
  assert.deepEqual(requests[currentRequest.body.id], ['pending', null]);
  assert.deepEqual(requests['request-orphan'], ['cancelled', 'restore_invalid']);
  assert.deepEqual(requests['request-closed'], ['cancelled', 'policy_changed']);
  assert.deepEqual(requests['request-left'], ['cancelled', 'workspace_member_removed']);
  const restoreAudit = await B.db.get("SELECT detail FROM audit_log WHERE action = 'backup.restore'");
  assert.equal(JSON.parse(restoreAudit.detail).cancelledRequests, 3);

  // 5. 資料一樣
  for (const t of ['participants', 'messages', 'cards', 'card_log', 'skills', 'docs', 'files', 'projects', 'kb_chunks', 'kb_pages']) {
    assert.equal((await B.db.get(`SELECT COUNT(*) AS n FROM ${t}`)).n, backup.tables[t].length, t + ' 列數一樣');
  }
  const parents = 'SELECT seq, parent_seq FROM cards WHERE parent_seq IS NOT NULL';
  assert.deepEqual(await B.db.all(parents), await A.db.all(parents), '母子關係照舊');
  assert.equal((await B.db.get("SELECT COUNT(*) AS n FROM app_settings WHERE key >= 'restore_parent:' AND key < 'restore_parent;'")).n, 0, '暫存的母卡紀錄清掉了');
  const meB = (await B.call(dev, '/api/me')).body;
  assert.equal(meB.participantId, liu.participant.participantId, '你的裝置登入改掛到備份裡的管理員');
  assert.equal((await B.call(me.token, '/api/me')).body.participantId, liu.participant.participantId, '你的登入碼也跟著過去');
  assert.equal((await B.call(null, '/api/auth/password', 'POST', { username: 'newboss', password: 'pass-word-2' })).status, 200, '你的密碼照舊能登入');
  assert.equal((await B.call(null, '/api/auth/password', 'POST', { username: 'boss', password: 'pass-word-1' })).status, 400, '備份裡的密碼沒帶過來');
  assert.equal((await B.call(aiTok, '/api/me')).status, 401, 'AI 的舊 Token 不能用（要重發）');
  assert.equal((await B.call(chen.token, '/api/me')).status, 401, '其他人的舊登入不能用（要重設登入）');
  assert.equal((await B.db.all('SELECT name FROM participants')).filter(p => p.name.includes('匯入中')).length, 0, '暫時的你刪掉了'); // 名字欄位不分大小寫，Postgres 不能對它下 LIKE
  const decB = await B.call(dev, `/api/cards/${dec.cardId}`);
  assert.equal(decB.body.decision?.question, '？', '決策卡：' + JSON.stringify(decB.body).slice(0, 300));
  assert.equal((await B.call(dev, `/api/projects/${pj}/skills`)).body.items.length, 2, '技能（含技能包）');
  assert.deepEqual(await B.db.get('SELECT * FROM project_preferences WHERE participant_id = ? AND project = ?', liu.participant.participantId, pj), preference);
  assert.equal((await B.db.get('SELECT description FROM project_descriptions WHERE project = ?', pj)).description, '團隊測試');
  const pk = (await B.db.get("SELECT id FROM skills WHERE name = 'demo-pack'")).id;
  assert.ok(await B.db.get('SELECT 1 AS x FROM file_chunks WHERE file_id = ?', 'skillpack_' + pk), '技能包本體');
  const docId = doc.body.docId || doc.body.items?.[0]?.docId || doc.body.doc?.docId || backup.tables.docs[0].id;
  const got = await B.call(dev, `/api/projects/${pj}/docs/${docId}`);
  assert.equal(got.status, 200, '文件下載得到');
  assert.equal(new TextDecoder().decode(got.body), '# 規格\n內容');
  const restoredDocs = await B.call(dev, `/api/projects/${pj}/docs`);
  assert.equal(restoredDocs.status, 200);
  assert.equal(restoredDocs.body.workspaceUsedBytes, backup.tables.docs[0].size);
  assert.equal(restoredDocs.body.usedBytes, restoredDocs.body.workspaceUsedBytes);
  assert.equal(new TextDecoder().decode((await B.call(dev, `/api/files/${att.body.file.fileId}`)).body), '附件內容', '附件');
  const kbIdx = (await B.call(dev, `/api/projects/${pj}/kb/pages`)).body;
  assert.deepEqual(kbIdx.items.map(p => p.title), ['規格摘要'], '知識頁匯入後還在');
  const kbS = (await B.call(dev, `/api/projects/${pj}/kb/search?q=內容`)).body;
  assert.equal(kbS.items?.[0]?.docName, 'spec.md', '文件段落匯入後搜得到：' + JSON.stringify(kbS).slice(0, 200));
  assert.equal((await B.call(dev, '/api/admin/backup')).body.empty, false, '匯入後不是空站（不能再匯一次）');
  // 匯入後照常發文、建卡：流水號接在備份的最大號後面（Postgres 的自動編號要跟著校正）
  const maxSeq = Math.max(...backup.tables.messages.map(m => m.seq));
  const after = await B.call(dev, '/api/messages', 'POST', { requestId: 'after-restore', project: pj, text: '匯入後第一則' });
  assert.equal(after.status, 201, '匯入後能發文：' + JSON.stringify(after.body));
  assert.ok((await B.db.get('SELECT seq FROM messages WHERE id = ?', after.body.messageId)).seq > maxSeq, '訊息流水號接在備份後面');
  const cardAfter = await B.call(dev, '/api/cards', 'POST', { requestId: 'after-restore-card', project: pj, title: '匯入後的卡' });
  assert.equal(cardAfter.status, 201, '匯入後能建卡：' + JSON.stringify(cardAfter.body));
  // 6. 匯入後其他人類要重設登入：管理員的成員清單標出來；發了重設連結就不再標
  const ppl = async tok => (await B.call(tok, '/api/participants')).body.items;
  const chenId = chen.participant.participantId;
  assert.equal((await ppl(dev)).find(p => p.participantId === chenId)?.needsLogin, true, '其他人類標「要重設登入」');
  assert.equal((await ppl(dev)).find(p => p.participantId === chenId)?.isOnline, false, '舊站的在線狀態不帶過來（他還進不來）');
  assert.ok(!(await ppl(dev)).find(p => p.participantId === meB.participantId)?.needsLogin, '自己不標');
  assert.ok((await ppl(dev)).filter(p => p.memberType === 'ai').every(p => !p.needsLogin), 'AI 不標（AI 是重發 Token）');
  assert.ok(!((await exportAll(B, dev, false)).backup.tables.app_settings || []).some(r => String(r.key).startsWith('relogin:')), '「要重設登入」標記不進備份');
  assert.equal((await B.call(dev, `/api/participants/${chenId}/reset-login`, 'POST', {})).status, 200, '重設登入');
  assert.ok(!(await ppl(dev)).find(p => p.participantId === chenId)?.needsLogin, '發了重設連結就不再標');

  // 7. 同一份原始備份可續作。過期回合的請求不能覆寫文件或結束目前回合。
  const directoryIdentities = { operator: { id: 'd-c-operator', displayName: '還原發起人' }, other: { id: 'd-c-other', displayName: '外部成員' } };
  const directory = { scope: 'fixture-directory', allowInsecureHttp: true,
    async verify({ login, password }) {
      const result = password === 'fixture-c-directory-password' && directoryIdentities[login];
      return result ? { ...result, enabled: true } : null;
    },
  };
  const C = await site('c', { directory });
  const owner = (await C.call(null, '/api/join', 'POST', { name: '還原發起人', role: 'PO' })).body;
  const addDirectoryFixture = (login, participantId) => C.db.run(
    'INSERT INTO directory_identities (scope, directory_id, participant_id, display_name, confirmed_at) VALUES (?,?,?,?,?)',
    directory.scope, directoryIdentities[login].id, participantId, directoryIdentities[login].displayName, Date.now());
  const companyLogin = username => C.call(null, '/api/auth/directory', 'POST', { username, password: 'fixture-c-directory-password' });
  await addDirectoryFixture('operator', owner.participant.participantId);
  const companyDevice = await companyLogin('operator');
  assert.equal(companyDevice.status, 200, JSON.stringify(companyDevice.body));
  owner.token = companyDevice.body.token;
  const start = '/api/admin/restore/begin', statePath = '/api/admin/backup/status';
  const rowsPath = '/api/admin/restore/rows', finish = '/api/admin/restore/finish';
  const digest = createHash('sha256').update(JSON.stringify(backup)).digest('hex');
  const meta = { format: backup.format, formatVersion: backup.formatVersion, appVersion: backup.appVersion, backupDigest: digest.toUpperCase() };
  assert.equal((await C.call(owner.token, start, 'POST', { ...meta, backupDigest: digest.slice(1) })).status, 400);
  const firstStart = await C.call(owner.token, start, 'POST', meta);
  assert.equal(firstStart.status, 200, JSON.stringify(firstStart.body));
  const oldRestoreId = firstStart.body.restoreId;
  assert.deepEqual((await C.call(owner.token, statePath)).body, { empty: true, restoring: true, restoreId: oldRestoreId, backupDigest: digest });
  const otherAdmin = backup.tables.participants.find(person => person.is_admin && person.kind === 'human');
  assert.ok(otherAdmin, '備份有第二個測試帳號可驗證狀態欄位不外洩');
  assert.equal((await C.call(owner.token, rowsPath, 'POST', { table: 'participants', rows: [otherAdmin], restoreId: oldRestoreId })).status, 200);
  const otherToken = await testToken(C.db, otherAdmin.id);
  const other = await C.call(otherToken, statePath);
  assert.equal(other.status, 200, JSON.stringify(other.body));
  assert.ok(!Object.hasOwn(other.body, 'restoreId') && !Object.hasOwn(other.body, 'backupDigest'));
  await addDirectoryFixture('other', otherAdmin.id);
  assert.equal((await companyLogin('other')).body.error.code, 'RESTORE_IN_PROGRESS');
  assert.equal((await companyLogin('operator')).status, 200);
  const fixtureRescue = 'synthetic-restore-rescue-link';
  const fixtureRescueId = 'fixture-restore-rescue';
  const rescueHash = createHash('sha256').update(fixtureRescue).digest('hex');
  await C.db.batch([
    ['INSERT INTO rescue_links (id, token_hash, participant_id, created_at, expires_at) VALUES (?,?,?,?,?)',
      [fixtureRescueId, rescueHash, owner.participant.participantId, Date.now(), Date.now() + 60_000]],
    [`INSERT INTO app_settings (key, value) VALUES (?, ${RESCUE_SCOPE_SQL})`, ['rescue_scope:' + fixtureRescueId]],
  ]);
  assert.equal((await C.call(otherToken, '/api/projects')).body.error.code, 'RESTORE_IN_PROGRESS');
  assert.equal((await C.call(null, '/api/join', 'POST', { name: '隔離測試' })).body.error.code, 'RESTORE_IN_PROGRESS');
  assert.equal((await C.call(null, '/api/auth/code', 'POST', { code: 'fixture-login-code' })).body.error.code, 'RESTORE_IN_PROGRESS');
  assert.equal((await C.app.runScheduled()).skipped, 'restore-in-progress');
  const started = await C.call(owner.token, start, 'POST', meta);
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const restoreId = started.body.restoreId;
  assert.notEqual(restoreId, oldRestoreId);
  const expiredRescue = await C.call(null, '/api/auth/rescue', 'POST', { token: fixtureRescue });
  assert.equal(expiredRescue.body.error.code, 'RESCUE_INVALID');
  assert.equal((await C.db.get('SELECT used_at FROM rescue_links WHERE id = ?', fixtureRescueId)).used_at, null);
  const docRow = backup.tables.docs.find(row => row.id === docId);
  assert.equal((await C.call(owner.token, rowsPath, 'POST', { table: 'docs', rows: [docRow], restoreId: oldRestoreId })).body.error?.code, 'RESTORE_CHANGED');
  assert.equal((await C.call(owner.token, rowsPath, 'POST', { table: 'docs', rows: [docRow], restoreId })).status, 200);
  const filePath = `/api/admin/restore/doc?id=${docId}&restoreId=`;
  const sent = Buffer.from(backup.docs.find(file => file.id === docId).b64, 'base64');
  assert.equal((await C.call(owner.token, filePath + oldRestoreId, 'POST', null, enc('過期內容'))).body.error?.code, 'RESTORE_CHANGED');
  assert.equal(await C.docs.get(`docs/${docId}`), null);
  assert.equal((await C.call(owner.token, filePath + restoreId, 'POST', null, sent)).status, 200);
  assert.equal((await C.call(owner.token, filePath + restoreId, 'POST', null, sent)).status, 200, '同一份文件可重送');
  const putDoc = C.docs.put;
  let restartedWhileUploading;
  C.docs.put = async (...args) => {
    await putDoc(...args);
    C.docs.put = putDoc;
    restartedWhileUploading = await C.call(owner.token, start, 'POST', meta); keepSoFar(); // 模擬別台伺服器做的
  };
  const staleUpload = await C.call(owner.token, filePath + restoreId, 'POST', null, sent);
  assert.equal(restartedWhileUploading.status, 200, JSON.stringify(restartedWhileUploading.body));
  assert.equal(staleUpload.body.error?.code, 'RESTORE_CHANGED');
  assert.ok(![...C.docs.map.keys()].some(key => key.startsWith('restore-docs/')));
  assert.equal((await C.call(owner.token, finish, 'POST', { restoreId: oldRestoreId })).body.error?.code, 'RESTORE_CHANGED');
  const syncIds = C.db.syncIds;
  let restarted;
  C.db.syncIds = async () => {
    C.db.syncIds = syncIds;
    restarted = await C.call(owner.token, start, 'POST', meta); keepSoFar();
  };
  const raced = await C.call(owner.token, finish, 'POST', { restoreId: restartedWhileUploading.body.restoreId });
  assert.equal(restarted.status, 200, JSON.stringify(restarted.body));
  assert.equal(raced.body.error?.code, 'RESTORE_CHANGED', JSON.stringify(raced.body));
  assert.equal((await C.call(owner.token, statePath)).body.restoreId, restarted.body.restoreId);
  assert.equal((await C.call(owner.token, finish, 'POST', { restoreId: restarted.body.restoreId })).status, 200);
  assert.equal((await C.call(owner.token, '/api/me')).body.name, '還原發起人', '多次重開還原仍保留原本的管理員名稱');
  const companyResumed = await companyLogin('operator');
  assert.equal(companyResumed.status, 200);
  assert.equal(companyResumed.body.participant.participantId, owner.participant.participantId);
  assert.deepEqual((await C.db.all("SELECT target_id FROM audit_log WHERE action = 'backup.restore'")).map(row => row.target_id), [restarted.body.restoreId]);

  const D = await site('d');
  const writer = (await D.call(null, '/api/join', 'POST', { name: '獨立管理員', role: 'PO' })).body;
  assert.ok(writer.token);
  const runBatch = D.db.batch;
  let replacementRestore;
  D.db.batch = async (statements, options) => {
    if (statements.some(([sql]) => (sql.text ?? sql).replaceAll('"', '').toLowerCase().includes('update workspaces set create_projects ='))) {
      D.db.batch = runBatch;
      const begun = await D.call(writer.token, start, 'POST', meta);
      assert.equal(begun.status, 200, JSON.stringify(begun.body));
      replacementRestore = await D.call(writer.token, finish, 'POST', { restoreId: begun.body.restoreId });
    }
    return runBatch.call(D.db, statements, options);
  };
  const staleWrite = await D.call(writer.token, '/api/workspace/settings', 'PUT', { createProjects: 'members' });
  assert.ok(replacementRestore, JSON.stringify(staleWrite));
  assert.equal(replacementRestore.status, 200);
  assert.deepEqual([staleWrite.status, staleWrite.body.error.code], [409, 'RESTORE_CHANGED']);
  assert.equal((await D.call(writer.token, '/api/workspace/settings')).body.createProjects, 'admins');
  console.log('backup-test：全部通過');
} catch (e) {
  console.error('backup-test 失敗：', e.stack || e.message);
  process.exitCode = 1;
} finally {
  for (const db of databases) await db.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
