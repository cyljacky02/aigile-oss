// 訊息附件：上傳、掛到訊息、下載、刪除、到期、稽核、保存時間。回應內容、錯誤代碼、檢查順序、稽核紀錄。
// 用法：node scripts/files-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('files-contract', { fileMaxTotalMb: '2' });
const { db, app, call, ok, fails, note, person, signIn, ai } = kit;
const A = '預設專案', B = '第二專案';
const text = value => new TextEncoder().encode(value);
try {
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A, B]), amy = await person('Amy', [A]), viewer = await person('Viewer', [A]), out = await person('Out', []);
  const bot = await ai(lead, 'Bot', [A]), far = await ai(lead, 'Far', [B]);
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: viewer.id, readOnlyIn: [A] }] });
  const query = values => new URLSearchParams(Object.entries(values).filter(([, value]) => value !== undefined)).toString().replaceAll('+', '%20');
  // appCaller 會再編碼一次網址，所以先解開
  const send = (more = {}, bytes = text('hello'), who = lead) => [who, `/api/files?${decodeURIComponent(query({ name: 'note.txt', declared: 'true', project: A, ...more }))}`, 'POST', bytes];
  const store = async (...args) => (await ok(...send({ post: 'false', ...args[0] }, args[1], args[2]))).file.fileId;
  const audit = async what => note(what, await db.all('SELECT action, actor_id, actor_kind, name, size, sha256, declared, detail, workspace_id FROM file_audit ORDER BY at, rowid'));

  // ---------- 上傳：檢查順序 ----------
  for (const who of [viewer, out]) for (const more of [{}, { project: undefined }, { project: 'all' }, { project: B }, { project: 'Nope' }]) await call(...send(more, undefined, who));
  await call(...send({ project: B }, undefined, amy));
  await call(...send({ project: undefined }));
  await call(...send({ project: undefined }, undefined, amy));
  for (const name of [undefined, '', '  ', '../..', 'a/b.txt', 'no-extension', 'run.exe', 'x.docx', 'fake.png', 'fake.pdf', 'fake.zip', '.txt', `${'長'.repeat(300)}.txt`]) await call(...send({ name }));
  await call(...send({}, new Uint8Array(0)));
  await call(...send({}, new Uint8Array([0, 159, 146, 150])));
  await call(...send({}, text('-----BEGIN PRIVATE KEY-----')));
  for (const declared of [undefined, 'yes', '1', 'no', 'TRUE']) await ok(...send({ declared, post: 'false' }));
  await call(...send({ name: 'big.txt' }, new Uint8Array(2 * 1048576 + 1).fill(65)));
  await audit('audit after rejects');

  // ---------- 上傳就發訊息 ----------
  const first = await ok(...send({ text: ' See this ', recipientIds: `${amy.id}, ${bot.id}` }));
  await ok(...send({ audience: 'all', project: 'all' }));
  await ok(...send({ replyToMessageId: first.message.messageId }));
  for (const more of [{ recipientIds: 'nobody' }, { recipientIds: far.id }, { replyToMessageId: 'msg_nope' }]) await call(...send(more));
  await ok(...send({}, undefined, bot));
  note('files without a message', await db.all('SELECT name, size, message_id FROM files WHERE message_id IS NULL ORDER BY created_at, name'));

  // ---------- 先上傳再掛到訊息 ----------
  const post = (more, who = lead) => [who, '/api/messages', 'POST', { project: A, text: 'With files', requestId: `post-${Math.floor(performance.now() * 1000)}`, ...more }];
  const [f1, f2, f3, f4, f5] = [await store({ name: 'one.txt' }), await store({ name: 'two.txt', declared: undefined }), await store({ name: 'three.txt' }), await store({ name: 'four.txt' }), await store({ name: 'five.txt' })];
  const amys = await store({ name: 'amy.txt' }, undefined, amy);
  for (const fileIds of ['x', [], [f1, f1], [f1, f2, f3, f4, f5], ['nope'], [amys], [first.file.fileId]]) await call(...post({ fileIds, requestId: 'bad' }));
  await call(...post({ fileIds: [f1], requestId: 'by-amy' }, amy));
  const pair = await ok(...post({ fileIds: [f1, f2], text: ' Two files ', requestId: 'pair' }));
  await ok(...post({ fileIds: [f1, f2], text: ' Two files ', requestId: 'pair' })); // 重送同一則
  await fails(409, 'FILE_ALREADY_POSTED', ...post({ fileIds: [f1], requestId: 'again' }));
  await ok(...post({ fileIds: [f3], text: undefined, requestId: 'no-text' }));
  await ok(lead, `/api/messages/${pair.message?.messageId ?? pair.messageId}`);

  // ---------- 下載、清單 ----------
  for (const who of [lead, amy, viewer, out, bot, far]) { await call(who, `/api/files/${first.file.fileId}`); await call(who, '/api/files'); }
  await fails(404, 'NOT_FOUND', lead, '/api/files/nope');
  await fails(404, 'NOT_FOUND', lead, `/api/files/${f4}`); // 還沒掛到訊息
  const response = await app(new Request(`http://localhost/api/files/${first.file.fileId}`, { headers: { Authorization: `Bearer ${lead.token}` } }), 'http://localhost');
  note('download headers', Object.fromEntries([...response.headers].filter(([name]) => /^(content|cache|x-content)/.test(name))));

  // ---------- 刪除 ----------
  const byBot = await store({ name: 'bot.txt' }, undefined, bot);
  for (const who of [amy, admin, viewer, bot]) await call(who, `/api/files/${f4}`, 'DELETE');
  await ok(lead, `/api/files/${f4}`, 'DELETE');
  await fails(404, 'NOT_FOUND', lead, `/api/files/${f4}`, 'DELETE');
  await ok(lead, `/api/files/${byBot}`, 'DELETE'); // 自己的 AI 上傳的
  await ok(lead, `/api/files/${f1}`, 'DELETE');
  await fails(404, 'NOT_FOUND', lead, `/api/files/${f1}`);
  await fails(404, 'NOT_FOUND', ...post({ fileIds: [f4], requestId: 'deleted' }));

  // ---------- 退回卡片附檔（multipart） ----------
  const card = await ok(lead, '/api/cards', 'POST', { project: A, title: 'Return me', requestId: 'card', ownerId: bot.id });
  const sendBack = async (fields, file) => {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.set(name, value);
    if (file) form.set('file', file);
    const answer = await app(new Request(`http://localhost/api/cards/${card.cardId}/reject`, { method: 'POST', headers: { Authorization: `Bearer ${lead.token}` }, body: form }), 'http://localhost');
    note('return with a form', { status: answer.status, body: await answer.json() });
  };
  await ok(bot, `/api/cards/${card.cardId}/handover`, 'POST', { toId: lead.id, progress: 'Done', nextStep: 'Please check' });
  await sendBack({ reason: 'No file' });
  await sendBack({ reason: 'Bad file', declared: 'true' }, new File(['x'], 'run.exe'));
  await sendBack({ reason: 'See file', declared: 'true' }, new File(['details'], 'details.txt'));
  note('returned files', await db.all("SELECT f.name, f.declared, m.text FROM files f JOIN messages m ON m.id = f.message_id WHERE f.name = 'details.txt'"));

  // ---------- 保存時間 ----------
  await signIn(admin);
  const ttl = (hours, who = admin) => [who, '/api/file-ttl', 'PUT', { hours }];
  const inWorkspace = { ...admin, headers: { 'X-Aigile-Workspace': 'default' } };
  for (const who of [admin, inWorkspace, lead, bot]) await call(who, '/api/file-ttl');
  for (const who of [lead, bot]) await call(...ttl(6, who));
  for (const who of [admin, inWorkspace]) for (const hours of [undefined, null, 0, 5, '6', 6, 6, 72]) await call(...ttl(hours, who));
  await ok(...send({ name: 'later.txt' }));
  await ok(...ttl(null, inWorkspace));
  await call(lead, '/api/platform/settings'); await ok(admin, '/api/platform/settings');
  for (const body of [{}, { fileTtlHours: 5 }, { fileTtlHours: 1 }, { fileTtlHours: 1 }, { recoveryDays: 0 }, { recoveryDays: 14 }, { recoveryDays: 14, fileTtlHours: 5 }, { recoveryDays: 14, fileTtlHours: 24 }]) await call(admin, '/api/platform/settings', 'PUT', body);
  await call(lead, '/api/platform/settings', 'PUT', { fileTtlHours: 6 });
  await ok(lead, '/api/me');
  const old = await ok(...send({ name: 'hour.txt' }));
  note('kept for', await db.all("SELECT name, round((expires_at - extract(epoch FROM created_at::timestamptz) * 1000) / 3600000.0) AS hours FROM files WHERE name IN ('later.txt', 'hour.txt') ORDER BY name"));
  note('saved settings', await db.all("SELECT key, value FROM app_settings WHERE key LIKE 'file_ttl%' OR key = 'recovery_days' ORDER BY key"));

  // ---------- 到期 ----------
  for (const [i, id] of [old.file.fileId, f5].entries()) await db.run('UPDATE files SET expires_at = ? WHERE id = ?', i + 1, id);
  await fails(404, 'NOT_FOUND', lead, `/api/files/${old.file.fileId}`);
  await fails(404, 'NOT_FOUND', lead, `/api/files/${old.file.fileId}`, 'DELETE');
  await fails(404, 'NOT_FOUND', ...post({ fileIds: [f5], requestId: 'expired' }));
  note('cleaned', [await app.cleanupExpired(), await app.cleanupExpired()]);
  note('after cleaning', await db.all('SELECT name, deleted_at IS NOT NULL AS deleted, deleted_by FROM files ORDER BY created_at, name'));

  // ---------- 容量上限 ----------
  await ok(...send({ name: 'large.txt', post: 'false' }, new Uint8Array(1.5 * 1048576).fill(65)));
  await fails(507, 'STORAGE_FULL', ...send({ name: 'large2.txt', post: 'false' }, new Uint8Array(1.5 * 1048576).fill(66)));

  // ---------- 稽核 ----------
  for (const who of [admin, lead, amy, viewer, out, bot]) await call(who, '/api/files/audit');
  for (const params of ['?scope=mine', '?limit=2', '?limit=0', '?limit=x', '?limit=9999']) await call(admin, `/api/files/audit${params}`);
  await ok(admin, `/api/projects/${A}/visibility`, 'PUT', { visibility: 'private' }).catch(() => {});
  for (const who of [admin, amy, far]) await call(who, '/api/files/audit');
  await audit('whole audit');
  assert.equal((await db.get("SELECT COUNT(*) AS n FROM file_audit WHERE action = 'expire'")).n, 2);
  console.log('files-contract-test：全部通過');
} finally {
  await kit.close();
}
