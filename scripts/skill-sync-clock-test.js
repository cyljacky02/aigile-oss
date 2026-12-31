// 驗收測試（#31）：同步的先後順序不靠時鐘。同一毫秒、時鐘倒退時，結果都要一樣
// 修正前：佔住範圍和開始同步在同一毫秒 → 狀態不是同步中，別的範圍擋不住；同一毫秒按兩次 → 一個回 500；時鐘倒退 → 做完了仍顯示等待中
// 用法：node scripts/skill-sync-clock-test.js
import './test-home.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { createApp } from '../src/core.js';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.js';

const RealDate = Date;
let clock = null; // null＝真的時鐘
globalThis.Date = class extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(clock ?? RealDate.now()); }
  static now() { return clock ?? RealDate.now(); }
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-sync-clock-'));
const db = await openTestDb(path.join(dir, 'switch.db'));
const app = createApp({ db, storage: dbStorage(db), docText: '', scriptHashes: {}, config: { openJoin: '1', rateLimitPerMin: '100000' } });
const call = async (token, p, method = 'GET', body, headers = {}) => {
  const r = await app(new Request('http://localhost' + encodeURI(p), { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost');
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const A = '預設專案', B = '第二專案', T = RealDate.now() + 60_000;
const failures = [];
const check = async (name, fn) => { try { await fn(); console.log('✓', name); } catch (e) { failures.push(name); console.log('✗', name, '\n ', e.message.split('\n').slice(0, 6).join(' ')); } finally { clock = null; } };

try {
  const owner = (await call(null, '/api/join', 'POST', { name: '林小安', role: 'PO' })).body;
  const mkAi = async (name, watcher = false) => {
    const a = (await call(owner.token, '/api/my-ais', 'POST', { projects: [A, B], roleKey: 'PG', role: 'PG', name, duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body;
    if (watcher) await call(a.token, '/api/me', 'GET', null, { 'x-aigile-source': 'watcher' });
    return { id: a.participantId, tok: a.token };
  };
  const sync = (ai, project) => call(owner.token, '/api/skill-sync', 'POST', { aiIds: [ai.id], ...(project ? { project } : {}) });
  const running = (ai, project) => call(ai.tok, '/api/me/skills/sync-status', 'POST', { state: 'running', ...(project ? { project } : {}) });
  const failed = (ai, project) => call(ai.tok, '/api/me/skills/sync-status', 'POST', { state: 'failed', lastLine: 'x', ...(project ? { project } : {}) });
  const installed = (ai, project) => call(ai.tok, '/api/me/skills/installed', 'POST', { skillIds: [], ...(project ? { project } : {}) });
  const state = async ai => (await call(owner.token, `/api/skill-sync?ids=${ai.id}`)).body.items[0].sync.state;

  for (const watcher of [false, true]) await check(`佔住範圍和開始在同一毫秒：算同步中，別的範圍 409（${watcher ? '有' : '沒有'} watcher）`, async () => {
    const ai = await mkAi('同毫秒' + watcher, watcher);
    clock = T;
    assert.equal((await sync(ai)).status, 200);
    await running(ai);
    assert.equal(await state(ai), 'running');
    const other = await sync(ai, A);
    assert.deepEqual([other.status, other.body.error?.code], [409, 'SYNC_BUSY']);
  });

  await check('整輪都在同一毫秒：做完就是完成，下一輪又回到等待', async () => {
    const ai = await mkAi('整輪', true);
    clock = T;
    for (const project of [A, undefined, B, B]) {
      assert.equal((await sync(ai, project)).status, 200, `送出 ${project || '全部'}`);
      assert.equal(await state(ai), 'waiting');
      await running(ai, project);
      assert.equal(await state(ai), 'running');
      await installed(ai, project);
      assert.equal(await state(ai), 'done');
    }
    await sync(ai); await failed(ai);
    assert.equal(await state(ai), 'failed');
  });

  await check('同一毫秒按兩次同一個範圍：都成功', async () => {
    const ai = await mkAi('連按');
    clock = T;
    assert.deepEqual((await Promise.all([sync(ai, A), sync(ai, A)])).map(r => r.status), [200, 200]);
    assert.equal((await sync(ai, A)).status, 200);
  });

  await check('同步途中時鐘倒退一小時：開始、完成照樣算數，之後還能再同步', async () => {
    const ai = await mkAi('倒退', true);
    clock = T;
    await sync(ai);
    clock = T - 3600_000;
    await running(ai);
    assert.equal(await state(ai), 'running');
    await installed(ai);
    assert.equal(await state(ai), 'done');
    assert.equal((await sync(ai, A)).status, 200);
    assert.equal(await state(ai), 'waiting', '新的一輪不能沿用上一輪的完成');
    await running(ai, A);
    assert.equal(await state(ai), 'running');
    assert.equal((await sync(ai, A)).status, 200);
    assert.equal(await state(ai), 'waiting', '同步中再按一次：等新的這次');
    await installed(ai, A);
    assert.equal(await state(ai), 'done');
  });

  await check('時鐘落後時，佔住範圍到送出私訊之間的空檔：別的範圍也擋得住', async () => {
    const ai = await mkAi('空檔', true);
    clock = T;
    await sync(ai); await running(ai); await installed(ai);
    clock = T - 3600_000;
    const batch = db.batch;
    let other;
    db.batch = async stmts => { if (!other && stmts.some(([sql]) => /insert into "dms"/.test(sql.text))) { other = 'sending'; other = await sync(ai, A); } return batch.call(db, stmts); };
    try { assert.equal((await sync(ai)).status, 200); } finally { db.batch = batch; }
    assert.deepEqual([other.status, other.body.error?.code], [409, 'SYNC_BUSY']);
  });
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
if (failures.length) { console.error(`skill-sync-clock-test：${failures.length} 項失敗`); process.exit(1); }
console.log('skill-sync-clock-test：全部通過');
