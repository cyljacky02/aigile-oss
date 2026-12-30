import { selectWorkflow } from './workflow.js';

const sha40 = /^[0-9a-f]{40}$/;
const actions = ['pushMain', 'migrate', 'deploy'];
const statuses = ['open', 'released', 'cancelled'];
const matchRepo = (repo, value) => typeof value === 'string' &&
  (repo.name === value || repo.url.replace(/\/+$/, '').toLowerCase() === value.replace(/\/+$/, '').toLowerCase());
const matchScope = (row, project) => row?.project === project;
const batchLine = /^[ \t]*批次[ \t]*[:：][ \t]*(bat_[A-Za-z0-9_-]+)[ \t]+v([1-9]\d*)[ \t]*$/gm;
export function batchReference(text) {
  const lines = String(text || '').match(/^[ \t]*批次[ \t]*[:：].*$/gm) || [];
  if (!lines.length) return null;
  const matches = [...String(text).matchAll(batchLine)];
  const first = matches[0];
  return first && lines.length === 1 && Number.isSafeInteger(+first[2])
    ? { id: first[1], version: +first[2] } : {};
}

export function registerReleaseBatches({ db, route, projectsOf, reposMap, workflowOf, reviewOf, cardSeqByKey, cardKey,
  isManager, peopleMap, assertWritable, ApiError, invalid, readJson, randId, nowIso, roleNamesIn = p => [p.role_key, p.role].filter(Boolean), memberReady = async () => {} }) {
  const notFound = message => new ApiError(404, 'NOT_FOUND', message);
  const denied = message => new ApiError(403, 'FORBIDDEN', message);
  const conflict = (code, message) => new ApiError(409, code, message);
  const except = seq => db.all('SELECT * FROM card_exceptions WHERE card_seq = ? ORDER BY seq DESC', seq);
  const batchById = id => db.get('SELECT * FROM batches WHERE id = ?', id);
  const reposOf = async project => (await reposMap())[project]?.items || [];
  const normalizeRepo = (repos, value) => repos.find(r => matchRepo(r, value))?.url;
  const projectRead = (me, project) => {
    if (!projectsOf(me).includes(project)) throw notFound('找不到這個專案');
  };
  async function getCard(id, project) {
    const seq = await cardSeqByKey(id);
    const card = seq ? await db.get('SELECT * FROM cards WHERE seq = ?', seq) : null;
    return matchScope(card, project) ? card : null;
  }
  async function visibleCard(id, me) {
    const seq = await cardSeqByKey(id);
    const card = seq ? await db.get('SELECT * FROM cards WHERE seq = ?', seq) : null;
    if (!card || !projectsOf(me).includes(card.project)) throw notFound('找不到這張卡');
    return card;
  }
  const flowFor = (definition, card, exceptions) =>
    definition && selectWorkflow(definition, card.type, !!JSON.parse(exceptions.find(e => e.kind === 'emergency')?.details || '{}').on);
  async function canChangeBatch(ctx, me, project, cards) {
    await assertWritable(me, project);
    if (await isManager(ctx, me, project)) return;
    await memberReady();
    const definition = (await workflowOf([project]))[project];
    const allowed = await Promise.all(cards.map(async card => {
      const flow = flowFor(definition, card, await except(card.seq));
      return flow?.steps.some(step => ['integrate', 'pushMain'].includes(step.action) &&
        (step.assignee.kind === 'person' ? step.assignee.id === me.id : roleNamesIn(me, project).includes(step.assignee.id))); // 人類看專案角色
    }));
    if (!allowed.length || !allowed.every(Boolean)) throw denied('只有整合、推主分支的負責人或專案負責人能改批次');
  }

  const unique = (items, key, label) => {
    if (new Set(items.map(key)).size !== items.length) throw invalid(label);
    return items;
  };
  function list(items, max, label, min = 0) {
    if (!Array.isArray(items) || items.length < min || items.length > max) throw invalid(label);
    return items;
  }
  async function normalize(project, body) {
    const repos = await reposOf(project);
    const cards = await Promise.all(list(body.cards, 50, 'cards 需為 1 到 50 個卡號', 1).map(id =>
      typeof id === 'string' && id.length <= 80 ? getCard(id, project) : null));
    if (cards.some(c => !c)) throw invalid('批次只能加入同專案的卡片');
    const keys = unique(cards.map(cardKey), id => id, '批次卡號重複').sort();
    const repositories = unique(list(body.repositories, 5, 'repositories 需為 1 到 5 個程式庫', 1).map(row => {
      const repo = normalizeRepo(repos, row?.repo);
      if (!repo || !sha40.test(row?.sha || '')) throw invalid('批次需填專案程式庫與 40 碼 SHA');
      return { repo, sha: row.sha };
    }), r => r.repo, '批次程式庫重複').sort((a, b) => a.repo.localeCompare(b.repo));
    const targets = new Map(repositories.map(r => [r.repo, r.sha]));
    const selected = unique(list(body.actions, 3, 'actions 需指定批次動作', 1), x => x, '動作重複').sort();
    if (selected.some(x => !actions.includes(x))) throw invalid('批次動作只收推主分支、遷移與部署');
    const migrations = unique(list(body.migrations ?? [], 100, 'migrations 格式不符').map(row => {
      const repo = normalizeRepo(repos, row?.repo);
      const file = row?.file;
      if (!targets.has(repo) || typeof file !== 'string' || file.length > 200 || !/^(?:[-\w.]+\/)*[-\w.]+\.sql$/.test(file) || file.split('/').some(s => s === '.' || s === '..'))
        throw invalid('遷移必須指定批次內的程式庫與 SQL 檔名');
      return { repo, file };
    }), m => JSON.stringify([m.repo, m.file]), '遷移檔重複').sort((a, b) => a.repo.localeCompare(b.repo) || a.file.localeCompare(b.file));
    if (selected.includes('migrate') !== !!migrations.length) throw invalid('遷移動作與遷移檔需同時指定');
    const comparisons = unique(list(body.comparisons ?? [], 250, 'comparisons 格式不符').map(p => {
      const repo = normalizeRepo(repos, p?.repo);
      if (!keys.includes(p?.cardId) || !targets.has(repo) || !sha40.test(p?.fromSha || '') || p?.toSha !== targets.get(repo) ||
          !['ancestor', 'sameTree', 'different'].includes(p?.relation)) throw invalid('比對需對上批次卡號、程式庫與上線 SHA');
      return { cardId: p.cardId, repo, fromSha: p.fromSha, toSha: p.toSha, relation: p.relation };
    }), p => JSON.stringify([p.cardId, p.repo]), '同一張卡與程式庫只能附一份比對')
      .sort((a, b) => a.cardId.localeCompare(b.cardId) || a.repo.localeCompare(b.repo));
    return { cards, content: { cards: keys, repositories, migrations, actions: selected, comparisons } };
  }

  function view(row) {
    return { id: row.id, project: row.project, version: row.version, status: row.status, ...JSON.parse(row.content),
      createdBy: row.created_by, createdAt: row.created_at, updatedBy: row.updated_by, updatedAt: row.updated_at };
  }
  async function reviewedTargets(card, review, repos, exceptions) {
    const targets = new Map();
    if (review?.state !== 'passed') return targets;
    const metadata = review.roundId ? await db.get('SELECT manifest FROM review_change_sets WHERE card_seq = ? AND round_id = ?', card.seq, review.roundId) : null;
    const manifest = metadata ? JSON.parse(metadata.manifest) : null;
    for (const row of manifest?.repositories || []) {
      const repo = normalizeRepo(repos, row.origin || row.url || row.repo);
      if (repo && sha40.test(row.sha || '')) targets.set(repo, new Set([row.sha]));
    }
    const specified = review.repo || manifest?.origin;
    const single = specified ? normalizeRepo(repos, specified) : repos.length === 1 ? repos[0].url : null;
    if (single && !targets.has(single) && sha40.test(review.version || '')) targets.set(single, new Set([review.version]));
    for (const e of [...exceptions].reverse()) {
      if (e.kind !== 'noRereview' || e.round_id !== review.roundId || !targets.get(e.repo)?.has(e.from_sha)) continue;
      targets.get(e.repo).add(e.to_sha);
    }
    return targets;
  }
  async function checksFor(card, batch, ctx, known = {}) {
    const cardId = cardKey(card);
    const [review, repos, exceptions] = await Promise.all([
      known.review === undefined ? reviewOf(card, ctx) : known.review, reposOf(card.project), known.exceptions || except(card.seq),
    ]);
    const targets = await reviewedTargets(card, review, repos, exceptions);
    const touched = batch.comparisons.filter(p => p.cardId === cardId);
    return batch.repositories.map(r => {
      const proof = touched.find(p => p.repo === r.repo);
      const effective = targets.get(r.repo);
      const repoName = repos.find(repo => matchRepo(repo, r.repo))?.name || r.repo.split('/').filter(Boolean).at(-1);
      return { cardId, repo: r.repo, repoName, sha: r.sha, ...(proof ? { proof } : {}), state: !proof ? 'missing'
        : effective?.has(proof.fromSha) && proof.relation !== 'different' ? 'passed' : 'mismatch' };
    });
  }
  async function batchDetails(row, ctx) {
    const batch = view(row);
    const cards = await Promise.all(batch.cards.map(id => getCard(id, row.project)));
    const checks = await Promise.all(cards.map((c, i) => c ? checksFor(c, batch, ctx)
      : batch.repositories.map(r => ({ cardId: batch.cards[i], repo: r.repo, sha: r.sha, state: 'mismatch' }))));
    return { ...batch, reviewChecks: checks.flat() };
  }
  route('POST', '/api/projects/:id/batches', async ({ ctx, me, params, req }) => {
    projectRead(me, params.id);
    const { content, cards } = await normalize(params.id, await readJson(req));
    await canChangeBatch(ctx, me, params.id, cards);
    const id = randId('bat'), at = nowIso(), json = JSON.stringify(content);
    await db.batch([
      ['INSERT INTO batches (id, project, version, status, content, created_by, created_at, updated_by, updated_at) VALUES (?,?,1,?,?,?,?,?,?)', [id, params.id, 'open', json, me.id, at, me.id, at]],
      ['INSERT INTO batch_versions (batch_id, version, status, content, by_id, at) VALUES (?,1,?,?,?,?)', [id, 'open', json, me.id, at]],
    ]);
    return batchDetails(await batchById(id), ctx);
  });
  route('GET', '/api/projects/:id/batches', async ({ me, params }) => {
    projectRead(me, params.id);
    const rows = await db.all('SELECT * FROM batches WHERE project = ? ORDER BY updated_at DESC, id DESC', params.id);
    return { items: rows.map(view) };
  });
  async function projectBatch(me, params) {
    projectRead(me, params.id);
    const row = await batchById(params.batchId);
    if (!matchScope(row, params.id)) throw notFound('找不到這個批次');
    return row;
  }
  route('GET', '/api/projects/:id/batches/:batchId', async ({ ctx, me, params }) => {
    const row = await projectBatch(me, params);
    const batch = await batchDetails(row, ctx);
    const versions = await db.all('SELECT version, status, content, by_id, at FROM batch_versions WHERE batch_id = ? ORDER BY version DESC', row.id);
    return { ...batch, versions: versions.map(v => ({ version: v.version, status: v.status, ...JSON.parse(v.content), by: v.by_id, at: v.at })) };
  });
  route('PATCH', '/api/projects/:id/batches/:batchId', async ({ ctx, me, params, req }) => {
    const row = await projectBatch(me, params);
    const body = await readJson(req);
    if (body.baseVersion !== row.version) throw conflict('BATCH_VERSION_CHANGED', '批次版本已變更，請重讀後再修改');
    if (row.status !== 'open') throw conflict('BATCH_CLOSED', '批次已結束');
    const old = JSON.parse(row.content);
    const { content, cards } = await normalize(params.id, { ...old, ...body });
    const prior = await Promise.all(old.cards.filter(id => !content.cards.includes(id)).map(id => getCard(id, params.id)));
    await canChangeBatch(ctx, me, params.id, [...cards, ...prior.filter(Boolean)]);
    const status = body.status ?? row.status;
    if (!statuses.includes(status)) throw invalid('批次狀態不符');
    const json = JSON.stringify(content);
    if (json === row.content && status === row.status) return batchDetails(row, ctx);
    const version = row.version + 1, at = nowIso();
    const [changed] = await db.batch([
      ['UPDATE batches SET version = ?, status = ?, content = ?, updated_by = ?, updated_at = ? WHERE id = ? AND version = ?', [version, status, json, me.id, at, row.id, row.version]],
      ['INSERT INTO batch_versions (batch_id, version, status, content, by_id, at) SELECT id, version, status, content, updated_by, updated_at FROM batches WHERE id = ? AND version = ? ON CONFLICT (batch_id, version) DO NOTHING', [row.id, version]],
    ]);
    if (!changed) throw conflict('BATCH_VERSION_CHANGED', '批次版本已變更，請重讀後再修改');
    return batchDetails(await batchById(row.id), ctx);
  });

  async function saveException(card, me, kind, reason, details, review = {}) {
    const at = nowIso();
    await db.batch([
      ['INSERT INTO card_exceptions (card_seq, kind, repo, from_sha, to_sha, round_id, reason, details, by_id, at) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [card.seq, kind, review.repo || null, review.fromSha || null, review.toSha || null, review.roundId || null, reason, JSON.stringify(details), me.id, at]],
      ['INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)', [card.seq, at, me.id, 'API',
        (kind === 'emergency' ? (details.on ? '緊急切換' : '解除緊急切換') : '不用重審') + '：' + reason]],
    ]);
  }
  function reasonOf(body) {
    if (typeof body.reason !== 'string' || !body.reason.trim() || body.reason.trim().length > 500) throw invalid('原因必填，最多 500 字');
    return body.reason.trim();
  }
  route('POST', '/api/cards/:id/emergency', async ({ ctx, me, params, req }) => {
    const c = await visibleCard(params.id, me);
    await assertWritable(me, c.project);
    if (!await isManager(ctx, me, c.project)) throw denied('只有專案負責人能切換緊急流程');
    const body = await readJson(req), reason = reasonOf(body);
    if (typeof body.on !== 'boolean') throw invalid('on 需為布林值');
    const definition = (await workflowOf([c.project]))[c.project];
    const emergency = definition && selectWorkflow(definition, c.type, true);
    if (body.on && !emergency) throw conflict('NO_EMERGENCY_FLOW', '專案沒有適用的緊急流程');
    const normal = definition && selectWorkflow(definition, c.type);
    const key = s => s.action === 'custom' ? s.name : s.action;
    const skipped = body.on ? (normal?.steps || []).filter(s => !emergency.steps.some(e => key(e) === key(s))).map(s => s.name) : [];
    await saveException(c, me, 'emergency', reason, { on: body.on, skipped });
    return { on: body.on, skipped };
  });
  route('POST', '/api/cards/:id/review/no-rereview', async ({ ctx, me, params, req }) => {
    const c = await visibleCard(params.id, me);
    await assertWritable(me, c.project);
    const body = await readJson(req), reason = reasonOf(body);
    const { fromSha, toSha } = body;
    if (!sha40.test(fromSha || '') || !sha40.test(toSha || '') || fromSha === toSha) throw invalid('請填不同的原始與新 40 碼 SHA');
    const [review, repos, exceptions] = await Promise.all([reviewOf(c, ctx), reposOf(c.project), except(c.seq)]);
    const repo = normalizeRepo(repos, body.repo);
    if (!repo) throw invalid('請指定專案程式庫');
    if (review?.state !== 'passed' || !(review.passed?.by?.participantId === me.id ||
      review.reviewers?.some(r => r.participantId === me.id && r.result === 'pass'))) throw denied('只有上次審查通過的審查者能記不用重審');
    const targets = (await reviewedTargets(c, review, repos, exceptions)).get(repo);
    if (!targets?.has(fromSha)) throw conflict('REVIEW_SHA_MISMATCH', '原 SHA 未在此程式庫通過審查');
    await saveException(c, me, 'noRereview', reason, {}, { repo, fromSha, toSha, roundId: review.roundId });
    return { repo, fromSha, toSha, reason };
  });

  async function workflowMetadata(c, ctx, { review, exceptions } = {}) {
    const rows = exceptions || await except(c.seq);
    const people = rows.length ? await peopleMap(ctx) : null;
    const projectBatches = await db.all("SELECT * FROM batches WHERE project = ? AND status != 'cancelled' ORDER BY updated_at DESC, id DESC", c.project);
    const batch = projectBatches.map(view).find(b => b.cards.includes(cardKey(c)));
    return {
      ...(rows.length ? { exceptions: rows.map(e => ({ kind: e.kind, reason: e.reason, at: e.at,
        by: { participantId: e.by_id, name: people.get(e.by_id)?.name || '?' },
        ...(e.kind === 'emergency' ? JSON.parse(e.details) : { repo: e.repo, fromSha: e.from_sha, toSha: e.to_sha }),
      })) } : {}),
      ...(batch ? { batch: { id: batch.id, version: batch.version, status: batch.status, reviewChecks: await checksFor(c, batch, ctx, { review, exceptions: rows }) } } : {}),
    };
  }

  async function batchRows(messages) {
    const ids = [...new Set(messages.map(m => batchReference(m.text)?.id).filter(Boolean))];
    if (!ids.length) return new Map();
    return new Map((await db.all('SELECT * FROM batches WHERE id = ANY(?)', ids)).map(row => [row.id, row]));
  }
  function approvalState(text, project, rows, items) {
    const ref = batchReference(text);
    if (!ref) return null;
    const row = rows.get(ref.id);
    if (!matchScope(row, project)) return { ...ref, valid: false };
    const batch = view(row);
    if (batch.version !== ref.version || batch.status === 'cancelled') return { ...ref, valid: false, currentVersion: batch.version };
    for (const action of new Set(items.map(i => i.action))) {
      if (!actions.includes(action)) continue;
      const relevant = batch.repositories.filter(r => action !== 'migrate' || batch.migrations.some(m => m.repo === r.repo));
      const asked = items.filter(i => i.action === action);
      if (!batch.actions.includes(action) || relevant.length !== asked.length ||
        relevant.some(r => !asked.some(i => matchRepo({ url: r.repo }, i.repo) && i.sha === r.sha)))
        return { ...ref, valid: false, currentVersion: batch.version };
    }
    return { ...ref, valid: true, currentVersion: batch.version };
  }
  return { except, flowFor, workflowMetadata, batchRows, approvalState, hasReference: text => !!batchReference(text) };
}
