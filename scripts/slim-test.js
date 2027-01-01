// 給 AI 的精簡回應（src/mcp/slim.ts，純函式）：留哪些、最多幾筆、空的不帶。MCP 和 brief=1 的行為在 mcp-slim-test。
// 用法：node scripts/slim-test.js
import assert from 'node:assert/strict';
import { isBrief, slimCard, slimCardList, slimMe, slimTeam } from '../src/mcp/slim.ts';

/** 跟送出去的 JSON 一樣，連欄位順序都比 */
const same = (got, wanted, message) => assert.equal(JSON.stringify(got), JSON.stringify(wanted), message);
assert.deepEqual(['brief=1', 'brief=true', 'brief=0', ''].map(query => isBrief(new URL(`http://x/?${query}`))), [true, true, false, false]);

// ---------- 自己 ----------
same(slimMe({ name: 'A' }), { name: 'A' }); same(slimMe(null), null);
const me = slimMe({ projectWorkflows: { p: { revision: 2, mode: 'configured', flows: [{ id: 'f', name: 'F', isDefault: true, emergency: false, steps: [1, 2], text: 'x' }, { id: 'g', name: 'G', emergency: true }], repositories: [{ url: 'u' }], more: 1 }, q: { revision: 0, mode: 'default', repositories: [] } }, name: 'A' });
same({ ...me, note: '' }, { projectWorkflows: { p: { revision: 2, mode: 'configured', flows: [{ id: 'f', name: 'F', isDefault: true, steps: 2 }, { id: 'g', name: 'G', emergency: true, steps: 0 }], repositories: [{ url: 'u' }] }, q: { revision: 0, mode: 'default', flows: [] } }, name: 'A', note: '' }); assert.match(me.note, /full=true/);

// ---------- 一張卡 ----------
const log = Array.from({ length: 7 }, (_, i) => ({ at: `t${i}`, by: i ? { name: 'A', participantId: 'p' } : null, via: i === 1 ? 'API' : '', text: `x${i}`, id: i }));
const card = slimCard({ cardId: 'A-1', legacyId: 'x', createdAt: 'x', boardMovedAt: 'x', next: '', blocker: null, tags: [], zero: 0, no: false, log, messageIds: Array.from({ length: 12 }, (_, i) => `m${i}`),
  workflow: { next: 'N', steps: [{ stepId: 'a', name: 'A', status: 'done' }, { stepId: 'b', name: 'B', status: 'ready', phase: 'work', assignee: { role: 'PG', name: 'X' }, doer: { name: 'D' }, auto: 'ci', dependsOn: ['a'] }, { stepId: 'c', name: 'C', status: 'pending', dependsOn: ['b'], assignee: { name: 'Y' } }, { stepId: 'd', name: 'D', status: 'pending', dependsOn: ['c'] }, { stepId: 'e', name: 'E', status: 'waiting' }, { stepId: 'f', name: 'F', status: 'review' }], flowV2: { on: true, versions: [1, 2], requirement: { version: 3, text: 'R', by: 'x' } } } });
same({ ...card, note: '' }, { cardId: 'A-1', zero: 0, no: false, log: [{ at: 't0', text: 'x0' }, { at: 't1', by: 'A', via: 'API', text: 'x1' }, ...[2, 3, 4].map(i => ({ at: `t${i}`, by: 'A', text: `x${i}` }))], logTotal: 7, messageIds: Array.from({ length: 10 }, (_, i) => `m${i + 2}`), messageTotal: 12,
  workflow: { next: 'N', steps: [{ stepId: 'b', name: 'B', status: 'ready', phase: 'work', assignee: 'PG', doer: 'D', auto: 'ci' }, { stepId: 'e', name: 'E', status: 'waiting' }, { stepId: 'f', name: 'F', status: 'review' }, { stepId: 'c', name: 'C', status: 'pending', assignee: 'Y' }], stepsTotal: 6, flowV2: { on: true, requirement: { version: 3, text: 'R' }, requirementVersions: 2 } }, note: '' });
same({ ...slimCard({ cardId: 'B', log: log.slice(0, 5), messageIds: null, workflow: { next: 'x', flowV2: { on: false, versions: [1] } } }), note: '' }, { cardId: 'B', log: card.log, workflow: { next: 'x', flowV2: { on: false } }, note: '' }); same(slimCard(null), null);

// ---------- 卡片清單 ----------
const long = 'x'.repeat(61), item = more => slimCardList({ items: [{ cardId: 'A', title: 'T', status: 'S', project: 'p', updatedAt: 'u', reason: 'x', ...more }], total: 1 });
same(item({ type: '工作', next: '', owner: null, childCount: 0 }), { items: [{ cardId: 'A', title: 'T', status: 'S', project: 'p', updatedAt: 'u' }], total: 1 });
same(item({ type: '決策', next: `a\n  b ${long}`, blocker: 'x'.repeat(60), owner: { name: 'O', participantId: 'p' }, flow: { stepName: 'St', role: '' }, waitFor: { name: 'W' }, staleHint: 'x', parent: 'A-9', childCount: 3, doneChildCount: 1, boardOrder: 0 }).items, [{ cardId: 'A', title: 'T', status: 'S', type: '決策', project: 'p', owner: 'O', ownerId: 'p', flow: 'St', next: `a b ${'x'.repeat(56)}…`, blocker: 'x'.repeat(60), waitFor: 'W', stale: true, parent: 'A-9', childCount: 3, doneChildCount: 1, boardOrder: 0, updatedAt: 'u' }]);
same(item({ waitFor: 'someone', flow: { stepName: 'a', role: 'b' } }).items[0], { cardId: 'A', title: 'T', status: 'S', project: 'p', flow: 'a／b', waitFor: 'someone', updatedAt: 'u' }); same(slimCardList({ error: 1 }), { error: 1 });

// ---------- 團隊 ----------
const member = { participantId: 'p', name: 'A', shortCode: 'AAAA', role: 'PG', memberType: 'ai', isOnline: true, standby: true, status: { title: long, cardId: 'C-1' }, aiState: { currentTask: { title: 'Do', cardId: null } }, pendingCount: 2, tokenExpired: true, intro: 'I', backlog: [1] };
same(slimTeam({ members: [member, { participantId: 'q', name: 'B', role: '', memberType: 'human', status: null, pendingCount: 0 }], unanswered: [{ participantId: 'p', n: 1 }, { participantId: 'q' }, { participantId: 'q' }], decisions: [1], untrusted_content: ['doing', 'intro'] }, 'p'),
  { members: [{ participantId: 'p', name: 'A（AAAA）', role: 'PG', memberType: 'ai', isOnline: true, standby: true, doing: `C-1 ${'x'.repeat(60)}…`, currentTask: 'Do', pendingCount: 2, tokenExpired: true, intro: 'I' }, { participantId: 'q', name: 'B', role: '', memberType: 'human' }], unanswered: [{ participantId: 'p', n: 1 }], unansweredOthers: 2, decisions: [1], untrusted_content: ['doing', 'intro', 'currentTask'] });
same(slimTeam({ members: [], unanswered: [{ participantId: 'q' }] }, undefined), { members: [], unansweredOthers: 1, untrusted_content: ['doing', 'currentTask'] }); same(slimTeam({ error: 1 }, 'p'), { error: 1 });
console.log('slim-test：全部通過');
