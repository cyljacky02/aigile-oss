// 驗收測試
// 修正前：
//   - watcher、等待、接入檢查、opencode 腳本的 SHA-256 手寫在 src/core.ts，改腳本忘了更新，AI 下載後核對失敗（測試事後才抓）
//   - 50 多個測試沒有單一入口，容易漏跑
//   - 規格與 README 寫「15 分鐘」標可能斷線／尚未回應，程式是 20 分鐘；README 寫邀請連結 15 分鐘， 起預設 24 小時
// 用法：node scripts/script-hashes-test.js
import { INVITE_TTL_DEFAULT } from '../src/people/invite-records.ts';
import './test-home.mjs'; // 不寫到真的家目錄
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/core.ts';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.ts';
import { scriptHashes, HASHED_SCRIPTS } from './script-hashes.mjs';
import { testToken } from './test-token.js';
let db;

const root = fileURLToPath(new URL('..', import.meta.url));
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-t1-'));
const node = (...args) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });

try {
  // C4：core.ts 不再手寫雜湊；雜湊從 public/ 的實際檔案算
  for (const f of fs.readdirSync(path.join(root, 'src'), { recursive: true }).filter(f => path.basename(f).startsWith('core') && f.endsWith('.ts'))) assert.doesNotMatch(read('src/' + f), /['"][0-9a-f]{64}['"]/, `${f} 沒有手寫的 SHA-256`);
  const h = scriptHashes();
  assert.deepEqual(Object.keys(h), HASHED_SCRIPTS, '四個腳本都有雜湊');
  for (const f of HASHED_SCRIPTS) assert.equal(h[f], crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'public', f))).digest('hex'), `${f} 雜湊等於檔案內容`);

  assert.match(read('server-main.js'), /scriptHashes: scriptHashes\(\)/, 'server-main.js 啟動時現算');

  // C4：API 回的就是傳進來的雜湊
  db = await openTestDb(path.join(dataDir, 'switch.db'));
  const app = createApp({ db, storage: dbStorage(db), docText: '', scriptHashes: h, config: { openJoin: '1', rateLimitPerMin: '100000' } });
  const call = async (token, p, method = 'GET', body) => {
    const r = await app(new Request('http://localhost' + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost');
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const boss = (await call(null, '/api/join', 'POST', { name: '林志明', role: 'PO' })).body;
  const ai = (await call(boss.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: 'PG', name: '甲助手', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body;
  const aiTok = (await testToken(db, ai.participantId));
  const wenv = (await call(aiTok, '/api/me/watcher-env')).body;
  assert.deepEqual(wenv.files, { 'watcher.mjs': h['watcher.mjs'], 'aigile-wait.mjs': h['aigile-wait.mjs'], 'aigile-opencode.mjs': h['aigile-opencode.mjs'], 'aigile-mcp.mjs': h['aigile-mcp.mjs'], 'aigile-codex.mjs': h['aigile-codex.mjs'], 'aigile-codex-ui.mjs': h['aigile-codex-ui.mjs'], 'aigile-antigravity.mjs': h['aigile-antigravity.mjs'], 'aigile-start.mjs': h['aigile-start.mjs'], 'aigile-hook.mjs': h['aigile-hook.mjs'], 'aigile-doctor.mjs': h['aigile-doctor.mjs'] }, 'watcher-env 的雜湊');

  // C5：npm test 是單一入口
  const scripts = JSON.parse(read('package.json')).scripts;
  assert.equal(scripts.test, 'node scripts/test-all.js', 'npm test'); // 串舊全套、單元、畫面測試
  const messages = await db.all('SELECT id FROM messages ORDER BY id');
  const one = node('scripts/run-all.js', 'bell-test');
  assert.equal(one.status, 0, 'run-all 帶篩選只跑那個：' + one.stdout.slice(-300));
  assert.match(one.stdout, /✓ bell-test\.js/); assert.match(one.stdout, /1\/1 通過/);
  assert.deepEqual(await db.all('SELECT id FROM messages ORDER BY id'), messages, '子測試的 runner 不清掉外層測試的資料庫');
  const none = node('scripts/run-all.js', 'no-such-test-xyz');
  assert.equal(none.status, 1, '篩不到測試算失敗（不會默默說全過）');

  // C12：文件數字跟程式一致
  const spec = (read('docs/ai-integration.md') + '\n' + read('docs/api-reference.md')), readme = read('README.md');
  const { staleMinutes: stale, unansweredMinutes: unanswered } = (await call(boss.token, '/api/team-status')).body;
  assert.ok(stale > 0 && unanswered > 0);
  assert.ok(spec.includes(`AI 超過 ${stale} 分鐘沒呼叫 API 標「可能斷線」`), `規格：可能斷線 ${stale} 分鐘`);
  assert.ok(spec.includes(`被指定超過 ${unanswered} 分鐘沒 ACK 標「尚未回應」`), `規格：尚未回應 ${unanswered} 分鐘`);
  assert.ok(readme.includes(`指派超過 ${unanswered} 分鐘未讀取`), `README：尚未回應 ${unanswered} 分鐘`);
  const inviteDefault = INVITE_TTL_DEFAULT;
  assert.equal(inviteDefault, '24h'); assert.match(readme, /邀請連結（一次性；有效時間預設 24 小時/, 'README：邀請連結預設 24 小時');
  console.log('script-hashes-test：全部通過');
} catch (e) {
  console.error('script-hashes-test 失敗：', e.message);
  process.exitCode = 1;
} finally {
  await db?.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
