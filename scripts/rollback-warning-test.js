import './test-home.mjs';
import assert from 'node:assert/strict';
import { startKit } from './browser-kit.js';
import { backOf } from '../src/flow/state/flow-back.ts';
import { health } from '../src/flow/settings/flow-health.ts';
import { parse } from '../src/flow/text/flow-text-parse.ts';

const lines = [
  { id: 'approve', text: '@昱志 同意' },
  { id: 'back', text: '不同意就退回 前一步' },
];
const parsed = parse(lines, { people: [{ id: 'lead', kind: 'human', name: '昱志' }], steps: [], action: 'custom' });
assert.equal(parsed.back.max, null);
assert.deepEqual(parsed.warnings, []);
assert.deepEqual(parsed.problems, []);

const step = (id, dependsOn, pass = [], back) => ({
  id, name: id, dependsOn, version: 2, when: 'always', conditions: { before: [], pass, ...(back ? { back } : {}) },
});
const approval = [{ id: 'approve', type: 'approve', who: [{ id: 'lead', kind: 'person' }] }];
const release = step('發 npm', ['準備'], approval, { to: '準備', max: null });
assert.equal(backOf(release).max, null);
assert.deepEqual(health({ steps: [step('準備', []), release] }), []);
const wrongTarget = step('發 npm', [], approval, { to: '準備', max: null });
assert.deepEqual(health({ steps: [wrongTarget, step('準備', ['發 npm'])] }).map(w => w.code), ['backToLater']);

const kit = await startKit('rollback');
try {
  const { call, get, sql } = kit;
  const ok = r => {
    assert.ok(r.status < 300, `${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  const lead = ok(await call(null, '/api/join', 'POST', { name: '昱志', role: 'PO' }));
  const project = ok(await call(lead.token, '/api/projects')).items[0].id;
  const base = '/api/projects/' + encodeURIComponent(project);
  ok(await call(lead.token, base + '/flow-v2', 'PUT', { on: true }));
  const key = `flowAi:${project}:${lead.participant.participantId}`;
  const original = ['「發 npm」退回沒寫最多幾次，可能一直來回', '找不到要接的流程「下一段」'];
  const saved = { id: 'old-session', turns: 1, tokens: 0, messages: [
    { from: 'ai', text: '排好了', proposal: { steps: [release], warnings: original } },
  ] };
  sql('INSERT INTO app_settings (key, value) VALUES (?, ?)', key, JSON.stringify(saved));
  const { session } = ok(await call(lead.token, base + '/flow-ai'));
  assert.deepEqual(session.messages[0].proposal.warnings, [original[1]]);
  assert.equal(get('SELECT value FROM app_settings WHERE key = ?', key).value, JSON.stringify(saved), '讀取歷史提案不改資料');
  console.log('流程提示測試通過');
} finally {
  await kit.stop();
}
