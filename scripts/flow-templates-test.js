// 內建新版流程範本：每個範本、組合與「從其他專案複製」的草稿都要過 validateWorkflow（跟手改存檔同一關）
// 用法：node scripts/flow-templates-test.js
import assert from 'node:assert/strict';
import { FLOW_TEMPLATE_IDS, buildSet, buildTemplate, copyFlows } from '../src/flow/settings/flow-templates.ts';
import { validateWorkflow } from '../src/flow/settings/flow-check.ts';

const roles = new Set(['PO', 'PG', 'UX', 'QA', 'SRE']);
const people = ['p_lead', 'p_pg'];
const ctx = { projectName: '測試', humans: new Set(['p_lead']), members: new Set(people), roles, repositoryUrls: new Set(), families: new Map(), retired: [], ext: null, skillCatalog: null,
  invalid: m => new Error(m) };
const accept = (flows, label) => {
  const out = validateWorkflow({ mode: 'configured', flows, repositories: [] }, ctx);
  assert.equal(out.flows.length, flows.length, label);
  return out;
};

for (const id of FLOW_TEMPLATE_IDS) {
  const t = buildTemplate(id, { roles });
  assert.ok(t.flows.length === 1 && t.flows[0].steps.length >= 2, id);
  accept([{ ...t.flows[0], isDefault: true }], id);
}
// 專案沒有 REL：換成 SRE 並寫在 notes
const dep = buildTemplate('deploy', { roles });
assert.deepEqual(dep.notes, [{ role: 'REL', use: 'SRE' }]);
assert.ok(dep.flows[0].steps.every(s => s.assignee.id === 'SRE'));
const hasRel = buildTemplate('deploy', { roles: new Set([...roles, 'REL']) });
assert.deepEqual(hasRel.notes, []);
// 開發完整＋部屬：開發完成接部屬，第一條是預設
const both = buildSet(['dev-full', 'deploy'], { roles });
assert.equal(both.flows.length, 2);
assert.equal(both.flows[0].isDefault, true);
assert.equal(both.flows[0].after.flowId, both.flows[1].id);
const saved = accept(both.flows, 'set');
assert.equal(saved.flows[0].after.flowId, saved.flows[1].id);
assert.equal(buildSet(['nope'], { roles }).flows.length, 0);
// 兩次套同一個範本流程 id 不同
assert.notEqual(buildTemplate('dev-quick', { roles }).flows[0].id, buildTemplate('dev-quick', { roles }).flows[0].id);

// 複製：人換成角色、決策點換成專案負責人、跟專案綁死的設定拿掉
const source = buildSet(['dev-full'], { roles }).flows[0];
source.steps[0].assignee = { kind: 'person', id: 'p_pg' };
source.steps[2].decision.ai = { who: { kind: 'role', id: 'PO' }, waitMin: 10 };
source.steps[2].decision.who = [{ kind: 'person', id: 'p_lead' }];
source.steps[8].hooks = [{ id: 'h1', ev: 'done', to: { kind: 'group' } }];
const copied = copyFlows([source], { roleOf: id => (id === 'p_pg' ? 'PG' : null), roles });
assert.equal(copied.flows[0].steps[0].assignee.id, 'PG');
assert.deepEqual(copied.flows[0].steps[2].decision.who, [{ kind: 'lead' }]);
assert.equal(copied.flows[0].steps[2].decision.ai, undefined);
assert.equal(copied.flows[0].steps[8].hooks, undefined);
assert.notEqual(copied.flows[0].id, source.id);
accept(copied.flows, 'copy');
console.log('flow-templates-test：全部通過');
