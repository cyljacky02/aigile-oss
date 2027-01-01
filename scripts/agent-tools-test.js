// AI 工具定義、下載腳本清單、核准清單的一致性。
// 伺服器端直接讀 src/ai/agent-tools.ts、src/agent-scripts.js；使用者電腦上的腳本、啟動器、前端不能 import 它們，
// 這裡逐檔比對，不一致時說出要改哪個檔。用法：node scripts/agent-tools-test.js
import './test-home.mjs'; // 不寫到真的家目錄
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENT_TOOLS, toolKeys } from '../src/ai/agent-tools.ts';
import { AGENT_SCRIPTS, scriptFiles } from '../src/agent-scripts.ts';
import { mcpDispatch } from '../src/mcp/mcp.ts';
import { createApp } from '../src/core.ts';
import { dbStorage } from '../src/storage-db.ts';
import { openTestDb } from './test-db.js';
import { scriptHashes } from './script-hashes.mjs';
import { AUTO_APPROVED_TOOLS, HUMAN_APPROVAL_TOOLS } from '../public/aigile-tool-approvals.mjs';
import { approvedAigileTools } from '../public/aigile-codex-ui.mjs';

const read = f => fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');
const quoted = text => [...text.matchAll(/'([^']+)'|"([^"]+)"/g)].map(m => m[1] || m[2]);
const sorted = list => [...list].sort();

// ---------- 使用者端與前端 ----------
const keys = test => AGENT_TOOLS.filter(test).map(t => t.key);
const SETS = {
  all: () => toolKeys(),
  launcher: () => keys(t => t.launcher),
  noLauncher: () => keys(t => !t.launcher),
  startLine: () => keys(t => t.startLine),
};
const LISTS = [
  ['packages/aigile-launcher/src/launcher-core.js', /ALLOWED_TOOLS = \[([^\]]*)\]/, 'launcher'],
  ['packages/aigile-launcher/src/local-binding.js', /!\[([^\]]*)\]\.includes\(tool\)/, 'launcher'],
  ['public/aigile-setup.mjs', /!\[([^\]]*)\]\.includes\(TOOL\)\) fail/, 'all'],
  ['public/aigile-setup.mjs', /files\['aigile-mcp\.mjs'\] && \[([^\]]*)\]\.includes\(TOOL\)/, 'launcher'],
  ['public/aigile-setup.mjs', /if \(\[([^\]]*)\]\.includes\(TOOL\) && files\['aigile-project-rules\.mjs'\]/, 'launcher'],
  ['public/aigile-start.mjs', /!\[([^\]]*)\]\.includes\(TOOL\)\) fail/, 'startLine'],
  ['web/src/features/my-ai/start-line.ts', /hasStartLine = [^\n]*?\[([^\]]*)\]\.includes/, 'startLine'],
  ['web/src/features/my-ai/onboarding.ts', /hasLine = [^\n]*?\[([^\]]*)\]\.includes/, 'startLine'],
  ['web/src/features/my-ai/components/ai-dialogs.tsx', /!\[([^\]]*)\]\.includes\(tool\)/, 'noLauncher'],
  ['web/src/features/my-ai/components/ai-row.tsx', /!\[([^\]]*)\]\.includes\(tools\.of\(ai\)\)/, 'noLauncher'],
  ['web/src/features/my-ai/ai-state.ts', /!\[([^\]]*)\]\.includes\(tool\)/, 'noLauncher'],
  ['web/src/features/my-ai/components/launch-dialog.tsx', /RUNNABLE = \[([^\]]*)\]/, 'launcher'],
];

function mismatches() {
  const out = [];
  const check = (file, what, found, expected) => {
    if (JSON.stringify(sorted(found)) !== JSON.stringify(sorted(expected))) out.push(`${file}：${what}是 [${found}]，src/ai/agent-tools.ts 是 [${expected}]`);
  };
  for (const [file, pattern, set] of LISTS) {
    const m = pattern.exec(read(file));
    if (!m) out.push(`${file}：找不到工具清單（程式改寫過就更新這支測試的比對式）`);
    else check(file, `工具清單（${set}）`, quoted(m[1]), SETS[set]());
  }
  const web = 'web/src/features/my-ai/tools.ts';
  const table = /AI_TOOLS = \[([\s\S]*?)\] as const/.exec(read(web))?.[1] || '';
  check(web, '工具與名稱', [...table.matchAll(/\['([^']+)', '([^']+)'\]/g)].map(m => `${m[1]}=${m[2]}`), AGENT_TOOLS.map(t => `${t.key}=${t.label}`));
  const onboarding = 'web/src/features/my-ai/onboarding.ts';
  const wake = /autoWake = \(tool: string\) => ([^;\n]+)/.exec(read(onboarding))?.[1] || '';
  check(onboarding, '不會自動叫醒的工具', quoted(wake), keys(t => !t.autoWake));
  return out;
}
assert.deepEqual(mismatches(), [], '使用者端與前端跟單一來源一致');

// watcher 從 WAKE_CMD 認工具：認的腳本名要跟定義一樣
const uiKinds = [...read('public/watcher.mjs').match(/const uiKind = [^\n]*/)[0].matchAll(/\/([\w-]+)\\\.mjs\\b\/\.test\(WAKE_CMD\) \? '(\w+)'/g)];
assert.deepEqual(uiKinds.map(m => m[2]), ['codex', 'antigravity'], 'watcher 認得的前景工具');
for (const [, script, key] of uiKinds) assert.equal(AGENT_TOOLS.find(t => t.key === key).wakeScript, script + '.mjs', `public/watcher.mjs 認 ${key} 的腳本名`);

// ---------- 下載腳本清單 ----------
for (const file of scriptFiles()) assert.ok(fs.existsSync(new URL('../public/' + file, import.meta.url)), `public/${file} 存在`);
for (const t of AGENT_TOOLS) if (t.wakeScript) assert.ok(scriptFiles().includes(t.wakeScript), `${t.wakeScript} 在下載清單`);
assert.deepEqual(Object.keys(scriptHashes()), scriptFiles(), '雜湊清單照 agent-scripts.js');
const bundle = quoted(/const bundleFiles = \[([^\]]*)\]/.exec(read('public/aigile-setup.mjs'))[1]);
assert.deepEqual(sorted(bundle), sorted(scriptFiles().filter(f => f !== 'aigile-setup.mjs')), 'public/aigile-setup.mjs 的 bundleFiles 跟 agent-scripts.js 一致');
// 喚醒腳本 import 的本機檔都要在下載清單，不然下載完跑不起來
for (const file of scriptFiles()) for (const m of read('public/' + file).matchAll(/^import [^\n]*?from '\.\/([\w.-]+)'/gm)) assert.ok(scriptFiles().includes(m[1]), `${file} import 的 ${m[1]} 在下載清單`);
// 舊版 CLI 的接入檢查看到 files 裡有不認得的檔會停下
assert.deepEqual(AGENT_SCRIPTS.find(s => s.file === 'aigile-tool-approvals.mjs').env, ['extras']);

// ---------- 核准清單 ----------
const tools = async flowV2 => (await mcpDispatch({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { me: { role_key: 'PG' }, flowV2 })).result.tools.map(t => t.name);
const on = await tools(true), off = await tools(false);
const listed = [...AUTO_APPROVED_TOOLS, ...HUMAN_APPROVAL_TOOLS];
assert.equal(new Set(listed).size, listed.length, '同一個工具不能同時在兩張表或重複');
assert.deepEqual(sorted(listed), sorted([...on, 'aigile_use']), '流程新版開：兩張表剛好等於平台工具＋aigile_use');
const v2Only = on.filter(n => !off.includes(n));
assert.ok(v2Only.length, '流程新版開關的工具清單不同');
assert.deepEqual(sorted(listed.filter(n => !v2Only.includes(n))), sorted([...off, 'aigile_use']), '流程新版關：扣掉新版工具後一樣');
assert.deepEqual(HUMAN_APPROVAL_TOOLS, ['aigile_review_diff']);
assert.strictEqual(approvedAigileTools, AUTO_APPROVED_TOOLS, 'Codex 用共用清單');
assert.match(read('public/aigile-antigravity.mjs'), /export const APPROVED_AIGILE_TOOLS = AUTO_APPROVED_TOOLS;/, 'Antigravity 用共用清單');

// ---------- 加一個假工具：只改單一來源，伺服器各處就有；使用者端與前端的比對會指出要改哪裡 ----------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-agent-tools-'));
let db;
AGENT_TOOLS.push({ key: 'faketool', label: 'Fake Tool', mcp: true, manual: false, autoWake: false, launcher: true, startLine: true, wakeScript: null, standby: ({ O, setupDl }) => `## 五、待命：Fake Tool（${O}）\n${setupDl}` });
try {
  db = await openTestDb(path.join(dir, 'switch.db'));
  const app = createApp({ db, storage: dbStorage(db), docText: '', scriptHashes: scriptHashes(), config: { openJoin: '1', rateLimitPerMin: '100000' } });
  const call = async (token, p, method = 'GET', body) => {
    const r = await app(new Request('http://localhost' + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost');
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, body: json };
  };
  const boss = (await call(null, '/api/join', 'POST', { name: '林志明', role: 'PO' })).body;
  const ai = (await call(boss.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: 'PG', name: '甲助手', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body;
  const listedTools = (await call(boss.token, '/api/ai-tools')).body.tools;
  assert.deepEqual(listedTools.at(-1), { key: 'faketool', name: 'Fake Tool', on: true }, '工具開關清單');
  const link = await call(boss.token, `/api/my-ais/${ai.participantId}/onboarding-link`, 'POST', { tool: 'faketool', autoStandby: true, start: true, shell: 'bash' });
  assert.ok(link.body.startLine, '一行啟動');
  const setup = await call(null, new URL(link.body.url).pathname);
  assert.match(setup.text, /## 五、待命：Fake Tool（林志明）/, '接入設定第五節');
  assert.match(setup.text, /--tool faketool/);
  const found = mismatches();
  for (const file of new Set([...LISTS.map(l => l[0]), 'web/src/features/my-ai/tools.ts', 'web/src/features/my-ai/onboarding.ts'])) {
    // noLauncher 清單不會因為多一個支援啟動器的工具而改變
    if (LISTS.filter(l => l[0] === file).every(l => l[2] === 'noLauncher') && !file.endsWith('tools.ts')) continue;
    assert.ok(found.some(x => x.startsWith(file + '：')), `比對測試指出要改 ${file}`);
  }
} finally {
  AGENT_TOOLS.pop();
  await db?.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log('agent-tools-test: passed');
