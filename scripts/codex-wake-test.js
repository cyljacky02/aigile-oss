import { stopChild, stopServer } from './test-process.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile codex wake '));
const win = process.platform === 'win32';
const bin = path.join(tmp, win ? 'codex.cmd' : 'codex');
const fake = fileURLToPath(new URL('./fake-codex.mjs', import.meta.url));
const wake = fileURLToPath(new URL('../public/aigile-codex.mjs', import.meta.url));
const watcher = fileURLToPath(new URL('../public/watcher.mjs', import.meta.url));
const log = path.join(tmp, 'calls.jsonl');
const agent = 'PG_TEST';
const dir = path.join(tmp, '.aigile', agent);
const lock = path.join(dir, 'foreground.lock');
const thread = '11111111-1111-4111-8111-111111111111';
const env = { ...process.env, CODEX_BIN: bin, CODEX_HOME: path.join(tmp, 'codex-home'),
  AIGILE_CODEX_MODEL: 'legacy-model', AIGILE_CODEX_EFFORT: 'legacy-effort',
  FAKE_CODEX_THREAD: thread, FAKE_CODEX_LOG: log, FAKE_CODEX_NODE: process.execPath, FAKE_CODEX_SCRIPT: fake };
let child, server;


try {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(bin, win ? '@"%FAKE_CODEX_NODE%" "%FAKE_CODEX_SCRIPT%" %*\r\n'
    : '#!/bin/sh\nexec "$FAKE_CODEX_NODE" "$FAKE_CODEX_SCRIPT" "$@"\n', { mode: 0o755 });
  let wakes = 0, notificationId = 'notif_foreground';
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    let body = {};
    if (url.pathname === '/api/notifications/count') body = { pending: 1 };
    if (url.pathname === '/api/notifications') body = { items: [{ notificationId, wake: true }] };
    if (url.pathname === '/api/me') body = { participantId: 'p_test', memberType: 'ai' };
    if (url.pathname === '/api/me/online') body = { ok: true };
    if (url.pathname === '/api/me/wake-check') body = { ok: true, superseded: false };
    if (url.pathname === '/api/me/wake') wakes++;
    res.end(JSON.stringify(body));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(lock, String(process.pid));
  const uiFile = path.join(dir, 'foreground-ui.json');
  fs.writeFileSync(uiFile, JSON.stringify({ pid: process.pid, marker: 'probe', key: 'fixture',
    url: 'ws://127.0.0.1:54321', createdAt: Date.now() }));
  const preload = path.join(tmp, 'socket.mjs');
  fs.writeFileSync(preload, `import fs from 'node:fs';
    const now = Date.now;
    Date.now = () => now() + (fs.existsSync('minute-elapsed') ? 61_000 : 0);
    globalThis.WebSocket = class {
      constructor() { queueMicrotask(() => fs.existsSync('unreachable') ? this.onerror() : this.onopen()); }
      send(raw) {
        const { id, method, params } = JSON.parse(raw);
        if (!id) return;
        let result = {};
        if (method === 'thread/loaded/list') result = { data: ['target'] };
        if (method === 'thread/read') result = { thread: { id: 'target', preview: 'probe',
          status: { type: fs.existsSync('idle') ? 'idle' : 'active' } } };
        if (method === 'turn/start') {
          fs.appendFileSync('deliveries', JSON.stringify(params) + '\\n');
          result = { turn: { id: 'test-turn' } };
        }
        if (method === 'thread/turns/list') result = { data: [{ id: 'test-turn', status: 'completed' }] };
        queueMicrotask(() => this.onmessage({ data: JSON.stringify({ id, result }) }));
      }
      close() { this.onclose?.(); }
    };`);
  child = spawn(process.execPath, [watcher], { cwd: tmp, env: { ...env,
    NODE_OPTIONS: '--import=' + pathToFileURL(preload).href,
    AIGILE_BASE: `http://127.0.0.1:${server.address().port}`, AIGILE_TOKEN: 'test-token',
    AIGILE_TOKEN_FILE: '', AIGILE_ME: 'p_test', WATCH_ONLY: '',
    HEARTBEAT_MIN: '0.02', BELL_FILE: path.join(dir, 'bell.json'), PID_FILE: path.join(dir, 'watcher.pid'), WAKE_MAX_PER_HOUR: '5', WAKE_MAX_PER_DAY: '5',
    WAKE_CMD: `"${process.execPath}" "${wake}" --agent ${agent} --mode keep`,
  } });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  const waitFor = async pattern => {
    for (let i = 0; i < 100; i++) {
      if (pattern.test(output)) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail(output);
  };
  await waitFor(/前景對話忙碌/);
  assert.equal(wakes, 0);
  fs.writeFileSync(path.join(tmp, 'idle'), '');
  await waitFor(/喚醒指令結束（exit 0）/);
  assert.equal(wakes, 1);
  assert.equal(fs.existsSync(log), false);
  const received = JSON.parse(fs.readFileSync(path.join(tmp, 'deliveries'), 'utf8'));
  assert.ok(!('model' in received) && !('effort' in received));
  assert.equal(received.threadId, 'target');
  assert.match(received.input[0].text, /You are Aigile agent PG_TEST/);
  assert.match(received.input[0].text, /delivered into your open foreground session/);
  assert.doesNotMatch(received.input[0].text, /unattended|No human/i);
  for (const required of ['Stop only when', 'merge your own or handed-over committed branches', 'run the full suite', 'managed section for this agent in AGENTS.md', 'ask the owner in this AI session', 'platform checks for commit, push to main, deployment and production database migration still apply', 'commit first, push your work branch', 'the open-source GitHub keeps only main', 'Do not use DMs for approval']) {
    assert.ok(received.input[0].text.includes(required), required);
  }
  assert.doesNotMatch(received.input[0].text, /同意 commit（針對第 N 則）/);
  assert.ok(!received.input[0].text.includes('aigile_review_diff') && received.input[0].text.includes('only the platform version is reviewed') && received.input[0].text.includes('only the summary is checked') && !/adds the open-source changes automatically/.test(received.input[0].text), '開源差異不叫醒回合上傳，審查範圍照實際存到的差異，不承諾自動補');
  const rules = fs.readFileSync(new URL('../docs/ai-integration.md', import.meta.url), 'utf8').split('### 4.2')[1].split('\n### ')[0];
  assert.match(rules, /git write-tree[\s\S]*via: card/);
  for (const approval of ['請同意 push：', '請同意部署：', '請同意正式庫遷移：']) {
    assert.ok(rules.includes(approval), approval);
  }
  fs.writeFileSync(path.join(tmp, 'unreachable'), '');
  output = '';
  notificationId = 'notif_unreachable';
  await waitFor(/檢查前景對話失敗/);
  assert.equal(wakes, 1);
  fs.writeFileSync(path.join(tmp, 'minute-elapsed'), '');
  await waitFor(/視窗沒開，等開視窗再處理/);
  assert.equal(wakes, 1);
  fs.unlinkSync(path.join(tmp, 'unreachable'));
  output = '';
  await waitFor(/喚醒指令結束（exit 0）/);
  assert.equal(wakes, 2);
  fs.unlinkSync(uiFile);
  fs.unlinkSync(lock);
  output = '';
  notificationId = 'notif_closed';
  await waitFor(/視窗沒開，等開視窗再處理/);
  assert.equal(wakes, 2);
  assert.equal(fs.existsSync(log), false, 'closed Codex never starts a background CLI');
  const bell = () => JSON.parse(fs.readFileSync(path.join(dir, 'bell.json'), 'utf8'));
  const before = bell().seq;
  output = '';
  fs.writeFileSync(path.join(dir, 'wait.pid'), String(process.pid));
  await waitFor(/視窗沒開，等開視窗再處理/);
  assert.equal(bell().seq, before, 'a surviving listener cannot ring a closed window');
  output = '';
  fs.writeFileSync(lock, String(process.pid));
  await waitFor(/已寫門鈴檔交由前景處理/);
  assert.equal(bell().seq, before + 1, 'reopening delivers the same pending notification');
  assert.equal(wakes, 2, 'the fallback listener handles delivery without spawning Codex');
  console.log('codex-wake: foreground delivery, retained notification, and closed window passed');
} finally {
  await stopChild(child);
  await stopServer(server);
  fs.rmSync(tmp, { recursive: true, force: true });
}
