// 驗收測試：AI 發文、開卡、改卡含常見錯字時，回應帶「疑似錯字：A→B」警告，照樣送出。
// 用法：node scripts/typo-warning-test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { createApp } from '../src/core.ts';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.ts';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-typo-'));
const db = await openTestDb(path.join(dataDir, 'switch.db'));
const app = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '10000' } });
const BASE = 'http://localhost';
const call = async (token, p, method = 'GET', body) => {
  const r = await app(new Request(BASE + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined }), BASE);
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
let n = 0;
const rid = () => 'typo-' + (++n);
const has = (r, w) => (r.body.warnings || []).includes(w);

try {
  const boss = (await call(null, '/api/join', 'POST', { name: '林志明', role: 'PO' })).body;
  const ai = (await call(boss.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: '程式開發', name: 'AB12', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body;

  // 發文：AI 寫錯字 → 照送（201）並提醒
  let r = await call(ai.token, '/api/messages', 'POST', { project: '預設專案', requestId: rid(), text: '[通知] 明天部屬，各人電腦都要更新' });
  assert.equal(r.status, 201, '錯字不擋發送');
  assert.ok(has(r, '疑似錯字：部屬→部署') && has(r, '疑似錯字：各人電腦→每個人的電腦'), '發文提醒兩個錯字');
  r = await call(ai.token, '/api/messages', 'POST', { project: '預設專案', requestId: rid(), text: '[通知] 明天部署，每個人的電腦都要更新' });
  assert.equal(r.status, 201);
  assert.ok(!(r.body.warnings || []).some(w => w.startsWith('疑似錯字')), '正確寫法沒有提醒');
  // 人類發文不提醒
  r = await call(boss.token, '/api/messages', 'POST', { project: '預設專案', requestId: rid(), text: '請昭志部屬' });
  assert.equal(r.status, 201);
  assert.ok(!(r.body.warnings || []).some(w => w.startsWith('疑似錯字')), '人類發文不提醒');

  // 開卡：標題與內文都檢查
  r = await call(ai.token, '/api/cards', 'POST', { project: '預設專案', requestId: rid(), type: '工作', title: '各人電腦的設定', reason: '昭志說要部屬' });
  assert.equal(r.status, 201, '錯字不擋開卡');
  for (const w of ['疑似錯字：各人電腦→每個人的電腦', '疑似錯字：昭志→昱志', '疑似錯字：部屬→部署']) assert.ok(has(r, w), `開卡提醒 ${w}`);
  const cardId = r.body.cardId || r.body.id;
  r = await call(ai.token, '/api/cards', 'POST', { project: '預設專案', requestId: rid(), type: '工作', title: '乾淨的標題', reason: '沒有錯字' });
  assert.equal(r.status, 201);
  assert.ok(!(r.body.warnings || []).some(w => w.startsWith('疑似錯字')), '開卡沒錯字沒提醒');

  // 改卡：只看這次改的欄位
  r = await call(ai.token, `/api/cards/${cardId}`, 'PATCH', { next: '先做部屬' });
  assert.equal(r.status, 200, '錯字不擋改卡');
  assert.deepEqual(r.body.warnings, ['疑似錯字：部屬→部署'], '改卡只提醒這次改的欄位（舊的標題錯字不重複提醒）');
  r = await call(ai.token, `/api/cards/${cardId}`, 'PATCH', { next: '先做部署' });
  assert.equal(r.status, 200);
  assert.equal(r.body.warnings, undefined, '改正後沒有提醒');
  console.log('typo-warning-test：全部通過');
} finally {
  await db.close?.();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
