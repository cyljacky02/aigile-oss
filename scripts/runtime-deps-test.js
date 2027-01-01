// 啟動與升級：伺服器要用的套件（package.json 的 dependencies）與 Node 版本
// 1. 沒裝套件直接 node server.js：說清楚怎麼裝，不丟一長串錯誤
// 2. npm start 前的 ensure-web：套件沒裝或版本不對（從舊版 git pull 上來）就自動裝，裝好的不重裝
// 3. Node 比 package.json 的 engines 舊：一句話說要哪一版，不載入其他程式（真的舊版用 Docker 驗過）
// 用法：node scripts/runtime-deps-test.js（用假的 npm，不連網路）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-runtime-deps-'));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

try {
  // ---------- 1. 沒裝套件 ----------
  const bare = path.join(temp, 'bare');
  for (const f of ['server.js', 'server-main.js', 'src', 'package.json', 'scripts/node-version.mjs', 'scripts/release-data.mjs', 'scripts/script-hashes.mjs']) fs.cpSync(path.join(ROOT, f), path.join(bare, f), { recursive: true });
  const r = spawnSync(process.execPath, ['server.js'], { cwd: bare, encoding: 'utf8', env: { ...process.env, NODE_PATH: '' } });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /缺少執行需要的套件，請先執行 npm ci --omit=dev/);
  assert.doesNotMatch(r.stderr, /node:internal/, '不印程式內部的錯誤位置');

  // ---------- 2. ensure-web ----------
  const site = path.join(temp, 'site'), bin = path.join(temp, 'bin'), log = path.join(temp, 'npm.log');
  write(path.join(site, 'package.json'), JSON.stringify({ dependencies: pkg.dependencies, engines: pkg.engines }));
  for (const f of ['scripts/ensure-web.mjs', 'scripts/node-version.mjs']) fs.cpSync(path.join(ROOT, f), path.join(site, f));
  write(path.join(site, 'web/src/a.ts'), '');
  write(path.join(site, 'dist/index.html'), '');
  write(path.join(bin, 'npm'), `#!/bin/sh\necho "$@" >> "${log}"\n`);
  fs.chmodSync(path.join(bin, 'npm'), 0o755);
  write(path.join(bin, 'npm.cmd'), `@echo %*>> "${log}"\r\n`);
  const pathKey = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH');
  const ensure = (env = {}) => {
    fs.rmSync(log, { force: true });
    const out = spawnSync(process.execPath, ['scripts/ensure-web.mjs'], { cwd: site, encoding: 'utf8', env: { ...process.env, AIGILE_SKIP_BUILD: '', [pathKey]: bin + path.delimiter + process.env[pathKey], ...env } });
    assert.equal(out.status, 0, out.stdout + out.stderr);
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split(/\r?\n/).map(l => l.trim()) : [];
  };
  const install = (name, version) => write(path.join(site, 'node_modules', name, 'package.json'), JSON.stringify({ version }));
  const runtimeOnly = 'ci --omit=dev --no-audit --no-fund', everything = 'ci --no-audit --no-fund';
  assert.deepEqual(ensure(), [runtimeOnly], '網頁已建好、套件沒裝：只裝執行要用的');
  assert.deepEqual(ensure({ AIGILE_SKIP_BUILD: '1' }), [runtimeOnly], '不建置網頁也要有執行套件');
  for (const [name, version] of Object.entries(pkg.dependencies)) install(name, version);
  assert.deepEqual(ensure(), [], '都裝好了就不動');
  install('hono', '0.0.1');
  assert.deepEqual(ensure(), [runtimeOnly], '版本跟 package.json 不一樣就重裝');
  install('vite', '1.0.0');
  assert.deepEqual(ensure(), [everything], '有開發套件的資料夾不拿掉開發套件');
  install('hono', pkg.dependencies.hono);
  fs.rmSync(path.join(site, 'dist'), { recursive: true });
  assert.deepEqual(ensure(), ['run web:build'], '套件齊了只建置網頁');
  fs.rmSync(path.join(site, 'node_modules'), { recursive: true });
  assert.deepEqual(ensure(), [everything, 'run web:build'], '全新 clone：安裝一次再建置');

  // ---------- 3. Node 太舊 ----------
  const tooOld = (dir, file) => {
    write(path.join(dir, 'package.json'), JSON.stringify({ ...pkg, type: 'module', engines: { node: '>=99.1' } }));
    const out = spawnSync(process.execPath, [file], { cwd: dir, encoding: 'utf8', env: { ...process.env, AIGILE_SKIP_BUILD: '1' } });
    assert.equal(out.status, 1);
    assert.match(out.stderr, /^需要 Node\.js 99\.1 以上[^\n]*目前是 [\d.]+[^\n]*\n$/, `${file}：只印一句`);
  };
  tooOld(bare, 'server.js');
  tooOld(site, 'scripts/ensure-web.mjs');
  assert.equal(pkg.engines.node, '>=24.11');
  console.log('runtime-deps-test：全部通過（缺套件的提示、npm start 自動安裝、Node 太舊的提示）');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
