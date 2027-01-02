import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-version-guard-'));
const git = (...args) => execFileSync('git', ['-C', tmp, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'core.autocrlf=false', ...args], { stdio: 'pipe', encoding: 'utf8' }).trim();
const put = (name, value) => { const f = path.join(tmp, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, value); };
try {
  git('init', '-q');
  put('packages/aigile-launcher/scripts/pack-runtime.mjs', 'const files = ["watcher.mjs"];\n');
  put('packages/aigile-launcher/package.json', '{"version":"1.4.2"}');
  put('public/watcher.mjs', '// original\n');
  git('add', '.'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  const event = path.join(tmp, 'event.json');
  fs.writeFileSync(event, JSON.stringify({ before: base }));
  const guard = fileURLToPath(new URL('./launcher-version-guard.mjs', import.meta.url));
  const run = () => spawnSync(process.execPath, [guard], { cwd: tmp, encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_PATH: event } });
  assert.equal(run().status, 0);
  put('public/watcher.mjs', '// changed\n'); git('add', '.'); git('commit', '-qm', 'changed');
  const bad = run(); assert.notEqual(bad.status, 0); assert.match(bad.stderr, /not increased/);
  // A bundled script waiting for an npm release may keep the version, but only the listed one, and never the launcher itself
  const list = scripts => put('packages/aigile-launcher/unpublished.json', JSON.stringify({ scripts }));
  list(['public/other.mjs']); git('add', '.'); git('commit', '-qm', 'other listed'); assert.notEqual(run().status, 0, 'only listed scripts are exempt');
  list(['public/watcher.mjs', 'packages/aigile-launcher/src/core.js']); git('add', '.'); git('commit', '-qm', 'listed');
  const listed = run(); assert.equal(listed.status, 0, listed.stderr);
  put('packages/aigile-launcher/src/core.js', '// launcher\n'); git('add', '.'); git('commit', '-qm', 'launcher');
  const launcher = run(); assert.notEqual(launcher.status, 0, 'launcher code cannot be exempted'); assert.match(launcher.stderr, /src\/core\.js/);
  put('packages/aigile-launcher/package.json', '{"version":"1.4.3"}'); git('add', '.'); git('commit', '-qm', 'bump');
  const good = run(); assert.equal(good.status, 0, good.stderr);

  // On a computer, without a GitHub event
  const local = (...args) => { const env = { ...process.env }; delete env.GITHUB_EVENT_PATH; return spawnSync(process.execPath, [guard, ...args], { cwd: tmp, encoding: 'utf8', env }); };
  git('tag', 'v1.0.0'); git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  put('README.md', 'x'); git('add', '.'); git('commit', '-qm', 'docs'); assert.equal(local().status, 0);
  put('packages/aigile-launcher/src/core.js', '// not committed\n'); const early = local(); assert.notEqual(early.status, 0, 'changes that are not committed count'); assert.match(early.stderr, /src\/core\.js/);
  git('add', '.'); git('commit', '-qm', 'launcher again'); assert.notEqual(local().status, 0, 'on a branch: compared with main');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD'); const onMain = local(); assert.notEqual(onMain.status, 0, 'on main: compared with the last release'); assert.match(onMain.stderr, /1\.4\.3 -> 1\.4\.3/);
  assert.notEqual(local('v1.0.0').status, 0); assert.equal(local('HEAD').status, 0); assert.notEqual(local('nope').status, 0, 'an unknown name is an error, not a pass');
  put('packages/aigile-launcher/package.json', '{"version":"1.4.4"}'); assert.equal(local().status, 0);
  console.log('launcher-version-guard-test: passed');
} finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
