// 先問問題、收件整理的 API。做的人出題／整理（AI 可以）；回答、確認、說不對、開新版、找負責人之後的處理只收有帳號的人。
// 人寫的字只當資料：存表、顯示、放進 card_get 的 actions；通知只寫平台的固定句子，不帶題目和答案。
import { descendants, isV2 } from './flow-v2.js';
import { cleanAnswers, cleanPoints, cleanQuestions, ESCALATE_MS, OPENERS, qaId, REMIND_MS, valueOf } from './flow-qa.js';

const OPEN = "('待整理','待處理','進行中','待確認','受阻')";
const HAS_ACTIONS = '%"actions":[{%';
const INSERT = 'INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) ';

export function registerFlowQa({ route, db, approvals, after, v2Projects, ready, cardOf, stepOf, log, managers, key, projectsOf, projectName, peopleMap, assertWritable, createMessage, ApiError, invalid, readJson, nowIso, logArgs }) {
  const add = (c, stepId, actionId, ev, by, { round = null, value = null, reason = null } = {}) =>
    db.run(INSERT + 'VALUES (?,?,?,?,?,?,?,?,?)', c.seq, stepId, actionId, ev, round, value ? JSON.stringify(value) : null, reason, by, nowIso());
  // 事件和卡片紀錄一次寫完；紀錄只在那一筆事件真的寫進去才寫（同一人同一秒搶先時不重複記）
  const LOG_IF_WRITTEN = 'INSERT INTO card_log (card_seq, at, by_id, via, text) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ? AND ev = ? AND by_id = ? AND at = ?)';
  const logIfWritten = (c, me, text, stepId, actionId, ev, at) => [LOG_IF_WRITTEN, [...logArgs(c, me, text, at), c.seq, stepId, actionId, ev, me.id, at]];
  const LOG_ROW = 'INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)';
  const humanOnly = me => { if (me.kind !== 'human') throw new ApiError(403, 'HUMAN_ONLY', '回答與確認只有人能做，AI 不能代答'); };
  const clip = (v, max) => (typeof v === 'string' ? v.trim() : '').slice(0, max);
  // 通知：固定句子；失敗不影響已寫進表的結果。wake＝要 AI 接著做（標要回覆）
  async function tell(ctx, me, c, ids, body, requestId, wake = false) {
    const to = [...new Set(ids)].filter(id => id && id !== me.id);
    if (to.length) await createMessage(ctx, me, { project: c.project, text: body, recipientIds: to, replyFrom: wake ? [to[0]] : [], requestId }, { systemNotice: true }).then(r => linkToCard(c, r), e => console.error('flow qa notice failed:', e.message));
  }
  // 通知要讓人一眼看懂是哪張卡、要看什麼：卡號、標題、一句需求摘要，後面接可點的回答頁連結。人寫的字只取前面一小段、壓成一行、拿掉會被當成連結或標籤的寫法
  const oneLine = (v, max) => String(v ?? '').replace(/\/ask\/q_\d+/g, '').replace(/[\[\]「」]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
  const askNote = (c, lead, summary, id, tail = '請開：') => {
    const about = oneLine(summary, 50);
    return `[通知] ${key(c)}「${oneLine(c.title, 30)}」${lead}${about ? `（${about}）` : ''}。${tail}/ask/${id}`;
  };
  // 通知掛到那張卡上（跟人在卡片裡發的訊息一樣，卡片的訊息區看得到；一張卡最多 50 則，滿了就略過）
  const linkToCard = async (c, r) => {
    const id = r?.message?.messageId;
    if (!id) return;
    const n = (await db.get('SELECT COUNT(*) AS n FROM card_msgs WHERE card_seq = ?', c.seq)).n;
    if (n < 50) await db.run('INSERT INTO card_msgs (card_seq, message_id) VALUES (?,?) ON CONFLICT DO NOTHING', c.seq, id);
  };
  const actionOf = (cur, id) => (cur.actions || []).find(a => a.id === id);
  async function load(id, stepId, actionId, me, ctx) {
    const c = await cardOf(id, me);
    await assertWritable(me, c.project);
    const s = await stepOf(c, stepId, me, ctx);
    const a = actionOf(s.cur, actionId);
    if (!a) throw invalid('actionId 要是這一步的做法（見 workflow.steps[].actions）');
    return { c, ...s, a, def: s.step.actions.find(x => x.id === a.id) };
  }

  // 出題、整理重點、收件草稿
  route('POST', '/api/cards/:id/steps/:stepId/qa', async ({ ctx, me, params, req }) => {
    const body = await readJson(req);
    const { c, step, a } = await load(params.id, params.stepId, body?.actionId, me, ctx);
    const ops = a.type === 'ask' ? ['ask', ...(a.restate ? ['restate'] : [])] : ['draft'];
    if (!ops.includes(body.op)) throw invalid('op 只能是 ' + ops.join('、'));
    if (a.state === 'waiting' || a.state === 'confirming') throw new ApiError(409, 'WAITING_ANSWER', a.state === 'waiting' ? '上一輪還在等人回答' : '還在等人確認');
    if (!a.canWrite) throw a.state === 'done' ? new ApiError(409, 'ACTION_DONE', '這一項已經做完；鎖版後要改，請人開新版') : a.state === 'escalated' ? new ApiError(409, 'ESCALATED', '等專案負責人決定')
      : new ApiError(403, 'FORBIDDEN', '還沒輪到這一項，或你不是卡片負責人、這一步的負責人、專案負責人');
    if (body.op === 'ask' && !a.canAsk) throw new ApiError(409, 'ROUNDS_USED', `最多問 ${a.maxRounds} 輪，已經用完；請直接整理重點`);
    const value = body.op === 'ask' ? { questions: cleanQuestions(body.questions, invalid) } : body.op === 'restate' ? { points: cleanPoints(body.points, invalid) } : { text: clip(body.text, 4001) };
    if (body.op === 'draft' && (!value.text || value.text.length > 4000)) throw invalid('text 要是 1～4000 字');
    const round = body.op === 'ask' ? a.roundsUsed + 1 : Math.max(1, a.roundsUsed);
    const n = value.questions?.length, what = { ask: `出了 ${n} 題（第 ${round} 輪）`, restate: `整理成 ${value.points?.length} 點請人確認`, draft: '送出收件草稿請人看' }[body.op];
    const at = nowIso();
    // 事件和紀錄一次寫完，中途斷掉就整個沒寫
    await db.batch([
      [INSERT + 'VALUES (?,?,?,?,?,?,?,?,?)', [c.seq, step.id, a.id, body.op, round, JSON.stringify(value), null, me.id, at]],
      logIfWritten(c, me, `流程「${step.name}」${what}`, step.id, a.id, body.op, at),
    ]);
    const r = await db.get('SELECT seq FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ? AND ev = ? AND by_id = ? AND at = ? ORDER BY seq DESC LIMIT 1', c.seq, step.id, a.id, body.op, me.id, at);
    const workflow = await approvals.cardWorkflow(c, ctx, null, me);
    const cur = actionOf(workflow.steps.find(s => s.stepId === step.id), a.id);
    const pool = (body.op === 'ask' ? cur.who : cur.confirmers).map(p => p.participantId);
    const seq = r?.seq;
    await tell(ctx, me, c, pool, body.op === 'ask' ? askNote(c, `有 ${n} 個問題想請你回答（第 ${round} 輪${cur.maxRounds ? `，最多 ${cur.maxRounds} 輪` : ''}）`, value.questions[0].text, cur.openId, '請開回答頁：')
      : body.op === 'draft' ? askNote(c, '收件整理好了，請你看對不對', value.text, cur.openId)
        : askNote(c, '需求整理成幾點了，請你確認', value.points[0].text, cur.openId), `flowqa_${c.seq}_${seq ?? nowIso()}`);
    return workflow;
  });

  // ---- 回答頁：只看這個需求和題目（不帶卡號、流程） ----
  const gone = () => new ApiError(404, 'NOT_FOUND', '找不到這一則');
  function entryWithSteps(x, steps) {
    const cur = steps.find(s => s.stepId === x.e.step_id);
    const a = cur && actionOf(cur, x.e.condition_id);
    if (!a) throw gone();
    return { ...x, cur, a, round: a.rounds.find(r => r.id === qaId(x.e.seq)) || null };
  }

  async function entry(id, me, ctx, previous = null) {
    const m = /^q_(\d{1,12})$/.exec(String(id || ''));
    const e = m ? await db.get(`SELECT * FROM card_step_events WHERE seq = ? AND ev IN ('${OPENERS.join("','")}')`, Number(m[1])) : null;
    const c = e ? await db.get('SELECT * FROM cards WHERE seq = ?', e.card_seq) : null;
    if (!c || !projectsOf(me).includes(c.project)) throw gone();
    const loaded = await approvals.loadFlow(c, ctx, previous);
    const step = loaded.v2 ? loaded.flow.steps.find(s => s.id === e.step_id) : null;
    if (!step || !isV2(step)) throw gone();
    const def = step.actions?.find(x => x.id === e.condition_id);
    if (!def) throw gone();
    const { steps } = await approvals.cardWorkflow(c, ctx, loaded, me, { stepsOnly: true });
    return entryWithSteps({ e, c, step, def, loaded }, steps);
  }
  const mineDraft = (e, me) => db.get("SELECT seq, value FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ? AND ev = 'qdraft' AND by_id = ? AND round = ? ORDER BY seq DESC LIMIT 1", e.card_seq, e.step_id, e.condition_id, me.id, e.seq);
  async function view(x, me) {
    const { e, c, a, round } = x, v = valueOf(e.value);
    const answered = round?.answers?.find(y => y.by.participantId === me.id) || null;
    const draft = e.ev === 'ask' && !answered ? await mineDraft(e, me) : null;
    const actor = a.choices?.[0];
    const delegated = actor && actor.ownerId !== me.id ? { ownerId: actor.ownerId, ownerName: x.loaded.people.get(actor.ownerId)?.name, until: actor.until } : null;
    return { id: qaId(e.seq), kind: e.ev, state: a.openId === qaId(e.seq) ? 'open' : 'closed', project: projectName(c.project), askedBy: round?.by || null, round: e.round, maxRounds: a.maxRounds, at: e.at, ...(delegated ? { delegated } : {}),
      request: { title: c.title, text: c.reason || '' },
      ...(e.ev === 'ask' ? { questions: v.questions || [], answeredBy: (round?.answers || []).map(y => y.by), mine: { answered: !!answered, answers: answered?.items || [], draft: draft ? valueOf(draft.value).items || [] : [] } }
        : { ...(e.ev === 'draft' ? { text: v.text || '' } : { points: v.points || [] }), confirms: round?.confirms || [], fixes: round?.fixes || [] }),
      canAnswer: a.openId === qaId(e.seq) && a.canAnswer, canConfirm: a.openId === qaId(e.seq) && a.canConfirm };
  }
  // 做的人：出題的 AI（不在了就卡片負責人）
  const doer = x => { const p = x.loaded.people.get(x.e.by_id); return p?.status === 'active' && p.kind === 'ai' ? p.id : x.c.owner_id; };
  async function open(id, me, ctx, can) {
    humanOnly(me);
    const x = await entry(id, me, ctx);
    await assertWritable(me, x.c.project);
    const inPool = (can === 'canAnswer' ? x.a.who || [] : x.a.confirmers).some(p => p.participantId === me.id);
    if (!x.a[can] || x.a.openId !== qaId(x.e.seq)) throw !inPool ? new ApiError(403, 'FORBIDDEN', '這一則不是問你的') : new ApiError(409, 'CLOSED', '這一則已經收了，或你已經回過');
    return x;
  }

  // 等我的：要我回答、確認，或（專案負責人）要我決定
  route('GET', '/api/flow-qa', async ({ ctx, me }) => {
    const mine = (await v2Projects()).filter(p => projectsOf.joined(me).includes(p));
    if (!mine.length || me.kind !== 'human') return { items: [] };
    const cards = await db.all(`SELECT DISTINCT c.* FROM card_step_events e JOIN cards c ON c.seq = e.card_seq WHERE e.ev IN ('${OPENERS.join("','")}') AND c.project IN (${mine.map(() => '?').join(',')}) AND c.status IN ${OPEN} ORDER BY c.seq DESC LIMIT 100`, ...mine);
    const items = [];
    for (const c of cards) for (const s of (await approvals.cardWorkflow(c, ctx, null, me))?.steps || []) for (const a of s.actions || []) {
      const r = a.rounds.at(-1), base = { project: c.project, title: c.title, askedBy: r?.by || null, round: r?.round, maxRounds: a.maxRounds, at: r?.at };
      if (a.canAnswer || a.canConfirm) items.push({ id: a.openId, kind: r.kind, ...base, cardId: key(c), stepId: s.stepId, actionId: a.id, ...(r.questions ? { count: r.questions.length, questions: r.questions } : {}) });
      else if (a.canEscalate) items.push({ id: r ? r.id : null, kind: 'escalated', ...base, why: a.escalated, cardId: key(c), stepId: s.stepId, actionId: a.id });
    }
    return { items };
  });
  route('GET', '/api/flow-qa/:id', async ({ ctx, me, params }) => view(await entry(params.id, me, ctx), me));

  route('PUT', '/api/flow-qa/:id/draft', async ({ ctx, me, params, req }) => {
    const body = await readJson(req);
    const x = await open(params.id, me, ctx, 'canAnswer');
    const items = cleanAnswers(body?.answers, valueOf(x.e.value).questions, invalid, true);
    const old = await mineDraft(x.e, me);
    if (old) await db.run('UPDATE card_step_events SET value = ?, at = ? WHERE seq = ?', JSON.stringify({ to: x.e.seq, items }), nowIso(), old.seq);
    else await add(x.c, x.e.step_id, x.e.condition_id, 'qdraft', me.id, { round: x.e.seq, value: { to: x.e.seq, items } });
    return { saved: true };
  });

  route('POST', '/api/flow-qa/:id/answer', async ({ ctx, me, params, req }) => {
    const body = await readJson(req);
    const x = await open(params.id, me, ctx, 'canAnswer');
    const items = cleanAnswers(body?.answers, valueOf(x.e.value).questions, invalid);
    const at = nowIso();
    // 同時送出：同一人只收一份；「其中一位」只收第一份；包成一次 D1 batch
    const [r] = await db.batch([
      [INSERT + `SELECT ?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ? AND ev = 'answer' AND round = ?${x.def.mode === 'all' ? ' AND by_id = ?' : ''})`,
        [x.c.seq, x.e.step_id, x.e.condition_id, 'answer', x.e.seq, JSON.stringify({ to: x.e.seq, items }), null, me.id, at, x.c.seq, x.e.step_id, x.e.condition_id, x.e.seq, ...(x.def.mode === 'all' ? [me.id] : [])]],
      ["DELETE FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ? AND ev = 'qdraft' AND by_id = ? AND round = ?",
        [x.c.seq, x.e.step_id, x.e.condition_id, me.id, x.e.seq]],
      ['INSERT INTO card_log (card_seq, at, by_id, via, text) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ? AND ev = ? AND round = ? AND by_id = ?)',
        [x.c.seq, at, me.id, me.kind === 'human' ? '網頁' : 'API', `流程「${x.step.name}」回答了第 ${x.e.round} 輪的問題`.slice(0, 500), x.c.seq, x.e.step_id, x.e.condition_id, 'answer', x.e.seq, me.id]],
    ]);
    if (!r) throw new ApiError(409, 'CLOSED', '這一則已經有人答了');
    const y = await entry(params.id, me, ctx);
    if (y.a.state !== 'waiting') await tell(ctx, me, y.c, [doer(y)], `[通知] ${key(y.c)} 第 ${y.e.round} 輪的問題答好了，請看 card_get 的 next 接著做。`, `flowqa_answered_${y.e.seq}`, true);
    return view(y, me);
  });

  route('POST', '/api/flow-qa/:id/confirm', async ({ ctx, me, params }) => {
    const x = await open(params.id, me, ctx, 'canConfirm');
    const at = nowIso(), via = me.kind === 'human' ? '網頁' : 'API';
    const chosen = x.a.choices[0], principal = chosen.ownerId, delegated = principal !== me.id;
    const value = JSON.stringify({ to: x.e.seq, ...(delegated ? { onBehalf: principal, delegationId: chosen.delegationId } : {}) });
    const proxyPattern = `%"onBehalf":"${principal.replace(/[!%_]/g, m => '!' + m)}"%`;
    const by = [...new Set([...(x.round?.confirms || []).map(z => z.onBehalf || z.by.participantId), principal])];
    const willLock = x.a.state === 'confirming' && (x.a.mode === 'all' ? x.a.confirmOwners.every(id => by.includes(id)) : by.length > 0);
    const author = delegated ? `（${me.name} 代 ${x.loaded.people.get(principal)?.name || principal}）` : '';
    const stmts = [
      [INSERT + `SELECT ?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ? AND round = ?
        AND (ev IN ('fix', 'lock') OR (ev = 'confirm' AND ((by_id = ? AND value NOT ILIKE '%"onBehalf":%') OR value ILIKE ? ESCAPE '!'))))`,
        [x.c.seq, x.e.step_id, x.e.condition_id, 'confirm', x.e.seq, value, null, me.id, at, x.c.seq, x.e.step_id, x.e.condition_id, x.e.seq, principal, proxyPattern]],
      ['INSERT INTO card_log (card_seq, at, by_id, via, text) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ? AND ev = ? AND round = ? AND by_id = ? AND at = ?)',
        [x.c.seq, at, me.id, via, `流程「${x.step.name}」確認${x.e.ev === 'draft' ? '收件草稿' : '整理的重點'}${author}`.slice(0, 500), x.c.seq, x.e.step_id, x.e.condition_id, 'confirm', x.e.seq, me.id, at]],
    ];
    if (willLock) {
      const v = valueOf(x.e.value), text = x.e.ev === 'draft' ? { text: v.text } : { points: v.points };
      const n = Number((await db.get("SELECT COUNT(*) AS n FROM card_step_events WHERE card_seq = ? AND ev = 'lock' AND value ILIKE '%\"version\":%'", x.c.seq)).n) + 1;
      stmts.push(
        [INSERT + "SELECT ?,?,?,'lock',?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ? AND ev IN ('lock','fix') AND round = ?) AND EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ? AND ev = 'confirm' AND round = ? AND by_id = ? AND at = ?)",
          [x.c.seq, x.e.step_id, x.e.condition_id, x.e.seq, JSON.stringify({ to: x.e.seq, by, version: n, ...text }), null, me.id, at, x.c.seq, x.e.step_id, x.e.condition_id, x.e.seq, x.c.seq, x.e.step_id, x.e.condition_id, x.e.seq, me.id, at]],
        ['INSERT INTO card_log (card_seq, at, by_id, via, text) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ? AND ev = ? AND round = ? AND by_id = ? AND at = ?)',
          [x.c.seq, at, me.id, via, `流程「${x.step.name}」需求鎖版：第 ${n} 版`.slice(0, 500), x.c.seq, x.e.step_id, x.e.condition_id, 'lock', x.e.seq, me.id, at]],
      );
    }
    const [r] = await db.batch(stmts);
    if (!r) throw new ApiError(409, 'CLOSED', '已經有人說不對，或你已經確認過');
    let y = willLock
      ? entryWithSteps(x, (await after(x.c, ctx, me, x.loaded, { stepsOnly: true })).steps)
      : await entry(params.id, me, ctx, x.loaded);
    if (!willLock && y.a.state === 'confirming') {
      const confirmed = y.round.confirms.map(vote => vote.onBehalf || vote.by.participantId);
      if (y.a.confirmOwners.every(id => confirmed.includes(id))) {
        await lock(y, me, confirmed);
        y = entryWithSteps(y, (await after(y.c, ctx, me, y.loaded, { stepsOnly: true })).steps);
      }
    }
    if (y.a.state === 'done') {
      const recipient = doer(y);
      if (y.cur.status !== 'done') await tell(ctx, me, y.c, [recipient], `[通知] ${key(y.c)} ${y.e.ev === 'draft' ? '收件草稿' : '整理的重點'}確認好了，請看 card_get 的 next 接著做。`, `flowqa_locked_${y.e.seq}`, true);
    }
    return view(y, me);
  });
  // 鎖版：版本號照這張卡歷來鎖過的次數往上加；同一則只鎖一次（兩個人同時按）
  async function lock(x, me, by, release = null) {
    const v = valueOf(x.e.value), args = [x.c.seq, x.e.step_id, x.e.condition_id], text = x.e.ev === 'draft' ? { text: v.text } : { points: v.points };
    const n = Number((await db.get("SELECT COUNT(*) AS n FROM card_step_events WHERE card_seq = ? AND ev = 'lock' AND value ILIKE '%\"version\":%'", x.c.seq)).n) + 1;
    const at = nowIso();
    await db.batch([
      [INSERT + "SELECT ?,?,?,'lock',?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ? AND ev = 'lock' AND round = ?)",
        [...args, x.e.seq, JSON.stringify({ to: x.e.seq, by, version: n, ...text, ...(release ? { release: true } : {}) }), release, me.id, at, ...args, x.e.seq]],
      logIfWritten(x.c, me, `流程「${x.step.name}」需求鎖版：第 ${n} 版` + (release ? '（負責人放行：' + release + '）' : ''), x.e.step_id, x.e.condition_id, 'lock', at),
    ]);
  }

  route('POST', '/api/flow-qa/:id/fix', async ({ ctx, me, params, req }) => {
    const reason = clip((await readJson(req))?.reason, 1000);
    const x = await open(params.id, me, ctx, 'canConfirm');
    if (!reason) throw invalid('哪裡不對要寫（reason）');
    const at = nowIso();
    const [r] = await db.batch([
      [INSERT + "SELECT ?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ? AND ev IN ('fix','lock') AND round = ?)",
        [x.c.seq, x.e.step_id, x.e.condition_id, 'fix', x.e.seq, JSON.stringify({ to: x.e.seq }), reason, me.id, at, x.c.seq, x.e.step_id, x.e.condition_id, x.e.seq]],
      logIfWritten(x.c, me, `流程「${x.step.name}」說整理得不對：${reason}`, x.e.step_id, x.e.condition_id, 'fix', at),
    ]);
    if (!r) throw new ApiError(409, 'CLOSED', '已經有人說不對，或已經確認好了');
    const y = await entry(params.id, me, ctx);
    if (y.a.maxRounds !== null && y.a.roundsUsed > y.a.maxRounds) await escalate(ctx, me, y.c, y.step, y.a.id, y.e.seq, 'rounds', y.loaded);
    else await tell(ctx, me, y.c, [doer(y)], `[通知] ${key(y.c)} 有人說整理得不對，意見在卡上（card_get 的 actions），請改好再送。`, `flowqa_fix_${y.e.seq}`, true);
    return view(await entry(params.id, me, ctx), me);
  });

  const WHY = { noAnswer: '問題 2 天沒人回答', noConfirm: '整理好的內容 2 天沒人確認', rounds: '說不對的次數用完了' };
  async function escalate(ctx, me, c, step, actionId, openSeq, why, loaded) {
    const at = nowIso();
    const by = me?.id || 'system';
    const [r] = await db.batch([
      [INSERT + "SELECT ?,?,?,'escalate',?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM card_step_events e WHERE e.card_seq = ? AND e.step_id = ? AND e.condition_id = ? AND e.ev = 'escalate' AND e.round = ? AND e.seq > COALESCE((SELECT MAX(seq) FROM card_step_events WHERE card_seq = e.card_seq AND step_id = e.step_id AND condition_id = e.condition_id AND ev = 'retry'), 0))",
        [c.seq, step.id, actionId, openSeq, JSON.stringify({ why, to: openSeq }), WHY[why], by, at, c.seq, step.id, actionId, openSeq]],
      [LOG_IF_WRITTEN, [c.seq, at, by, me ? '網頁' : '系統', `流程「${step.name}」${WHY[why]}，找專案負責人決定`, c.seq, step.id, actionId, 'escalate', by, at]],
    ]);
    if (!r) return 0;
    await auto(ctx, c, loaded, await managers(ctx, c.project), `[通知] ${key(c)}「${step.name}」${WHY[why]}，停在這一步，請打開卡片決定：再給一次、放行，或整張停掉。`, `flowqa_escalate_${c.seq}_${step.id}_${openSeq}_${why}_${at}`);
    return 1;
  }
  // 平台自動發：訊息要有作者，借卡片負責人的名義（不能是收件人自己）；沒有合適的人就只記在卡上
  async function auto(ctx, c, loaded, to, body, requestId, wake = false) {
    const people = loaded?.people || await peopleMap(ctx);
    const author = [c.owner_id, ...people.keys()].find(id => people.get(id)?.status === 'active' && people.get(id).kind !== 'system' && projectsOf(people.get(id)).includes(c.project) && !to.includes(id));
    if (to.length && author) await createMessage(ctx, people.get(author), { project: c.project, text: body + '\n（平台自動提醒）', recipientIds: to, replyFrom: wake ? [to[0]] : [], requestId }, { systemNotice: true }).then(r => linkToCard(c, r), e => console.error('flow qa notice failed:', e.message));
  }

  // 鎖版後要改：開新版。這一步和後面的重來（跟換流程版本同一種作廢，退回次數歸零）
  route('POST', '/api/cards/:id/steps/:stepId/qa/new-version', async ({ ctx, me, params, req }) => {
    const body = await readJson(req);
    humanOnly(me);
    const { c, loaded, step, a } = await load(params.id, params.stepId, body?.actionId, me, ctx);
    const reason = clip(body.reason, 500);
    if (!a.locked) throw new ApiError(409, 'NOT_LOCKED', '還沒鎖版，不用開新版');
    if (!a.canNewVersion) throw new ApiError(403, 'FORBIDDEN', '後面還沒動時，能確認的人、提出的人、專案負責人可以開新版；後面已經有動只有專案負責人');
    if (!reason) throw invalid('開新版要寫原因（reason）');
    const at = nowIso();
    await db.batch([
      [INSERT + 'VALUES (?,?,?,?,?,?,?,?,?)', [c.seq, step.id, null, 'version', null, JSON.stringify({ requirement: a.locked.version, range: [step.id, ...descendants(loaded.flow, step.id)] }), reason, me.id, at]],
      [LOG_ROW, logArgs(c, me, `需求開新版（第 ${a.locked.version} 版之後）：從「${step.name}」重來，後面的點頭作廢：${reason}`, at)],
    ]);
    const asker = a.rounds.at(-1)?.by.participantId, p = loaded.people.get(asker);
    await tell(ctx, me, c, [p?.status === 'active' && p.kind === 'ai' ? p.id : c.owner_id], `[通知] ${key(c)} 需求要開新版，原因在卡上，請看 card_get 的 next 重新整理給人確認。`, `flowqa_newversion_${c.seq}_${step.id}_${a.locked.version}`, true);
    return approvals.cardWorkflow(c, ctx, null, me);
  });

  // 沒人答、沒人確認、次數用完之後：專案負責人選 再給一次／放行／整張停掉
  route('POST', '/api/cards/:id/steps/:stepId/qa/escalation', async ({ ctx, me, params, req }) => {
    const body = await readJson(req);
    humanOnly(me);
    const { c, step, a, loaded } = await load(params.id, params.stepId, body?.actionId, me, ctx);
    if (a.state !== 'escalated') throw new ApiError(409, 'NOT_ESCALATED', '這一項沒有在等負責人決定');
    if (!a.canEscalate) throw new ApiError(403, 'FORBIDDEN', '只有專案負責人能決定');
    if (!['retry', 'release', 'stop'].includes(body.choice)) throw invalid('choice 只能是 retry、release 或 stop');
    const reason = clip(body.reason, 500), why = a.escalated, r = a.rounds.at(-1);
    if (body.choice !== 'retry' && !reason) throw invalid('放行、整張停掉要寫原因（reason）');
    const e = await db.get('SELECT * FROM card_step_events WHERE seq = ?', Number(r.id.slice(2)));
    const at = nowIso(), via = me.kind === 'human' ? '網頁' : 'API';
    const stmts = [
      [INSERT + 'VALUES (?,?,?,?,?,?,?,?,?)', [c.seq, step.id, a.id, body.choice, null, JSON.stringify({ why, to: e.seq }), reason || null, me.id, at]],
      ['INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)',
        [c.seq, at, me.id, via, `流程「${step.name}」負責人決定：${{ retry: '再給一次', release: '放行', stop: '整張停掉' }[body.choice]}${reason ? '：' + reason : ''}`.slice(0, 500)]],
    ];
    if (body.choice === 'release') {
      if (e.ev === 'ask') {
        stmts.push([INSERT + 'VALUES (?,?,?,?,?,?,?,?,?)', [c.seq, step.id, a.id, 'assume', e.seq, JSON.stringify({ to: e.seq }), reason, me.id, at]]);
      } else {
        const v = valueOf(e.value), text = e.ev === 'draft' ? { text: v.text } : { points: v.points };
        const n = Number((await db.get("SELECT COUNT(*) AS n FROM card_step_events WHERE card_seq = ? AND ev = 'lock' AND value ILIKE '%\"version\":%'", c.seq)).n) + 1;
        stmts.push(
          [INSERT + "SELECT ?,?,?,'lock',?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ? AND ev = 'lock' AND round = ?)",
            [c.seq, step.id, a.id, e.seq, JSON.stringify({ to: e.seq, by: [me.id], version: n, ...text, release: true }), reason, me.id, at, c.seq, step.id, a.id, e.seq]],
          ['INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)',
            [c.seq, at, me.id, via, `流程「${step.name}」需求鎖版：第 ${n} 版（負責人放行：${reason}）`.slice(0, 500)]],
        );
      }
    }
    await db.batch(stmts);
    const x = { c, step, e, loaded };
    const pool = (e.ev === 'ask' ? a.who : a.confirmers).map(p => p.participantId);
    if (body.choice === 'retry' && why !== 'rounds') await tell(ctx, me, c, pool, askNote(c, `還在等你${e.ev === 'ask' ? '回答' : '確認'}`, c.reason, qaId(e.seq)), `flowqa_retry_${e.seq}_${nowIso()}`);
    else if (body.choice !== 'stop') await tell(ctx, me, c, [doer(x)], `[通知] ${key(c)} 負責人決定好了，請看 card_get 的 next 接著做。`, `flowqa_decided_${e.seq}_${nowIso()}`, true);
    return after(c, ctx, me);
  });

  // 排程（有寫沒人答怎麼辦才有）：1 天沒動提醒被問的人一次；2 天：找負責人，或先照建議做標假設。沒人確認只會找負責人，不會自動鎖
  async function remind(now = Date.now()) {
    const on = await v2Projects();
    if (!on.length) return 0;
    await ready();
    const cards = await db.all(`SELECT c.* FROM card_flows f JOIN cards c ON c.seq = f.card_seq WHERE c.project IN (${on.map(() => '?').join(',')}) AND c.status IN ${OPEN} AND f.snapshot ILIKE ? ORDER BY c.seq DESC LIMIT 200`, ...on, HAS_ACTIONS);
    let n = 0;
    for (const c of cards) {
      try {
        const loaded = await approvals.loadFlow(c, {});
        if (!loaded.v2) continue;
        for (const s of (await approvals.cardWorkflow(c, {}, loaded, null)).steps) for (const a of s.actions || []) if (a.openId) n += await remindOne(c, loaded, s, a, now);
      } catch (e) { console.error('flow qa reminder failed:', c.seq, e.message); }
    }
    return n;
  }
  async function remindOne(c, loaded, s, a, now) {
    const seq = Number(a.openId.slice(2)), r = a.rounds.at(-1), step = loaded.flow.steps.find(x => x.id === s.stepId);
    const evs = loaded.v2.events.filter(e => e.step_id === s.stepId && e.condition_id === a.id);
    const retry = evs.filter(e => e.ev === 'retry').at(-1), since = [r.at, retry?.at].filter(Boolean).map(String).sort().at(-1), age = now - Date.parse(since);
    const ask = r.kind === 'ask';
    if (!['escalate', 'assume'].includes(a.noAnswer) || (!ask && a.noAnswer !== 'escalate')) return 0; // 沒寫沒人答怎麼辦：一直等、不提醒
    if (age >= ESCALATE_MS) {
      if (a.noAnswer === 'escalate') return escalate({}, null, c, step, a.id, seq, ask ? 'noAnswer' : 'noConfirm', loaded);
      const x = await db.run(INSERT + "SELECT ?,?,?,'assume',?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ? AND ev IN ('assume','answer') AND round = ?)",
        c.seq, s.stepId, a.id, seq, JSON.stringify({ to: seq }), '2 天沒人回答，先照建議做', 'system', nowIso(), c.seq, s.stepId, a.id, seq);
      if (!x.changes) return 0;
      await db.run('INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)', c.seq, nowIso(), 'system', '系統', `流程「${s.name}」2 天沒人回答，先照建議做，標成假設`);
      await auto({}, c, loaded, [doer({ c, loaded, e: { by_id: r.by.participantId } })], `[通知] ${key(c)} 問題 2 天沒人回答，先照建議做；請看 card_get 的 next 整理重點，照建議的那幾點標 assumed。`, `flowqa_assume_${seq}`, true);
      return 1;
    }
    if (age < REMIND_MS) return 0;
    const x = await db.run(INSERT + "SELECT ?,?,?,'qaRemind',?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ? AND ev = 'qaRemind' AND round = ? AND at > ?)",
      c.seq, s.stepId, a.id, seq, null, null, 'system', nowIso(), c.seq, s.stepId, a.id, seq, since);
    if (!x.changes) return 0;
    const did = new Set((ask ? r.answers : r.confirms).map(y => y.by.participantId)), to = (ask ? a.who : a.confirmers).map(p => p.participantId).filter(id => !did.has(id));
    await db.run('INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)', c.seq, nowIso(), 'system', '系統', `流程「${s.name}」1 天沒人${ask ? '回答' : '確認'}，提醒一次`);
    await auto({}, c, loaded, to, askNote(c, `還在等你${ask ? '回答問題' : '確認'}`, c.reason, a.openId), `flowqa_remind_${seq}_${since}`);
    return 1;
  }
  return { remind };
}
