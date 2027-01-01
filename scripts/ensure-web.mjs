// npm start 之前自動裝好伺服器要用的套件、把 React 網頁建好；失敗必須停止，不能啟動過期或缺少的畫面。
// 不建置：設 AIGILE_SKIP_BUILD=1。Docker 的 CMD 直接跑 node server.js，不經過這裡。
import './node-version.mjs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'dist', 'index.html');

function newest(dir) {
  let t = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    t = Math.max(t, e.isDirectory() ? newest(p) : fs.statSync(p).mtimeMs);
  }
  return t;
}

function stale() {
  if (!fs.existsSync(out)) return '還沒有建好的網頁（dist/）';
  const built = fs.statSync(out).mtimeMs;
  for (const dir of ['web/src', 'public']) {
    const d = path.join(root, dir);
    if (fs.existsSync(d) && newest(d) > built) return `${dir}/ 有比 dist/ 更新的檔案`;
  }
  return '';
}

function run(args) {
  const r = spawnSync(['npm', ...args].join(' '), { cwd: root, stdio: 'inherit', shell: true });
  return r.status === 0;
}

const why = process.env.AIGILE_SKIP_BUILD || !fs.existsSync(path.join(root, 'web')) ? '' : stale();
if (why) console.log(`${why}，先建置 React 網頁（只有第一次或程式更新後會花約一分鐘；不想建置請設 AIGILE_SKIP_BUILD=1）`);

// 伺服器執行要用的套件：沒裝，或更新程式後版本不一樣，就照 package-lock.json 重裝
const modules = path.join(root, 'node_modules');
const installed = name => { try { return JSON.parse(fs.readFileSync(path.join(modules, name, 'package.json'), 'utf8')).version; } catch { return null; } };
const { dependencies } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const outdated = Object.entries(dependencies).filter(([name, version]) => installed(name) !== version).map(([name]) => name);
if (outdated.length || (why && !installed('vite'))) {
  if (outdated.length) console.log(`安裝伺服器套件：${outdated.join('、')}`);
  if (!run(['ci', ...(why || installed('vite') ? [] : ['--omit=dev']), '--no-audit', '--no-fund'])) {
    console.error('npm ci 失敗，無法啟動；請檢查網路後再執行 npm start');
    process.exit(1);
  }
}
if (why && !run(['run', 'web:build'])) {
  console.error('網頁建置失敗，無法啟動。請看上面的錯誤訊息');
  process.exit(1);
}
