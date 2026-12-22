import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgDir = fileURLToPath(new URL('../packages/aigile-launcher', import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));

const core = fs.readFileSync(new URL('../src/core.js', import.meta.url), 'utf8');
const react = fs.readFileSync(new URL('../web/src/features/my-ai/tools.ts', import.meta.url), 'utf8');
assert.equal(/LAUNCHER_CLI = 'npx --yes aigile-cli@([^']+)'/.exec(react)?.[1], pkg.version, 'React launcher command matches the npm package');
assert.equal(/launcherVersions:\s*\{[^}]*max:\s*'([^']+)'/.exec(core)?.[1], pkg.version, 'health endpoint accepts the npm version');

assert.equal(typeof pkg.bin, 'object');
assert.ok(pkg.bin && !Array.isArray(pkg.bin), 'bin must be an object map');
assert.equal(pkg.bin['aigile-launcher'], 'bin/aigile-launcher.mjs');
assert.equal(pkg.bin['aigile-cli'], 'bin/aigile-launcher.mjs');

for (const [cmd, target] of Object.entries(pkg.bin)) {
  assert.equal(typeof target, 'string', `${cmd} bin path must be a string`);
  assert.ok(target.length > 0, `${cmd} bin path must not be empty`);
  assert.ok(!target.startsWith('./') && !target.startsWith('/') && !target.startsWith('..'),
    `${cmd} bin path "${target}" must be normalized without leading "./" for npm 11`);
  const resolved = path.resolve(pkgDir, target);
  assert.ok(resolved.startsWith(pkgDir + path.sep), `${cmd} bin path escapes package directory`);
  assert.ok(fs.existsSync(resolved) && fs.statSync(resolved).isFile(), `${cmd} target missing: ${target}`);
}

console.log('launcher-package-test: passed');
