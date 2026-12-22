// 驗收測試：接入檢查腳本 aigile-setup.mjs、等待指令不再 CONFIG_ERROR、舊 watcher.env 補門鈴設定
// 修正前：接入要 AI 自己一步步下載、核對、寫設定（一個接入曾跑到 587 回合）；
//   setup.md 的等待指令沒帶 --env-file，照抄就 CONFIG_ERROR；舊 watcher.env 缺 BELL_FILE、PID_FILE，重接也沒人補
// 用法：node scripts/setup-script-test.js
import { stopServer } from './test-process.js';
import { runStartLine } from './start-line-test-kit.js';
import './test-home.mjs'; // 不寫到真的家目錄
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/core.js';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.js';
import { scriptHashes } from './script-hashes.mjs';
import { testToken } from './test-token.js';

const pub = f => fileURLToPath(new URL('../public/' + f, import.meta.url));
const sha = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-setup-'));
const db = await openTestDb(path.join(dataDir, 'switch.db'));
const app = createApp({ db, storage: dbStorage(db), docText: 'Aigile integration rules', apiRefText: 'Aigile REST reference', scriptHashes: scriptHashes(), config: { openJoin: '1', rateLimitPerMin: '10000', supabaseUrl: 'https://sb.example', supabaseKey: 'anon-key' } });
const call = async (token, p, method = 'GET', body) => {
  const r = await app(new Request('http://localhost' + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost');
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
// 腳本是獨立程序：開本機埠，靜態檔（watcher.mjs 等）直接回 public 裡的檔
let emptyTools = false;
let probes = 0;
const server = http.createServer(async (req, res) => {
  if (emptyTools && req.url === '/api/mcp') {
    probes++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }));
  }
  const f = /^\/(poll|watcher|aigile-wait|aigile-setup|aigile-opencode|aigile-mcp|aigile-codex|aigile-codex-ui|aigile-antigravity|aigile-tool-approvals|aigile-start|aigile-hook|aigile-doctor|aigile-review|aigile-project-rules)\.mjs$/.exec(req.url);
  if (f) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(fs.readFileSync(pub(f[0].slice(1)))); }
  const chunks = []; for await (const c of req) chunks.push(c);
  const base = `http://${req.headers.host}`;
  const r = await app(new Request(new URL(req.url, base), { method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined }), base);
  res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;
const run = (cwd, file, args, env = {}) => new Promise(resolve => execFile(process.execPath, [file, ...args], { cwd, env: { ...process.env, AIGILE_BASE: '', AIGILE_TOKEN: '', AIGILE_CLAUDE_BIN: fileURLToPath(new URL('./fake-claude.mjs', import.meta.url)), ...env } }, (e, out) => resolve({ code: e ? e.code : 0, out })));
let AG = 'PG'; // 平台給的代號（角色_短代碼），拿到 Token 後換成真的
// 測試會設暫存 CODEX_HOME（接入檢查看到會自動當成 Codex），這組要測會印等待指令的接法，所以指定 --tool other
const setup = (cwd, extra = []) => run(cwd, pub('aigile-setup.mjs'), ['--agent', AG, '--base', BASE, '--tool', 'other', ...extra]);
const work = () => fs.mkdtempSync(path.join(dataDir, 'w-'));
const envOf = d => Object.fromEntries(fs.readFileSync(path.join(d, `.aigile/${AG}/watcher.env`), 'utf8').trim().split('\n').map(l => [l.split('=')[0], l.split('=').slice(1).join('=')]));

try {
  const boss = (await call(null, '/api/join', 'POST', { name: '林志明', role: 'PO' })).body;
  const ai = (await call(boss.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: 'PG', name: '程式助手', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body;
  const tok = (await testToken(db, ai.participantId));
  AG = (await call(tok, '/api/me/watcher-env')).body.agent;
  const putToken = d => { fs.mkdirSync(path.join(d, `.aigile/${AG}`), { recursive: true }); fs.writeFileSync(path.join(d, `.aigile/${AG}/.token`), tok); };

  // 10/20：代號＝角色_短代碼，同一個人兩個 PG 不會共用 .aigile/PG/（修正前都叫 PG，Token 互相蓋掉）
  emptyTools = true;
  for (const tool of ['codex', 'claude', 'antigravity']) {
    const dir = work(); putToken(dir);
    const args = ['--agent', AG, '--base', BASE, '--tool', tool];
    const blocked = await run(dir, pub('aigile-setup.mjs'), args);
    assert.notEqual(blocked.code, 0);
    assert.match(blocked.out, /No Aigile MCP tools/);
    const before = probes;
    const explicit = await run(dir, pub('aigile-setup.mjs'), [...args, '--no-mcp']);
    assert.equal(explicit.code, 0, explicit.out);
    assert.equal(probes, before);
    assert.equal(sha(path.join(dir, '.aigile/watcher/poll.mjs')), sha(pub('poll.mjs')));
    assert.equal(fs.readFileSync(path.join(dir, '.aigile', AG, 'api-reference.md'), 'utf8'), 'Aigile REST reference');
    if (tool === 'codex') {
      const helper = path.join(dir, '.aigile/watcher/poll.mjs');
      const poll = async () => JSON.parse((await run(dir, helper, ['--agent', AG], { AIGILE_BASE: BASE, ['AIGILE_TOKEN_' + AG]: 'stale-env-token' })).out);
      assert.equal((await poll()).ok, true);
      const request = async (route, method, body) => {
        const res = await fetch(BASE + route, { method, headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const result = await res.json();
        assert.ok(res.ok, JSON.stringify(result));
        return result;
      };
      const project = '預設專案';
      const source = await call(boss.token, '/api/messages', 'POST', { project, requestId: 'rest-incoming', recipientIds: [ai.participantId], text: '[通知] Check local REST mode' });
      const inbox = await poll();
      const notice = inbox.notifications.find(n => n.messageId === source.body.messageId);
      assert.ok(notice && inbox.newMessages.some(m => m.messageId === notice.messageId), JSON.stringify({ source, inbox }));
      await request('/api/messages', 'POST', { project, requestId: 'rest-outgoing', audience: 'all', text: '[進度] Local REST verified' });
      const card = await request('/api/cards', 'POST', { project, requestId: 'rest-own-card', title: 'REST fixture', ownerId: ai.participantId });
      const updated = await request('/api/cards/' + card.cardId, 'PATCH', { next: 'Reviewed', version: card.version });
      assert.equal(updated.next, 'Reviewed');
      const ack = await request('/api/notifications/ack', 'POST', { notificationIds: [notice.notificationId], cursor: inbox.newCursor });
      assert.deepEqual(ack.confirmedIds, [notice.notificationId]);
    }
  }
  // Use the exact JavaScript generated for the web copy button, without user-supplied arguments.
  assert.equal((await call(boss.token, '/api/ai-tools')).body.transport, 'mcp');
  assert.equal((await call(boss.token, '/api/ai-tools/transport', 'PUT', { transport: 'auto' })).status, 400);
  assert.equal((await call(boss.token, '/api/ai-tools/transport', 'PUT', { transport: 'rest' })).body.transport, 'rest');
  assert.equal((await call(tok, '/api/ai-tools/transport', 'PUT', { transport: 'mcp' })).status, 403);
  const linkResponse = await fetch(BASE + '/api/my-ais/' + ai.participantId + '/onboarding-link', {
    method: 'POST', headers: { Authorization: 'Bearer ' + boss.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool: 'copilot', autoStandby: true, start: true }),
  });
  const { startLine } = await linkResponse.json();
  const lineDir = work(); putToken(lineDir);
  const cli = path.join(lineDir, 'fake-copilot.mjs');
  fs.writeFileSync(cli, "process.exit(process.argv.includes('--additional-mcp-config') || !process.argv.some(arg => arg.includes('Administrator selected REST')) ? 1 : 0)");
  const watcherDir = path.join(lineDir, '.aigile/watcher');
  fs.mkdirSync(watcherDir, { recursive: true });
  fs.writeFileSync(path.join(watcherDir, 'aigile-start.mjs'), 'process.exit(73)'); // cached pre-REST launcher
  const started = await runStartLine(lineDir, startLine, { AIGILE_BASE: '', AIGILE_TOKEN: '', AIGILE_CLAUDE_BIN: fileURLToPath(new URL('./fake-claude.mjs', import.meta.url)), AIGILE_COPILOT_BIN: cli });
  assert.equal(started.code, 0, started.out);
  assert.equal(fs.readFileSync(path.join(lineDir, '.aigile', AG, 'transport.txt'), 'utf8'), 'rest');
  assert.equal((await call(boss.token, '/api/ai-tools/transport', 'PUT', { transport: 'mcp' })).body.transport, 'mcp');
  emptyTools = false;
  const ai2 = (await call(boss.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: 'PG', name: '第二個程式助手', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body;
  const tok2 = (await testToken(db, ai2.participantId));
  const AG2 = (await call(tok2, '/api/me/watcher-env')).body.agent;
  assert.match(AG, /^PG_[A-Z0-9]{4}$/, '代號是角色_短代碼：' + AG);
  assert.notEqual(AG, AG2, '兩個 PG 代號不同');
  const link2 = (await call(boss.token, `/api/my-ais/${ai2.participantId}/onboarding-link`, 'POST', {})).body;
  assert.equal(link2.agent, AG2, '短版接入的資料夾也用新代號');
  const ob2 = (await call(boss.token, `/api/my-ais/${ai2.participantId}/onboarding`, 'POST', { token: tok2 })).body.text;
  assert.ok(ob2.includes(`代號（--agent）：${AG2}（平台給的，不會跟別的 AI 重複`) && !/撞了改用/.test(ob2), '接入設定寫平台給的代號，不再叫 AI 自己改');

  // 同一人兩隻 AI 各自停止與恢復；恢復第一隻不能改變第二隻的停止狀態。
  for (const id of [ai.participantId, ai2.participantId]) assert.equal((await call(boss.token, `/api/my-ais/${id}/force-stop`, 'POST', {})).status, 200);
  assert.equal((await call(boss.token, `/api/my-ais/${ai.participantId}/resume`, 'POST', {})).status, 200);
  const stopped = JSON.parse((await db.get('SELECT value FROM app_settings WHERE key = ?', 'forcestop:' + ai2.participantId)).value);
  assert.equal(stopped.on, true, '恢復第一隻不改變第二隻');
  assert.equal((await call(boss.token, `/api/my-ais/${ai2.participantId}/resume`, 'POST', {})).status, 200);

  // 端點：只給 AI；內容就是標準 watcher.env 與兩個檔的雜湊
  assert.equal((await call(boss.token, '/api/me/watcher-env')).status, 403, '人類拿不到');
  const cfg = (await call(tok, '/api/me/watcher-env')).body;
  assert.deepEqual(cfg.files, { 'watcher.mjs': sha(pub('watcher.mjs')), 'aigile-wait.mjs': sha(pub('aigile-wait.mjs')), 'aigile-opencode.mjs': sha(pub('aigile-opencode.mjs')), 'aigile-mcp.mjs': sha(pub('aigile-mcp.mjs')), 'aigile-codex.mjs': sha(pub('aigile-codex.mjs')), 'aigile-codex-ui.mjs': sha(pub('aigile-codex-ui.mjs')), 'aigile-antigravity.mjs': sha(pub('aigile-antigravity.mjs')), 'aigile-start.mjs': sha(pub('aigile-start.mjs')), 'aigile-hook.mjs': sha(pub('aigile-hook.mjs')), 'aigile-doctor.mjs': sha(pub('aigile-doctor.mjs')) }, '雜湊跟 public 的檔一致');
  assert.ok(cfg.env.includes(`BELL_FILE=.aigile/${AG}/bell.json`));
  assert.ok(!cfg.env.includes(tok), 'watcher.env 不放 Token（用 AIGILE_TOKEN_FILE）');

  // 1) 第一次：一個指令做完，檔案、設定、.gitignore 都好了
  const a = work(); putToken(a); fs.mkdirSync(path.join(a, '.git'));
  let r = await setup(a);
  assert.equal(r.code, 0, r.out);
  assert.equal(sha(path.join(a, '.aigile/watcher/watcher.mjs')), cfg.files['watcher.mjs'], '下載並核對 watcher');
  assert.equal(sha(path.join(a, '.aigile/watcher/aigile-wait.mjs')), cfg.files['aigile-wait.mjs']);
  assert.equal(sha(path.join(a, '.aigile/watcher/aigile-opencode.mjs')), cfg.files['aigile-opencode.mjs'], 'opencode 喚醒腳本一起下載核對');
  let env = envOf(a);
  assert.equal(env.BELL_FILE, `.aigile/${AG}/bell.json`); assert.equal(env.AIGILE_BASE, BASE);
  assert.match(fs.readFileSync(path.join(a, '.gitignore'), 'utf8'), /^\.aigile\/$/m, '補 .gitignore');
  assert.ok(r.out.includes(`等待腳本：node --env-file=.aigile/${AG}/watcher.env .aigile/watcher/aigile-wait.mjs --agent ${AG}`), '印出的等待指令帶 --env-file');
  // 代號打錯（例如照舊寫 PG）：停下來說正確代號，不寫到別人的資料夾
  const wrong = work(); fs.mkdirSync(path.join(wrong, '.aigile/PG'), { recursive: true }); fs.writeFileSync(path.join(wrong, '.aigile/PG/.token'), tok);
  r = await run(wrong, pub('aigile-setup.mjs'), ['--agent', 'PG', '--base', BASE]);
  assert.equal(r.code, 1); assert.ok(r.out.includes(`你的代號是 ${AG}，不是 PG`), '代號錯就停：' + r.out.trim().split('\n').pop());
  assert.ok(!fs.existsSync(path.join(wrong, '.aigile/watcher')), '代號錯不往下做');
  assert.ok(!r.out.includes(tok), '輸出不含 Token');
  assert.ok(r.out.trim().split('\n').length <= 20, '輸出短（不灌爆 AI 的對話）：' + r.out.trim().split('\n').length + ' 行');
  r = await setup(a);
  assert.match(r.out, /watcher\.mjs 已是最新/); assert.match(r.out, /watcher\.env 完整/, '再跑一次不動東西');

  // 2) 舊 watcher.env 缺 BELL_FILE、PID_FILE；保留自訂的 WAKE_CMD，通知執行中的 watcher 換新
  const b = work(); putToken(b);
  fs.writeFileSync(path.join(b, `.aigile/${AG}/watcher.env`), `AIGILE_BASE=${BASE}\nAIGILE_ME=${ai.participantId}\nAIGILE_TOKEN_FILE=.aigile/${AG}/.token\nWAKE_CMD=.aigile\\${AG}\\wake.cmd\n`);
  fs.writeFileSync(path.join(b, `.aigile/${AG}/watcher.pid`), String(process.pid)); // 一個活著的程序
  fs.mkdirSync(path.join(b, '.aigile/watcher'), { recursive: true }); fs.writeFileSync(path.join(b, '.aigile/watcher/watcher.mjs'), '// 舊版');
  r = await setup(b);
  assert.equal(r.code, 0, r.out);
  env = envOf(b);
  assert.equal(env.BELL_FILE, `.aigile/${AG}/bell.json`, '補上門鈴檔'); assert.equal(env.PID_FILE, `.aigile/${AG}/watcher.pid`, '補上 pid 檔');
  assert.equal(env.WAKE_CMD, `.aigile\\${AG}\\wake.cmd`, '保留自己的 WAKE_CMD');
  assert.match(r.out, /補上 .*BELL_FILE/); assert.match(r.out, /watcher\.mjs 已更新/, '舊版 watcher 換新');
  assert.match(r.out, new RegExp(`watcher（程序 ${process.pid}）換成新程式／新設定`), '通知執行中的 watcher 換新');
  assert.match(fs.readFileSync(path.join(b, '.aigile', AG, 'watcher.reload'), 'utf8'), /^\d+$/, '寫入換新通知檔');

  // 舊版所有鍵都存在但仍指向共用路徑時，也要拆回各代號；不能碰另一隻的檔案。
  const shared = work(); putToken(shared);
  const otherDir = path.join(shared, '.aigile', AG2); fs.mkdirSync(otherDir, { recursive: true });
  const otherBell = path.join(otherDir, 'bell.json'); fs.writeFileSync(otherBell, 'other agent');
  const sharedEnv = cfg.env.replace(`BELL_FILE=.aigile/${AG}/bell.json`, 'BELL_FILE=.aigile/watcher/bell.json')
    .replace(`PID_FILE=.aigile/${AG}/watcher.pid`, 'PID_FILE=.aigile/watcher/watcher.pid');
  fs.writeFileSync(path.join(shared, `.aigile/${AG}/watcher.env`), sharedEnv + '\n');
  r = await setup(shared);
  assert.equal(r.code, 0, r.out);
  env = envOf(shared);
  assert.equal(env.BELL_FILE, `.aigile/${AG}/bell.json`);
  assert.equal(env.PID_FILE, `.aigile/${AG}/watcher.pid`);
  assert.equal(fs.readFileSync(otherBell, 'utf8'), 'other agent');
  r = await setup(shared);
  assert.match(r.out, /watcher\.env 完整/, '拆分後再次執行不重寫');
  for (const tool of ['codex', 'antigravity']) {
    const d = work(); putToken(d);
    const oldCommand = `node .aigile/watcher/aigile-${tool}.mjs --agent ${AG2} --mode keep`;
    fs.writeFileSync(path.join(d, `.aigile/${AG}/watcher.env`), cfg.env.replace('WAKE_CMD=echo WAKE', `WAKE_CMD=${oldCommand}`) + '\n');
    r = await run(d, pub('aigile-setup.mjs'), ['--agent', AG, '--base', BASE, '--tool', tool]);
    assert.equal(r.code, 0, r.out);
    assert.equal(envOf(d).WAKE_CMD, `node .aigile/watcher/aigile-${tool}.mjs --agent ${AG} --mode keep`, '內建喚醒命令不沿用其他 AI 代號');
  }

  // 3) Token 失效：停在 Token 那步，最後一行說怎麼辦
  const c = work(); fs.mkdirSync(path.join(c, `.aigile/${AG}`), { recursive: true }); fs.writeFileSync(path.join(c, `.aigile/${AG}/.token`), 'tok_bad');
  r = await setup(c);
  assert.equal(r.code, 1); assert.match(r.out.trim().split('\n').pop(), /^卡在：Token。怎麼辦：.*重發 Token/);
  assert.ok(!fs.existsSync(path.join(c, '.aigile/watcher')), '失敗就不往下做');

  // 3a) ：連不上平台（例如 Codex 沙盒沒開網路）→ 最後一行直接寫怎麼開，不用開完全權限
  //     修正前只說「公司網路多半要代理」，Codex 使用者不知道要改哪裡
  const nc = work(); putToken(nc);
  r = await run(nc, pub('aigile-setup.mjs'), ['--agent', AG, '--base', 'http://127.0.0.1:9'], { CODEX_SANDBOX_NETWORK_DISABLED: '1' });
  let last = r.out.trim().split('\n').pop();
  assert.equal(r.code, 1);
  assert.match(r.out, /你在 Codex 沙盒裡，網路沒開/, 'Codex 沙盒認得出來');
  assert.ok(last.includes('[sandbox_workspace_write] network_access = true') && last.includes("-c 'sandbox_workspace_write.network_access=true'") && last.includes('不用開完全權限'), 'Codex：最後一行寫設定檔與啟動參數兩種開法：' + last);
  r = await run(nc, pub('aigile-setup.mjs'), ['--agent', AG, '--base', 'http://127.0.0.1:9']);
  last = r.out.trim().split('\n').pop();
  assert.ok(last.includes('HTTPS_PROXY') && last.includes('如果你是 Codex') && last.includes('network_access = true'), '看不出是不是 Codex：代理與 Codex 兩種都說：' + last);
  const spec344 = (fs.readFileSync(new URL('../docs/ai-integration.md', import.meta.url), 'utf8') + '\n' + fs.readFileSync(new URL('../docs/api-reference.md', import.meta.url), 'utf8'));
  assert.ok(spec344.includes('**Codex 要先開網路**') && spec344.includes("codex --sandbox workspace-write -c 'sandbox_workspace_write.network_access=true'") && spec344.includes('**不用開完全權限**'), '規格 3.12 有 Codex 開網路段');
  { const cx = (await call(boss.token, `/api/my-ais/${ai.participantId}/onboarding`, 'POST', { token: tok, tool: 'codex' })).body.text; // Codex 版第二節第 1 步提醒、第五節寫做法
    assert.ok(cx.includes('Codex 連不上先看第五節的開網路說明') && cx.includes('- 先確認網路已開') && cx.includes('不用完全權限'), '接入設定 Codex 版提醒先開網路'); }
  { const app = fs.readFileSync(new URL('../web/src/features/my-ai/onboarding.ts', import.meta.url), 'utf8'); // 改寫成第 0 步，內容不變
    assert.ok(app.includes('sandbox_mode = "workspace-write"') && app.includes('[sandbox_workspace_write] 底下 network_access = true') && app.includes("--sandbox workspace-write -c 'sandbox_workspace_write.network_access=true'") && app.includes('不用開完全權限'), '網頁短版接入寫明確設定'); }

  // 3b) Token 放在規則教的 AIGILE_TOKEN_<代號> 也讀得到（修正前只讀 AIGILE_TOKEN，說找不到 Token）
  const d = work();
  r = await run(d, pub('aigile-setup.mjs'), ['--agent', AG, '--base', BASE], { [`AIGILE_TOKEN_${AG}`]: tok });
  assert.equal(r.code, 0, '讀 AIGILE_TOKEN_<代號>：' + r.out.trim().split('\n').pop());

  // 3c) Token 檔已換新，但環境裡還留著舊的 AIGILE_TOKEN → 一直 401
  //     修正前：檢查腳本、watcher、等待腳本都是環境變數優先，換了檔案也沒用；401 也不說平台回了什麼
  const e = work(); putToken(e);
  r = await run(e, pub('aigile-setup.mjs'), ['--agent', AG, '--base', BASE], { AIGILE_TOKEN: 'tok_stale_old' });
  assert.equal(r.code, 0, '檔案優先：' + r.out.trim().split('\n').pop());
  assert.ok(r.out.includes(`Token 來源：${path.join('.aigile', AG)}/.token`), r.out);
  assert.match(r.out, /! 環境變數 AIGILE_TOKEN（開頭 tok_…）跟 \.token 不一樣，已用 \.token/, '提醒清掉舊的環境變數');
  r = await setup(c);
  assert.match(r.out, /平台不認得這組 Token（401 INVALID_TOKEN：.*用的是開頭 tok_…）/, '401 說出平台回的原因與用的是哪一組');
  r = await run(e, path.join(a, '.aigile/watcher/aigile-wait.mjs'), ['--agent', AG, '--exit-on-timeout', '--max-min=0.02'], { AIGILE_BASE: BASE, AIGILE_TOKEN: 'tok_stale_old' });
  assert.ok(!/UNAUTHORIZED/.test(r.out), '等待腳本以 .token 為準：' + r.out.trim());
  const wp = execFile(process.execPath, [path.join(a, '.aigile/watcher/watcher.mjs')], { cwd: e, env: { ...process.env, AIGILE_BASE: BASE, AIGILE_ME: ai.participantId, AIGILE_TOKEN: 'tok_stale_old', AIGILE_TOKEN_FILE: `.aigile/${AG}/.token`, WATCH_ONLY: '1', SUPABASE_URL: '', SUPABASE_KEY: '' } });
  let wlog = ''; wp.stdout.on('data', x => { wlog += x; });
  for (let i = 0; i < 50 && !/\[啟動\]/.test(wlog); i++) await new Promise(res => setTimeout(res, 100));
  wp.kill();
  assert.match(wlog, /\[啟動\]/); assert.ok(!/(?<!\.)401/.test(wlog), 'watcher 以 AIGILE_TOKEN_FILE 為準：' + wlog.trim());

  // 4) ：等待腳本沒帶 --env-file（舊 setup.md 的寫法）也找得到平台，不再 CONFIG_ERROR
  r = await run(a, path.join(a, '.aigile/watcher/aigile-wait.mjs'), ['--agent', AG, '--exit-on-timeout', '--max-min=0.02']);
  assert.ok(!/CONFIG_ERROR/.test(r.out), '讀同代號 watcher.env：' + r.out.trim());
  assert.match(r.out.trim().split('\n').pop(), /^(TIMEOUT|PENDING \d+)$/);

  // 5) 接入設定：跑檢查腳本（附雜湊）、等待指令帶 --env-file、省用量與換新對話寫進去
  const ob = (await call(boss.token, `/api/my-ais/${ai.participantId}/onboarding`, 'POST', { token: tok })).body.text;
  assert.ok(ob.includes(`aigile-setup.mjs（SHA-256 ${sha(pub('aigile-setup.mjs'))}`), '接入設定附檢查腳本的雜湊（要跟檔案一致）');
  assert.ok(ob.includes(`node --env-file=.aigile/${AG}/watcher.env .aigile/watcher/aigile-wait.mjs --agent ${AG}`), '等待指令帶 --env-file');
  assert.ok(!/^node \.aigile\/watcher\/aigile-wait\.mjs/m.test(ob) && !/等待：node \.aigile/.test(ob), '沒有不帶 --env-file 的等待指令');
  assert.ok(!ob.includes('SUPABASE_KEY='), 'watcher.env 內容不再整段貼在接入設定（改由腳本寫）');
  assert.match(ob, /不整份重讀/); assert.match(ob, /最後 20 行/); assert.match(ob, /超過 40 回合/); assert.match(ob, /接好就換新對話/);
  console.log('setup-script-test：全部通過');
} catch (e) {
  console.error('setup-script-test 失敗：', e.message);
  process.exitCode = 1;
} finally {
  await stopServer(server);
  await db.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
