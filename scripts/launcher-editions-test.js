// npm 包放兩份接入腳本。打包只收已提交、已在 origin/main 的內容並記來源；啟動時照站台網址選一份；
// 專給站台的那份跟站台雜湊對不上就停、不寫檔；開源那份對不上照用、提醒一行
import './test-home.mjs';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { HASHED_SCRIPTS } from './script-hashes.mjs';

const here = fileURLToPath(new URL('..', import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-editions-')));
const sha = b => createHash('sha256').update(b).digest('hex');
const NAMES = ['aigile-start.mjs', 'aigile-setup.mjs', 'watcher.mjs', 'aigile-wait.mjs', 'aigile-codex.mjs', 'aigile-codex-ui.mjs', 'aigile-antigravity.mjs', 'aigile-hook.mjs', 'aigile-opencode.mjs', 'aigile-mcp.mjs', 'poll.mjs', 'aigile-review.mjs', 'aigile-project-rules.mjs', 'aigile-doctor.mjs', 'aigile-tool-approvals.mjs'];
const SITE = 'https://site.example';
const git = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'core.autocrlf=false', ...a], { stdio: 'pipe' }).toString().trim();

// 假的程式庫：origin（bare）＋工作區，public/ 用這個程式庫的真腳本，第一支加一行分得出是哪一版
function repo(name) {
  const origin = path.join(tmp, name + '.git'), dir = path.join(tmp, name);
  execFileSync('git', ['init', '--quiet', '--bare', origin]);
  execFileSync('git', ['init', '--quiet', dir]);
  git(dir, 'checkout', '--quiet', '-b', 'main');
  fs.mkdirSync(path.join(dir, 'public'));
  for (const n of NAMES) fs.writeFileSync(path.join(dir, 'public', n), fs.readFileSync(path.join(here, 'public', n), 'utf8').replace(/\r\n/g, '\n') + (n === 'watcher.mjs' ? `// ${name}\n` : ''));
  git(dir, 'add', '.'); git(dir, 'commit', '--quiet', '-m', name);
  git(dir, 'remote', 'add', 'origin', origin); git(dir, 'push', '--quiet', 'origin', 'main');
  return dir;
}
const site = repo('site'), oss = repo('oss');

// 套件放在自己的假程式庫裡跑，不動這個程式庫的 runtime/
const pkg = path.join(tmp, 'work', 'packages', 'aigile-launcher');
fs.cpSync(path.join(here, 'packages', 'aigile-launcher'), pkg, { recursive: true, filter: p => !/[\\/]runtime([\\/]|$)/.test(p) });
fs.cpSync(path.join(here, 'public'), path.join(tmp, 'work', 'public'), { recursive: true });
// 打包清單從程式庫的 src/agent-scripts.ts 讀
const scriptList = dir => { fs.mkdirSync(path.join(dir, 'src'), { recursive: true }); for (const f of ['agent-scripts.js', 'agent-scripts.ts']) fs.copyFileSync(path.join(here, 'src', f), path.join(dir, 'src', f)); fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}'); };
scriptList(path.join(tmp, 'work'));
const pack = (env, ...args) => spawnSync(process.execPath, [path.join(pkg, 'scripts', 'pack-runtime.mjs'), ...args], { encoding: 'utf8', env: { ...process.env, AIGILE_PACK_SITE: '', AIGILE_PACK_SITE_BASE: '', AIGILE_PACK_OSS: '', ...env } });
const full = { AIGILE_PACK_SITE: site, AIGILE_PACK_SITE_BASE: SITE, AIGILE_PACK_OSS: oss };

// 1. 沒有來源程式庫、雙版只給一個、填同一個或網址格式錯時停止。
assert.equal(pack({}).status, 1, '非 git 工作區不能打正式開源包');
assert.equal(pack({ ...full, AIGILE_PACK_OSS: '' }).status, 1, '只給一個不能打包');
assert.equal(pack({ ...full, AIGILE_PACK_OSS: site }).status, 1, '兩個填同一個不能打包');
assert.equal(pack({ ...full, AIGILE_PACK_SITE_BASE: SITE + '/' }).status, 1, '網址帶斜線要停');

// 2. 有沒提交的修改、commit 不在 origin/main → 停
fs.appendFileSync(path.join(oss, 'public', 'watcher.mjs'), '// dirty\n');
const dirty = pack(full);
assert.equal(dirty.status, 1); assert.match(dirty.stderr, /沒提交的修改/);
git(oss, 'commit', '--quiet', '-am', 'not pushed');
const ahead = pack(full);
assert.equal(ahead.status, 1); assert.match(ahead.stderr, /不在 origin\/main/);
git(oss, 'push', '--quiet', 'origin', 'main');
git(oss, 'checkout', '--quiet', '--detach', 'HEAD^');
const stale = pack(full);
assert.equal(stale.status, 1); assert.match(stale.stderr, /接入腳本與目前 origin\/main 不同/);
git(oss, 'checkout', '--quiet', 'main');

// 3. 正常打包：兩份內容與雜湊對得上、記了來源 commit
const ok = pack(full);
assert.equal(ok.status, 0, ok.stderr);
const root = path.join(pkg, 'runtime');
// 實際 npm 發行清單必須包含伺服器可要求的所有腳本（含 setup 與 extras）。
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const manifestResult = spawnSync(npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], {
  cwd: pkg, encoding: 'utf8', shell: process.platform === 'win32',
  env: { ...process.env, npm_config_cache: path.join(tmp, 'npm-cache') },
});
assert.equal(manifestResult.status, 0, manifestResult.stderr);
const manifest = new Set(JSON.parse(manifestResult.stdout)[0].files.map(f => f.path));
for (const edition of ['site', 'oss']) for (const name of HASHED_SCRIPTS) {
  assert.ok(manifest.has(`runtime/${edition}/${name}`), `${edition} npm manifest missing ${name}`);
}
for (const [ed, dir, base] of [['site', site, SITE], ['oss', oss, '']]) {
  const e = JSON.parse(fs.readFileSync(path.join(root, ed, 'edition.json'), 'utf8'));
  assert.equal(e.commit, git(dir, 'rev-parse', 'HEAD')); assert.equal(e.base, base);
  assert.deepEqual(Object.keys(e.files).sort(), [...NAMES].sort());
  for (const n of NAMES) {
    assert.equal(sha(fs.readFileSync(path.join(root, ed, n))), e.files[n], n);
    assert.equal(e.files[n], sha(execFileSync('git', ['-C', dir, 'show', 'HEAD:public/' + n])), n);
  }
}
assert.notEqual(fs.readFileSync(path.join(root, 'site', 'watcher.mjs'), 'utf8'), fs.readFileSync(path.join(root, 'oss', 'watcher.mjs'), 'utf8'));

// 4. 照網址選
const { bundledDir } = await import(new URL('../packages/aigile-launcher/src/launcher-core.js', import.meta.url));
assert.equal(bundledDir(SITE, root), path.join(root, 'site'));
assert.equal(bundledDir(SITE + '/', root), path.join(root, 'site'));
for (const b of ['https://other.example', SITE + '.evil.example', 'http://site.example', '', undefined]) assert.equal(bundledDir(b, root), path.join(root, 'oss'), String(b));

// 5. 接入檢查：假站台
let want = {};
const server = http.createServer((req, res) => {
  const body = req.url === '/api/mcp' ? { jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'aigile_me' }] } }
    : req.url === '/api/me' ? { memberType: 'ai', name: 'T', participantId: 'p_t', projects: [] }
    : req.url === '/api/me/watcher-env' ? { agent: 'PG_TEST', env: '', ...want } : {};
  res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body));
}).listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
const run = async (edition, tool = 'other', extraEnv = {}) => {
  const cwd = fs.mkdtempSync(path.join(tmp, 'ws-'));
  fs.mkdirSync(path.join(cwd, '.aigile', 'PG_TEST'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.aigile', 'PG_TEST', '.token'), 'fixture-token');
  const old = path.join(cwd, '.aigile', 'watcher', 'watcher.mjs');
  fs.mkdirSync(path.dirname(old)); fs.writeFileSync(old, '// old\n');
  const r = await new Promise(done => execFile(process.execPath, [path.join(root, edition, 'aigile-setup.mjs'), '--bundled', '--agent', 'PG_TEST', '--base', base, '--tool', tool], { cwd, env: { ...process.env, AIGILE_TOKEN: '', AIGILE_TOKEN_PG_TEST: '', ...extraEnv } }, (err, stdout) => done({ code: err?.code || 0, stdout })));
  return { ...r, watcher: fs.readFileSync(old, 'utf8'), names: fs.readdirSync(path.dirname(old)) };
};
const hashes = ed => JSON.parse(fs.readFileSync(path.join(root, ed, 'edition.json'), 'utf8')).files;
const cfgOf = ed => { const { 'aigile-setup.mjs': setup, 'poll.mjs': poll, 'aigile-review.mjs': review, 'aigile-project-rules.mjs': rules, ...files } = hashes(ed); return { files, setup, poll, extras: { 'aigile-review.mjs': review, 'aigile-project-rules.mjs': rules, 'aigile-mcp.mjs': files['aigile-mcp.mjs'] } }; };

want = cfgOf('site');
const same = await run('site');
assert.equal(same.code, 0, same.stdout); assert.doesNotMatch(same.stdout, /跟站台/); assert.match(same.watcher, /\/\/ site\n$/);

// CLI 內建版本也要安裝限定於 Aigile 的 Codex 工具設定，家目錄與 Codex 都用測試替身。
const codexHome = path.join(tmp, 'isolated-codex');
const isolatedHome = path.join(tmp, 'isolated-home');
fs.mkdirSync(codexHome); fs.mkdirSync(isolatedHome);
const codex = await run('site', 'codex', { CODEX_HOME: codexHome, AIGILE_HOME: isolatedHome,
  AIGILE_CODEX_BIN: path.join(here, 'scripts', 'fake-codex.mjs') });
assert.equal(codex.code, 0, codex.stdout);
const codexConfig = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
assert.match(codexConfig, /\[mcp_servers\.aigile\.tools\.aigile_me\]\s*approval_mode = "approve"/);
assert.match(codexConfig, /\[mcp_servers\.aigile\.tools\.aigile_step_report\]\s*approval_mode = "approve"/);
assert.doesNotMatch(codexConfig, /mcp_servers\.aigile\.tools\.aigile_review_diff/);
assert.doesNotMatch(codexConfig, /(?:^|\n)\s*approval_policy\s*=/);
const customConfig = codexConfig.replace('[mcp_servers.aigile.tools.aigile_me]\napproval_mode = "approve"', '[mcp_servers.aigile.tools.aigile_me]\napproval_mode = "prompt"') + '\n[mcp_servers.other]\ncommand = "other"\n';
fs.writeFileSync(path.join(codexHome, 'config.toml'), customConfig);
const again = await run('site', 'codex', { CODEX_HOME: codexHome, AIGILE_HOME: isolatedHome,
  AIGILE_CODEX_BIN: path.join(here, 'scripts', 'fake-codex.mjs') });
assert.equal(again.code, 0, again.stdout);
assert.equal(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), customConfig, '既有逐工具選擇與其他 MCP 設定要保留');

// 每一類（一般腳本、接入檢查自己、選用、輪詢工具）只要一支不同，專給站台的那份都停、不寫檔
for (const [label, change] of [
  ['watcher.mjs', c => { c.files['watcher.mjs'] = '0'.repeat(64); }],
  ['aigile-setup.mjs', c => { c.setup = '0'.repeat(64); }],
  ['aigile-review.mjs', c => { c.extras['aigile-review.mjs'] = '0'.repeat(64); }],
  ['poll.mjs', c => { c.poll = '0'.repeat(64); }],
]) {
  want = cfgOf('site'); change(want);
  const bad = await run('site');
  assert.notEqual(bad.code, 0, label); assert.match(bad.stdout, /請更新 Aigile CLI/); assert.ok(bad.stdout.includes(label), bad.stdout);
  assert.equal(bad.watcher, '// old\n', label + ' 不同時不能寫檔'); assert.deepEqual(bad.names, ['watcher.mjs']);
}

want = cfgOf('site');
const other = await run('oss');
assert.equal(other.code, 0, other.stdout); assert.match(other.stdout, /! CLI 內建的接入腳本跟站台的版本不同（watcher\.mjs）/);
assert.match(other.watcher, /\/\/ oss\n/);

// 6. 本機測試用 --dev：只有開源那份、不能當發布
assert.equal(pack({}, '--dev').status, 0);
assert.deepEqual(fs.readdirSync(root), ['oss']);
assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'oss', 'edition.json'), 'utf8')).commit, '');
assert.equal(bundledDir(SITE, root), path.join(root, 'oss'));

// 獨立開源發行從當前程式庫取已進 main 的內容，仍保留 edition.json。
const standalone = path.join(oss, 'packages', 'aigile-launcher');
scriptList(oss);
fs.cpSync(pkg, standalone, { recursive: true, filter: p => !/[\\/]runtime([\\/]|$)/.test(p) });
const standalonePack = spawnSync(process.execPath, [path.join(standalone, 'scripts', 'pack-runtime.mjs')], {
  encoding: 'utf8', env: { ...process.env, AIGILE_PACK_SITE: '', AIGILE_PACK_SITE_BASE: '', AIGILE_PACK_OSS: '' },
});
assert.equal(standalonePack.status, 0, standalonePack.stderr);
const standaloneRuntime = path.join(standalone, 'runtime');
assert.deepEqual(fs.readdirSync(standaloneRuntime), ['oss']);
const standaloneEdition = JSON.parse(fs.readFileSync(path.join(standaloneRuntime, 'oss', 'edition.json'), 'utf8'));
assert.equal(standaloneEdition.commit, git(oss, 'rev-parse', 'HEAD'));
assert.equal(standaloneEdition.files['aigile-project-rules.mjs'], sha(execFileSync('git', ['-C', oss, 'show', 'HEAD:public/aigile-project-rules.mjs'])));

server.close();
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log('launcher-editions-test: passed');
