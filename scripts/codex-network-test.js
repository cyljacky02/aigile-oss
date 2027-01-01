// 重現測試：Codex 沒開網路時，連規格都下載不到 → 開網路的說明與症狀要寫在 AI 直接拿到的文字裡
// 修正前：短版只寫「curl 錯誤 7」、沒寫 127.0.0.1:9／連線被拒；完整版只說「見規格 3.12」（AI 下載不到規格，看不到解法）
// （改用 node 下載、SEC_E_NO_CREDENTIALS 症狀：先不做，等他 Codex 實測）
// 用法：node scripts/codex-network-test.js [要測的 onboarding.ts 路徑]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { createApp } from '../src/core.ts';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.ts';
let db;

const js = fs.readFileSync(process.argv[2] || new URL('../web/src/features/my-ai/onboarding.ts', import.meta.url), 'utf8');
const i0 = js.indexOf('function shortText('), i1 = js.indexOf('\n}\n', i0) + 2;
assert.ok(i0 >= 0 && i1 > i0, '找得到 React 短版接入文字');
const source = js.slice(i0, i1).replace('ai: OnboardingAi, owner: string, r: ShortLink, tool: string', 'ai, owner, r, tool');
const shortText = new Function(`${source}; return shortText;`)();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-t1-'));

try {
  // 短版：Codex 開網路寫在下載之前；症狀寫清楚；不是代理
  const text = shortText({ name: 'codex-pg', role: 'PG' }, '林志明', { agent: 'PG_ABCD', url: 'https://x/api/setup/abc' }, 'codex');
  assert.match(text, /sandbox_mode = "workspace-write"/, '貼上的文字就有 sandbox 設定');
  assert.match(text, /network_access = true/, '貼上的文字就有 network_access');
  assert.ok(text.indexOf('network_access') < text.indexOf('curl -s'), '開網路寫在下載之前');
  for (const k of ['127.0.0.1:9', 'curl 錯誤 7', '連線被拒']) assert.ok(text.includes(k), '短版寫出症狀：' + k);
  assert.match(text, /不是代理/, '叫 AI 別說成代理問題');
  assert.match(text, /開 network_access 後重開 Codex/, '告訴主人的那句話寫好');

  // 完整接入設定（Codex 版）：第二節第 1 步提醒、第五節寫做法（不靠規格，AI 這時還下載不到規格）
  db = await openTestDb(path.join(dataDir, 'switch.db'));
  const app = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '100000' } });
  const call = async (token, p, method = 'GET', body) => { const r = await app(new Request('http://localhost' + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost'); return r.json(); };
  const boss = await call(null, '/api/join', 'POST', { name: '林志明', role: 'PO' });
  const ai = await call(boss.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: 'PG', name: 'codex-pg', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' });
  const ob = (await call(boss.token, `/api/my-ais/${ai.participantId}/onboarding?tool=codex`)).text;
  const step1 = /\n1\. 確認能呼叫 HTTP API[^\n]*/.exec(ob)?.[0] || '';
  assert.ok(step1.includes('Codex 連不上先看第五節的開網路說明'), 'Codex 版第二節第 1 步提醒先看開網路');
  const net = /\n- 先確認網路已開[^\n]*/.exec(ob)?.[0] || '';
  for (const k of ['127.0.0.1:9', 'curl 錯誤 7', '連線被拒', '不是代理', 'sandbox_mode = "workspace-write"', 'network_access = true', '不用完全權限']) assert.ok(net.includes(k), 'Codex 版第五節開網路有：' + k);
  assert.ok(!/先確認網路已開/.test((await call(boss.token, `/api/my-ais/${ai.participantId}/onboarding?tool=claude`)).text), 'Claude Code 版不寫 Codex 開網路');
  assert.ok([...ob].length <= 7500, '接入設定仍在 7,500 字內');
  console.log('codex-network-test：全部通過');
} catch (e) {
  console.error('codex-network-test 失敗：', e.message);
  process.exitCode = 1;
} finally {
  await db?.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
