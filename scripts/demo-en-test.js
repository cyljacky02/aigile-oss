// 英文介面載入示範資料：專案、成員、卡片、對話、審查、附件與決策卡都是英文；協定標籤（[接單]、[需確認]、選項：、建議：）與卡片狀態照原文
// 沒帶 lang（或 zh）照舊中文；清除一樣只刪示範的
// 用法：node scripts/demo-en-test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { createApp } from '../src/core.js';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-demo-en-'));
const db = await openTestDb(path.join(dataDir, 'switch.db'), { legacyProjects: false });
const docStorage = dbStorage(db);
const app = createApp({ db, storage: dbStorage(db), docStorage, docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0', peopleCheckMs: '1' } });
const call = async (token, p, method = 'GET', body) => {
  const r = await app(new Request('http://localhost' + encodeURI(p), { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost');
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const HAN = /[㐀-鿿]/;
const TAGS = /\[(?:接單|完成|進度|需確認|通知|回覆)\]|選項：|建議：/g;
try {
  const boss = (await call(null, '/api/join', 'POST', { name: 'Lin', role: 'PO' })).body;
  // 英文
  const r = await call(boss.token, '/api/admin/demo', 'POST', { lang: 'en' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.projectName, 'Demo: event sign-up site');
  assert.deepEqual(r.body.people, ['Demo-Product-Owner', 'Demo-Dev-Assistant', 'Demo-Design-Assistant', 'Demo-Dev-Assistant']);
  const cards = await db.all('SELECT * FROM cards WHERE project IN (?, ?)', r.body.projectId, r.body.extraProjects[0]);
  assert.equal(cards.length, 8);
  for (const c of cards) {
    for (const k of ['title', 'next', 'blocker', 'criteria', 'question', 'recommendation', 'impact', 'after_next']) assert.ok(!HAN.test(c[k] || ''), `卡片 ${k} 是英文：${c[k]}`);
    assert.ok(['已完成', '進行中', '待確認', '受阻', '待處理'].includes(c.status), '狀態值照原文：' + c.status);
  }
  assert.ok(cards.some(c => c.type === '決策' && JSON.parse(c.options).includes('Open a waiting list')), '決策卡選項英文、類型照原文');
  const msgs = await db.all('SELECT text FROM messages WHERE project = ? ORDER BY created_at', r.body.projectId);
  assert.equal(msgs.length, 9);
  for (const m of msgs) assert.ok(!HAN.test(m.text.replace(TAGS, '')), '對話是英文（協定標籤除外）：' + m.text);
  assert.ok(msgs.some(m => m.text.startsWith('[接單] DEMO-2')), '協定標籤與卡號照原文');
  assert.ok(msgs.some(m => /選項：\nA\. Include a map link\nB\. No map, just the address\n建議：A/.test(m.text)), '[需確認] 的選項格式照原文，AI 解析得到');
  assert.ok(msgs.some(m => m.text.includes('/help/6') && m.text.includes('/help/7')), '英文導覽指向說明頁新章節');
  const ev = (await call(boss.token, `/api/projects/${r.body.projectId}/events`)).body.items;
  assert.ok(ev.some(e => e.text === 'Lin loaded demo data'), '異動紀錄英文');
  const pjs = (await call(boss.token, '/api/projects')).body.items;
  assert.deepEqual(pjs.find(x => x.id === r.body.projectId)?.repositories?.map(x => x.name), ['Event web frontend', 'Sign-up API'], '程式庫名稱英文');
  // 清除做到一半失敗：還算載入中，可以再清一次，不會留下清不掉的示範專案
  await db.run("CREATE FUNCTION demo_stop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'stop'; END $$");
  await db.run("CREATE TRIGGER demo_stop BEFORE DELETE ON projects FOR EACH ROW EXECUTE FUNCTION demo_stop()");
  assert.equal((await call(boss.token, '/api/admin/demo', 'DELETE')).status, 500);
  assert.equal((await call(boss.token, '/api/admin/demo')).body.loaded, true, '沒清完就還算載入中');
  await db.run('DROP TRIGGER demo_stop ON projects');
  // 清掉再載中文：照舊
  assert.equal((await call(boss.token, '/api/admin/demo', 'DELETE')).status, 200);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM cards')).n, 0, '清掉了');
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM projects WHERE id = ANY(?)', [r.body.projectId, ...r.body.extraProjects])).n, 0, '示範專案也清掉了');
  const z = await call(boss.token, '/api/admin/demo', 'POST');
  assert.equal(z.body.projectName, '示範：活動報名網站', '沒帶 lang 照舊中文');
  assert.ok((await db.all('SELECT title FROM cards WHERE project = ?', z.body.projectId)).some(c => c.title === '報名成功寄確認信'));
  console.log('demo-en-test：全部通過');
} catch (e) {
  console.error('demo-en-test 失敗：', e.stack || e.message);
  process.exitCode = 1;
} finally {
  await db.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
