// 驗收測試：since 分頁續讀（含同時間多張跨頁、舊 ISO since）與未套流程卡讀卡 workflow 回應
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createApp } from '../src/core.js';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-card-cursor-'));
const db = await openTestDb(path.join(dataDir, 'switch.db'));
const app = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '10000' } });
const BASE = 'http://localhost';
const call = async (token, p, method = 'GET', body) => {
  const r = await app(new Request(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }), BASE);
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

try {
  const liu = (await call(null, '/api/join', 'POST', { name: '劉昱志', role: 'PO' })).body;
  const ai = (await call(null, '/api/join', 'POST', { name: '測試AI', role: 'PG', memberType: 'ai', ownerId: liu.participantId })).body;
  await db.run("UPDATE participants SET kind = 'ai', status = 'active' WHERE name = '測試AI'");
  const tok = liu.token;
  const aiTok = ai.token;
  const proj = (await call(tok, '/api/projects')).body.items?.[0]?.name || '平台';

  const c1 = (await call(tok, '/api/cards', 'POST', { project: proj, requestId: 'c1', type: '工作', title: '卡一' })).body;
  const c2 = (await call(tok, '/api/cards', 'POST', { project: proj, requestId: 'c2', type: '工作', title: '卡二' })).body;
  const c3 = (await call(tok, '/api/cards', 'POST', { project: proj, requestId: 'c3', type: '工作', title: '卡三' })).body;
  const id1 = c1.cardId || c1.key || c1.id;
  const rows = await db.all('SELECT seq FROM cards ORDER BY seq');
  assert.equal(rows.length, 3);

  // 1. 同時間兩張卡跨頁 + 舊 ISO since 續讀
  const sameTs = '2026-12-04T00:06:04.868Z';
  const newerTs = '2026-12-04T00:10:00.000Z';
  await db.run('UPDATE cards SET updated_at = ? WHERE seq IN (?, ?)', sameTs, rows[0].seq, rows[1].seq);
  await db.run('UPDATE cards SET updated_at = ? WHERE seq = ?', newerTs, rows[2].seq);

  const p1 = (await call(tok, '/api/cards?since=2026-12-03T15:43:54.936Z&limit=1')).body;
  assert.equal(p1.items.length, 1);
  assert.equal(p1.hasMore, true);
  assert.ok(p1.nextSince.includes('|'), 'hasMore 時 nextSince 應帶 |seq 游標');

  // 寫入工作記憶 PUT /api/me/state 再讀回 GET /api/me/state，重開後可接續
  const putRes = await call(aiTok, '/api/me/state', 'PUT', { cardsSince: p1.nextSince });
  assert.equal(putRes.status, 200);
  const savedState = (await call(aiTok, '/api/me/state')).body;
  assert.equal(savedState.state.cardsSince, p1.nextSince);

  const p2 = (await call(tok, `/api/cards?since=${encodeURIComponent(savedState.state.cardsSince)}&limit=1`)).body;
  assert.equal(p2.items.length, 1);
  assert.notEqual(p2.items[0].cardId || p2.items[0].key, p1.items[0].cardId || p1.items[0].key);
  assert.equal(p2.hasMore, true);

  const p3 = (await call(tok, `/api/cards?since=${encodeURIComponent(p2.nextSince)}&limit=1`)).body;
  assert.equal(p3.items.length, 1);
  assert.equal(p3.hasMore, false);
  assert.equal(p3.nextSince, newerTs);

  // 2. 舊 ISO since 續讀
  const oldIso = (await call(tok, `/api/cards?since=${encodeURIComponent(sameTs)}&limit=10`)).body;
  assert.equal(oldIso.items.length, 1);

  // 3. 未套流程的卡讀卡應回 workflow: { flowId: null, note }
  const detail = (await call(tok, `/api/cards/${id1}`)).body;
  assert.equal(detail.workflow?.flowId, null);
  assert.ok(typeof detail.workflow?.note === 'string' && detail.workflow.note.length > 0);

  console.log('card-cursor-workflow-test: all checks passed');
} finally {
  await db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
