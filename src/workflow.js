import { CARD_TYPES } from './cards.js';
import { ROLES } from './roles.js';
import { validateV2Step, validateV2Flow, flowHealth, copyToV2, settingKey, hasV2 } from './flow-v2.js';
import { compileText, readLines } from './flow-judge.js';
import { parentFlow } from './card-parents.js';
import { FLOW_TEMPLATE_IDS, buildSet, buildTemplate, copyFlows, templateName } from './flow-templates.js';
import { flowSkillCatalog, resolveFlowSkills } from './flow-skills.js';
import flowText from './flow-text.js';
const ACTIONS = ['develop', 'commit', 'pushBranch', 'review', 'ux', 'integrate', 'pushMain', 'migrate', 'deploy', 'close', 'custom'];
const BATCH = new Set(['integrate', 'pushMain', 'migrate', 'deploy']);
const PROTECTED = new Set(['pushMain', 'migrate', 'deploy']);
const ORDER = ['commit', 'pushBranch', 'pushMain', 'migrate', 'deploy'];
// 提交的要人同意可以關，跟推主分支／遷移／部署一樣要打專案名稱確認，緊急流程不能關
const CONFIRM_OFF = new Set(['commit', ...PROTECTED]);
// 審查併進流程：每個每張卡的步驟可以開「要審查」（review），不再有單獨的審查步驟
export const REVIEW_SKIP = ['never', 'notCode', 'noUiChanges', 'noDbChanges'];
const REVIEW_WHO = ['any', 'ai', 'human', 'roles', 'members'];
const REVIEW_DIFFER = ['any', 'model', 'vendor'];
// 內建動作（平台給的腳本）只能從清單選、不開放自由填指令；完成由平台依結果判斷，不能手動標
export const BUILTIN_COMPLETION = ['diffUploaded'];
const COMPLETION = ['manual', 'reviewPassed', 'acceptancePassed', 'testsPassed', 'shaReported', 'releaseVerified', ...BUILTIN_COMPLETION];
const SKIP = ['never', 'noUiChanges', 'noDbChanges'];
export const WRITTEN = 'written';
export const SYSTEM_ACTIONS = new Set(['develop', 'commit', 'pushBranch', 'pushMain', 'migrate', 'deploy']);
export const ownersOf = step => (Array.isArray(step?.assignees) && step.assignees.length ? step.assignees : step?.assignee ? [step.assignee] : []);

// 只把不改步驟或檢查規則的設定自動套用；保護與審查設定必須一致。
// 逐張比較鎖定的快照，避免把更舊的結構變更一併套進去。
export function compatibleFlowSettings(previous, next) {
  const shape = flow => (flow?.steps || []).map(step => {
    const { name, assignee, assignees, text, decision, conditions, ...rest } = step;
    const { who, ...decisionRules } = decision || {};
    return { ...rest, ...(decision ? { decision: decisionRules } : {}),
      ...(conditions ? { conditions } : {}) };
  });
  return JSON.stringify(shape(previous)) === JSON.stringify(shape(next));
}

export function emptyWorkflow(project) {
  return { project, revision: 0, mode: 'auto', flows: [], repositories: [] };
}

// 流程做好卻不會套到任何新卡時要看得到（只看，不改套用規則）
const NEW_CARD_TYPES = ['工作', '阻塞'];
export function typeFlow(definition, type) {
  if (definition.mode !== 'configured') return null;
  if (Object.hasOwn(definition.typeDefaults || {}, type)) return definition.typeDefaults[type];
  return selectWorkflow(definition, type)?.id ?? null;
}
// 回傳 null＝有類型會走流程，或每個類型都是人刻意設成不走流程
export function unusedFlows(definition) {
  const flows = definition.flows.filter(flow => !flow.emergency && hasV2(flow));
  const unset = NEW_CARD_TYPES.filter(type => !Object.hasOwn(definition.typeDefaults || {}, type));
  return flows.length && unset.length && !NEW_CARD_TYPES.some(type => typeFlow(definition, type)) ? { flows, unset } : null;
}
export const unusedFlowText = name => `「${name}」目前不會套到任何卡（新卡不走流程）：要請管理員或專案負責人到流程設定套用`;

export function selectWorkflow(definition, type, emergency = false) {
  if (definition.mode !== 'configured') return null;
  const flows = definition.flows.filter(flow => flow.emergency === emergency);
  return flows.find(flow => flow.cardTypes.includes(type)) || flows.find(flow => flow.isDefault) || null;
}

// 升級（直接換新模式、不用人按）：舊流程的單獨「審查」步驟 → 它前一步的「要審查」，設定照搬、拿掉審查步驟；
// 舊審查頁有審（只有程式卡／全部的卡）而流程沒有審查 →「寫程式」步驟開審查，誰審、幾位、要多不一樣照搬。都沒有就都不開。
// 回傳 null＝不用升級；notes 是寫進流程版本紀錄的字（空的＝沒有換任何東西）
export function upgradeReview(definition, legacy = {}) {
  if (!definition || definition.mode !== 'configured' || definition.reviewUpgraded) return null;
  const notes = [];
  const who = REVIEW_WHO.includes(legacy.who) ? legacy.who : 'any';
  const differ = REVIEW_DIFFER.includes(legacy.differ) ? legacy.differ : legacy.diffTool === true ? 'vendor' : 'any';
  const base = (need, needHuman, ids = []) => {
    const n = need === 2 ? 2 : 1;
    const pick = ids.length ? { who: 'members', members: [...ids].slice(0, 30) }
      : who === 'roles' && legacy.roles?.length ? { who, roles: legacy.roles.slice(0, 30) }
      : who === 'members' && legacy.members?.length >= n ? { who, members: legacy.members.slice(0, 30) }
      : { who: ['roles', 'members'].includes(who) ? 'any' : who };
    return { skipWhen: legacy.cards === 'code' ? 'notCode' : 'never', ...pick, need: n, needHuman: n === 2 && pick.who !== 'ai' && !!needHuman, differ };
  };
  const label = (step, r) => `${step.name} 開審查 · ${r.need} 位${r.needHuman ? '，至少 1 位是人' : ''}`;
  const flows = definition.flows.map(flow => {
    const steps = flow.steps.map(s => ({ ...s, dependsOn: [...s.dependsOn] }));
    for (const old of flow.steps.filter(s => s.action === 'review')) {
      const at = steps.findIndex(s => s.id === old.id);
      const before = steps.slice(0, at).reverse();
      const card = s => (s.scope || (BATCH.has(s.action) ? 'batch' : 'card')) === 'card' && s.action !== 'review';
      // 前一步：它的前置（每張卡的步驟）；沒有前置就用排在它前面的那一步。舊流程審查多半接在提交後面，換過去還是「提交後審」
      const target = old.dependsOn.map(id => steps.find(s => s.id === id)).find(s => s && card(s)) || before.find(card);
      if (target && !target.review) {
        const pass = old.pass || {};
        const ids = Array.isArray(pass.eligibleIds) ? pass.eligibleIds : [];
        const need = Math.min(2, Math.max(legacy.need === 2 ? 2 : 1, Number(pass.count) || 1));
        target.review = base(need, (Number(pass.minHumans) || 0) > 0 || legacy.needHuman, ids.length >= need ? ids : []);
        notes.push(label(target, target.review));
      }
      steps.splice(at, 1);
      for (const s of steps) if (s.dependsOn.includes(old.id)) s.dependsOn = [...new Set([...s.dependsOn.filter(d => d !== old.id), ...old.dependsOn])];
      if (!target) notes.push(`拿掉審查步驟「${old.name}」`);
    }
    if (['code', 'all'].includes(legacy.cards) && !steps.some(s => s.review)) {
      const dev = steps.find(s => s.action === 'develop');
      if (dev) { dev.review = base(legacy.need, legacy.needHuman); notes.push(label(dev, dev.review)); }
    }
    return { ...flow, steps };
  });
  return { definition: { ...definition, flows, reviewUpgraded: true }, notes: [...new Set(notes)] };
}

// 打字版：有 text 的步驟由伺服器重新解析，覆寫誰做、什麼時候走、條件、做法；送來的 conditions 不採用
export function compileFlowText(input, { people, roles, skills }, { check, fail }) {
  const problems = [], warnings = [];
  if (!Array.isArray(input?.flows)) return { input, warnings };
  const flows = input.flows.map(flow => {
    if (!Array.isArray(flow?.steps) || !flow.steps.some(s => s?.version === 2 && s.text)) return flow;
    const names = flow.steps.map(s => ({ id: s?.id, name: String(s?.name ?? '') }));
    return { ...flow, steps: flow.steps.map(s => {
      if (s?.version !== 2 || !s.text) return s;
      const lines = readLines(s.text, check);
      const parsed = flowText.parse(lines, { people, roles, skills, steps: names, stepId: s.id, action: s.action });
      problems.push(...parsed.problems.map(p => ({ flowId: flow.id, stepId: s.id, ...p })));
      warnings.push(...parsed.warnings.map(w => ({ flowId: flow.id, stepId: s.id, ...w })));
      const c = compileText(parsed);
      const { assignees, assignee, skills: _skills, ...rest } = s;
      return { ...rest, text: { v: 1, lines }, when: c.when, actions: c.actions, conditions: c.conditions, skills: c.skills, ...(c.assignees.length ? { assignee: c.assignees[0], assignees: c.assignees } : { assignee, ...(assignees ? { assignees } : {}) }) };
    }) };
  });
  if (problems.length) fail(problems);
  return { input: { ...input, flows }, warnings };
}
export function validateWorkflow(input, { projectName, humans, members, roles, repositoryUrls, families = new Map(), retired = [], ext = null, skillCatalog, invalid }) {
  function requireValue(condition, message) {
    if (!condition) throw invalid(message);
  }
  function string(value, max = 100) {
    requireValue(typeof value === 'string' && value.trim() && value.trim().length <= max, 'Invalid workflow name or identifier');
    return value.trim();
  }
  function id(value) {
    requireValue(typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value), 'Invalid stable ID');
    return value;
  }
  function list(value, max) {
    requireValue(Array.isArray(value) && value.length <= max, 'Invalid workflow list');
    return value;
  }
  function unique(values) {
    requireValue(new Set(values).size === values.length, 'Duplicate workflow entry');
    return values;
  }
  function one(value, choices) {
    requireValue(choices.includes(value), 'Unknown workflow option');
    return value;
  }
  function bool(value) {
    requireValue(typeof value === 'boolean', 'Expected a boolean');
    return value;
  }
  const object = value => requireValue(value && typeof value === 'object' && !Array.isArray(value), 'Expected a workflow object');
  object(input);
  const mode = one(input.mode, ['auto', 'configured']);
  const mapped = new Set();
  const flows = list(input.flows, 40).map(flow => {
    object(flow);
    const flowId = id(flow.id);
    const emergency = bool(flow.emergency);
    const isDefault = bool(flow.isDefault);
    const cardTypes = unique(list(flow.cardTypes, 50).map(x => string(x)));
    for (const type of [...cardTypes, ...(isDefault ? [null] : [])]) {
      const key = JSON.stringify([emergency, type]);
      requireValue(!mapped.has(key), 'Card type or default matches multiple workflows');
      mapped.add(key);
    }
    const entries = list(flow.steps, 80);
    entries.forEach(object);
    const authors = new Set(entries.filter(s => s.action === 'develop').flatMap(s => ownersOf(s)).filter(o => o?.kind === 'person').map(o => o.id));
    let lastRank = -1;
    const steps = flow.steps.map(step => {
      const stepId = id(step.id);
      requireValue(!retired.includes(flowId + '/' + stepId), 'Retired step ID cannot be reused');
      const action = one(step.action, ACTIONS);
      requireValue(action !== 'review', 'Review is now a step setting: turn on "Needs review" on the step to be reviewed');
      const rank = ORDER.indexOf(action);
      if (rank >= 0) {
        requireValue(rank > lastRank, 'Invalid system step order');
        lastRank = rank;
      }
      const a = step.approval;
      requireValue(a && (step.assignee || (Array.isArray(step.assignees) && step.assignees.length)), 'Missing approval or assignee');
      const required = bool(a.required);
      if (CONFIRM_OFF.has(action) && !required) {
        requireValue(!emergency && input.confirmProjectName === projectName, 'Human approval requires project-name confirmation and is mandatory in emergencies');
      }
      const eligibleIds = unique(list(a.eligibleIds, 500).map(x => string(x)));
      requireValue(eligibleIds.every(x => humans.has(x)), 'Approval requires active human project members');
      const allowAuthor = bool(a.allowAuthor);
      const onlyAuthor = members.size === 1 && !allowAuthor;
      const authorEligible = x => allowAuthor || !authors.has(x);
      const pool = onlyAuthor ? 0 : (eligibleIds.length ? eligibleIds : [...humans]).filter(authorEligible).length;
      requireValue(Number.isInteger(a.count) && a.count >= 1 && (!required || a.count <= pool), 'Insufficient eligible human approvers');
      const owners = list(Array.isArray(step.assignees) && step.assignees.length ? step.assignees : [step.assignee], 10).map(o => {
        object(o);
        const x = { kind: one(o.kind, ['role', 'person']), id: string(o.id) };
        requireValue((x.kind === 'person' ? members : roles).has(x.id), 'Unknown project assignee');
        return x;
      });
      unique(owners.map(o => o.kind + '/' + o.id));
      const assignee = owners[0];
      // version 2 的步驟多 when、conditions；舊欄位 completion／skipWhen 沒帶就補 manual／never（開關關著時照舊格式算）
      const v2 = step.version === 2 ? validateV2Step(step, { ext, check: requireValue, members, humans, roles, scope: action === 'custom' ? (step.scope ?? 'card') : BATCH.has(action) ? 'batch' : 'card' }) : null;
      const skills = v2 ? list(step.skills ?? [], 30).map(ref => {
        object(ref);
        const name = string(ref.name, 64), version = ref.version ?? null;
        requireValue(version === null || (Number.isSafeInteger(version) && version > 0), 'Invalid workflow skill version');
        return { name, version };
      }) : [];
      requireValue(new Set(skills.map(ref => ref.name)).size === skills.length, 'Duplicate workflow skill');
      if (skillCatalog) requireValue(resolveFlowSkills(skills, skillCatalog).every(ref => ref.available), 'Only published workflow skills and their available versions can be used');
      requireValue(step.version === undefined || step.version === null || step.version === 2, 'Unknown step version');
      const completion = one(step.completion ?? (v2 ? 'manual' : undefined), [...COMPLETION, WRITTEN]);
      requireValue(completion !== WRITTEN || !SYSTEM_ACTIONS.has(action), 'System steps cannot use a written completion condition');
      const skipWhen = one(step.skipWhen ?? (v2 ? 'never' : undefined), [...SKIP, WRITTEN]);
      const text = (value, max, message) => {
        requireValue(typeof value === 'string' && value.trim() && value.trim().length <= max, message);
        return value.trim();
      };
      const completionText = completion === WRITTEN ? text(step.completionText, 100, 'Written completion condition is required (up to 100 characters)') : null;
      const skipText = skipWhen === WRITTEN ? text(step.skipText, 100, 'Written skip condition is required (up to 100 characters)') : null;
      const notes = step.notes === undefined || step.notes === null || step.notes === '' ? null : text(step.notes, 300, 'Step notes must be up to 300 characters');
      const scope = action === 'custom' ? one(step.scope ?? 'card', ['card', 'batch']) : BATCH.has(action) ? 'batch' : 'card';
      let review = null;
      const reviewIn = v2?.reviewRaw ?? step.review; // 新版的審查寫在 pass 的 review 條件，底層照共用的 review 欄位儲存
      if (reviewIn !== undefined && reviewIn !== null) {
        object(reviewIn);
        requireValue(scope === 'card', 'Only per-card steps can require review');
        const r = reviewIn;
        const who = one(r.who ?? 'any', REVIEW_WHO);
        const need = r.need ?? 1;
        requireValue(need === 1 || need === 2, 'Review needs 1 or 2 passes');
        if (r.needHuman !== undefined) bool(r.needHuman);
        const pickRoles = who === 'roles' ? unique(list(r.roles ?? [], 30).map(x => string(x, 40))) : [];
        requireValue(who !== 'roles' || (pickRoles.length && pickRoles.every(x => roles.has(x))), 'Pick reviewer roles from this project');
        const pickMembers = who === 'members' ? unique(list(r.members ?? [], 30).map(x => string(x))) : [];
        requireValue(pickMembers.every(x => members.has(x)), 'Unknown reviewer');
        requireValue(who !== 'members' || pickMembers.length >= need, 'Insufficient eligible reviewers');
        review = { skipWhen: one(r.skipWhen ?? 'never', REVIEW_SKIP), who, ...(pickRoles.length ? { roles: pickRoles } : {}), ...(pickMembers.length ? { members: pickMembers } : {}),
          need, needHuman: need === 2 && who !== 'ai' && r.needHuman === true, differ: one(r.differ ?? 'any', REVIEW_DIFFER) };
      }
      let pass;
      if (action === 'ux') {
        const requested = step.pass || { count: 1, minHumans: 0, eligibleIds: [] };
        const eligible = unique(list(requested.eligibleIds, 500).map(x => string(x)));
        requireValue(eligible.every(x => members.has(x)), 'Unknown reviewer');
        const candidates = onlyAuthor ? [] : (eligible.length ? eligible : [...members]).filter(authorEligible);
        const capacity = new Set(candidates.map(x => families.get(x) || x)).size;
        requireValue(Number.isInteger(requested.count) && requested.count >= 1 && requested.count <= capacity, 'Insufficient eligible reviewers');
        requireValue(Number.isInteger(requested.minHumans) && requested.minHumans >= 0 && requested.minHumans <= requested.count && requested.minHumans <= candidates.filter(x => humans.has(x)).length, 'Insufficient human reviewers');
        pass = { count: requested.count, minHumans: requested.minHumans, eligibleIds: eligible };
      }
      return { ...(pass ? { pass } : {}), id: stepId, name: string(step.name), action, scope,
        dependsOn: unique(list(step.dependsOn, 80).map(id)), assignee, ...(owners.length > 1 ? { assignees: owners } : {}), completion,
        ...(completionText ? { completionText } : {}), skipWhen, ...(skipText ? { skipText } : {}), ...(notes ? { notes } : {}), ...(review ? { review } : {}),
        approval: { required, count: a.count, allowAuthor, eligibleIds },
        ...(v2 ? { version: 2, ...v2.more, ...(skills.length ? { skills } : {}), ...(v2.text ? { text: v2.text } : {}), when: v2.when, ...(v2.actions.length ? { actions: v2.actions } : {}), conditions: review && !v2.conditions.pass.some(c => c.type === 'review')
          ? { ...v2.conditions, pass: [...v2.conditions.pass.filter(c => c.type === 'check' || c.type === 'judge'), { id: 'review', type: 'review' }, ...v2.conditions.pass.filter(c => c.type === 'approve')] } : v2.conditions } : {}) };
    });
    validateV2Flow(steps, requireValue);
    unique(steps.map(s => s.id));
    const byId = new Map(steps.map(s => [s.id, s]));
    const visiting = new Set(), visited = new Set();
    function visit(key) {
      if (visited.has(key)) return;
      requireValue(byId.has(key) && !visiting.has(key), 'Unknown prerequisite or dependency cycle');
      visiting.add(key);
      for (const dep of byId.get(key).dependsOn) visit(dep);
      visiting.delete(key);
      visited.add(key);
    }
    for (const step of steps) visit(step.id);
    // 流程走完開下一階段的卡（flowId＝下一階段用哪條流程；ownerId＝先交給誰，沒設交回開卡的人；maxBack＝下一階段最多退回幾次；join＝掛進那條流程還沒結案的卡，沒有才開）
    const { after: rawAfter } = parentFlow(flow);
    const after = rawAfter == null ? null : (() => {
      object(rawAfter);
      const title = rawAfter.title ? string(rawAfter.title, 100) : null;
      const titleIncludes = rawAfter.titleIncludes ? string(rawAfter.titleIncludes, 100) : null;
      const type = rawAfter.type ? one(rawAfter.type, ['工作', '阻塞']) : null;
      const flowId = rawAfter.flowId ? id(rawAfter.flowId) : null;
      return { ...(title ? { title } : {}), ...(titleIncludes ? { titleIncludes } : {}),
        ...(type ? { type } : {}), ...(flowId ? { flowId } : {}) };
    })();
    const editors = flow.editors == null ? [] : list(flow.editors, 20);
    requireValue(editors.every(x => typeof x === 'string'), 'Flow editors must be participant IDs');
    return { id: flowId, name: string(flow.name), emergency, isDefault, cardTypes, steps, ...(after ? { after } : {}),
      ...(editors.some(x => humans.has(x)) ? { editors: [...new Set(editors.filter(x => humans.has(x)))] } : {}) };
  });
  unique(flows.map(f => f.id));
  const repositories = list(input.repositories, 50).map(repo => {
    object(repo);
    requireValue(repositoryUrls.has(repo.url), 'Unknown project repository');
    return { url: repo.url, canPushBranch: bool(repo.canPushBranch), diffSource: one(repo.diffSource, ['git', 'local', 'none']),
      allowContent: bool(repo.allowContent), visibility: one(repo.visibility, ['lines', 'summary', 'local']) };
  });
  unique(repositories.map(r => r.url));
  const typeDefaults = {};
  if (input.typeDefaults !== undefined) {
    object(input.typeDefaults);
    for (const [type, flowId] of Object.entries(input.typeDefaults)) {
      requireValue(CARD_TYPES.includes(type) && !['決策', '人類紀錄'].includes(type), 'Unknown card type for a workflow default');
      requireValue(flowId === null || flows.some(flow => flow.id === flowId && hasV2(flow)), 'Unknown workflow for a card type');
      typeDefaults[type] = flowId;
    }
  }
  return { mode, flows, repositories, ...(Object.keys(typeDefaults).length ? { typeDefaults } : {}) };
}
// 被指定能改某條流程的人，只能改那條的步驟內容與名稱；其他流程、整個專案的設定、哪些卡走、下一階段、誰能改、平台保護都不能動
const stable = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(key => [key, x[key]])) : x));
export function editorProblem(old, data, mayEdit) {
  if (data.mode !== old.mode || stable(data.repositories) !== stable(old.repositories) || stable(data.typeDefaults || {}) !== stable(old.typeDefaults || {})) return '整個專案的設定只有專案負責人能改';
  if (stable(data.flows.map(f => f.id)) !== stable(old.flows.map(f => f.id))) return '新增、移除、重排流程只有專案負責人能做';
  const guard = f => f.steps.filter(s => SYSTEM_ACTIONS.has(s.action)).map(s => [s.id, s.action, s.approval]).concat(f.steps.filter(s => s.auto || s.hooks?.length).map(s => [s.id, s.auto ?? null, s.hooks ?? null]));
  for (const [i, was] of old.flows.entries()) {
    const now = data.flows[i];
    if (!mayEdit(was)) { if (stable(now) !== stable(was)) return `你不能改「${was.name}」這條流程`; continue; }
    for (const k of ['isDefault', 'emergency', 'cardTypes', 'after', 'editors']) if (stable(now[k] ?? null) !== stable(was[k] ?? null)) return `「${was.name}」的哪些卡走、結束之後、誰能改只有專案負責人能改`;
    if (stable(guard(now)) !== stable(guard(was))) return `「${was.name}」的提交、推、遷移、部署、自動步驟與對外通知只有專案負責人能改`;
  }
  return null;
}
export function registerWorkflow({ route, db, getJson, projectsOf, isManager, assertWritable, peopleMap, roleDefsMap, reposMap, nameOf, readJson, invalid, ApiError, roIn, roleNamesIn = p => [p.role_key, p.role].filter(Boolean), memberReady = async () => {}, createMessage, nowIso, extRefs = async () => null, cardKey = () => null }) {
  const path = '/api/projects/:id/workflow';
  const key = project => 'workflow:' + project;
  const legacyOf = async project => ((await getJson('review')) || {})[project] || {};
  async function read(project) {
    const stored = await getJson(key(project));
    const definition = stored?.definition || emptyWorkflow(project);
    const upgraded = upgradeReview(definition, await legacyOf(project))?.definition || definition;
    return { ...upgraded, flows: upgraded.flows.map(parentFlow) };
  }
  // 第一次打開流程時把升級存下來，換過的內容寫進流程版本紀錄（沒換任何東西就不另存，每次讀都在記憶體裡換）
  async function saveUpgrade(project, ctx, me) {
    const row = await db.get('SELECT value FROM app_settings WHERE key=?', key(project));
    if (!row) return;
    const store = JSON.parse(row.value);
    const up = upgradeReview(store.definition, await legacyOf(project));
    if (!up?.notes.length) return;
    const definition = { ...up.definition, revision: store.definition.revision + 1 };
    const value = JSON.stringify({ ...store, definition, changeId: crypto.randomUUID() });
    const text = '流程設定 v' + definition.revision + '（升級：' + up.notes.join('；') + '）';
    const [saved] = await db.batch([['UPDATE app_settings SET value=? WHERE key=? AND value=?', [value, key(project), row.value]],
      ['INSERT INTO project_events(project_id,at,actor_id,text) SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM app_settings WHERE key=? AND value=?)', [project, nowIso(), 'system', text.slice(0, 500), key(project), value]]]);
    if (saved && createMessage) await createMessage(ctx, me, { project, text: '[通知] 審查併進流程：' + text + '。', audience: 'all', replyFrom: [], requestId: 'workflow_upgrade_' + project + '_' + definition.revision }).catch(() => null);
  }
  const member = (me, project) => {
    if (!projectsOf(me).includes(project)) throw new ApiError(403, 'FORBIDDEN', 'Project membership required');
  };
  async function reviewFamilies(project) {
    const reviewSettings = (await getJson('review'))?.[project] || {};
    const families = new Map();
    if (reviewSettings.differ === 'vendor' || (!reviewSettings.differ && reviewSettings.diffTool)) {
      for (const row of await db.all('SELECT ai_id, tool FROM skill_syncs')) if (row.tool) families.set(row.ai_id, row.tool);
    }
    return families;
  }
  // 「新卡本來就不走流程」記成專案設定；之後多了新流程就重新提醒
  const warnKey = project => 'flownowarn:' + project;
  async function warning(project) {
    if (!await v2On(project)) return null;
    const unused = unusedFlows(await read(project));
    if (!unused) return null;
    const off = await getJson(warnKey(project)), last = unused.flows.at(-1);
    return { flowId: last.id, flowName: last.name, types: unused.unset, dismissed: !!off && unused.flows.every(flow => off.flows.includes(flow.id)) };
  }
  const warningText = async project => { const w = await warning(project); return w && !w.dismissed ? unusedFlowText(w.flowName) : null; };
  const warnPath = '/api/projects/:id/flow-warning';
  route('GET', warnPath, async ({ me, params, ctx, url }) => {
    const project = params.id;
    member(me, project);
    await memberReady();
    const w = await warning(project);
    if (!w) return { warning: null };
    const canApply = me.kind === 'human' && !roIn(me, project) && await isManager(ctx, me, project);
    // 最近沒套到的卡只有流程設定頁要，看板不多讀
    const recent = url?.searchParams.get('recent') === '1'
      ? (await db.all("SELECT * FROM cards WHERE project = ? AND type IN ('工作', '阻塞') AND status NOT IN ('已完成', '已封存') AND seq NOT IN (SELECT card_seq FROM card_flows WHERE flow_id <> '') ORDER BY seq DESC LIMIT 2", project)).map(c => cardKey(c)).reverse()
      : undefined;
    return { warning: { ...w, canApply, ...(recent ? { recent } : {}) } };
  });
  route('PUT', warnPath, async ({ me, params, req, ctx }) => {
    const project = params.id;
    member(me, project);
    await assertWritable(me, project);
    if (me.kind !== 'human' || roIn(me, project) || !await isManager(ctx, me, project)) throw new ApiError(403, 'FORBIDDEN', '只有管理員或專案負責人能關掉或打開這個提醒');
    const body = await readJson(req);
    if (typeof body?.off !== 'boolean') throw invalid('off 需為 true／false');
    const flows = (await read(project)).flows.filter(flow => !flow.emergency && hasV2(flow)).map(flow => flow.id);
    await db.batch([
      body.off ? ['INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [warnKey(project), JSON.stringify({ flows, by: me.id, at: nowIso() })]]
        : ['DELETE FROM app_settings WHERE key = ?', [warnKey(project)]],
      ['INSERT INTO project_events(project_id,at,actor_id,text) VALUES (?,?,?,?)', [project, nowIso(), me.id, body.off ? '流程提醒：新卡本來就不走流程' : '流程提醒：改回提醒']],
    ]);
    return { project, off: body.off };
  });
  route('GET', path, async ({ me, params, ctx }) => {
    member(me, params.id);
    await memberReady(); // 唯讀名單要先載入
    if (me.kind === 'human' && !roIn(me, params.id) && await isManager(ctx, me, params.id)) {
      await saveUpgrade(params.id, ctx, me);
    }
    const families = await reviewFamilies(params.id);
    const eligible = [...(await peopleMap(ctx)).values()].filter(p =>
      p.status === 'active' && ['human','ai'].includes(p.kind) && projectsOf(p).includes(params.id) && !roIn(p, params.id));
    return { ...await read(params.id), reviewCandidates: eligible.map(p => ({
      id: p.id, human: p.kind === 'human', family: families.get(p.id) || p.id
    })), flowV2: await v2On(params.id), canEditFlows: (await read(params.id)).flows.filter(f => me.kind === 'human' && !roIn(me, params.id) && (f.editors || []).includes(me.id)).map(f => f.id), ...(await v2On(params.id) ? { textContext: await textContext(params.id, ctx, me) } : {}) }; // 試做分支才有，畫面靠它決定要不要出新版
  });
  // 新版開關（預設關）。只有專案負責人能開關，寫進流程版本紀錄；關掉時已鎖新版的卡記一筆改照舊版走
  async function v2On(project) { return !!(await getJson(settingKey(project)))?.on; }
  async function v2Projects() { // 開了新版的專案
    const prefix = settingKey('');
    return (await db.all('SELECT key, value FROM app_settings WHERE key >= ? AND key < ?', prefix, prefix.slice(0, -1) + ';'))
      .filter(r => { try { return JSON.parse(r.value).on; } catch { return false; } }).map(r => r.key.slice(prefix.length));
  }
  route('PUT', '/api/projects/:id/flow-v2', async ({ me, params, req, ctx }) => {
    const project = params.id;
    member(me, project);
    await assertWritable(me, project);
    if (roIn(me, project) || !await isManager(ctx, me, project)) throw new ApiError(403, 'FORBIDDEN', 'Only a project manager can turn the new workflow on or off');
    const body = await readJson(req);
    if (typeof body?.on !== 'boolean') throw invalid('on 需為 true／false');
    const was = await v2On(project), at = nowIso();
    if (was === body.on) return { project, on: body.on, changed: false };
    const stmts = [['INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [settingKey(project), JSON.stringify({ on: body.on, by: me.id, at })]],
      ['INSERT INTO project_events(project_id,at,actor_id,text) VALUES (?,?,?,?)', [project, at, me.id, body.on ? '流程新版：開' : '流程新版：關（新版流程留著，再打開就回來）']]];
    if (!body.on) stmts.push(["INSERT INTO card_log (card_seq, at, by_id, via, text) SELECT f.card_seq, ?, ?, '系統', '流程新版已關，改照舊版走' FROM card_flows f JOIN cards c ON c.seq = f.card_seq WHERE c.project = ?", [at, me.id, project]]);
    await db.batch(stmts);
    return { project, on: body.on, changed: true };
  });
  // PLAT-662：內建的新版流程範本草稿（不存，畫面看過再 PUT）。專案沒有的角色換成替代角色，寫在 notes
  async function projectRoles(project, ctx) {
    const people = [...(await peopleMap(ctx)).values()].filter(p => p.status === 'active' && ['human', 'ai'].includes(p.kind) && projectsOf(p).includes(project));
    return new Set([...ROLES.map(r => r.key), ...people.flatMap(p => roleNamesIn(p, project)), ...((await roleDefsMap())[project] || []).filter(r => r.status !== 'disabled').map(r => r.key)].filter(Boolean));
  }
  route('GET', path + '/templates', async ({ me, params, ctx }) => {
    member(me, params.id);
    await memberReady();
    const roles = await projectRoles(params.id, ctx);
    return { items: FLOW_TEMPLATE_IDS.map(id => { const t = buildTemplate(id, { roles }); return { id, name: templateName(id), nameEn: templateName(id, 'en'), steps: t.flows[0].steps.length, notes: t.notes }; }) };
  });
  route('POST', path + '/templates/draft', async ({ me, params, req, ctx }) => {
    member(me, params.id);
    await memberReady();
    const body = await readJson(req);
    const roles = await projectRoles(params.id, ctx);
    if (body?.from !== undefined) { // 從其他專案複製：要是那個專案的成員
      const from = String(body.from);
      member(me, from);
      const source = await read(from);
      const ids = Array.isArray(body.flowIds) ? body.flowIds : source.flows.filter(f => hasV2(f) && !f.emergency).map(f => f.id);
      const flows = source.flows.filter(f => ids.includes(f.id) && hasV2(f));
      if (!flows.length) throw invalid('那個專案沒有新版流程可以複製');
      const people = new Map([...(await peopleMap(ctx)).values()].map(p => [p.id, p]));
      const out = copyFlows(flows, { roles, roleOf: id => (people.has(id) ? roleNamesIn(people.get(id), from)[0] : null) });
      return { ...out, from };
    }
    const list = Array.isArray(body?.templates) ? body.templates : [];
    if (!list.length || !list.every(id => FLOW_TEMPLATE_IDS.includes(id))) throw invalid('templates 要選 ' + FLOW_TEMPLATE_IDS.join('、'));
    return buildSet(list, { roles, lang: body?.lang === 'en' ? 'en' : 'zh' });
  });
  // 舊流程複製成新版草稿（不存），畫面看過再 PUT
  route('POST', path + '/copy-v2', async ({ me, params, req, ctx }) => {
    member(me, params.id);
    const body = await readJson(req);
    const definition = await read(params.id);
    const flow = definition.flows.find(f => f.id === body?.flowId);
    if (!flow) throw invalid('flowId 不在這個專案的流程裡');
    const t = await textContext(params.id, ctx);
    return copyToV2(flow, definition.flows.map(f => f.id), step => flowText.toText(step, { ...t, steps: flow.steps.map(s => ({ id: s.id, name: s.name })), stepId: step.id, action: step.action }));
  });
  // 解析用的名單（GET 也回同一份，畫面和伺服器認的才會一樣）
  async function textContext(project, ctx, viewer = null) {
    await memberReady();
    const people = [...(await peopleMap(ctx)).values()].filter(p => p.status === 'active' && ['human', 'ai'].includes(p.kind) && projectsOf(p).includes(project) && !roIn(p, project));
    const defs = ((await roleDefsMap())[project] || []).filter(r => r.status !== 'disabled');
    const label = new Map([...ROLES.map(r => [r.key, r.name || r.key]), ...defs.map(r => [r.key, r.name || r.key])]);
    const keys = new Set([...label.keys(), ...people.flatMap(p => roleNamesIn(p, project))].filter(Boolean));
    const count = (k, kind) => people.filter(p => p.kind === kind && roleNamesIn(p, project).includes(k)).length;
    return { people: people.map(p => ({ id: p.id, name: p.name, kind: p.kind, roles: [...new Set(roleNamesIn(p, project).filter(Boolean))] })), roles: [...keys].map(k => ({ id: k, name: label.get(k) || k, humans: count(k, 'human'), ais: count(k, 'ai') })),
      skills: await flowSkillCatalog(db, project, viewer ? { pendingBy: viewer.id, manage: viewer.kind === 'human' && await isManager(ctx, viewer, project) } : {}) };
  }
  // 改到的流程上還沒做完、照舊版走的卡，通知各自的負責人「有新版」（一位一則，列他的卡）；舊版照樣能標完成，換版要專案負責人
  async function notifyNewer(ctx, me, project, old, definition) {
    if (!await v2On(project)) return;
    const was = new Map((old.flows || []).map(f => [f.id, JSON.stringify(f)]));
    const changed = definition.flows.filter(f => hasV2(f) && was.has(f.id) && was.get(f.id) !== JSON.stringify(f));
    if (!changed.length) return;
    const rows = await db.all(`SELECT c.seq, c.proj_no, c.project, c.owner_id, f.flow_id, f.revision FROM card_flows f JOIN cards c ON c.seq = f.card_seq
      WHERE c.project = ? AND c.status NOT IN ('已完成','已封存') AND f.revision < ? AND f.flow_id IN (SELECT value FROM json_each(?))`, project, definition.revision, JSON.stringify(changed.map(f => f.id)));
    const people = await peopleMap(ctx), byOwner = new Map();
    for (const r of rows) if (r.owner_id && r.owner_id !== me.id && people.get(r.owner_id)?.status === 'active') byOwner.set(r.owner_id, [...(byOwner.get(r.owner_id) || []), r]);
    for (const [owner, cards] of byOwner) {
      const keys = cards.map(r => cardKey(r)).filter(Boolean), name = id => changed.find(f => f.id === id)?.name || '';
      const flows = [...new Set(cards.map(r => name(r.flow_id)))].filter(Boolean).map(n => '「' + n + '」').join('、');
      await createMessage(ctx, me, { project, recipientIds: [owner], replyFrom: [], requestId: `workflow_newer_${project}_${definition.revision}_${owner}`,
        text: `[通知] 流程${flows}有新版 v${definition.revision}：你負責的 ${keys.slice(0, 10).join('、')}${keys.length > 10 ? ` 等 ${keys.length} 張` : ''} 還照舊版走。舊版照樣能標完成、走完；要改走新版請專案負責人在卡片流程框按「換到新版…」，選的那一步和後面都重走。` });
    }
  }
  // dryRun=1 checks permission, revision and validation exactly like a save and writes nothing.
  // changeKey makes a retried save of the same approved change return the saved result.
  route('PUT', path, async ({ me, params, req, ctx, url }) => {
    const project = params.id;
    const dryRun = url?.searchParams.get('dryRun') === '1';
    member(me, project);
    await assertWritable(me, project);
    // 不是專案負責人的，只有被列在某條流程「誰能改」的人類能存，而且只能動那幾條（下面比對）
    const lead = !roIn(me, project) && await isManager(ctx, me, project);
    const mayEdit = f => me.kind === 'human' && !roIn(me, project) && (f.editors || []).includes(me.id);
    if (!lead && !((await read(project)).flows || []).some(mayEdit)) throw new ApiError(403, 'FORBIDDEN', 'Only a project manager can change the workflow');
    let input = await readJson(req);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Expected a workflow object');
    await memberReady();
    const row = await db.get('SELECT value FROM app_settings WHERE key=?', key(project));
    const store = row ? JSON.parse(row.value) : null;
    const stored = store?.definition || emptyWorkflow(project);
    const old = upgradeReview(stored, await legacyOf(project))?.definition || stored;
    const conflict = () => new ApiError(409, 'REVISION_CONFLICT', 'Workflow changed. Reload before saving.');
    const changeKey = typeof input.changeKey === 'string' && /^[\w:-]{1,120}$/.test(input.changeKey) ? input.changeKey : null;
    if (changeKey && !dryRun && store?.changeKey === changeKey) return { ...old, duplicate: true };
    if (input.baseRevision !== old.revision) throw conflict();
    const people = [...(await peopleMap(ctx)).values()].filter(p => p.status === 'active' && ['human','ai'].includes(p.kind) && projectsOf(p).includes(project));
    const members = new Set(people.filter(p => !roIn(p, project)).map(p => p.id));
    const humans = new Set(people.filter(p => p.kind === 'human' && !roIn(p, project)).map(p => p.id));
    const roles = new Set([...ROLES.map(r => r.key), ...people.flatMap(p => roleNamesIn(p, project)), ...((await roleDefsMap())[project] || []).filter(r => r.status !== 'disabled').map(r => r.key)].filter(Boolean));
    const repositoryUrls = new Set(((await reposMap())[project]?.items || []).map(repo => repo.url));
    const retired = new Set(store?.retired || []);
    const families = await reviewFamilies(project);
    const context = await textContext(project, ctx);
    const compiled = compileFlowText(input, context, { check: (ok, message) => { if (!ok) throw invalid(message); },
      fail: problems => { throw new ApiError(400, 'FLOW_TEXT', '有幾行要你看一下：' + problems.slice(0, 5).map(p => p.message).join('；'), { problems }); } });
    input = compiled.input;
    const keptHookConns = new Set((old.flows || []).flatMap(f => (f.steps || []).flatMap(s => (s.hooks || []).filter(h => h.to?.kind === 'conn').map(h => h.to.id))));
    const ext = await extRefs(project, ctx);
    const data = validateWorkflow(input, { projectName: nameOf(project), members, humans, roles, repositoryUrls, families, retired: [...retired], ext: ext ? { ...ext, keptHookConns } : null, skillCatalog: context.skills, invalid });
    // AI 直接選指定角色時，角色裡要剛好一隻 AI（沒有或兩隻以上請指定一隻）
    for (const f of data.flows) for (const st of f.steps) {
      const w = st.decision?.ai?.who;
      if (w?.kind !== 'role') continue;
      const n = people.filter(p => p.kind === 'ai' && !roIn(p, project) && roleNamesIn(p, project).includes(w.id)).length;
      if (n !== 1) throw invalid(`「${st.name}」設定由 ${w.id} 的 AI 直接選，但這個角色裡${n ? `有 ${n} 隻 AI` : '沒有 AI'}，請指定一隻`);
    }
    if (!lead) {
      const problem = editorProblem(old, data, mayEdit);
      if (problem) throw new ApiError(403, 'FORBIDDEN', problem);
    }
    const ids = flows => flows.flatMap(f => f.steps.map(s => f.id + '/' + s.id));
    const live = new Set(ids(data.flows));
    for (const id of ids(old.flows)) if (!live.has(id)) retired.add(id);
    // 從自動改成照設定（還沒升級過）時，舊審查頁的設定照樣搬進寫程式步驟
    const moved = old.reviewUpgraded ? null : upgradeReview({ ...data, reviewUpgraded: false }, await legacyOf(project));
    const definition = { project, revision: old.revision + 1, ...(moved?.definition || data), reviewUpgraded: true };
    const health = async () => {
      const humansInRole = role => people.filter(p => p.kind === 'human' && !roIn(p, project) && roleNamesIn(p, project).includes(role)).map(p => p.id);
      const leads = [];
      for (const p of people) if (p.kind === 'human' && !roIn(p, project) && await isManager(ctx, p, project)) leads.push(p.id);
      return [...flowHealth(definition, { humansInRole, leads }), ...compiled.warnings];
    };
    if (dryRun) return { ...definition, dryRun: true, warnings: definition.flows.some(hasV2) ? await health() : compiled.warnings };
    // 提交的要人同意開關有變就寫進版本紀錄
    const commitOff = d => d.flows.filter(f => f.steps.some(s => s.action === 'commit' && !s.approval.required)).map(f => f.name);
    const was = new Set(commitOff(old)), now = commitOff(definition);
    const extra = [...now.filter(n => !was.has(n)).map(n => `「${n}」提交不用人同意`), ...[...was].filter(n => !now.includes(n)).map(n => `「${n}」提交改回要人同意`), ...(moved?.notes.length ? ['升級：' + moved.notes.join('；')] : [])];
    const at = nowIso();
    const changeId = crypto.randomUUID();
    const value = JSON.stringify({ definition, retired: [...retired], changeId, ...(changeKey ? { changeKey } : {}) });
    const write = old.revision
      ? ['UPDATE app_settings SET value=? WHERE key=? AND value=?', [value, key(project), row.value]]
      : ['INSERT INTO app_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING', [key(project), value]];
    const oldFlows = new Map((old.flows || []).map(f => [f.id, f]));
    const settingsFlows = definition.mode === 'configured' && await v2On(project)
      ? definition.flows.filter(f => hasV2(f) && oldFlows.has(f.id) &&
          JSON.stringify(oldFlows.get(f.id)) !== JSON.stringify(f) && compatibleFlowSettings(oldFlows.get(f.id), f))
      : [];
    const updates = [];
    for (const flow of settingsFlows) {
      const cards = await db.all(`SELECT cf.card_seq, cf.revision, cf.snapshot FROM card_flows cf JOIN cards c ON c.seq = cf.card_seq
        WHERE c.project = ? AND c.status NOT IN ('已完成','已封存') AND cf.flow_id = ? AND cf.revision < ?`, project, flow.id, definition.revision);
      for (const card of cards) {
        let snapshot;
        try { snapshot = JSON.parse(card.snapshot); } catch { continue; }
        if (!snapshot || !compatibleFlowSettings(snapshot, flow)) continue;
        const newSnapshot = JSON.stringify(flow);
        updates.push(['UPDATE card_flows SET snapshot = ?, revision = ? WHERE card_seq = ? AND flow_id = ? AND revision = ? AND snapshot = ? AND EXISTS (SELECT 1 FROM app_settings WHERE key = ? AND value = ?) AND EXISTS (SELECT 1 FROM cards WHERE seq = ? AND project = ? AND status NOT IN (\'已完成\',\'已封存\'))',
          [newSnapshot, definition.revision, card.card_seq, flow.id, card.revision, card.snapshot, key(project), value, card.card_seq, project]]);
        updates.push(['INSERT INTO card_log (card_seq, at, by_id, via, text) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM card_flows WHERE card_seq = ? AND flow_id = ? AND revision = ? AND snapshot = ?) AND EXISTS (SELECT 1 FROM app_settings WHERE key = ? AND value = ?)',
          [card.card_seq, at, me.id, '系統', `流程套用 v${definition.revision} 設定（${flow.name}）`.slice(0, 500), card.card_seq, flow.id, definition.revision, newSnapshot, key(project), value]]);
      }
    }
    const results = await db.batch([write, [
      'INSERT INTO project_events(project_id,at,actor_id,text) SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM app_settings WHERE key=? AND value=?)',
      [project, at, me.id, ('流程設定 v' + definition.revision + (extra.length ? '（' + extra.join('；') + '）' : '')).slice(0, 500), key(project), value]
    ], ...updates]);
    const [saved] = results;
    if (!saved) throw conflict();
    await createMessage(ctx, me, { project, text: '[通知] ' + me.name + ' 已更新專案流程（v' + definition.revision + '）。', audience: 'all', replyFrom: [], requestId: 'workflow_' + project + '_' + definition.revision });
    await notifyNewer(ctx, me, project, old, definition).catch(e => console.error('flow newer notice failed:', e.message));
    const applied = me.kind !== 'human' && definition.flows.some(hasV2) ? { appliedToTypes: NEW_CARD_TYPES.filter(type => typeFlow(definition, type)) } : {};
    if (applied.appliedToTypes) { const hint = await warningText(project); if (hint) applied.flowWarning = hint; }
    // 有新版步驟才做流程體檢（不擋存檔）；沒有新版步驟回應照舊
    if (definition.flows.some(hasV2)) return { ...definition, ...applied, warnings: await health() };
    return definition;
  });
  async function forProjects(projects, ctx) {
    const cache = ctx?.cardWorkflowDefinitions;
    const cacheKey = JSON.stringify([...projects].sort());
    if (cache?.has(cacheKey)) return cache.get(cacheKey);
    const result = loadProjects(projects);
    if (cache) cache.set(cacheKey, result);
    return result;
  }
  async function loadProjects(projects) {
    const definitions = Object.fromEntries(projects.map(p => [p, emptyWorkflow(p)]));
    const rows = await db.all("SELECT key,value FROM app_settings WHERE key = 'review' OR (key >= 'workflow:' AND key < 'workflow;')");
    let legacy = {};
    try { legacy = JSON.parse(rows.find(row => row.key === 'review')?.value || '{}') || {}; } catch {}
    for (const row of rows) {
      if (row.key === 'review') continue;
      const project = row.key.slice('workflow:'.length);
      if (!Object.hasOwn(definitions, project)) continue;
      const definition = JSON.parse(row.value).definition;
      const upgraded = upgradeReview(definition, legacy[project] || {})?.definition || definition;
      definitions[project] = { ...upgraded, flows: upgraded.flows.map(parentFlow) };
    }
    return definitions;
  }
  // The key of the change that produced the saved revision, for idempotent retries.
  const changeKeyOf = async project => (await getJson(key(project)))?.changeKey ?? null;
  return { read, forProjects, v2On, v2Projects, warningText, textContext, changeKeyOf };
}
