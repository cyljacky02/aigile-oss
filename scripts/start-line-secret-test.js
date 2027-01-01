// Synthetic credentials only; this test never opens agent token files.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startLine } from '../src/ai/start-line.ts';

const marker = 'https://example.test/api/setup/agent.SYNTHETIC_SECRET';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-start-argv-'));
try {
  const dir = path.join(work, '.aigile', 'watcher');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'aigile-start.mjs'),
    `import fs from 'node:fs';
    import { spawnSync } from 'node:child_process';
    const secret = process.env.AIGILE_SETUP_URL;
    const result = process.platform === 'win32'
      ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          "$p=(Get-CimInstance Win32_Process -Filter 'ProcessId = " + process.ppid + "').CommandLine; if (!$p -or $p.Contains($env:AIGILE_SETUP_URL)) { exit 9 }"], { stdio:'ignore' })
      : spawnSync('ps', ['-p', String(process.ppid), '-o', 'command='], { encoding:'utf8' });
    const parentClear = process.platform === 'win32' ? result.status === 0 : result.status === 0 && !result.stdout.includes(secret);
    fs.writeFileSync('observed.json', JSON.stringify({ argv: process.argv, received: secret === ${JSON.stringify(marker)}, parentClear, stdinTty: !!process.stdin.isTTY }));`,
  );
  const digest = createHash('sha256').update(fs.readFileSync(path.join(dir, 'aigile-start.mjs'))).digest('hex');
  const line = startLine('https://example.test', 'PG_TEST', marker, 'codex', 'mcp', digest);
  const match = /^AIGILE_SETUP_URL='([^']+)' node -e "([^"]+)"$/.exec(line);
  assert.ok(match, 'bootstrap passes the link via the shell environment');
  assert.equal(match[1], marker);
  assert.ok(!match[2].includes(marker), 'bootstrap argv must not contain the setup link');
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', match[2]], { cwd: work, env: { ...process.env, AIGILE_SETUP_URL: marker }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', x => { out += x; });
    child.stderr.on('data', x => { out += x; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, out }));
    child.stdin.end();
  });
  assert.equal(result.code, 0, result.out);
  const observed = JSON.parse(fs.readFileSync(path.join(work, 'observed.json'), 'utf8'));
  assert.equal(observed.received, true);
  assert.equal(observed.parentClear, true, 'bootstrap process command line must not contain the setup link');
  assert.ok(observed.argv.every(arg => !arg.includes(marker)), 'starter argv must not contain the setup link');
  assert.ok(!result.out.includes(marker), 'the link is not printed');
  // Execute through an existing shell fed on stdin, as when the user pastes the line.
  fs.unlinkSync(path.join(work, 'observed.json'));
  const shells = process.platform === 'win32'
    ? [['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], 'powershell'], ['cmd.exe', ['/d', '/q'], 'cmd']]
    : [['/bin/sh', ['-s'], 'bash']];
  for (const [shell, shellArgs, kind] of shells) {
    const shellLine = startLine('https://example.test', 'PG_TEST', marker, 'codex', 'mcp', digest, kind);
    const shellResult = await new Promise((resolve, reject) => {
      const child = spawn(shell, shellArgs, { cwd: work, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', x => { out += x; });
      child.stderr.on('data', x => { out += x; });
      child.on('error', reject);
      child.on('close', code => resolve({ code, out }));
      child.stdin.end(shellLine + '\n');
    });
    assert.equal(shellResult.code, 0, shellResult.out);
    const shellObserved = JSON.parse(fs.readFileSync(path.join(work, 'observed.json'), 'utf8'));
    assert.equal(shellObserved.received, true);
    assert.equal(shellObserved.parentClear, true, `${shell} bootstrap argv must not contain the link`);
    assert.ok(shellObserved.argv.every(arg => !arg.includes(marker)), `${shell} starter argv must not contain the link`);
    fs.unlinkSync(path.join(work, 'observed.json'));
  }
  // A cached pre-update starter must be replaced before it receives the new env input.
  const starterPath = path.join(dir, 'aigile-start.mjs');
  const expectedStarter = fs.readFileSync(starterPath);
  fs.writeFileSync(starterPath, 'process.exit(72)');
  const server = createServer((_req, res) => res.end(expectedStarter));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const updated = startLine(base, 'PG_TEST', marker, 'codex', 'mcp', digest);
    const updatedCode = /^AIGILE_SETUP_URL='[^']+' node -e "([^"]+)"$/.exec(updated)?.[1];
    assert.ok(updatedCode);
    const updateResult = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', updatedCode], { cwd: work, env: { ...process.env, AIGILE_SETUP_URL: marker }, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', x => { out += x; });
      child.stderr.on('data', x => { out += x; });
      child.on('error', reject);
      child.on('close', code => resolve({ code, out }));
      child.stdin.end();
    });
    assert.equal(updateResult.code, 0, updateResult.out);
    assert.equal(JSON.parse(fs.readFileSync(path.join(work, 'observed.json'), 'utf8')).received, true);
    assert.equal(createHash('sha256').update(fs.readFileSync(starterPath)).digest('hex'), digest);
    // A newer compatible cached starter can restart when the old bootstrap URL is offline.
    fs.writeFileSync(starterPath, Buffer.concat([expectedStarter, Buffer.from('\n// delete process.env.AIGILE_SETUP_URL\n')]));
    fs.unlinkSync(path.join(work, 'observed.json'));
    const offline = startLine('http://127.0.0.1:1', 'PG_TEST', marker, 'codex', 'mcp', digest);
    const offlineCode = /^AIGILE_SETUP_URL='[^']+' node -e "([^"]+)"$/.exec(offline)?.[1];
    const cached = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', offlineCode], { cwd: work, env: { ...process.env, AIGILE_SETUP_URL: marker }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', x => { out += x; });
      child.stderr.on('data', x => { out += x; });
      child.on('error', reject);
      child.on('close', code => resolve({ code, out }));
    });
    assert.equal(cached.code, 0, cached.out);
    assert.equal(JSON.parse(fs.readFileSync(path.join(work, 'observed.json'), 'utf8')).received, true);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  // Invalid non-secret parameters make the legacy parser stop before it reads any agent files.
  const legacy = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve('public/aigile-start.mjs'), '--setup', marker], {
      cwd: work,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', x => { out += x; });
    child.stderr.on('data', x => { out += x; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, out }));
  });
  assert.notEqual(legacy.code, 0);
  assert.match(legacy.out, /警告：--setup/);
  assert.ok(!legacy.out.includes(marker));
  console.log('start-line-secret-test: passed');
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
