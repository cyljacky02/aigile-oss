// npm test：先建置 React，再跑伺服器全套、單元測試及 React 畫面測試。
//   npm test                 三種全部
//   沒過的會重跑一次，重跑過了算通過，並在最後列為「偶發」：不是這次改動造成的也要記下來，另外處理
//   npm test -- c341 s4      只跑舊全套裡檔名含這些字的（--no-retry 也照舊傳給它）
//   環境變數 TEST_PART 只跑一部分，CI 分開跑用：server＝伺服器全套與單元測試；browser 1/2＝畫面測試的第 1 份（共 2 份）
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);
// 直接用 node 執行套件的程式，不經 shell（Windows 的 npm、npx 是 .cmd）
const bin = (name, file) => path.join(path.dirname(require.resolve(`${name}/package.json`)), file);
const run = (label, args, env = {}) => {
  console.log(`\n=== ${label} ===`);
  return spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } }).status === 0;
};

const args = process.argv.slice(2);
const [, part, shard] = /^(server|browser)(?: (\d+\/\d+))?$/.exec(process.env.TEST_PART || '') || [];
if (process.env.TEST_PART && !part) { console.error(`TEST_PART 不認得：${process.env.TEST_PART}`); process.exit(1); }
delete process.env.TEST_PART; // 測試裡再開的 npm test 不受影響
const failed = [];
const reports = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-test-all-'));
const flakyFile = path.join(reports, 'server-flaky.txt');
const step = (label, argv, env) => { const ok = run(label, argv, env); if (!ok) failed.push(label); return ok; };

const built = step('建置 React 版', [bin('vite', 'bin/vite.js'), 'build', '--config', 'web/vite.config.ts']);
if (built && part !== 'browser') step('伺服器全套', ['scripts/run-all.js', ...args], { AIGILE_FLAKY_REPORT: flakyFile });
if (!args.some(a => !a.startsWith('-'))) {
  if (part !== 'browser') step('單元測試', ['--experimental-strip-types', '--test', 'web/src/**/*.test.ts']);
  const playwright = [bin('@playwright/test', 'cli.js'), 'test', '-c', 'web/playwright.config.ts', '--retries=1', ...(shard ? [`--shard=${shard}`] : [])];
  if (built && part !== 'server') step('畫面測試（React 版）', playwright, { WEB: 'react' });
}
const flaky = fs.existsSync(flakyFile) ? fs.readFileSync(flakyFile, 'utf8').split('\n') : [];
fs.rmSync(reports, { recursive: true, force: true });
if (flaky.length) console.log(`\n伺服器測試偶發（重跑才過，算通過）：${flaky.join('、')}`);
if (failed.length) console.log(`\n沒過：${failed.join('、')}`);
process.exitCode = failed.length ? 1 : 0;
