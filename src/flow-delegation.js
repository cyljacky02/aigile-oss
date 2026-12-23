const prefix = 'delegation:';

export function readDelegations(value) {
  try {
    const saved = JSON.parse(value);
    if (Array.isArray(saved)) return saved.filter(row => row?.id && row.toId);
    if (saved?.toId) return [{ ...saved, id: 'legacy', project: null, scope: 'standard' }];
  } catch { /* 舊值無法讀取時不給代理權限 */ }
  return [];
}

const starts = row => row.from ? Date.parse(row.from) : -Infinity;
const ends = row => row.until ? Date.parse(row.until) : Infinity;
const stateOf = (row, now) => row.endedAt ? 'ended' : !((ends(row) > now) && starts(row) < ends(row)) ? 'expired' : starts(row) > now ? 'scheduled' : 'active';
const escapeLike = value => String(value).replace(/[!%_]/g, m => '!' + m);

async function delegationRows(db) {
  return db.all("SELECT key, value FROM app_settings WHERE key >= 'delegation:' AND key < 'delegation;'");
}

export async function delegationPrincipals(db, ctx, memberId, now) {
  const rows = await (ctx.delegationRows ??= delegationRows(db));
  return rows.flatMap(row => {
    const owner = row.key.slice(prefix.length);
    return readDelegations(row.value).some(item => (owner === memberId || item.toId === memberId) && stateOf(item, now) === 'active') ? [owner] : [];
  });
}

export async function activeDelegations(db, project, humans, now, ctx) {
  const result = Object.create(null);
  const rows = ctx ? await (ctx.delegationRows ??= delegationRows(db)) : await delegationRows(db);
  for (const row of rows) {
    const owner = row.key.slice(prefix.length);
    if (!humans.has(owner)) continue;
    const selected = readDelegations(row.value).find(d => d.toId !== owner && humans.has(d.toId) &&
      (!d.project || d.project === project) && stateOf(d, now) === 'active');
    if (selected) result[owner] = selected;
  }
  return result;
}

export function approvalActors(ownerIds, transfers, delegations, { protectedStep = false, active = () => true } = {}) {
  const single = new Map();
  for (const event of transfers) {
    try {
      const value = JSON.parse(event.value);
      if (value.fromId && value.toId && active(value.toId)) single.set(value.fromId, value.toId);
    } catch { /* 只接受格式正確的轉交事件 */ }
  }
  return ownerIds.flatMap(ownerId => {
    const toId = single.get(ownerId);
    if (toId) return [{ ownerId, actorId: toId, transfer: true }];
    const records = [{ ownerId, actorId: ownerId }];
    const row = delegations[ownerId];
    if (row && (!protectedStep || row.scope === 'all')) {
      records.push({ ownerId, actorId: row.toId, delegationId: row.id, from: row.from, until: row.until });
    }
    return records;
  });
}

export function approvalEvent(value) {
  if (typeof value !== 'string') return {};
  if (/^[0-9a-f]{40}$/.test(value)) return { sha: value };
  try { return JSON.parse(value) || {}; } catch { return {}; }
}

export function approvalSeats(actors, by, me, who) {
  const occupied = new Set(by.map(vote => vote.onBehalf || vote.participantId));
  const pending = actors.filter(actor => !occupied.has(actor.ownerId));
  const eligible = [...new Set(actors.map(actor => actor.actorId))].map(who);
  const choices = pending.filter(actor => actor.actorId === me?.id)
    .sort((a, b) => Number(b.ownerId === me.id) - Number(a.ownerId === me.id));
  const delegates = pending.filter(actor => actor.ownerId !== actor.actorId);
  return { eligible, choices, pending: [...new Set(pending.map(actor => actor.actorId))].map(who), ...(delegates.length ? { delegates } : {}) };
}

export function registerFlowDelegation({ db, route, requireHuman, readJson, peopleMap, projectsOf, roIn, createMessage, randId, ApiError, invalid }) {
  const writableProjects = person => projectsOf(person).filter(project => !roIn(person, project));
  const sharedProjects = (a, b) => writableProjects(a).filter(project => writableProjects(b).includes(project));
  const rowsFor = id => db.get('SELECT value FROM app_settings WHERE key = ?', prefix + id);
  const display = (row, people, now) => ({ ...row, toName: people.get(row.toId)?.name || '', status: stateOf(row, now), active: stateOf(row, now) === 'active' });

  async function history(me, id = null) {
    const events = await db.all(`SELECT e.value, e.at, c.project, c.proj_no, c.title
      FROM card_step_events e JOIN cards c ON c.seq = e.card_seq
      WHERE e.ev IN ('approve', 'confirm', 'choose') AND e.value ILIKE ? ESCAPE '!' ORDER BY e.seq DESC`,
    `%"onBehalf":"${escapeLike(me.id)}"%`);
    return events.flatMap(event => {
      try {
        const value = JSON.parse(event.value);
        if (value.onBehalf !== me.id || !value.delegationId || (id && value.delegationId !== id) || !projectsOf(me).includes(event.project)) return [];
        return [{ delegationId: value.delegationId, project: event.project, cardNumber: event.proj_no, title: event.title, at: event.at, ...(value.sha ? { sha: value.sha } : {}) }];
      } catch { return []; }
    });
  }

  route('GET', '/api/me/delegation', async ({ me, ctx }) => {
    requireHuman(me);
    const now = Date.now();
    const [people, rows] = await Promise.all([peopleMap(ctx), delegationRows(db)]);
    const projects = writableProjects(me);
    const humans = [...people.values()].flatMap(p => {
      if (p.kind !== 'human' || p.status !== 'active' || p.id === me.id) return [];
      const both = sharedProjects(me, p);
      return both.length ? [{ participantId: p.id, name: p.name, role: p.role, projects: both }] : [];
    });
    const delegations = [];
    const incoming = [];
    for (const row of rows) {
      const ownerId = row.key.slice(prefix.length);
      const records = readDelegations(row.value);
      if (ownerId === me.id) delegations.push(...records.map(record => display(record, people, now)));
      else {
        const owner = people.get(ownerId);
        if (owner?.kind !== 'human' || owner.status !== 'active') continue;
        const shared = sharedProjects(me, owner);
        for (const record of records) if (record.toId === me.id && stateOf(record, now) === 'active' &&
          (record.project ? shared.includes(record.project) : shared.length)) incoming.push({ ...display(record, people, now), ownerId, ownerName: owner.name });
      }
    }
    delegations.sort((a, b) => starts(b) - starts(a));
    const ended = delegations.filter(record => record.status === 'expired' || record.status === 'ended');
    if (ended.length) {
      const counts = new Map();
      for (const entry of await history(me)) counts.set(entry.delegationId, (counts.get(entry.delegationId) || 0) + 1);
      for (const record of ended) record.approvalCount = counts.get(record.id) || 0;
    }
    return { delegations, delegation: delegations.find(record => record.active) || delegations.find(record => record.status === 'scheduled') || null, incoming, humans, projects };
  });

  route('GET', '/api/me/delegation/:id/history', async ({ me, params }) => {
    requireHuman(me);
    const record = readDelegations((await rowsFor(me.id))?.value).find(row => row.id === params.id);
    if (!record) throw new ApiError(404, 'NOT_FOUND', '找不到這段代理');
    return { items: await history(me, record.id) };
  });

  route('PUT', '/api/me/delegation', async ({ me, req, ctx }) => {
    requireHuman(me);
    const body = await readJson(req);
    const id = typeof body?.id === 'string' ? body.id : null;
    const toId = typeof body?.toId === 'string' ? body.toId.trim() : '';
    const ending = body?.end === true || body?.toId === null;
    if (!ending && !toId) throw invalid('請選擇代理人');
    const people = await peopleMap(ctx);
    const to = people.get(toId);
    const requestedProject = typeof body?.project === 'string' ? body.project.trim() || null : null;
    const scope = body?.scope ?? 'all';
    const now = Date.now(), at = new Date(now).toISOString();
    const from = body?.from || at, until = body?.until;
    let notifyProject = null;
    if (!ending) {
      if (to?.kind !== 'human' || to.status !== 'active' || to.id === me.id) throw invalid('代理只能選另一位在職的人類成員');
      const shared = sharedProjects(me, to);
      notifyProject = requestedProject || shared[0];
      if (!notifyProject || !shared.includes(notifyProject)) throw invalid('代理人必須是所選專案可操作的成員');
      if (!['all', 'standard'].includes(scope)) throw invalid('請選擇代理的同意範圍');
      if (typeof from !== 'string' || !Number.isFinite(Date.parse(from))) throw invalid('開始時間格式不正確');
      if (typeof until !== 'string' || !Number.isFinite(Date.parse(until))) throw invalid('結束時間必填');
      if (Date.parse(from) >= Date.parse(until) || Date.parse(until) <= now) throw invalid('結束時間要晚於開始時間及現在');
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      const previous = await rowsFor(me.id);
      const rows = readDelegations(previous?.value);
      const found = rows.find(row => row.id === id) || (!id && ending ? rows.find(row => stateOf(row, now) === 'active') || rows.find(row => stateOf(row, now) === 'scheduled') : null);
      if (id && !found) throw new ApiError(404, 'NOT_FOUND', '找不到這段代理');
      const state = found ? stateOf(found, now) : null;
      if (ending && (!found || ['ended', 'expired'].includes(state))) return { delegation: null };
      if (!ending && ['ended', 'expired'].includes(state)) throw new ApiError(409, 'DELEGATION_LOCKED', '已結束的代理請另排新的一段');
      if (!ending && state === 'active' && (found.toId !== toId || found.project !== requestedProject || found.scope !== scope || (found.from && Date.parse(found.from) !== Date.parse(from)))) {
        throw new ApiError(409, 'DELEGATION_LOCKED', '生效中的代理只能改結束時間');
      }
      const record = ending ? { ...found, endedAt: at, updatedAt: at } : {
        id: found?.id || randId('delegation'), toId, from: state === 'active' ? found.from : new Date(from).toISOString(), until: new Date(until).toISOString(), project: requestedProject, scope, updatedAt: at,
      };
      const remaining = rows.filter(row => row !== found);
      if (!ending && remaining.some(row => !row.endedAt && starts(row) < ends(record) && starts(record) < ends(row))) {
        throw new ApiError(409, 'DELEGATION_OVERLAP', '代理期間重疊，請先結束舊的代理或改選時間');
      }
      const value = JSON.stringify([...remaining, record]);
      const result = previous
        ? await db.run('UPDATE app_settings SET value = ? WHERE key = ? AND value = ?', value, prefix + me.id, previous.value)
        : await db.run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING', prefix + me.id, value);
      if (!result.changes) continue;
      if (!ending) await createMessage(ctx, me, { project: notifyProject, text: `[通知] ${me.name} 請你代為同意，代理期間 ${record.from} 至 ${record.until}。`, recipientIds: [to.id], replyFrom: [], requestId: `${record.id}_${now}` }).catch(() => null);
      return { delegation: ending ? null : display(record, people, now) };
    }
    throw new ApiError(409, 'DELEGATION_CHANGED', '代理清單剛更新，請重新整理再試');
  });
}
