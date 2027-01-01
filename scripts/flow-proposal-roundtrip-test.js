import { mcpDispatch } from '../src/mcp/mcp.ts';
import assert from 'node:assert/strict';
import { flowBrief } from '../src/flow/ai/flow-ai-brief.ts';
import { buildProposal, resolveNext } from '../src/flow/ai/flow-ai-proposal.ts';

const people = [{ id: 'u', name: '成員', kind: 'human' }, { id: 'bot', name: '小程', kind: 'ai' }];
const ctx = { people, humans: new Set(['u']), roles: ['PG'], roleNamesIn: () => ['PG'], newId: () => crypto.randomUUID() };
const draft = [{ name: '路線', kind: 'decision', answers: ['快', '慢'], lines: ['@成員 選', '@小程 直接選'] },
  { name: '提交', kind: 'commit', lines: ['@PG 做', '檢查文件', '要交 版本'] }];
const first = buildProposal({ steps: draft }, ctx);
assert.deepEqual(first.reselect, []);
const [decision, commit] = first.steps;
assert.deepEqual(decision.decision.ai.who, { kind: 'person', id: 'bot' });
decision.decision.ai.waitMin = 45;
commit.text.lines[1].judge = { mode: 'human', human: [{ kind: 'person', id: 'u' }] };
const read = flowBrief(first.steps, people);
assert.deepEqual(read[0].lines, draft[0].lines);
read[1].lines[2] = '要交 測試報告';
const proposed = buildProposal({ steps: read }, { ...ctx, original: first.steps });
assert.deepEqual(proposed.reselect, []);
assert.deepEqual(proposed.steps[0], decision);
assert.deepEqual(proposed.steps[1].text.lines.slice(0, 2), commit.text.lines.slice(0, 2));
// React 編輯器的提案匯入與儲存由 web/e2e/flow-editor-diagram-and-ai.spec.ts 覆蓋。
assert.deepEqual(resolveNext(undefined, { next: { flow: '部署', how: 'join' } }), {});
const stage = { flows: [{ id: 'release', name: '部署' }] };
for (const how of ['pick', 'join']) {
  assert.deepEqual(resolveNext({ flow: '部署', how }, stage), { next: { flowId: 'release', flow: '部署', how: 'pick' } });
}
assert.ok(resolveNext({ flow: '部署', how: 'new' }, stage).warning);
const next = { flow: '部署', how: 'join' };
const dispatch = value => mcpDispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call',
  params: { name: 'aigile_flow_reply', arguments: { project: '平台', op: 'propose', next: value } } },
  { me: { role_key: 'PG' }, flowV2: true, api: async (_method, _path, body) => ({ status: 200, body: body.next }) });
for (const input of [next, JSON.stringify(next)]) {
  const response = await dispatch(input);
  assert.deepEqual(JSON.parse(response.result.content[0].text), next);
}
for (const input of ['null', '{', '[]', '{"how":"join"}']) assert.equal((await dispatch(input)).result.isError, true);
console.log('flow proposal round trip passed');
