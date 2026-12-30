// 接入設定的即時連線說明
// 內建即時通道 → 寫幾秒內就醒；LIVE=0 → 寫每 15 分鐘巡檢。Codex 版沒有 watcher，不寫門鈴那句
// 用法：node scripts/onboard-realtime-test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { createApp } from '../src/core.js';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.js';
const databases = [];

const dirs = [];
async function onboarding(extra) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-bell-')); dirs.push(dataDir);
  const db = await openTestDb(path.join(dataDir, 'switch.db'));
  databases.push(db);
  const app = createApp({ db, storage: dbStorage(db), docText: '', ...extra, config: { openJoin: '1', rateLimitPerMin: '100000', ...(extra.config || {}) } });
  const call = async (token, p, method = 'GET', body) => (await app(new Request('http://localhost' + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost')).json();
  const boss = await call(null, '/api/join', 'POST', { name: '林志明', role: 'PO' });
  const ai = await call(boss.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: 'PG', name: '程式助手', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' });
  const get = async tool => (await call(boss.token, `/api/my-ais/${ai.participantId}/onboarding?tool=${tool}`)).text;
  return { claude: await get('claude'), other: await get('other'), codex: await get('codex') };
}

try {
  // 內建即時通道：幾秒內就醒
  const live = await onboarding({ live: { fake: true } });
  assert.match(live.claude, /平台內建即時通道，被指定幾秒內就醒/);
  // 都沒設：每 15 分鐘巡檢
  const none = await onboarding({});
  assert.match(none.claude, /平台未設定即時通道：每 15 分鐘巡檢/);
  // 規格與說明文件（中英）也寫了
  const read = f => fs.readFileSync(new URL('../docs/' + f, import.meta.url), 'utf8');
  assert.match(read('connect-your-ai.md'), /被 @ 之後 AI 要 10～15 分鐘才醒/);
  assert.match(read('connect-your-ai.en.md'), /The AI takes 10–15 minutes to wake after a mention/);
  console.log('onboard-realtime-test：全部通過');
} catch (e) {
  console.error('onboard-realtime-test 失敗：', e.message);
  process.exitCode = 1;
} finally {
  for (const db of databases) await db.close();
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
