import * as cardState from './card-state.js';
const CLOSED = "('已完成', '已封存', '已取消')";
// 已完成的卡還是要能掛到版本母卡上（做完才決定上哪一版）；封存、取消的不再掛
const NO_ATTACH = "('已封存', '已取消')";
const MANAGED_TYPES = "('決策', '人類紀錄')";
const LOG = 'INSERT INTO card_log (card_seq, at, by_id, via, text)';
const PARENT_OK = `seq = ? AND project = ? AND status NOT IN ${CLOSED} AND type NOT IN ${MANAGED_TYPES}`;
const DESCENDANTS = `WITH RECURSIVE family(seq) AS (
  SELECT seq FROM cards WHERE parent_seq = ? AND project = ?
  UNION
  SELECT c.seq FROM cards c JOIN family f ON f.seq = c.parent_seq WHERE c.project = ?
)`;
const ANCESTORS = `WITH RECURSIVE family(seq) AS (
  SELECT seq FROM cards WHERE seq = ? AND project = ?
  UNION
  SELECT c.parent_seq FROM cards c JOIN family f ON f.seq = c.seq
  WHERE c.parent_seq IS NOT NULL AND c.project = ?
)`;

export function parentFlow(flow) {
  if (!flow || (!flow.next && !flow.collection)) return flow;
  const { next, collection, ...rest } = flow;
  if (!rest.after && next?.join && next.flowId) rest.after = { flowId: next.flowId, ...(next.title ? { title: next.title } : {}) };
  return rest;
}

export function createCardParents({ db, nowIso, ApiError, invalid, load, pub, projectsOf, assertWritable, invalidatePeople, personRef }) {
  const conflict = message => new ApiError(409, 'CARD_PARENT_CONFLICT', message);
  const closed = status => ['已完成', '已封存', '已取消'].includes(status);
  const accepted = type => !['決策', '人類紀錄'].includes(type);
  const ref = (c, people) => ({
    cardId: pub(c), title: c.title, status: c.status,
    ...(people ? { owner: personRef(people, c.owner_id) } : {}),
  });
  const lock = (project, at) => [
    'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ['lock:card_parent:' + project, at],
  ];
  const bySeq = seq => db.get('SELECT * FROM cards WHERE seq = ?', seq);
  const children = seq => db.all(`SELECT * FROM cards WHERE parent_seq = ?
    ORDER BY CASE WHEN status IN ${CLOSED} THEN 1 ELSE 0 END, seq DESC`, seq);
  const descendantArgs = row => [row.seq, row.project, row.project];
  const descendants = row => db.all(`${DESCENDANTS} SELECT c.* FROM cards c JOIN family f ON f.seq = c.seq
    ORDER BY CASE WHEN c.status IN ${CLOSED} THEN 1 ELSE 0 END, c.seq DESC`, ...descendantArgs(row));
  const viaOf = me => me.kind === 'human' ? '網頁' : 'API';
  function canAttach(row, parent) {
    if (!accepted(row.type)) throw invalid('決策和人類紀錄不能設為子卡');
    if (!parent || !accepted(parent.type) || parent.project !== row.project) throw invalid('請選同專案的一般卡片當母卡');
    if (row.status === '已封存') throw conflict(`${pub(row)} 已封存，不能設母卡`);
    if (row.status === '已取消') throw conflict(`${pub(row)} 已取消，不能設母卡`);
    if (closed(parent.status)) throw conflict(`母卡 ${pub(parent)} 已經結案，請選還沒結案的母卡`);
    if (row.seq === parent.seq) throw conflict('不能把自己或自己的下層卡設為母卡');
  }
  async function writable(me, project) {
    if (!projectsOf(me).includes(project)) throw new ApiError(403, 'PROJECT_FORBIDDEN', '只有專案成員可以更改子母卡');
    await assertWritable(me, project);
  }
  async function newParent(me, project, type, id) {
    if (id === undefined || id === null) return null;
    if (typeof id !== 'string' || !id.trim()) throw invalid('parent 要帶母卡卡號或 null');
    await writable(me, project);
    const parent = await load(id, me);
    canAttach({ project, type }, parent);
    return parent;
  }
  function createParts(parent, at, me, uid) {
    if (!parent) return { before: [], where: '', args: [], after: [] };
    const existing = 'EXISTS (SELECT 1 FROM cards WHERE uid = ?)';
    return {
      before: [lock(parent.project, at), ['UPDATE cards SET version = version WHERE seq = ?', [parent.seq]]],
      where: ` WHERE EXISTS (SELECT 1 FROM cards WHERE ${PARENT_OK})`,
      args: [parent.seq, parent.project],
      after: [
        [`${LOG} SELECT seq, ?, ?, ?, ? FROM cards WHERE uid = ?`, [at, me.id, viaOf(me), `加入母卡 ${pub(parent)}`, uid]],
        [`${LOG} SELECT ?, ?, ?, ?, ? WHERE ${existing}`, [parent.seq, at, me.id, viaOf(me), '開立新子卡', uid]],
        [`UPDATE cards SET updated_at = ?, version = version + 1 WHERE seq = ? AND ${existing}`, [at, parent.seq, uid]],
      ],
    };
  }
  async function move(me, row, parentId, version) {
    await writable(me, row.project);
    if (version !== undefined && version !== row.version) throw conflict('卡片剛被修改，請重新讀取');
    if (parentId !== null && (typeof parentId !== 'string' || !parentId.trim())) throw invalid('parent 要帶母卡卡號或 null');
    const parent = parentId === null ? null : await load(parentId, me);
    const old = row.parent_seq ? await bySeq(row.parent_seq) : null;
    if ((parent?.seq ?? null) === (row.parent_seq ?? null)) return { previousParent: old ? ref(old) : null, parent: parent ? ref(parent) : null };
    if (parent) {
      canAttach(row, parent);
      const cycle = await db.get(`${ANCESTORS} SELECT seq FROM family WHERE seq = ?`, parent.seq, row.project, row.project, row.seq);
      if (cycle) throw conflict('不能把自己或自己的下層卡設為母卡');
    }
    const at = nowIso();
    const guard = `seq = ? AND version = ? AND project = ?${parent ? ` AND status NOT IN ${NO_ATTACH} AND type NOT IN ${MANAGED_TYPES}
      AND EXISTS (SELECT 1 FROM cards WHERE ${PARENT_OK})
      AND NOT EXISTS (${ANCESTORS} SELECT 1 FROM family WHERE seq = ?)` : ''}`;
    const args = [row.seq, row.version, row.project, ...(parent ? [parent.seq, row.project, parent.seq, row.project, row.project, row.seq] : [])];
    const log = (seq, text) => [`${LOG} SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM cards WHERE ${guard})`, [seq, at, me.id, viaOf(me), text, ...args]];
    const changingParents = [old, parent].filter(Boolean);
    const changes = await db.batch([
      lock(row.project, at),
      ...[row, ...changingParents].sort((a, b) => a.seq - b.seq).map(c => ['UPDATE cards SET version = version WHERE seq = ?', [c.seq]]),
      log(row.seq, parent ? `加入母卡 ${pub(parent)}${old ? '（原母卡 ' + pub(old) + '）' : ''}` : `移出母卡 ${pub(old)}`),
      ...(old ? [log(old.seq, `移出子卡 ${pub(row)}`)] : []),
      ...(parent ? [log(parent.seq, `加入子卡 ${pub(row)}`)] : []),
      ...changingParents.map(c => [`UPDATE cards SET updated_at = ?, version = version + 1 WHERE seq = ?
        AND EXISTS (SELECT 1 FROM cards WHERE ${guard})`, [at, c.seq, ...args]]),
      ...(parent ? [[`INSERT INTO card_step_events (card_seq, step_id, ev, by_id, at)
        SELECT ?, '__flow__', 'parentPicked', ?, ? WHERE EXISTS (SELECT 1 FROM cards WHERE ${guard})`, [row.seq, me.id, at, ...args]]] : []),
      [`UPDATE cards SET parent_seq = ?, updated_at = ?, version = version + 1 WHERE ${guard}`, [parent?.seq ?? null, at, ...args]],
    ]);
    if (!changes.at(-1)) throw conflict('子母卡狀態已變，請重新讀取');
    invalidatePeople();
    return { previousParent: old ? ref(old) : null, parent: parent ? ref(parent) : null };
  }
  async function detail(row, people) {
    const [up, down] = await Promise.all([
      row.parent_seq ? db.all(`${ANCESTORS} SELECT c.* FROM cards c JOIN family f ON f.seq = c.seq`, row.parent_seq, row.project, row.project) : [],
      descendants(row),
    ]);
    const byId = new Map(up.map(c => [c.seq, c])), ancestors = [];
    let parent = byId.get(row.parent_seq);
    while (parent && parent.seq !== row.seq) {
      ancestors.push(ref(parent, people));
      byId.delete(parent.seq);
      parent = byId.get(parent.parent_seq);
    }
    const grouped = new Map();
    for (const c of down) {
      if (!grouped.has(c.parent_seq)) grouped.set(c.parent_seq, []);
      grouped.get(c.parent_seq).push(c);
    }
    const keyBySeq = new Map(down.map(c => [c.seq, pub(c)]));
    keyBySeq.set(row.seq, pub(row));
    const card = c => ({ ...ref(c, people), ...counts(grouped.get(c.seq) || []), parentId: keyBySeq.get(c.parent_seq) });
    const direct = grouped.get(row.seq) || [];
    return { parent: ancestors[0] || null, ancestors: ancestors.reverse(), ...counts(direct),
      children: direct.map(card), descendants: down.map(card) };
  }
  function counts(rows) {
    return { childCount: rows.length, doneChildCount: rows.filter(c => ['已完成', '已封存'].includes(c.status)).length };
  }
  async function summaries(rows) {
    if (!rows.length) return new Map();
    const parentIds = [...new Set(rows.map(c => c.parent_seq).filter(Boolean))];
    const [parents, totals] = await Promise.all([
      parentIds.length ? db.all('SELECT seq, title, status, project, proj_no FROM cards WHERE seq IN (SELECT value FROM json_each(?))', JSON.stringify(parentIds)) : [],
      db.all(`SELECT parent_seq, COUNT(*) AS n, SUM(CASE WHEN status IN ('已完成','已封存') THEN 1 ELSE 0 END) AS done
        FROM cards WHERE parent_seq IN (SELECT value FROM json_each(?)) GROUP BY parent_seq`, JSON.stringify(rows.map(c => c.seq))),
    ]);
    const p = new Map(parents.map(c => [c.seq, ref(c)])), t = new Map(totals.map(c => [c.parent_seq, { childCount: Number(c.n), doneChildCount: Number(c.done) }]));
    return new Map(rows.map(c => [c.seq, { ...(p.has(c.parent_seq) ? { parent: p.get(c.parent_seq) } : {}), ...t.get(c.seq) }]));
  }
  async function rejectProjectMove(row) {
    if (row.parent_seq || (await db.get('SELECT seq FROM cards WHERE parent_seq = ? LIMIT 1', row.seq))) {
      throw conflict('請先解除子母卡關係，再移到別的專案');
    }
  }
  async function closeSelection(me, row, body = {}) {
    if (body.closeChildren === undefined && body.detachUnchecked === undefined) return {};
    if (me.kind !== 'human') throw invalid('AI 結母卡會同時結全部子卡，請先移出要保留的卡');
    if (!Array.isArray(body.closeChildren) || body.closeChildren.some(id => typeof id !== 'string')) throw invalid('closeChildren 要帶卡號清單');
    if (body.detachUnchecked !== undefined && typeof body.detachUnchecked !== 'boolean') throw invalid('detachUnchecked 要帶布林值');
    const current = new Map((await descendants(row)).map(c => [pub(c), c.seq]));
    const choice = [...new Set(body.closeChildren)].map(id => current.get(id));
    if (choice.some(id => id === undefined)) throw conflict('子卡清單已變，請重新確認');
    return { choice, detach: body.detachUnchecked !== false };
  }
  async function closeAttached(me, row, selection = {}) {
    if (!(await db.get('SELECT seq FROM cards WHERE parent_seq = ? LIMIT 1', row.seq))) return [];
    const at = nowIso(), trigger = `隨母卡 ${pub(row)} 結案`;
    const doneFlow = "EXISTS (SELECT 1 FROM card_flows f WHERE f.card_seq = cards.seq AND f.flow_id <> '' AND json_extract(f.state, '$.kind') = 'done')";
    const guard = `seq IN (SELECT seq FROM family) AND status NOT IN ${CLOSED}
      ${selection.flowOnly ? 'AND ' + doneFlow : ''}
      AND EXISTS (SELECT 1 FROM cards WHERE seq = ? AND status = '已完成')`;
    const tree = descendantArgs(row);
    const chosen = selection.choice ? ' AND seq IN (SELECT value FROM json_each(?))' : '';
    const picked = [row.seq, ...(selection.choice ? [JSON.stringify(selection.choice)] : [])];
    const dropped = selection.detach ? [
      [`${DESCENDANTS} ${LOG} SELECT seq, ?, ?, ?, ? FROM cards WHERE ${guard} AND seq NOT IN (SELECT value FROM json_each(?))`,
        [...tree, at, me.id, viaOf(me), `母卡 ${pub(row)} 結案時移出`, ...picked]],
      [`${DESCENDANTS} UPDATE cards SET parent_seq = NULL, updated_at = ?, version = version + 1
        WHERE ${guard} AND seq NOT IN (SELECT value FROM json_each(?))`, [...tree, at, ...picked]],
    ] : [];
    const changes = await db.batch([
      lock(row.project, at),
      ['UPDATE cards SET version = version WHERE seq = ?', [row.seq]],
      [`${DESCENDANTS} UPDATE cards SET version = version WHERE seq IN (SELECT seq FROM family)`, tree],
      [`${DESCENDANTS} ${LOG} SELECT seq, ?, ?, ?, ? FROM cards WHERE ${guard}${chosen}`,
        [...tree, at, me.id, '母卡結案', trigger, ...picked]],
      ...(!selection.flowOnly ? [[`${DESCENDANTS} INSERT INTO card_step_events (card_seq, step_id, ev, value, reason, by_id, at)
        SELECT seq, '__flow__', 'manualStatus', ?, ?, ?, ? FROM cards
        WHERE ${guard}${chosen} AND EXISTS (SELECT 1 FROM card_flows WHERE card_seq = cards.seq AND flow_id <> '')`,
        [...tree, JSON.stringify({ status: '已完成', parent: pub(row) }), trigger, me.id, at, ...picked]]] : []),
      cardState.transition(null, '已完成', null, { at, set: { done_by: me.id, done_at: at, verified_by: me.id, verified_at: at },
        prefix: [`${DESCENDANTS} `, tree], where: [`${guard}${chosen}`, picked] }).update,
      ...dropped,
    ]);
    if (selection.flowOnly) {
      const pending = await db.all(`${DESCENDANTS} SELECT c.seq, c.project, c.proj_no FROM cards c
        WHERE c.seq IN (SELECT seq FROM family) AND c.status NOT IN ${CLOSED} ORDER BY c.seq`, ...tree);
      const keys = pending.map(pub);
      for (let i = 0; i < keys.length; i += 20) {
        await db.run(`${LOG} VALUES (?,?,?,?,?)`, row.seq, at, 'system', '系統', '流程自動結案時保留未結案子卡：' + keys.slice(i, i + 20).join('、'));
      }
    }
    if (!changes[selection.flowOnly ? 4 : 5]) return [];
    return db.all(`SELECT c.* FROM cards c WHERE c.done_at = ? AND c.done_by = ? AND c.status = '已完成'
      AND EXISTS (SELECT 1 FROM card_log l WHERE l.card_seq = c.seq AND l.at = c.done_at AND l.via = '母卡結案' AND l.text = ?)
      ORDER BY c.seq`, at, me.id, trigger);
  }
  async function closedOn(row) {
    const cards = await db.all(`SELECT c.seq, c.project, c.proj_no FROM cards c
      JOIN card_log l ON l.card_seq = c.seq AND l.at = c.done_at
      WHERE c.project = ? AND c.status = '已完成' AND c.done_at >= ?
        AND l.via = '母卡結案' AND l.text = ? ORDER BY c.seq`, row.project, row.done_at, `隨母卡 ${pub(row)} 結案`);
    return cards.map(pub);
  }
  async function resolvePrompt(row) {
    const prefix = `flow_parent_${row.seq}_`;
    const changed = await db.run(`UPDATE notifications SET status = 'acked', acked_at = ?
      WHERE status = 'pending' AND message_id IN (
        SELECT m.id FROM messages m JOIN card_msgs cm ON cm.message_id = m.id
        WHERE cm.card_seq = ? AND substr(m.request_id, 1, ?) = ?
      )`, nowIso(), row.seq, prefix.length, prefix);
    if (changed.changes) invalidatePeople();
  }
  return { accepted, lock, newParent, createParts, move, detail, summaries, rejectProjectMove, children, ref, closeSelection, closeAttached, closedOn, resolvePrompt };
}
