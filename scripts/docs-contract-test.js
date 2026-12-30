// 專案文件的 12 支 API：文件、資料夾、知識庫的抽字與搜尋。回應內容、錯誤代碼、檢查順序、留下的紀錄。
// 用法：node scripts/docs-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('docs-contract', { docMaxFileMb: '0.02', docMaxTotalMb: '0.1', kbMaxProjectChunks: '12' });
const { app, db, call, ok, fails, person, ai } = kit;
const A = '預設專案', B = '第二專案';
const at = `/api/projects/${A}`, docs = `${at}/docs`, folders = `${at}/doc-folders`;
const bytes = text => new TextEncoder().encode(text);
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const flush = () => app.flushBackground();
try {
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A]), amy = await person('Amy', [A]), out = await person('Out', []);
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: lead.id, leaderOf: [A] }] });
  const bot = await ai(lead, 'Bot', [A]);

  // 不是成員、沒有這個專案：404，先於其他檢查
  const every = [['GET', '/docs'], ['POST', '/docs?name=a.md', bytes('x')], ['GET', '/docs/x'], ['PATCH', '/docs/x', {}], ['DELETE', '/docs/x'], ['POST', '/doc-folders', {}], ['PATCH', '/doc-folders/x', {}], ['DELETE', '/doc-folders/x'],
    ['GET', '/kb/search?q=x'], ['GET', '/docs/x/text'], ['POST', '/kb/reindex', {}], ['POST', '/kb/docs', {}]];
  for (const [method, path, body] of every) {
    await fails(404, 'NOT_FOUND', out, at + path, method, body);
    await fails(404, 'NOT_FOUND', admin, `/api/projects/nope${path}`, method, body);
    await fails(401, 'INVALID_TOKEN', null, at + path, method, body);
  }
  for (const [method, path, body] of [every[2], every[3], every[4], every[9]]) await fails(404, 'NOT_FOUND', amy, at + path, method, body);
  for (const [method, path, body] of [every[6], every[7]]) await fails(404, 'FOLDER_NOT_FOUND', amy, at + path, method, body);

  // 上傳：參數 → 大小 → 檔名 → 內容 → 資料夾 → 總容量
  const up = (someone, query, content = bytes('# Title\nHello')) => [someone, `${docs}?${query}`, 'POST', content];
  await fails(403, 'FORBIDDEN', ...up(amy, 'kb=1'));
  await fails(403, 'FORBIDDEN', ...up(bot, 'kb=yes&name=a.md'));
  await fails(413, 'FILE_TOO_LARGE', ...up(amy, '', bytes('x'.repeat(21_000))));
  await fails(400, 'INVALID_REQUEST', ...up(amy, ''));
  await call(...up(amy, 'name=a.exe'));
  await call(...up(amy, 'name=a.png'));
  await call(...up(amy, 'name=a.md', new Uint8Array(0)));
  await fails(404, 'FOLDER_NOT_FOUND', ...up(amy, 'name=a.md&folderId=nope'));
  await fails(400, 'INVALID_REQUEST', ...up(amy, 'name=a.md&folderId=card-files:x'));
  const plain = (await ok(...up(amy, 'name=Plan 計畫.md&declared=yes'))).doc;
  assert.deepEqual([plain.name, plain.kb.status, plain.folderId], ['Plan 計畫.md', 'off', null]);
  await ok(...up(amy, 'name=pic.PNG', png));
  assert.deepEqual((await call(amy, `${docs}/${plain.docId}`)).body, '# Title\nHello');
  await fails(404, 'NOT_FOUND', admin, `/api/projects/${B}/docs/${plain.docId}`);

  // 資料夾：最多兩層、同一層不能同名
  const mk = (name, parentId, someone = amy) => [someone, folders, 'POST', { name, parentId }];
  for (const name of [undefined, ' ', 'a/b', 'a\nb', 'x'.repeat(51)]) await fails(400, 'INVALID_REQUEST', ...mk(name));
  await fails(400, 'INVALID_REQUEST', ...mk('x', 'card-files:x'));
  await fails(404, 'FOLDER_NOT_FOUND', ...mk('x', 'nope'));
  const spec = (await ok(...mk(' Spec '))).folder, v1 = (await ok(...mk('v1', spec.folderId))).folder, other = (await ok(...mk('Other', ''))).folder;
  await fails(400, 'FOLDER_TOO_DEEP', ...mk('v2', v1.folderId));
  await fails(409, 'NAME_TAKEN', ...mk('Spec'));
  await fails(409, 'NAME_TAKEN', ...mk('v1', spec.folderId));
  await ok(...mk('v1', other.folderId));
  const edit = (id, body) => [amy, `${folders}/${id}`, 'PATCH', body];
  await fails(400, 'INVALID_REQUEST', ...edit(spec.folderId, { name: '' }));
  await fails(400, 'INVALID_REQUEST', ...edit(spec.folderId, { parentId: 'card-files:x' }));
  await fails(400, 'FOLDER_TOO_DEEP', ...edit(spec.folderId, { parentId: spec.folderId }));
  await fails(404, 'FOLDER_NOT_FOUND', ...edit(spec.folderId, { parentId: 'nope' }));
  await fails(400, 'FOLDER_TOO_DEEP', ...edit(other.folderId, { parentId: v1.folderId }));
  await fails(400, 'FOLDER_TOO_DEEP', ...edit(other.folderId, { parentId: spec.folderId }));
  await fails(409, 'NAME_TAKEN', ...edit(other.folderId, { name: 'Spec' }));
  await fails(409, 'NAME_TAKEN', ...edit(v1.folderId, { parentId: other.folderId }));
  await ok(...edit(v1.folderId, {}));
  await ok(...edit(v1.folderId, { name: 'v2', parentId: other.folderId }));
  await ok(...edit(v1.folderId, { parentId: null }));

  // 文件改名、搬移
  const change = (id, body, someone = amy) => [someone, `${docs}/${id}`, 'PATCH', body];
  await fails(400, 'INVALID_REQUEST', ...change(plain.docId, { name: ' ' }));
  await fails(400, 'INVALID_REQUEST', ...change(plain.docId, { folderId: 'card-files:x' }));
  await fails(404, 'FOLDER_NOT_FOUND', ...change(plain.docId, { name: 'Kept.md', folderId: 'nope' }));
  await ok(...change(plain.docId, {}));
  assert.equal((await ok(...change(plain.docId, { name: 'Renamed.txt', folderId: v1.folderId }))).doc.name, 'Renamed.txt.md');
  await ok(...change(plain.docId, { folderId: v1.folderId }));
  await ok(...change(plain.docId, { folderId: '' }));
  await ok(...change(plain.docId, { folderId: v1.folderId }, bot));
  await fails(409, 'FOLDER_NOT_EMPTY', amy, `${folders}/${v1.folderId}`, 'DELETE');
  await fails(409, 'FOLDER_NOT_EMPTY', amy, `${folders}/${other.folderId}`, 'DELETE');
  await ok(amy, `${folders}/${spec.folderId}`, 'DELETE');
  await fails(404, 'FOLDER_NOT_FOUND', amy, `${folders}/${spec.folderId}`, 'DELETE');

  // 知識庫：上傳就抽字
  const text = name => [amy, `${docs}/${name}/text`];
  const guide = (await ok(...up(lead, 'kb=1&name=guide.md', bytes('# Shipping\nBoxes leave at nine. 100% sure\n# Returns\nBoxes come back')))).doc;
  assert.equal(guide.kb.status, 'pending');
  const secret = (await ok(...up(lead, 'kb=1&curate=0&name=secret.md', bytes('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----')))).doc;
  const image = (await ok(...up(lead, 'kb=1&name=scan.png', png))).doc;
  await call(...up(lead, 'kb=1&name=broken.docx', Uint8Array.from([0x50, 0x4b, 3, 4, ...bytes('[Content_Types].xml word/document.xml')])));
  await flush();
  const read = await ok(...text(guide.docId));
  assert.deepEqual([read.status, read.items.map(item => item.section)], ['indexed', ['Shipping', 'Returns']]);
  await ok(amy, `${docs}/${guide.docId}/text?from=1&limit=1`);
  await ok(amy, `${docs}/${guide.docId}/text?from=0&limit=1`);
  await ok(amy, `${docs}/${guide.docId}/text?from=x&limit=99`);
  for (const id of [secret, image, plain]) await ok(...text(id.docId));

  // 搜尋
  const search = query => [bot, `${at}/kb/search?${query}`];
  for (const query of ['', 'q=x', `q=${'x'.repeat(101)}`, 'q=boxes&scope=x']) await fails(400, 'INVALID_REQUEST', ...search(query));
  assert.deepEqual((await ok(...search('q=BOXES'))).total, 2);
  assert.deepEqual((await ok(...search('q=boxes nine'))).items.map(item => item.section), ['Shipping']);
  for (const query of ['q=100%25', 'q=guide', 'q=returns', 'q=boxes&limit=1', 'q=boxes&scope=pages', 'q=boxes&scope=docs', 'q=b_xes']) await ok(...search(query));

  // 加入、移出、不整理
  const kb = (action, docIds, more, someone = lead) => [someone, `${at}/kb/docs`, 'POST', { action, docIds, ...more }];
  await fails(400, 'INVALID_REQUEST', ...kb('x', [], {}, amy));
  await fails(400, 'INVALID_REQUEST', ...kb('add', [], { curate: 'x' }, amy));
  for (const action of ['add', 'remove', 'stop']) await fails(403, 'FORBIDDEN', ...kb(action, [plain.docId], {}, amy));
  for (const ids of [undefined, 'x', [], Array.from({ length: 21 }, (_, i) => `x${i}`)]) await fails(400, 'INVALID_REQUEST', ...kb('add', ids));
  assert.deepEqual(await ok(...kb('add', ['nope', guide.docId])), { action: 'add', done: [], skipped: ['nope', guide.docId] });
  await ok(...kb('add', [plain.docId, 'nope'], { curate: false }));
  await flush();
  assert.equal((await ok(...text(plain.docId))).status, 'indexed');
  await ok(...kb('stop', [guide.docId, plain.docId]));
  await ok(...kb('remove', [image.docId, plain.docId]));
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM kb_chunks WHERE doc_id = ?', plain.docId)).n, 0);
  await ok(...text(plain.docId));

  // 補建索引
  const reindex = (body, someone = lead) => [someone, `${at}/kb/reindex`, 'POST', body];
  await fails(403, 'FORBIDDEN', ...reindex({}, amy));
  await fails(404, 'NOT_FOUND', ...reindex({ docId: 'nope' }));
  await fails(409, 'KB_NOT_IN', ...reindex({ docId: plain.docId }));
  await db.run("UPDATE docs SET kb_status = NULL WHERE id = ?", guide.docId);
  await ok(...text(guide.docId));
  await ok(...reindex({}));
  await flush();
  await db.run("UPDATE docs SET kb_status = 'pending', kb_at = '2026-01-01T00:00:00.000Z' WHERE id = ?", guide.docId);
  assert.equal((await ok(...text(guide.docId))).status, 'failed', '抽字卡住超過十分鐘');
  await ok(...reindex({ docId: guide.docId }));
  await flush();
  for (const status of ['full', 'pdf_package_missing']) {
    await db.run('UPDATE docs SET kb_status = ? WHERE id = ?', status, guide.docId);
    await ok(...text(guide.docId));
  }
  await db.run("UPDATE docs SET kb_status = 'indexed', kb_chunks = 13 WHERE id = ?", guide.docId);
  await fails(409, 'KB_TOO_MANY', ...search('q=boxes'));
  await db.run('UPDATE docs SET kb_chunks = 2, kb_truncated = 1 WHERE id = ?', guide.docId);
  await ok(...text(guide.docId));

  // 卡片附件
  let made = 0;
  const card = async (type, someone = lead) => (await ok(someone, '/api/cards', 'POST', { project: A, type, title: 'Card', requestId: `card-${++made}` })).cardId;
  const work = await card('工作'), diary = await card('人類紀錄');
  await fails(404, 'NOT_FOUND', ...up(amy, 'name=a.md&cardId=nope'));
  await fails(404, 'NOT_FOUND', ...up(bot, `name=a.md&cardId=${diary}`));
  await fails(404, 'NOT_FOUND', ...up(amy, `name=a.md&cardId=${work}&noteId=1`));
  await fails(400, 'INVALID_REQUEST', ...up(amy, `name=a.md&cardId=${work}&folderId=x`));
  const attached = (await ok(...up(amy, `name=attached.md&cardId=${work}`))).doc, hidden = (await ok(...up(amy, `name=hidden.md&cardId=${diary}`))).doc;
  await fails(404, 'NOT_FOUND', bot, `${docs}/${hidden.docId}`);
  await ok(amy, `${docs}/${hidden.docId}/text`);
  await fails(403, 'FORBIDDEN', ...change(attached.docId, { name: 'x' }, lead));
  await fails(403, 'FORBIDDEN', lead, `${docs}/${attached.docId}`, 'DELETE');
  await fails(400, 'INVALID_REQUEST', ...change(attached.docId, { folderId: null }));
  await ok(...change(attached.docId, { name: 'Better' }));
  await fails(400, 'INVALID_REQUEST', ...edit(attached.folderId, { name: 'x' }));
  await fails(400, 'INVALID_REQUEST', amy, `${folders}/${attached.folderId}`, 'DELETE');
  await ok(...kb('add', [hidden.docId, attached.docId]));
  await flush();

  // 清單
  for (const query of ['limit=0', 'limit=201', 'limit=x', 'limit=5&offset=-1', `limit=5&q=${'x'.repeat(101)}`]) await fails(400, 'INVALID_REQUEST', amy, `${docs}?${query}`);
  for (const someone of [amy, bot, lead]) for (const query of ['', '?limit=3&offset=1', '?limit=50&sort=updated', '?limit=50&q=.MD', '?limit=50&q=_', '?limit=50&folderId=', `?limit=50&folderId=${v1.folderId}`, '?limit=50&kb=1', '?limit=50&type=image']) await ok(someone, docs + query);

  // 刪除、容量
  assert.deepEqual(await ok(amy, `${docs}/${guide.docId}`, 'DELETE'), { ok: true, docId: guide.docId });
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM kb_chunks WHERE doc_id = ?', guide.docId)).n, 0);
  await fails(404, 'NOT_FOUND', amy, `${docs}/${guide.docId}`);
  await ok(amy, `${docs}/${attached.docId}`, 'DELETE');
  const big = bytes('y'.repeat(20_000));
  for (let i = 0; i < 5; i++) await ok(...up(amy, `name=big${i}.txt`, big));
  await fails(507, 'STORAGE_FULL', ...up(amy, 'name=last.txt', big));
  await ok(amy, `${docs}?limit=1`);

  // 紀錄：專案異動和檔案稽核，順序也要一樣
  for (const [table, columns] of [['project_events', 'text'], ['file_audit', 'action, name, size, declared, detail']])
    for (const row of await db.all(`SELECT ${columns} FROM ${table} ORDER BY rowid`)) kit.note(table, row);
  console.log('docs-contract-test：全部通過');
} catch (error) {
  console.error('docs-contract-test 失敗：', error);
  process.exitCode = 1;
} finally {
  await kit.close();
}
