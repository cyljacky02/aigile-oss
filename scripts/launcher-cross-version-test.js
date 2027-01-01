// Set AIGILE_CLI_145_DIR to a clean checkout's packages/aigile-launcher at 1.4.5.
// Uses a temporary database and synthetic credentials; no agent token files are read.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { createApp } from '../src/core.ts';
import { dbStorage } from '../src/storage-db.ts';
import { openTestDb } from './test-db.js';
import { main as newMain } from '../packages/aigile-launcher/src/launcher-core.js';

const oldDir = process.env.AIGILE_CLI_145_DIR;
if (!oldDir) {
  console.log('launcher-cross-version-test: skipped (set AIGILE_CLI_145_DIR to 1.4.5 checkout)');
  process.exit(0);
}
const oldPkg = JSON.parse(fs.readFileSync(path.join(oldDir, 'package.json'), 'utf8'));
assert.equal(oldPkg.version, '1.4.5');
const { main: oldMain } = await import(pathToFileURL(path.join(oldDir, 'src', 'launcher-core.js')).href);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-cross-cli-'));
const before = process.cwd();
const db = await openTestDb(path.join(dir, 'switch.db'));
try {
  process.chdir(dir);
  const base = 'http://localhost';
  const app = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '10000' } });
  const fetchFn = async (url, options = {}) => app(new Request(url, options), base);
  const post = async (route, body, token) => {
    const r = await fetchFn(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    assert.ok(r.ok, `HTTP ${r.status}`);
    return r.json();
  };
  const owner = await post('/api/join', { name: 'Owner', role: 'PO' });
  const envFor = name => ({ ...process.env, AIGILE_LAUNCHER_HOME: path.join(dir, name), AIGILE_LAUNCHER_AUTOSTART_DIR: path.join(dir, name + '-autostart'), AIGILE_LAUNCHER_NO_LAUNCHCTL: '1', AIGILE_LAUNCHER_MACHINE_ID: name });
  const oldOtp = (await post('/api/launcher/otp', {}, owner.token)).otp;
  assert.equal(await oldMain([base, '--otp', oldOtp, '--no-daemon'], { env: envFor('old'), fetchFn }), 0);
  const newOtp = (await post('/api/launcher/otp', {}, owner.token)).otp;
  assert.equal(await newMain([base, '--otp-stdin', '--no-daemon'], { env: envFor('new'), fetchFn, stdin: Readable.from([newOtp + '\n']) }), 0);
  const oldStyleOtp = (await post('/api/launcher/otp', {}, owner.token)).otp;
  const warnings = [], warn = console.warn;
  console.warn = text => warnings.push(String(text));
  try {
    assert.equal(await newMain([base, '--otp', oldStyleOtp, '--no-daemon'], { env: envFor('legacy-command'), fetchFn }), 0);
  } finally { console.warn = warn; }
  assert.ok(warnings.some(w => w.includes('--otp') && w.includes('警告')));
  console.log('launcher-cross-version-test: passed (1.4.5 and current CLI against current API)');
} finally {
  process.chdir(before);
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
