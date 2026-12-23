// 已封存專案刪除後進復原區，且只有近期身分驗證的管理員能刪除。
// 驗證專案資料、流程證據、照片與文件本體保留，專案及其單專案 AI 暫停存取。
// 復原回到封存並恢復 AI。其他專案資料不受影響，刪除與復原都有管理稽核。
// 本機暫存資料庫，不連正式站。用法：node scripts/project-delete-test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { createApp } from '../src/core.js';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.js';
import { memStorage } from '../src/storage-memory.js';
import { testToken } from './test-token.js'; // 資料庫只存雜湊：換一組已知的 Token

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-projdel-'));
const db = await openTestDb(path.join(dataDir, 'switch.db'));
const docs = memStorage();
const app = createApp({ db, storage: dbStorage(db), docStorage: docs, docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0' } });
const call = async (token, p, method = 'GET', body) => {
  const r = await app(new Request('http://localhost' + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost');
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const n = async (sql, ...a) => (await db.get(sql, ...a)).n;
let rq = 0;

try {
  const join = async (name, role) => (await call(null, '/api/join', 'POST', { name, role })).body;
  const liu = await join('林志明', 'PO'); // 第一位人類＝管理員
  const wang = await join('陳小美', 'UX');
  const id = p => p.participant.participantId;
  const np = (await call(liu.token, '/api/projects', 'POST', { name: '要刪的專案', code: 'DEL' })).body;
  const pid = np.items.find(p => p.name === '要刪的專案').id;
  const enc = encodeURIComponent(pid);
  assert.equal((await call(liu.token, `/api/participants/${id(wang)}/projects`, 'PUT', { projects: ['預設專案', pid] })).status, 200);
  assert.equal((await call(liu.token, '/api/members/matrix', 'PUT', { changes: [{ id: id(wang), leaderOf: [pid] }] })).status, 200, 'wang 當 leader');
  const mkAi = async (name, projects) => (await call(liu.token, '/api/my-ais', 'POST', { projects, roleKey: 'PG', role: 'PG', name, duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body;
  const aiOnly = await mkAi('只在這裡的AI', [pid]);
  const aiBoth = await mkAi('兩邊都有的AI', ['預設專案', pid]);
  // 內容：這個專案的訊息（含通知）、卡片、文件、上傳檔、技能、私訊、加入申請；別的專案與跨專案頻道各一則
  const post = (project, text, extra = {}) => call(liu.token, '/api/messages', 'POST', { project, text, requestId: 'r' + (++rq), recipientIds: [id(wang)], ...extra });
  const m1 = (await post(pid, '[需確認] 這個專案的問題\n選項：\nA. 好\nB. 不好')).body;
  await post(pid, '第二則');
  const keepPlat = (await post('預設專案', '另一個專案的訊息')).body, keepAll = (await post('all', '跨專案頻道的訊息')).body;
  assert.ok(m1.messageId && keepPlat.messageId && keepAll.messageId, '發文成功：' + JSON.stringify([m1, keepPlat, keepAll]).slice(0, 300));
  assert.equal((await call(liu.token, `/api/decisions/${m1.messageId}/resolve`, 'POST')).status, 200, '標為已處理');
  assert.equal(await n('SELECT COUNT(*) AS n FROM decision_resolutions WHERE message_id = ?', m1.messageId), 1, '有決策紀錄');
  const card = (await call(liu.token, '/api/cards', 'POST', { title: '這個專案的卡', project: pid, requestId: 'c1' })).body;
  const keepCard = (await call(liu.token, '/api/cards', 'POST', { title: '另一個專案的卡', project: '預設專案', requestId: 'c2' })).body;
  assert.ok(card.cardId && keepCard.cardId, '建卡');
  const cardSeq = (await db.get('SELECT seq FROM cards WHERE uid = ? OR proj_no IS NOT NULL AND project = ?', card.uid || '', pid)).seq;
  const at = new Date().toISOString();
  await db.run("INSERT INTO files (id, uploader_id, name, ext, mime, size, sha256, declared, message_id, created_at, expires_at) VALUES ('fil_del', ?, 'a.txt', 'txt', 'text/plain', 3, 'x', 1, ?, ?, ?)", id(liu), m1.messageId, at, Date.now() + 864e5);
  await db.run("INSERT INTO file_chunks (file_id, idx, data) VALUES ('fil_del', 0, ?)", new Uint8Array([97, 98, 99]));
  await db.run("INSERT INTO files (id, uploader_id, name, ext, mime, size, sha256, declared, message_id, created_at, expires_at) VALUES ('fil_keep', ?, 'b.txt', 'txt', 'text/plain', 3, 'x', 1, ?, ?, ?)", id(liu), keepPlat.messageId, at, Date.now() + 864e5);
  await db.run("INSERT INTO docs (id, project, name, ext, mime, size, sha256, uploader_id, created_at, updated_at) VALUES ('doc_del', ?, '規格', 'md', 'text/markdown', 3, 'x', ?, ?, ?)", pid, id(liu), at, at);
  await db.run("INSERT INTO card_attachments (doc_id, card_seq, human_only) VALUES ('doc_del', ?, 1)", cardSeq);
  await db.run("INSERT INTO doc_folders (id, project, name, created_at) VALUES ('fd_del', ?, '資料夾', ?)", pid, at);
  await docs.put('docs/doc_del', new Uint8Array([1, 2, 3])); await docs.put('docs/doc_keep', new Uint8Array([4]));
  await db.run("INSERT INTO skills (id, project, name, version, files, sha256, size, status, uploaded_by, uploaded_at) VALUES ('sk_del', ?, 'del-skill', 1, '[]', 'x', 1, 'published', ?, ?)", pid, id(liu), at);
  await db.run("INSERT INTO skill_installs (ai_id, skill_id, at) VALUES (?, 'sk_del', ?)", aiBoth.participantId, at);
  await db.run("INSERT INTO dms (id, human_id, ai_id, from_id, text, project, request_id, created_at) VALUES ('dm_del', ?, ?, ?, '私訊', ?, 'd1', ?)", id(liu), aiBoth.participantId, id(liu), pid, at);
  await db.run("INSERT INTO join_requests (id, project, participant_id, created_at) VALUES ('jr_del', ?, ?, ?)", pid, id(liu), at);
  await db.run("INSERT INTO app_settings (key, value) VALUES (?, '{\"url\":\"https://example.com/repo\"}')", 'repo:' + pid);
  await db.run("INSERT INTO app_settings (key, value) VALUES ('read_only', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", JSON.stringify({ [pid]: [id(wang)] }));
  assert.ok(await n('SELECT COUNT(*) AS n FROM notifications WHERE message_id = ?', m1.messageId), '有通知');
  const flagWin = () => call(liu.token, `/api/projects/${enc}/delete-preview`);

  // 1. 沒封存：擋
  let r = await flagWin();
  assert.equal(r.status, 409); assert.equal(r.body.error.code, 'NOT_ARCHIVED');
  assert.equal((await call(liu.token, `/api/projects/${enc}/delete`, 'POST', { confirmName: '要刪的專案' })).body.error.code, 'NOT_ARCHIVED', '沒封存不能刪');
  // 封存要先結案
  await db.run("UPDATE cards SET status = '已完成' WHERE project = ?", pid);
  assert.equal((await call(liu.token, `/api/projects/${enc}/archive`, 'POST')).status, 200, '封存');
  // 2. 只有管理員
  assert.equal((await call(wang.token, `/api/projects/${enc}/delete-preview`)).status, 403, '非管理員看不到預覽');
  assert.equal((await call(wang.token, `/api/projects/${enc}/delete`, 'POST', { confirmName: '要刪的專案' })).status, 403, '非管理員不能刪（leader 也不行）');
  // 3. 預覽：數量；只屬於這個專案的 AI 會暫停，不算在留下的成員裡
  r = await flagWin();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual({ ...r.body.counts }, { messages: 2, cards: 1, docs: 1, files: 1, skills: 1, members: 3 }, '預覽數量：' + JSON.stringify(r.body.counts));
  assert.deepEqual(r.body.aisToDelete, ['只在這裡的AI'], '列出會暫停的 AI');
  const aiOnlyTok = await testToken(db, aiOnly.participantId);
  assert.equal((await call(aiOnlyTok, '/api/me')).status, 200, '刪之前 AI 能用');
  r = await flagWin();
  assert.deepEqual(r.body.blockers, [], '沒有擋下原因了');
  // 4. 名稱要打對
  r = await call(liu.token, `/api/projects/${enc}/delete`, 'POST', { confirmName: '要刪的' });
  assert.equal(r.status, 400, '名稱不對'); assert.match(r.body.error.message, /要刪的專案/);

  const password = 'recoverable-test-password';
  const profile = await call(liu.token, '/api/me/password', 'PUT', { username: 'project-owner', newPassword: password, newPasswordAgain: password });
  assert.equal(profile.status, 200);
  const session = (await call(null, '/api/auth/password', 'POST', { username: 'project-owner', password })).body.token;
  assert.equal((await call(session, `/api/projects/${enc}/delete`, 'POST', { confirmName: '要刪的專案' })).status, 403);
  assert.equal((await call(session, '/api/auth/reauth', 'POST', { password })).status, 200);
  r = await call(session, `/api/projects/${enc}/delete`, 'POST', { confirmName: ' 要刪的專案 ' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.projectId, pid);
  assert.equal(r.body.counts.messages, 2);
  assert.ok(r.body.purgeAt);
  assert.ok(!(await call(session, '/api/projects')).body.items.some(project => project.id === pid));
  assert.equal((await call(session, `/api/messages/${m1.messageId}`)).status, 404);
  assert.equal((await call(session, `/api/cards/${card.cardId}`)).status, 404);
  assert.equal((await call(aiOnlyTok, '/api/me')).status, 401);
  assert.equal(await n("SELECT COUNT(*) AS n FROM participants WHERE id = ? AND status = 'paused'", aiOnly.participantId), 1);
  assert.equal(await n('SELECT COUNT(*) AS n FROM decision_resolutions WHERE message_id = ?', m1.messageId), 1);
  assert.equal(await n("SELECT COUNT(*) AS n FROM file_chunks WHERE file_id = 'fil_del'"), 1);
  assert.ok(docs.map.has('docs/doc_del') && docs.map.has('docs/doc_keep'));
  assert.equal(await n('SELECT COUNT(*) AS n FROM messages WHERE id IN (?, ?)', keepPlat.messageId, keepAll.messageId), 2);
  assert.equal(await n("SELECT COUNT(*) AS n FROM files WHERE id = 'fil_keep'"), 1);
  assert.equal((await call(session, '/api/projects/deleted')).body.items[0].projectId, pid);
  const recovered = await call(session, `/api/projects/${enc}/restore`, 'POST');
  assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
  assert.equal((await call(session, '/api/projects')).body.items.find(project => project.id === pid).archived, true);
  assert.equal((await call(aiOnlyTok, '/api/me')).status, 200);
  const events = (await call(session, '/api/audit-log')).body.items.filter(item => item.targetId === pid);
  assert.deepEqual(events.map(item => item.action), ['project.restore', 'project.delete']);
  assert.equal((await call(wang.token, '/api/audit-log')).status, 403);

  const policy = await call(session, '/api/workspace/delete-policy', 'PUT', { recoveryDays: 0 });
  assert.equal(policy.status, 200, JSON.stringify(policy.body));
  await db.run("INSERT INTO card_msgs (card_seq, message_id) VALUES (?, ?)", cardSeq, m1.messageId);
  const purged = await call(session, `/api/projects/${enc}/delete`, 'POST', { confirmName: '要刪的專案' });
  assert.equal(purged.body.purged, true);
  assert.equal(await n("SELECT COUNT(*) AS n FROM messages WHERE id = ? AND purged_at IS NOT NULL AND text = ''", m1.messageId), 1);
  assert.equal(await n('SELECT COUNT(*) AS n FROM card_msgs WHERE card_seq = ? AND message_id = ?', cardSeq, m1.messageId), 1);
  assert.equal(await n('SELECT COUNT(*) AS n FROM decision_resolutions WHERE message_id = ?', m1.messageId), 1);
  assert.equal(await n("SELECT COUNT(*) AS n FROM card_attachments WHERE doc_id = 'doc_del'"), 1);
  assert.equal(await n("SELECT COUNT(*) AS n FROM file_chunks WHERE file_id = 'fil_del'"), 0);
  assert.equal(await n("SELECT COUNT(*) AS n FROM files WHERE id = 'fil_keep' AND deleted_at IS NULL"), 1);
  assert.equal(await n("SELECT COUNT(*) AS n FROM dms WHERE id = 'dm_del'"), 0);
  assert.equal(await n("SELECT COUNT(*) AS n FROM skills WHERE id = 'sk_del'"), 0);
  assert.ok(!docs.map.has('docs/doc_del') && docs.map.has('docs/doc_keep'));
  assert.equal((await call(session, `/api/projects/${enc}/restore`, 'POST')).body.error.code, 'RECOVERY_EXPIRED');
  console.log('project-delete-test：全部通過');
} catch (e) {
  console.error('project-delete-test 失敗：', e.message, (e.stack || '').split('\n').slice(1, 3).join(' | '));
  process.exitCode = 1;
} finally {
  await db.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
