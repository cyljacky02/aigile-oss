import assert from 'node:assert/strict';
import { startKit } from './browser-kit.js';

const kit = await startKit('launcher-close-before-ack');
try {
  const ok = r => { assert.ok(r.status < 300, JSON.stringify(r)); return r.body; };
  const owner = ok(await kit.call(null, '/api/join', 'POST', { name: 'Owner', role: 'PO' }));
  const ai = ok(await kit.call(owner.token, '/api/my-ais', 'POST', {
    projects: ['預設專案'], roleKey: 'PG', role: 'PG', name: 'Helper', duties: 't', style: 't', autonomy: 't', mustConfirm: 't', handoff: 't',
  }));
  const otp = ok(await kit.call(owner.token, '/api/launcher/otp', 'POST'));
  const pc = ok(await kit.call(null, '/api/launcher/pair', 'POST', { otp: otp.otp, name: 'PC', platform: 'win32', workspace: 'D:/test' }));
  const now = Date.now();
  kit.sql("INSERT INTO launcher_jobs (id, owner_id, ai_id, launcher_id, agent, folder, tool, status, detail, created_at, updated_at) VALUES (?, ?, ?, ?, 'PG_TEST', 'D:/test', 'codex', 'pending', 'local_confirmed', ?, ?)", 'ljob_early', owner.participant.participantId, ai.participantId, pc.launcherId, now, now);
  ok(await kit.call(pc.token, '/api/launcher/jobs/ljob_early/closed', 'POST'));
  ok(await kit.call(pc.token, '/api/launcher/jobs/ljob_early/ack', 'POST', { status: 'opened' }));
  const state = ok(await kit.call(owner.token, '/api/launcher')).ais[ai.participantId];
  assert.equal(state.running, false, '先收到關窗再收到 opened 也不能顯示正在執行');
  console.log('launcher-close-before-ack-test: passed');
} finally { await kit.stop(); }
