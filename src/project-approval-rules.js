const operations = [
  ['commit', '提交', 'Commit'],
  ['pushMain', '推主分支', 'Push to main'],
  ['deploy', '部署', 'Deploy'],
  ['migrate', '正式資料庫遷移', 'Production database migration'],
  ['deleteData', '刪資料', 'Delete data'],
  ['publishOrPay', '對外發布與付費', 'Publish externally or pay'],
  ['personalData', '上傳個資', 'Upload personal data'],
  ['otherCards', '改別人的卡', 'Change another member’s card'],
];
const methods = [
  ['existing', '照目前規則', 'Keep existing rules'],
  ['card', '在卡片流程按', 'Approve in the card workflow'],
  ['group', '在群組請示按', 'Approve in the group request'],
  ['agent', '在 AI 視窗問', 'Ask in the AI session'],
  ['announce', '先公告', 'Announce first'],
  ['notify', '不用先問，做完通知', 'Notify afterward'],
];
const defaultMethod = (id, flowV2) => id === 'commit' && flowV2 ? 'card' : 'existing';
const strictness = { existing: 4, card: 4, group: 4, agent: 3, announce: 2, notify: 1 };
const isLooser = (before, after) => strictness[after] < strictness[before];
const builtinIds = operations.map(([id]) => id);
const methodIds = new Set(methods.map(([id]) => id));
const canUseCard = id => builtinIds.indexOf(id) >= 0 && builtinIds.indexOf(id) < 4;
const settingKey = id => `approval-rules:${encodeURIComponent(id)}`;
const historyKey = id => `approval-rules-history:${encodeURIComponent(id)}:`;

export function registerProjectApprovalRules({ route, db, projectFor, isManager, projectsOf, assertWritable, flowV2On, readJson, peopleMap, createMessage, nowIso, randId, invalid, ApiError }) {
  async function projectOf(ctx, me, id) {
    const project = await projectFor(id);
    const manager = project && await isManager(ctx, me, project.id);
    if (!project || (!manager && !projectsOf(me).includes(project.id))) throw new ApiError(404, 'NOT_FOUND', '找不到這個專案');
    return { project, manager };
  }

  async function load(id) {
    const row = await db.get('SELECT value FROM app_settings WHERE key = ?', settingKey(id));
    return { row, config: row ? JSON.parse(row.value) : { revision: 0, rules: [], custom: [] } };
  }

  function view(config, flowV2) {
    const saved = new Map(config.rules.map(rule => [rule.id, rule.method]));
    return {
      revision: config.revision, flowV2, custom: config.custom,
      rules: builtinIds.map(id => ({ id, method: saved.get(id) ?? defaultMethod(id, flowV2) })),
    };
  }

  async function versions(me) {
    const entries = await Promise.all(projectsOf(me).map(async id => {
      const [{ config }, flowV2] = await Promise.all([load(id), flowV2On(id)]);
      return [id, `${config.revision}:${Number(flowV2)}`];
    }));
    return Object.fromEntries(entries);
  }

  async function history(id) {
    const key = historyKey(id);
    const rows = await db.all('SELECT value FROM app_settings WHERE key >= ? AND key < ? ORDER BY key DESC LIMIT 20', key, key.slice(0, -1) + ';');
    return rows.map(row => JSON.parse(row.value));
  }

  const protectionWaivers = new WeakMap();
  async function loadProtectionWaivers(project) {
    const { row, config } = await load(project);
    if (!row) return new Map();
    const actions = config.rules.filter(rule => canUseCard(rule.id) && rule.method === 'notify');
    const prefix = historyKey(project);
    const found = await Promise.all(actions.map(async ({ id }) => {
      const audit = await db.get('SELECT value FROM app_settings WHERE key >= ? AND key < ? AND value ILIKE ? ORDER BY key DESC LIMIT 1',
        prefix, prefix.slice(0, -1) + ';', `%"id":"${id}","method":"notify"%`);
      const record = audit && JSON.parse(audit.value);
      if (!record?.by || !record.at || !record.changed?.some(rule => rule.id === id && rule.method === 'notify')) return null;
      return [id, { by: record.by, at: record.at, revision: record.revision, key: settingKey(project), value: row.value }];
    }));
    return new Map(found.filter(Boolean));
  }

  function protectedActionWaivers(project, ctx) {
    if (!ctx) return loadProtectionWaivers(project);
    if (!protectionWaivers.has(ctx)) protectionWaivers.set(ctx, new Map());
    const cache = protectionWaivers.get(ctx);
    if (!cache.has(project)) cache.set(project, loadProtectionWaivers(project));
    return cache.get(project);
  }

  function validated(body) {
    if (!Array.isArray(body?.rules) || body.rules.length !== builtinIds.length || !Array.isArray(body.custom) || body.custom.length > 30) {
      throw invalid('請交八件內建規則，自訂事項上限為 30 件');
    }
    const lookup = new Map(body.rules.map(rule => [rule?.id, rule?.method]));
    const rules = builtinIds.map(id => {
      const method = lookup.get(id);
      if (!methodIds.has(method) || (method === 'card' && !canUseCard(id))) throw invalid('這個事項不支援選擇的確認方式');
      return { id, method };
    });
    const names = new Set();
    const custom = body.custom.map(rule => {
      const name = typeof rule?.name === 'string' ? rule.name.trim() : '';
      const normalized = name.normalize('NFKC').toLowerCase();
      if (!name || name.length > 80 || names.has(normalized)) throw invalid('自訂事項需要不重複的名稱，最多 80 字');
      if (!methodIds.has(rule.method) || rule.method === 'card') throw invalid('自訂事項不支援選擇的確認方式');
      names.add(normalized);
      return { name, method: rule.method };
    });
    return { rules, custom };
  }

  route('GET', '/api/projects/:id/approval-rules', async ({ ctx, me, params }) => {
    const { project, manager } = await projectOf(ctx, me, params.id);
    const [{ config }, flowV2, revisions] = await Promise.all([load(project.id), flowV2On(project.id), history(project.id)]);
    return { ...view(config, flowV2), projectName: project.name, editable: manager, history: revisions };
  });

  route('PUT', '/api/projects/:id/approval-rules', async ({ ctx, me, req, params }) => {
    const { project, manager } = await projectOf(ctx, me, params.id);
    if (me.kind !== 'human' || !manager) throw new ApiError(403, 'NOT_ADMIN', '只有管理員或專案負責人能改規則');
    await assertWritable(me, project.id);
    const body = await readJson(req), next = validated(body);
    const [{ row, config }, flowV2] = await Promise.all([load(project.id), flowV2On(project.id)]);
    if (body.revision !== config.revision) throw new ApiError(409, 'APPROVAL_RULES_CHANGED', '規則已更新，請重新整理再修改');
    const before = view(config, flowV2);
    const changed = next.rules.filter((rule, i) => rule.method !== before.rules[i].method);
    const beforeCustom = new Map(before.custom.map(rule => [rule.name, rule.method]));
    const customChanged = JSON.stringify(next.custom) !== JSON.stringify(before.custom);
    if (!changed.length && !customChanged) return { ...before, projectName: project.name, editable: true, history: await history(project.id) };
    const loosened = changed.some(rule => isLooser(before.rules.find(old => old.id === rule.id).method, rule.method)) ||
      next.custom.some(rule => isLooser(beforeCustom.get(rule.name) || 'existing', rule.method)) ||
      before.custom.some(rule => !next.custom.some(item => item.name === rule.name) && rule.method !== 'existing');
    if (loosened && body.confirmProjectName !== project.name) throw new ApiError(400, 'CONFIRM_PROJECT_NAME', '放寬前請輸入完整專案名稱');

    const revision = config.revision + 1, at = nowIso();
    const record = { revision, at, by: me.name, changed, customChanged, loosened, ...(customChanged ? { previousCustom: before.custom, custom: next.custom } : {}) };
    const saved = { ...next, rules: next.rules.filter(rule => rule.method !== defaultMethod(rule.id, flowV2)), revision, changeId: randId('rules') };
    const blob = JSON.stringify(saved), key = settingKey(project.id);
    const save = row
      ? ['UPDATE app_settings SET value = ? WHERE key = ? AND value = ?', [blob, key, row.value]]
      : ['INSERT INTO app_settings (key,value) VALUES (?,?) ON CONFLICT(key) DO NOTHING', [key, blob]];
    const auditKey = historyKey(project.id) + String(revision).padStart(12, '0');
    const [written] = await db.batch([save,
      ['INSERT INTO app_settings (key,value) SELECT ?,? WHERE EXISTS (SELECT 1 FROM app_settings WHERE key = ? AND value = ?) ON CONFLICT(key) DO NOTHING',
        [auditKey, JSON.stringify(record), key, blob]],
    ]);
    if (!written) throw new ApiError(409, 'APPROVAL_RULES_CHANGED', '規則已更新，請重新整理再修改');
    const afterCustom = new Map(next.custom.map(rule => [rule.name, rule.method]));
    const tightened = changed.some(rule => isLooser(rule.method, before.rules.find(old => old.id === rule.id).method)) ||
      next.custom.some(rule => isLooser(rule.method, beforeCustom.get(rule.name) || 'existing')) ||
      before.custom.some(rule => !afterCustom.has(rule.name) && isLooser('existing', rule.method));
    const memberIds = [...(await peopleMap(ctx)).values()].filter(person => person.id !== me.id && person.status === 'active' && projectsOf(person).includes(project.id)).map(person => person.id);
    for (let i = 0; i < memberIds.length; i += 40) {
      await createMessage(ctx, me, { project: project.id, text: `[通知] 專案的「要先問的事」已更新到第 ${revision} 版，請看專案設定。`, recipientIds: memberIds.slice(i, i + 40), ...(tightened ? {} : { replyFrom: [] }), requestId: `${saved.changeId}_${i}` }).catch(() => null);
    }
    return { ...view(saved, flowV2), projectName: project.name, editable: true, history: await history(project.id) };
  });
  return { versions, protectedActionWaivers };
}
