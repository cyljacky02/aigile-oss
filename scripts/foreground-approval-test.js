// 授權回歸：前景回合讀專案管理的核准規則，受保護的提交照卡片核准；真正的背景回合另有限制。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createApp } from '../src/core.js';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-foreground-approval-'));
const db = await openTestDb(path.join(dir, 'switch.db'));
const rules = fs.readFileSync(new URL('../docs/ai-integration.md', import.meta.url), 'utf8');
const apiRef = fs.readFileSync(new URL('../docs/api-reference.md', import.meta.url), 'utf8');
const app = createApp({ db, storage: dbStorage(db), docText: rules, config: { openJoin: '1', rateLimitPerMin: '10000' } });
const call = async (token, p, method = 'GET', body) => {
  const r = await app(new Request('http://localhost' + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost');
  return { status: r.status, body: await r.text() };
};

try {
  // 1. 規格文件檢查
  assert.match(rules, /前景讀取以此 AI 代號標記的專案核准規則[^\n]*Codex 讀 AGENTS\.md[^\n]*未能取得規則時，先在 AI 視窗問所屬人類/);
  assert.match(rules, /提交設為「在卡片流程按」[^\n]*git write-tree[^\n]*綁定相同版本且由卡片按下的核准[^\n]*須達門檻且包含所屬人類/);
  assert.ok(rules.includes('40 碼 SHA'), 'ai-integration.md 要求完整 40 碼 SHA');
  assert.ok(rules.includes('開源 GitHub 只留 main、不推工作分支；審查範圍照該輪實際存到的差異。'), 'ai-integration.md 寫明開源只留 main，審查範圍照該輪實際存到的差異');
  assert.ok(rules.includes('node .aigile/watcher/aigile-review.mjs') && rules.includes('比較只認腳本算的'), 'ai-integration.md 寫明差異由送審腳本附上、不手寫');
  // Codex 不再另開背景回合（codex exec）；真正另開的背景回合（Antigravity agy -p）仍不能 commit
  assert.ok(rules.includes('真正另開的背景回合') && rules.includes('不適用前景授權'), 'ai-integration.md 註明背景回合不適用前景授權（不 commit）');
  assert.match(apiRef, /擋掉 `git commit`／`push`／`merge`/, 'api-reference.md 註明背景回合擋掉 git commit');
  assert.ok(apiRef.includes('依 ai-integration 4.2 執行') && apiRef.includes('真正背景程序維持原限制'), 'api-reference.md 叫醒授權指向 ai-integration 4.2');

  // 2. 接入設定（Codex）
  const liu = JSON.parse((await call(null, '/api/join', 'POST', { name: '劉昱志', role: 'PO' })).body);
  const ai = JSON.parse((await call(liu.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: 'PG', name: '助手', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body);
  const md = JSON.parse((await call(liu.token, `/api/my-ais/${ai.participantId}/onboarding?tool=codex`)).body).text;
  // 接入設定指向前景規則，核准方式讀本代號的規則及平台檢查。
  assert.ok(md.includes('前景叫醒依規格 4.2'), 'codex 接入設定指向規格 4.2');
  assert.match(md, /核准方式讀取本代號的專案規則檔，並依當前平台檢查/);
  assert.ok(md.includes('開了審查先 commit、推平台工作分支再送審'), 'codex 接入設定要求先提交、推平台工作分支再送審');
  assert.ok(md.includes('40 碼 SHA'), 'codex 接入設定要求 40 碼 SHA');

  // 3. aigile-codex.mjs 語法與前景／背景 prompt 區分
  const codexJs = new URL('../public/aigile-codex.mjs', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
  execFileSync(process.execPath, ['--check', codexJs], { windowsHide: true });
  const src = fs.readFileSync(codexJs, 'utf8');
  assert.match(src, /await deliverForegroundDetailed\(DIR, prompt,/, '將核准規則送到已開啟的前景工作階段');
  assert.match(src, /Use the managed section for this agent in AGENTS\.md[^\n]*If the rules cannot be retrieved, ask the owner in this AI session/);
  assert.match(src, /The platform checks for commit, push to main, deployment and production database migration still apply/);
  assert.match(src, /then request review with the full 40-char commit SHA/);

  console.log('foreground-approval-test：全部通過');
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
