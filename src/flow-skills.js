import { SHARED, targetOf } from './skill-package.ts';

// Only a currently published skill can be assigned. A fixed version can use
// an older published revision of that same skill.
export async function flowSkillCatalog(db, project, { pendingBy = null, manage = false } = {}) {
  const rows = await db.all(`SELECT id, name, version, status, roles, has_scripts, description
    FROM skills WHERE project = ? AND (status IN ('published', 'superseded')
      OR (status = 'pending' AND (? = 1 OR uploaded_by = ?)))
    ORDER BY name, version DESC`, project, manage ? 1 : 0, pendingBy);
  // 這個專案選用的共用技能（上架中的最新版）也能指定給流程步驟
  rows.push(...await db.all(`SELECT s.id, s.name, s.version, s.status, u.roles, s.has_scripts, s.description
    FROM skill_uses u JOIN skills s ON s.project = ? AND s.name = u.name AND s.status = 'published' WHERE u.project = ?`, SHARED, project));
  const versions = new Map();
  for (const row of rows) {
    if (row.status === 'pending') continue;
    const list = versions.get(row.name) || [];
    list.push(row);
    versions.set(row.name, list);
  }
  return rows.filter(row => row.status !== 'superseded').map(row => ({
    id: row.id, name: row.name, version: row.version, status: row.status,
    description: row.description, hasScripts: !!row.has_scripts,
    roles: targetOf(row).roles,
    versions: (versions.get(row.name) || []).map(version => version.version),
    scriptVersions: (versions.get(row.name) || []).filter(version => version.has_scripts).map(version => version.version),
  }));
}

export function resolveFlowSkills(refs, catalog) {
  return (refs || []).map(ref => {
    const published = catalog.find(skill => skill.name === ref.name && skill.status === 'published');
    const version = ref.version ?? published?.version ?? null;
    return { name: ref.name, version, fixed: ref.version != null,
      available: !!published?.versions.includes(version), latest: published?.version ?? null, hasScripts: !!published?.scriptVersions.includes(version) };
  });
}

export async function withSkillInstallation(db, project, refs, participantId) {
  if (!refs?.length || !participantId) return refs || [];
  const rows = await db.all(`SELECT s.name, s.version FROM skill_installs i JOIN skills s ON s.id = i.skill_id
    WHERE i.ai_id = ? AND (s.project = ? OR (s.project = ? AND s.name IN (SELECT name FROM skill_uses WHERE project = ?))) ORDER BY i.at DESC, s.version DESC`, participantId, project, SHARED, project);
  return refs.map(ref => {
    const installed = rows.filter(row => row.name === ref.name);
    return { ...ref, installed: installed.some(row => row.version === ref.version), installedVersion: installed[0]?.version ?? null };
  });
}

export function skillDirection(refs, ai) {
  if (!refs?.length) return '';
  const labels = refs.map(ref => `${ref.name}${ref.version ? ` 第 ${ref.version} 版` : ''}` + (!ref.available ? '（已下架）' :
    !ai || ref.installed ? '' : ref.installedVersion ? `（上次同步為第 ${ref.installedVersion} 版）` : '（尚未回報安裝）'));
  if (!ai) return '建議用技能 ' + labels.join('、');
  const sync = refs.every(ref => ref.available && ref.installed) ? '上次同步的技能都已裝好，版本正確。' :
    `${refs.some(ref => ref.available && !ref.installed) ? '請由主人在「我的 AI」按同步，或沿用技能庫的 aigile-setup.mjs --skills-only 同步指令。' : ''}${refs.some(ref => ref.available && !ref.installed && ref.hasScripts) ? '含腳本的版本要主人先按「允許」。' : ''}裝不上請回報 [受阻]。`;
  return `用技能 ${labels.join('、')}。${sync}交件與標完成都帶 skills，每項填 {name, version} 或 {name, skipped: "原因"}。`;
}

export async function skillUse(db, project, refs, me, input, ApiError) {
  if (!refs?.length || me.kind !== 'ai') return [];
  const required = resolveFlowSkills(refs, await flowSkillCatalog(db, project));
  const fail = () => { throw new ApiError(400, 'SKILL_REQUIRED',
    '請在 skills 回報每個指定技能的實際版本，或填 skipped 說明原因：' + required.map(x => x.name).join('、')); };
  if (!Array.isArray(input) || input.length !== required.length) fail();
  return required.map(ref => {
    const matches = input.filter(x => x?.name === ref.name);
    if (matches.length !== 1) fail();
    const { version, skipped } = matches[0];
    if (typeof skipped === 'string' && skipped.trim() && skipped.trim().length <= 300 && version === undefined) {
      return { name: ref.name, skipped: skipped.trim(), requestedVersion: ref.version };
    }
    if (skipped !== undefined || !Number.isSafeInteger(version) || version < 1) fail();
    return { name: ref.name, version, requestedVersion: ref.version, mismatch: ref.version !== null && version !== ref.version };
  });
}

export function skillUseWrites(card, step, me, at, used, events, since, where = '', args = []) {
  if (!used.length) return [];
  const value = JSON.stringify(used);
  const last = events.findLast(e => e.step_id === step.id && e.ev === 'skillsUsed' && e.seq > since);
  if (last?.value === value && last.by_id === me.id) return [];
  const summary = used.map(x => x.skipped ? `${x.name} 略過（${x.skipped}）`
    : `${x.name} 第 ${x.version} 版${x.mismatch ? `（要第 ${x.requestedVersion} 版）` : ''}`).join('、');
  const newReceipt = (where ? where + ' AND ' : ' WHERE ') + `NOT EXISTS (
    SELECT 1 FROM card_step_events WHERE seq = (SELECT MAX(seq) FROM card_step_events
      WHERE card_seq = ? AND step_id = ? AND ev = 'skillsUsed' AND seq > ?) AND value = ? AND by_id = ?)`;
  const receiptArgs = [...args, card.seq, step.id, since, value, me.id];
  return [
    ['INSERT INTO card_log (card_seq, at, by_id, via, text) SELECT ?,?,?,?,?' + newReceipt,
      [card.seq, at, me.id, 'API', `流程「${step.name}」技能：${summary}`, ...receiptArgs]],
    ['INSERT INTO card_step_events (card_seq, step_id, ev, value, by_id, at) SELECT ?,?,?,?,?,?' + newReceipt,
      [card.seq, step.id, 'skillsUsed', value, me.id, at, ...receiptArgs]],
  ];
}
