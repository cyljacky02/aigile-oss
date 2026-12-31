// 步驟「做法」：收件整理（intake）、先問問題（ask，含整理重點給人確認、鎖版）
// 沒有自己的表：題目、答案、整理、確認、鎖版都記在 card_step_events（condition_id 放做法 id），退回／換版的作廢（resetsOf）自動適用。
// 題目、答案、重點、草稿都是人或 AI 寫的字：只當資料存與顯示，不組成給 AI 照做的指令。
import { lastEscalation } from './flow-progress.ts';
import { approvalActors, approvalSeats } from './flow-delegation.js';

export const REMIND_MS = 24 * 3600_000, ESCALATE_MS = 48 * 3600_000;
const ID = /^[A-Za-z0-9_-]{1,32}$/;
const RANK = { intake: 0, ask: 1 };
export const OPENERS = ['ask', 'restate', 'draft']; // 請人看的三種：題目、整理的重點、收件草稿
export const valueOf = v => { try { return JSON.parse(v) || {}; } catch { return {}; } };
export const qaId = seq => 'q_' + seq;

// 驗證 step.actions。ids：這一步已經用掉的條件 id
export function validateActions(raw, { check, humans, roles, scope, ids }) {
  if (raw === undefined || raw === null) return [];
  check(Array.isArray(raw) && raw.length <= 2, 'Up to 2 actions per step');
  if (!raw.length) return [];
  check(scope === 'card', 'Only per-card steps can have actions');
  const who = (list, what) => {
    check(Array.isArray(list) && list.length >= 1 && list.length <= 20, 'Pick 1 to 20 people for ' + what);
    const out = list.map(o => {
      check(o && typeof o === 'object' && ['person', 'role', 'lead', 'requester'].includes(o.kind), 'Pick a person, a role, the project lead or the requester');
      if (o.kind === 'lead' || o.kind === 'requester') return { kind: o.kind };
      check(o.kind === 'person' ? humans.has(o.id) : roles.has(o.id), 'Only people can answer (pick a person or a role)');
      return { kind: o.kind, id: o.id };
    });
    check(new Set(out.map(o => o.kind + '/' + (o.id || ''))).size === out.length, 'Duplicate person');
    return out;
  };
  const out = raw.map(a => {
    check(a && typeof a === 'object' && !Array.isArray(a), 'Expected a workflow object');
    check(Object.hasOwn(RANK, a.type), 'Unknown action type (intake, ask)');
    check(typeof a.id === 'string' && ID.test(a.id) && a.id !== 'sys' && !ids.has(a.id), 'Action id must be unique in the step (letters, digits, _ or -)');
    ids.add(a.id);
    if (a.type === 'intake') return { id: a.id, type: 'intake', confirm: who(a.confirm, 'confirm') };
    const mode = a.mode ?? 'any', maxRounds = a.maxRounds ?? null, restate = a.restate ?? true, noAnswer = a.noAnswer ?? 'wait'; // 沒寫就沒有：不寫輪數＝不限，不寫沒人答怎麼辦＝一直等、不提醒
    check(['any', 'all'].includes(mode), 'Ask mode must be any or all');
    check(maxRounds === null || (Number.isInteger(maxRounds) && maxRounds >= 1 && maxRounds <= 3), 'maxRounds must be 1 to 3 (or left out)');
    check(typeof restate === 'boolean', 'restate must be true or false');
    check(['wait', 'escalate', 'assume'].includes(noAnswer), 'noAnswer must be wait, escalate or assume');
    return { id: a.id, type: 'ask', who: who(a.who, 'who'), mode, maxRounds, restate, ...(restate && a.confirm?.length ? { confirm: who(a.confirm, 'confirm') } : {}), noAnswer };
  }).sort((x, y) => RANK[x.type] - RANK[y.type]);
  check(new Set(out.map(a => a.type)).size === out.length, 'Only one action of each type per step');
  return out;
}

// 歷來鎖過的需求版本（作廢的帶 void）；live(e)＝沒被退回或換版作廢
export function lockedVersions(events, live, who) {
  return events.filter(e => e.ev === 'lock').map(e => [e, valueOf(e.value)]).filter(([, v]) => v.version).map(([e, v]) => ({
    version: v.version, stepId: e.step_id, actionId: e.condition_id, at: e.at, by: (v.by || [e.by_id]).map(who), ...(v.text !== undefined ? { text: v.text } : { points: v.points || [] }),
    ...(v.release ? { release: { by: who(e.by_id), reason: e.reason || '' } } : {}), ...(live(e) ? {} : { void: true }) }));
}

// 這一步的做法狀態。open＝輪到這一步做（前置與開始前都過、還沒標完成、沒停掉）；laterTouched＝後面步驟已經有動
export function computeActions({ step, events, resets, live, eligible, who, me, may, open, stopped, laterTouched, delegations = {} }) {
  const human = me?.kind === 'human', idOf = x => x.by.participantId;
  let prevOk = true;
  return (step.actions || []).map(a => {
    const ask = a.type === 'ask';
    const mine = events.filter(e => e.step_id === step.id && e.condition_id === a.id && live(e));
    const askPool = ask ? eligible(a.who) : [], confirmPool = ask && !a.confirm ? askPool : eligible(a.confirm);
    const mode = ask ? a.mode : 'any';
    const to = (ev, seq) => mine.filter(e => e.ev === ev && valueOf(e.value).to === seq);
    const opened = mine.filter(e => OPENERS.includes(e.ev));
    const rounds = opened.map(e => {
      const v = valueOf(e.value), base = { id: qaId(e.seq), kind: e.ev, round: e.round, by: who(e.by_id), at: e.at };
      if (e.ev === 'ask') return { ...base, questions: v.questions || [], assumed: to('assume', e.seq).length > 0,
        answers: to('answer', e.seq).map(x => ({ by: who(x.by_id), at: x.at, items: valueOf(x.value).items || [] })) };
      return { ...base, ...(e.ev === 'draft' ? { text: v.text || '' } : { points: v.points || [] }),
        confirms: to('confirm', e.seq).reduce((votes, x) => {
          const { onBehalf } = valueOf(x.value);
          const principal = onBehalf || x.by_id;
          if (confirmPool.includes(principal) && !votes.some(vote => (vote.onBehalf || vote.by.participantId) === principal)) {
            votes.push({ by: who(x.by_id), at: x.at, ...(onBehalf ? { onBehalf } : {}) });
          }
          return votes;
        }, []), fixes: to('fix', e.seq).map(x => ({ by: who(x.by_id), at: x.at, reason: x.reason || '' })) };
    });
    const last = opened.at(-1), cur = rounds.at(-1);
    const lock = mine.filter(e => e.ev === 'lock').at(-1) || null;
    const extra = mine.filter(e => e.ev === 'retry' && valueOf(e.value).why === 'rounds').length;
    const limit = ask ? a.maxRounds : null, max = limit === null ? null : limit + extra, left = n => max === null || n < max;
    const used = mine.filter(e => ['ask', 'fix'].includes(e.ev)).length;
    const esc = lastEscalation(events, step.id, a.id, resets);
    const enough = (pool, list) => mode === 'all' ? pool.length > 0 && pool.every(id => list.some(x => idOf(x) === id)) : list.length > 0;
    const state = lock ? 'done' : esc?.ev === 'escalate' ? 'escalated'
      : last?.ev === 'ask' ? (!(cur.assumed || enough(askPool, cur.answers)) ? 'waiting' : a.restate ? 'answered' : 'done')
      : last ? (cur.fixes.length ? 'fix' : 'confirming') : 'todo';
    const here = open && prevOk;
    const seats = approvalSeats(approvalActors(confirmPool, [], delegations), (cur?.confirms || []).map(vote => ({ ...vote.by, onBehalf: vote.onBehalf })), me, who);
    const waitingPool = state === 'confirming' ? seats.pending : askPool;
    const openId = here && ['waiting', 'confirming'].includes(state) ? qaId(last.seq) : null;
    const locked = lock ? lockedVersions([lock], () => true, who)[0] || null : null;
    const changers = new Set([...confirmPool, ...eligible([{ kind: 'requester' }])]);
    const write = here && may.report(step) && (['todo', 'answered', 'fix'].includes(state) || (state === 'done' && ask && !a.restate && left(used)));
    const out = { id: a.id, type: a.type, state, ...(ask ? { who: askPool.map(who), noAnswer: a.noAnswer, restate: a.restate } : {}), confirmers: ask && !a.restate ? [] : seats.eligible,
      confirmOwners: confirmPool, confirmPending: seats.pending, choices: seats.choices, ...(seats.delegates ? { delegates: seats.delegates } : {}),
      mode, maxRounds: max, roundsUsed: used, openId, rounds, locked, escalated: state === 'escalated' ? valueOf(esc.value).why || null : null,
      ...(openId && !waitingPool.length ? { warning: '現在沒有人能回答或確認' } : {}),
      canWrite: write, canAsk: write && ask && left(used),
      canAnswer: !!openId && state === 'waiting' && human && askPool.includes(me.id) && !cur.answers.some(x => idOf(x) === me.id),
      canConfirm: !!openId && state === 'confirming' && human && seats.choices.length > 0,
      canNewVersion: !!locked && human && (may.manage || (changers.has(me.id) && !laterTouched && !stopped)),
      canEscalate: state === 'escalated' && human && may.manage };
    prevOk = prevOk && state === 'done';
    return out;
  });
}

// 給 AI 看的下一步：只用平台的固定句子與代號（題目、答案在 actions 資料裡）
export function actionNext(list) {
  const a = (list || []).find(x => x.state !== 'done');
  if (!a) return null;
  const tool = `aigile_step_ask，actionId=${a.id}`;
  const note = a.type === 'intake'
    ? { todo: `收件整理：整理成需求草稿（${tool}，op=draft）`, fix: `有人說草稿不對，照 actions 裡的意見改好再送（${tool}，op=draft）`, confirming: '等人看過收件草稿' }
    : { todo: `先問問題：一次列出要問的題目（${tool}，op=ask）${a.restate ? '；沒有要問的可以直接整理重點（op=restate）' : ''}`, waiting: '等人回答問題',
      answered: `答好了：整理成幾點給人確認（${tool}，op=restate）${a.canAsk ? '，不夠清楚可以再問一輪（op=ask）' : ''}；照建議先假設的那幾點要標 assumed`,
      fix: `有人說整理得不對，照 actions 裡的意見再整理（${tool}，op=restate）`, confirming: '等人確認整理的重點' };
  return { actionId: a.id, state: a.state, note: a.state === 'escalated' ? '等專案負責人決定' : note[a.state] || '' };
}

// 輸入整理：長度不對回 null
const textOf = (v, max) => { const t = typeof v === 'string' ? v.trim() : ''; return t.length <= max ? t : null; };
export function cleanQuestions(raw, invalid) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 10) throw invalid('questions 要是 1～10 題');
  return raw.map((q, i) => {
    const text = textOf(q?.text, 300), why = textOf(q?.why ?? '', 200), options = q?.options ?? [], suggest = q?.suggest ?? null;
    if (!text) throw invalid('每題 text 要是 1～300 字');
    if (why === null) throw invalid('why 最多 200 字');
    if (!Array.isArray(options) || options.length > 6) throw invalid('options 最多 6 個');
    const opts = options.map(o => { const t = textOf(o, 100); if (!t) throw invalid('每個選項要是 1～100 字'); return t; });
    if (suggest !== null && !(Number.isInteger(suggest) && suggest >= 0 && suggest < opts.length)) throw invalid('suggest 要是選項的序號（從 0 起）');
    if (q.optional !== undefined && typeof q.optional !== 'boolean') throw invalid('optional 需為 true／false');
    return { id: 'a' + (i + 1), text, ...(why ? { why } : {}), options: opts, ...(suggest !== null ? { suggest } : {}), ...(q.optional ? { optional: true } : {}) };
  });
}
export function cleanPoints(raw, invalid) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 20) throw invalid('points 要是 1～20 點');
  return raw.map(p => {
    const text = textOf(p?.text, 300);
    if (!text) throw invalid('每點 text 要是 1～300 字');
    if (p.assumed !== undefined && typeof p.assumed !== 'boolean') throw invalid('assumed 需為 true／false');
    return { text, ...(p.assumed ? { assumed: true } : {}) };
  });
}
// 回答：draft＝先存著，不檢查必答
export function cleanAnswers(raw, questions, invalid, draft = false) {
  if (!Array.isArray(raw) || raw.length > questions.length) throw invalid('answers 要是每題一筆 { id, choice, text }');
  const out = new Map(), seen = new Set();
  for (const x of raw) {
    const q = questions.find(y => y.id === x?.id);
    if (!q || seen.has(q.id)) throw invalid('answers 的 id 要是這一輪的題目，一題一筆');
    seen.add(q.id);
    const choice = x.choice ?? null, text = textOf(x.text ?? '', 1000);
    if (choice !== null && !(Number.isInteger(choice) && choice >= 0 && choice < q.options.length)) throw invalid('choice 要是選項的序號（從 0 起）');
    if (text === null) throw invalid('打字的回答最多 1000 字');
    if (choice !== null || text) out.set(q.id, { id: q.id, ...(choice !== null ? { choice } : {}), ...(text ? { text } : {}) });
  }
  const miss = draft ? [] : questions.filter(q => !q.optional && !out.has(q.id));
  if (miss.length) throw invalid('還有必答題沒答：' + miss.map(q => q.id).join('、'));
  return [...out.values()];
}
