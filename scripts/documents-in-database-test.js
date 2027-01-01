// 專案文件存在資料庫：舊的檔案在磁碟上也讀得到，排程會搬；刪除、上傳失敗都不留下內容；大檔上傳不擋別人；
// 主密鑰不進資料庫，兩台用不同的會被發現。用法：node scripts/documents-in-database-test.js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.ts';
import { documentStorage } from '../src/knowledge/document-storage.ts';
import { dirStorage } from '../src/node/storage-dir.ts';
import { dbStorage } from '../src/storage-db.ts';
import { contractKit } from './contract-kit.mjs';
import { appCaller } from './test-call.js';

const kit = await contractKit('documents'), { db } = kit, tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-documents-')), text = bytes => new TextDecoder().decode(bytes), bytesOf = value => new TextEncoder().encode(value);
const folder = name => path.join(tmp, name), disk = dirStorage(folder('one')), onDisk = id => fs.existsSync(path.join(folder('one'), 'docs', id));
const server = ({ storage = documentStorage(dbStorage(db), disk), database = { ...db }, config = {} } = {}) => { const app = createApp({ db: database, storage: dbStorage(db), docStorage: storage, docText: '', config: { openJoin: '1', rateLimitPerMin: '1000000', scheduleHeavyMs: '0', ...config } }), send = appCaller(app); return { app, call: (who, url, method, body) => send(who?.token, encodeURI(url), method, body, body instanceof Uint8Array) }; };
const said = ({ status, body }) => (status < 300 ? 'ok' : `${status} ${body?.error?.code}`), chunks = async id => Number((await db.get('SELECT COUNT(*) AS n FROM file_chunks WHERE file_id = ?', id)).n);
const quietly = async work => { const { error, log } = console, lines = []; console.error = console.log = (...args) => lines.push(args.join(' ')); try { return [await work(), lines]; } finally { Object.assign(console, { error, log }); } };
try {
  const boss = await kit.signIn(await kit.person('Boss')), one = server(), P = (await kit.ok(boss, '/api/projects', 'POST', { name: 'Docs' })).id, DOCS = `/api/projects/${P}/docs`;
  const upload = async (name, body, on = one, query = '') => on.call(boss, `${DOCS}?name=${name}${query}`, 'POST', body), idOf = ({ body }) => body.doc.docId, read = async (id, on = one) => { const response = await on.app(new Request(`http://x${encodeURI(DOCS)}/${id}`, { headers: { authorization: `Bearer ${boss.token}` } }), 'http://x'); return response.status === 200 ? text(new Uint8Array(await response.arrayBuffer())) : response.status; };
  const run = () => quietly(() => one.app.runScheduled({ force: true }));

  // ---------- 新的直接進資料庫 ----------
  const fresh = idOf(await upload('new.txt', bytesOf('fresh'))); assert.deepEqual([await chunks(`docs/${fresh}`), onDisk(fresh), await read(fresh)], [1, false, 'fresh']);

  // ---------- 3.0 留在磁碟上的 ----------
  /** 變回 3.0 的樣子：本體在磁碟 */
  const age = async (id, key = `docs/${id}`) => { await disk.put(key, await dbStorage(db).get(key)); await db.run('DELETE FROM file_chunks WHERE file_id = ?', key); };
  const big = 'x'.repeat(1_300_000), old = [], sizes = { 'a.txt': 'old a', 'b.txt': big, 'c.txt': 'old c', 'gone.txt': 'lost' }; for (const [name, body] of Object.entries(sizes)) { const id = idOf(await upload(name, bytesOf(body))); await age(id); old.push(id); }
  const [a, b, c, gone] = old; await disk.delete(`docs/${gone}`); assert.deepEqual([await read(a), (await read(b)).length, await read(gone)], ['old a', big.length, 404], '還沒搬也讀得到');
  // 匯入備份的文件放在別的位置
  await db.run('UPDATE file_chunks SET file_id = ? WHERE file_id = ?', 'restore-docs/blob_1', `docs/${fresh}`); await db.run('INSERT INTO app_settings (key, value) VALUES (?, ?)', `restore_doc_object:${fresh}`, 'restore-docs/blob_1'); await age(fresh, 'restore-docs/blob_1'); assert.equal(await read(fresh), 'fresh');
  const [first, lines] = await run(); assert.equal(first.documentsMoved, 4); assert.ok(lines.some(line => line.includes(`docs/${gone}`)), '不見的說出來'); assert.deepEqual([await chunks(`docs/${a}`), await chunks(`docs/${b}`), await chunks('restore-docs/blob_1'), onDisk(a)], [1, 3, 1, true], '磁碟上的留著');
  const noDisk = server({ storage: documentStorage(dbStorage(db), null) }); assert.deepEqual([await read(a, noDisk), (await read(b, noDisk)).length, await read(fresh, noDisk)], ['old a', big.length, 'fresh'], '沒有那個資料夾也讀得到'); const [again, more] = await run(); assert.deepEqual([again.documentsMoved, more], [0, []], '搬完就沒事了，也不重複抱怨');

  // ---------- 刪除：兩邊都不留；被拒絕的不刪 ----------
  const amy = await kit.person('Amy', []); assert.match(said(await one.call(amy, `${DOCS}/${a}`, 'DELETE')), /^40[34]/); assert.ok(onDisk(a) && await chunks(`docs/${a}`)); assert.equal(said(await one.call(boss, `${DOCS}/${a}`, 'DELETE')), 'ok'); assert.deepEqual([await chunks(`docs/${a}`), onDisk(a), await read(a)], [0, false, 404]);
  // 還沒搬的也一樣；搬到一半被刪掉，不會又放回去
  await age(c); const racing = server({ database: { ...db, batch: async (statements, options) => { if (statements.some(([sql]) => /FOR SHARE/.test(sql.text ?? sql))) assert.equal(said(await one.call(boss, `${DOCS}/${c}`, 'DELETE')), 'ok'); return db.batch(statements, options); } } }); await quietly(() => racing.app.runScheduled({ force: true })); assert.deepEqual([await chunks(`docs/${c}`), onDisk(c)], [0, false]);

  // ---------- 存好本體、沒有登記成 ----------
  const sub = (await one.call(boss, `/api/projects/${P}/doc-folders`, 'POST', { name: 'Sub' })).body, folderId = sub.folder?.folderId ?? sub.folder?.id ?? sub.folderId; assert.ok(folderId, JSON.stringify(sub)); let stored = null;
  const slow = (after) => { const base = documentStorage(dbStorage(db), disk); return server({ storage: { ...base, forDatabase: undefined, async put(key, body) { await base.put(key, body); stored = key; await after(key); } } }); };
  assert.equal(said(await upload('late.txt', bytesOf('late'), slow(async () => { assert.equal(said(await one.call(boss, `/api/projects/${P}/doc-folders/${folderId}`, 'DELETE')), 'ok'); }), `&folderId=${folderId}`)), '404 FOLDER_NOT_FOUND', '存檔的時候資料夾被刪掉'); assert.equal(await chunks(stored), 0, '本體也刪掉');
  // 存檔很慢的時候，別人照樣可以寫
  let during = null; assert.equal(said(await upload('slow.txt', bytesOf('slow'), slow(async () => { during = said(await Promise.race([one.call(boss, '/api/messages', 'POST', { project: P, text: 'hi', requestId: 'during' }), new Promise(done => setTimeout(() => done({ status: 599 }), 3000))])); }))), 'ok'); assert.equal(during, 'ok', '上傳不擋別人');
  // 剛存好就當掉：第一次看到先不動（可能正要登記），下次還在才刪
  await dbStorage(db).put('docs/doc_crashed', bytesOf('x')); await dbStorage(db).put('skillpack_x', bytesOf('x')); await dbStorage(db).put('file_x', bytesOf('x')); assert.equal((await run())[0].documentsRemoved, 0); assert.equal(await chunks('docs/doc_crashed'), 1); assert.equal((await run())[0].documentsRemoved, 1); assert.deepEqual([await chunks('docs/doc_crashed'), await chunks('skillpack_x'), await chunks('file_x'), await read(fresh)], [0, 1, 1, 'fresh'], '附件和技能包不動');

  // ---------- 空的檔案、管理頁的備份 ----------
  await dbStorage(db).put('docs/empty', new Uint8Array(0)); assert.equal((await dbStorage(db).get('docs/empty')).length, 0); assert.equal(await dbStorage(db).get('docs/none'), null);
  const rows = []; for (let after = 0; after !== null;) { const page = await kit.ok(boss, `/api/admin/backup/rows?table=file_chunks&files=1&after=${after}`); rows.push(...page.rows); after = page.next; } assert.deepEqual(rows.map(row => row.file_id).toSorted(), ['file_x', 'skillpack_x'], '文件一份一份匯出，不重複放在資料表裡'); const copy = await one.app(new Request(`http://x/api/admin/backup/doc?id=${b}`, { headers: { authorization: `Bearer ${boss.token}` } }), 'http://x'); assert.equal((await copy.arrayBuffer()).byteLength, big.length);

  // ---------- 主密鑰 ----------
  const secretOf = name => path.join(folder(name), '_secrets', 'model-master-key'), host = (name, masterKey) => server({ storage: documentStorage(dbStorage(db), dirStorage(folder(name))), config: { masterKey } }), connect = on => on.call(boss, `/api/projects/${P}/model-connections`, 'POST', { name: `M${Math.random()}`.slice(0, 12), kind: 'openai', key: 'sk-test', models: ['m'] });
  assert.equal(await host('one').app.checkMasterKey(), null, '還沒用過主密鑰'); assert.equal(said(await connect(one)), 'ok'); assert.ok(fs.existsSync(secretOf('one'))); const secret = fs.readFileSync(secretOf('one'), 'utf8'); for (const table of ['app_settings', 'file_chunks']) assert.ok(!JSON.stringify(await db.all(`SELECT * FROM ${table}`)).includes(secret), '不在資料庫裡');
  assert.equal(await host('one').app.checkMasterKey(), null); assert.match(await host('two').app.checkMasterKey(), /這台伺服器沒有主密鑰/); assert.match(await host('two', 'other').app.checkMasterKey(), /跟這個站用的不同/); assert.equal(await host('two', secret).app.checkMasterKey(), null, '設成同一把就好');
  // 已經開著的另一台，也不會用自己新產生的那把存金鑰
  const [other] = await quietly(() => connect(host('three'))); assert.equal(said(other), '503 MASTER_KEY_MISMATCH'); assert.match(await host('three').app.checkMasterKey(), /跟這個站用的不同/);
  // 從 3.0 升級、還沒有指紋：環境變數設了但以前沒生效，存的其實是用檔案那把加密的
  await db.run("DELETE FROM app_settings WHERE key = 'master_key_fingerprint'"); assert.match(await host('one', 'never-used').app.checkMasterKey(), /不是這個站正在用的那一把/); assert.equal((await db.all("SELECT 1 AS x FROM app_settings WHERE key = 'master_key_fingerprint'")).length, 0, '不記錯的'); assert.equal(await host('one', secret).app.checkMasterKey(), null); assert.match(await host('two', 'other').app.checkMasterKey(), /跟這個站用的不同/);
  // 舊的那把真的不見了
  assert.equal(await host('four').app.checkMasterKey(true), null); assert.equal(said(await connect(host('four'))), 'ok'); assert.match(await host('one').app.checkMasterKey(), /跟這個站用的不同/);
  console.log('documents-in-database-test：全部通過');
} finally { await kit.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
