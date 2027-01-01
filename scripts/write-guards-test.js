// 還原鎖和次工作區寫入保護，也要管到用 RETURNING 拿回資料的寫入（db.get／db.all）。
// 1. 請求還沒寫入，還原就開始了：這筆寫入要擋下、回 503，不能留下資料
// 2. 還原期間允許的登入照舊：打錯密碼照樣計次、上鎖，密碼對就能進來
// 3. 次工作區的寫入權在寫入前失效：擋下、回 503，不能留下資料
// 4. 開著權限比對（ACCESS_SHADOW=1）時，1、2 也一樣
// 用法：node scripts/write-guards-test.js
import './test-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.js';
import { APP_VERSION } from '../src/version.js';
import { activateWorkspaceWrites, CLAIM_ACTIVATION_KEY } from '../src/workspace-activation.ts';
import { bindWorkspaceWrites } from '../src/workspace-write-node.js';
import { adminSession } from './test-admin.js';
import { appCaller } from './test-call.js';
import { openTestDb } from './test-db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-write-guards-'));
const config = { openJoin: '1', rateLimitPerMin: '100000' };
const open = [];

/** 資料庫外面包一層：before(pattern, work) 之後，第一次要執行符合的 SQL 之前先做完 work */
function interruptible(raw) {
  let next = null;
  const pause = async statements => {
    if (!next || !statements.some(([sql]) => next.pattern.test((sql.text ?? sql).replaceAll('"', '')))) return;
    const { work } = next;
    next = null;
    await work();
  };
  return {
    before(pattern, work) { next = { pattern, work }; },
    waiting: () => next !== null,
    db: {
      ...raw,
      async get(sql, ...args) { await pause([[sql]]); return raw.get(sql, ...args); },
      async all(sql, ...args) { await pause([[sql]]); return raw.all(sql, ...args); },
      async query(sql, ...args) { await pause([[sql]]); return raw.query(sql, ...args); }, // Drizzle 的讀取；寫入走 batch
      async batch(statements, ...rest) { await pause(statements); return raw.batch(statements, ...rest); },
    },
  };
}

async function restoreLock(name, extra) {
  const raw = await openTestDb(path.join(dir, `${name}.db`), { legacyProjects: true });
  open.push(raw);
  const { db, before, waiting } = interruptible(raw);
  const call = appCaller(createApp({ db, storage: dbStorage(db), docText: '', config: { ...config, ...extra } }));
  const owner = (await call(null, '/api/join', 'POST', { name: 'Admin' })).body;
  const admin = await adminSession(call, owner.token);
  const login = (username, password) => call(null, '/api/auth/password', 'POST', { username, password });
  const fails = async username => (await raw.get('SELECT count FROM login_fails WHERE username = ?', username))?.count ?? 0;

  // 平常：計次的值有拿回來，第 5 次就鎖
  for (let i = 1; i <= 4; i++) assert.equal((await login('someone', 'wrong-pass-1')).status, 400);
  assert.equal(await fails('someone'), 4);
  assert.equal((await login('someone', 'wrong-pass-1')).body.error.code, 'ACCOUNT_LOCKED');

  before(/INSERT INTO login_fails[\s\S]*RETURNING/i, async () => {
    const started = await call(admin.token, '/api/admin/restore/begin', 'POST', { format: 'aigile-backup', formatVersion: 1, appVersion: APP_VERSION });
    assert.equal(started.status, 200, JSON.stringify(started.body));
  });
  const late = await login('late', 'wrong-pass-1');
  assert.ok(!waiting(), '有在寫入前插進還原');
  assert.equal(await fails('late'), 0, `${name}：還原開始後不能再寫入`);
  assert.deepEqual([late.status, late.body.error.code], [503, 'RESTORE_IN_PROGRESS']);

  // 還原期間：匯入的人仍然能登入，打錯也照算
  for (let i = 1; i <= 2; i++) assert.equal((await login(admin.username, 'wrong-pass-1')).status, 400);
  assert.equal(await fails(admin.username), 2, `${name}：還原期間的登入照樣計次`);
  assert.equal((await login(admin.username, admin.password)).status, 200, `${name}：還原期間匯入的人能登入`);
}

async function workspaceFence() {
  const raw = await openTestDb(path.join(dir, 'fence.db'));
  raw.exclusive = true; // 伺服器拿到獨占鎖後才會設（server-lock-test）
  open.push(raw);
  const record = await activateWorkspaceWrites(raw);
  const { db, before, waiting } = interruptible(raw);
  const bound = bindWorkspaceWrites(db, () => record);
  const app = createApp({ db: bound.db, storage: dbStorage(db), docText: '', config,
    workspaceDeployment: { selection: true, claimActivation: record, withinWorkspaceWrite: bound.withinWrite } });
  const inWorkspace = workspace => appCaller((request, base) => {
    if (workspace) request.headers.set('X-Aigile-Workspace', workspace);
    return app(request, base);
  });
  const call = inWorkspace(null);
  const admin = await adminSession(call, (await call(null, '/api/join', 'POST', { name: 'Admin' })).body.token);
  const created = await call(admin.token, '/api/workspaces', 'POST', { name: 'Second' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const second = inWorkspace(created.body.id);
  const project = await second(admin.token, '/api/projects', 'POST', { name: 'Side project' });
  assert.ok(project.status < 300, JSON.stringify(project.body));
  const card = await second(admin.token, '/api/cards', 'POST', { requestId: 'c1', project: project.body.id, type: '工作', title: 'Card' });
  assert.ok(card.status < 300, JSON.stringify(card.body));
  const note = text => second(admin.token, `/api/cards/${card.body.cardId}/notes`, 'POST', { text });
  const saved = async text => (await raw.get('SELECT COUNT(*) AS n FROM card_log WHERE text = ?', text)).n;

  const first = await note('before');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.ok(Number.isInteger(first.body.noteId), '拿得到新紀錄的編號');

  before(/INSERT INTO card_log[\s\S]*RETURNING/i, () => raw.run('DELETE FROM app_settings WHERE key = ?', CLAIM_ACTIVATION_KEY));
  const late = await note('after');
  assert.ok(!waiting(), '有在寫入前讓啟用失效');
  assert.equal(await saved('after'), 0, '啟用失效後不能再寫入次工作區');
  assert.deepEqual([late.status, late.body.error.code], [503, 'CLAIMS_REACTIVATION_REQUIRED']);
}

const failures = [];
for (const [name, check] of [['還原鎖', () => restoreLock('plain', {})], ['還原鎖＋權限比對', () => restoreLock('shadow', { accessShadow: '1' })], ['次工作區', workspaceFence]]) {
  try { await check(); } catch (error) { failures.push(name); console.error(`write-guards-test 失敗（${name}）：`, error.stack); }
}
for (const db of open) await db.close();
fs.rmSync(dir, { recursive: true, force: true });
if (failures.length) process.exitCode = 1;
else console.log('write-guards-test：全部通過（還原鎖、還原期間登入、權限比對、次工作區）');
