// 即時通道狀態 API：SSE、輪詢與權限。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { createApp } from '../src/core.ts';
import { createLiveHub } from '../src/messages/live.ts';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.ts';
import { testToken } from './test-token.js';

// ---------- 1) API 單元：SSE / 輪詢 ＋ 權限 ----------
async function testApiModes() {
  for (const kind of ['sse', 'polling']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-rt-'));
    const db = await openTestDb(path.join(dir, 'switch.db'));
    const live = kind === 'sse' ? createLiveHub() : null;
    try {
      const app = createApp({
        db, storage: dbStorage(db), docText: '', live,
        config: {
          openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0',
        },
      });
      const call = async (token, p, method = 'GET', body) => {
        const r = await app(new Request('http://localhost' + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost');
        await app.flushBells();
        await app.flushBackground();
        return { status: r.status, body: await r.json().catch(() => ({})) };
      };
      const admin = (await call(null, '/api/join', 'POST', { name: '林志明', role: 'PO' })).body;
      const member = (await call(null, '/api/join', 'POST', { name: '陳大文', role: 'PG' })).body;
      const ai = (await call(admin.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: 'PG', name: '甲PG', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body;
      const aiTok = await testToken(db, ai.participantId);

      assert.equal((await call(member.token, '/api/admin/realtime')).status, 403, '一般成員不可讀');
      assert.equal((await call(aiTok, '/api/admin/realtime')).status, 403, 'AI 不可讀');

      let rt = await call(admin.token, '/api/admin/realtime');
      assert.equal(rt.status, 200);
      assert.equal(rt.body.mode, kind, '實際偵測模式：' + kind);
      assert.equal(rt.body.lastEventAt, null, '尚未有即時事件');
      assert.equal(rt.body.pollIntervalSec, kind === 'sse' ? 60 : 5);

      if (kind === 'sse') {
        const conn = live.open({ id: admin.participant.participantId, kind: 'human' });
        assert.ok(conn.response);
        await call(admin.token, '/api/messages', 'POST', { requestId: 'm1', project: '預設專案', text: '[進度] 測試 SSE' });
        rt = await call(admin.token, '/api/admin/realtime');
        assert.ok(rt.body.lastEventAt, 'SSE 推送後記錄最後一次即時事件時間');
        assert.equal(rt.body.connections, 1);
      }
    } finally {
      if (live) live.closeAll();
      await db.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
}

await testApiModes();
console.log('✓ API 兩種模式與權限通過');
