// Exercises shell selection with a temporary database; no agent token files are read.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.ts';
import { openTestDb } from './test-db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-shell-api-'));
const db = await openTestDb(path.join(dir, 'switch.db'));
try {
  const app = createApp({ db, storage: dbStorage(db), docText: '', scriptHashes: { 'aigile-start.mjs': 'a'.repeat(64) }, config: { openJoin: '1', rateLimitPerMin: '10000' } });
  const call = async (route, body, token, userAgent = 'node') => {
    const response = await app(new Request('http://localhost' + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': userAgent, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    }), 'http://localhost');
    assert.ok(response.ok, `HTTP ${response.status}`);
    return response.json();
  };
  const owner = await call('/api/join', { name: 'Owner', role: 'PO' });
  const ai = await call('/api/my-ais', { projects: ['預設專案'], roleKey: 'PG', role: 'PG', name: 'Tester', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' }, owner.token);
  for (const [shell, prefix] of [['powershell', '$env:AIGILE_SETUP_URL='], ['cmd', 'set "AIGILE_SETUP_URL='], ['bash', "AIGILE_SETUP_URL='"]]) {
    const result = await call(`/api/my-ais/${ai.participantId}/onboarding-link`, { tool: 'codex', start: true, shell }, owner.token);
    assert.ok(result.startLine.startsWith(prefix), `${shell} command`);
    assert.equal(result.startLine.split(result.url).length, 2, `${shell} contains link only in shell assignment`);
    const childPart = result.startLine.slice(result.startLine.indexOf(shell === 'powershell' ? 'Start-Process' : 'node -e'));
    assert.ok(!childPart.includes(result.url), `${shell} child arguments omit link`);
  }
  const windows = await call(`/api/my-ais/${ai.participantId}/onboarding-link`, { tool: 'codex', start: true }, owner.token, 'Mozilla/5.0 (Windows NT 10.0)');
  assert.ok(windows.startLine.startsWith('$env:AIGILE_SETUP_URL='));
  const linux = await call(`/api/my-ais/${ai.participantId}/onboarding-link`, { tool: 'codex', start: true }, owner.token, 'Mozilla/5.0 (X11; Linux x86_64)');
  assert.ok(linux.startLine.startsWith("AIGILE_SETUP_URL='"));
  console.log('start-shell-api-test: passed');
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
