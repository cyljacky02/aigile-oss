// 啟動與升級：伺服器要用的套件（package.json 的 dependencies）與 .ts 檔
// 1. 沒裝套件直接 node server.js：說清楚怎麼裝，不丟一長串錯誤
// 2. npm start 前的 ensure-web：套件沒裝或版本不對（從舊版 git pull 上來）就自動裝，裝好的不重裝
// 3. Node 22.13–22.17 不會直接執行 .ts：ts-loader.js 補上後照常啟動（用關掉內建支援的 Node 模擬）
// 用法：node scripts/runtime-deps-test.js（用假的 npm，不連網路）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freePort } from './browser-kit.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-runtime-deps-'));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

try {
  // ---------- 1. 沒裝套件 ----------
  const bare = path.join(temp, 'bare');
  for (const f of ['server.js', 'src', 'package.json', 'scripts/release-data.mjs', 'scripts/script-hashes.mjs']) fs.cpSync(path.join(ROOT, f), path.join(bare, f), { recursive: true });
  const r = spawnSync(process.execPath, ['server.js'], { cwd: bare, encoding: 'utf8', env: { ...process.env, NODE_PATH: '' } });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /缺少執行需要的套件，請先執行 npm ci --omit=dev/);
  assert.doesNotMatch(r.stderr, /node:internal/, '不印程式內部的錯誤位置');

  // ---------- 2. ensure-web ----------
  const site = path.join(temp, 'site'), bin = path.join(temp, 'bin'), log = path.join(temp, 'npm.log');
  write(path.join(site, 'package.json'), JSON.stringify({ dependencies: pkg.dependencies }));
  fs.cpSync(path.join(ROOT, 'scripts/ensure-web.mjs'), path.join(site, 'scripts/ensure-web.mjs'));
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

  // ---------- 3. 沒有內建 .ts 支援的 Node ----------
  const flag = ['--no-experimental-strip-types', '--no-strip-types'].find(f => spawnSync(process.execPath, [f, '-e', '0']).status === 0);
  const noTs = [flag, '-p', 'process.features.typescript'];
  assert.equal(spawnSync(process.execPath, noTs, { encoding: 'utf8' }).stdout.trim(), 'false', '模擬舊版 Node');
  for (const f of ['docs', 'migrations', 'public']) fs.cpSync(path.join(ROOT, f), path.join(bare, f), { recursive: true });
  write(path.join(bare, 'dist/index.html'), '<!doctype html>'); // 不用先建置網頁
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(bare, 'node_modules'), 'junction');
  const port = await freePort();
  const server = spawn(process.execPath, [flag, 'server.js', '-p', String(port), '--host', '127.0.0.1'], { cwd: bare, stdio: 'pipe', env: { ...process.env, DATA_DIR: path.join(temp, 'data'), AIGILE_TEST_PROJECTS: '1', AIGILE_TEST_PG_URL: '', DATABASE_URL: '' } });
  const closed = new Promise(resolve => server.on('close', resolve));
  let out = ''; for (const s of [server.stdout, server.stderr]) s.on('data', d => { out += d; });
  try {
    const url = `http://127.0.0.1:${port}/api/audit-log`;
    let status = 0;
    for (let i = 0; i < 100 && !status && server.exitCode === null; i++) status = await fetch(url).then(x => x.status, () => new Promise(resolve => setTimeout(() => resolve(0), 100)));
    assert.equal(status, 401, 'TypeScript 寫的 API 有回應\n' + out);
  } finally { server.kill(); await closed; }
  console.log('runtime-deps-test：全部通過（缺套件的提示、npm start 自動安裝、舊版 Node 執行 .ts）');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
