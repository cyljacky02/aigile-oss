// 步驟給角色時，由前一步的人指定哪一位做；沒人挑就由平台挑；輪到時只叫醒那一位
// 不動資料庫：人選記在 card_step_events（ev＝assign，step_id＝要做的那一步），輪到的通知記 ev＝ask、condition_id＝doer（只發一次）
// 要挑的：新版、每卡一步、不是決策點／自動步驟／只等人同意的步驟，負責人有角色、而且不只一位
import { afterSteps, turnText } from './flow-guide-todo.ts';
import { clean } from './flow-guide-text.ts';
import { choicesOf, resetsOf } from './flow-progress.ts';
import { descendants, isDecision, isV2, pathState } from './flow-rules.ts';
import { ownersOf } from './flow-select.ts';
import { claimsOf } from './card-team.ts';
import { withSkillInstallation } from './flow-skills.ts';

const DAY = 24 * 3600_000, STANDBY_MS = 20 * 60_000, SHOW = 8;
const FIRST_WAKE_DEPLOYED_AT = Date.parse('2026-12-03T19:56:00+08:00');
const parse = v => { try { return JSON.parse(v) || {}; } catch { return {}; } };
const text = (v, max) => (typeof v === 'string' ? v.trim() : '').slice(0, max);
const rolesOf = s => ownersOf(s).filter(o => o.kind === 'role').map(o => o.id);

export function registerFlowAssign({ route, orm, db, approvals, cardSeqByKey, cardKey, projectsOf, isManager, assertWritable, roIn, roleNamesIn, peopleMap, isOnline, createMessage, ApiError, invalid, readJson, nowIso }) {
  // 能做這一步的人：在專案、不是唯讀、AI 的 Token 沒過期
  // 雲端 AI 看模型設定有沒有壞，其他 AI 看 Token
  const ready = p => p.status === 'active' && (p.kind !== 'ai' || (p.cloud_conn ? !p.cloud_err : !p.token_expires_at || p.token_expires_at > Date.now()));
  // 同一次讀卡（f）裡一步只算一次
  const memo = new WeakMap();
  function pool(c, f, s) { let m = memo.get(f); if (!m) memo.set(f, m = new Map()); if (!m.has(s.id)) m.set(s.id, find(c, f.people, s)); return m.get(s.id); }
  const fits = (c, s, p) => ['ai', 'human'].includes(p.kind) && projectsOf(p).includes(c.project) && !roIn(p, c.project) && ownersOf(s).some(o => o.kind === 'person' ? o.id === p.id : roleNamesIn(p, c.project).includes(o.id));
  const find = (c, people, s) => [...people.values()].filter(p => ready(p) && fits(c, s, p));
  // 擔任這一步、但 Token 過期叫不醒的 AI（通知專案負責人時列出來）
  const expiredOf = (c, f, s) => [...f.people.values()].filter(p => p.status === 'active' && p.kind === 'ai' && !ready(p) && fits(c, s, p)).map(p => clean(p.name, 20) + (p.cloud_err ? `：${clean(p.cloud_err, 60)}` : '：Token 過期'));
  const expiredText = (c, f, s) => { const x = expiredOf(c, f, s); return x.length ? `（叫不醒：${x.join('、')}）` : ''; };
  const doable = s => isV2(s) && !isDecision(s) && !s.auto && s.scope !== 'batch';
  const pickable = (c, f, s) => doable(s) && rolesOf(s).length > 0 && pool(c, f, s).length > 1;
  const lastSeen = p => Math.max(p.last_seen_at || 0, p.standby_at || 0);
  const online = p => (isOnline(p) && !p.cloud_err) || (p.kind === 'ai' && !!p.standby_at && Date.now() - p.standby_at <= STANDBY_MS);

  // 這一步現在是誰做：指定過的 → 退回重做的原本那位 → 只有一位 → 卡片負責人本來就擔任。沒有就 null
  function doerOf(c, f, s) {
    if (!doable(s)) return null;
    const list = pool(c, f, s), has = id => list.some(p => p.id === id), many = list.length > 1;
    if (many && rolesOf(s).length) {
      const e = f.v2.events.filter(x => x.ev === 'assign' && x.step_id === s.id).at(-1), v = e && parse(e.value);
      if (e && has(v.to)) return { id: v.to, how: v.how, byId: e.by_id, at: e.at, seq: e.seq, reason: e.reason || null };
    }
    const m = f.marks.find(x => x.step_id === s.id);
    if (many && m && has(m.by_id) && resetsOf(f.v2.events).at.has(s.id)) return { id: m.by_id, how: 'again' };
    if (list.length === 1) return { id: list[0].id, how: 'only' };
    if (c.owner_id && has(c.owner_id)) return { id: c.owner_id, how: 'owner' };
    return null;
  }
  // 指定過給某一位：同角色的別人不能動，卡片負責人照舊
  const given = d => !!d && ['picked', 'default', 'auto', 'mine', 'reassign', 'choose'].includes(d.how);

  // 手上幾張：進行中的卡；流程卡看那一句話在等誰，其他看卡片負責人。要挑人時才查一次
  async function loads() {
    const n = new Map(), add = id => n.set(id, (n.get(id) || 0) + 1);
    for (const r of await db.all("SELECT c.owner_id, f.state FROM cards c LEFT JOIN card_flows f ON f.card_seq = c.seq WHERE c.status = '進行中'")) {
      const st = r.state ? parse(r.state) : null;
      if (st && ['doing', 'redo'].includes(st.kind) && st.waits?.length) st.waits.forEach(add); else if (r.owner_id) add(r.owner_id);
    }
    return n;
  }
  async function candidates(c, f, s) {
    const n = f.busy ||= await loads(), did = sameRole(c, f, s);
    return pool(c, f, s).map(p => ({ participantId: p.id, name: p.name, memberType: p.kind, online: online(p), seen: lastSeen(p), busy: n.get(p.id) || 0, duty: clean(p.kind === 'ai' ? p.duties : p.role, 40), ...(did.includes(p.id) ? { didSameRole: true } : {}) }))
      .sort((a, b) => Number(b.online) - Number(a.online) || a.busy - b.busy || b.seen - a.seen || a.name.localeCompare(b.name, 'zh-Hant'));
  }
  // 這張卡做過同角色步驟的人，最近的在前面
  function sameRole(c, f, s) {
    const want = new Set(rolesOf(s)), byId = new Map(f.flow.steps.map(x => [x.id, x]));
    return [...new Set(f.marks.filter(m => m.status === 'done' && m.step_id !== s.id && byId.has(m.step_id) && rolesOf(byId.get(m.step_id)).some(r => want.has(r))).sort((a, b) => String(b.at).localeCompare(String(a.at))).map(m => m.by_id))];
  }
  // 預設挑人資格：AI 必須在線（「24 小時內上線過」不算）；人類在線或 24 小時內上線過
  const pickableNow = p => p.online || (p.memberType !== 'ai' && Date.now() - p.seen < DAY);
  // 預設那位：做過同角色的優先，不然在線最閒，再不然 24 小時內上線過的人類最閒；都沒有＝null
  function best(list, did) {
    const fresh = list.filter(pickableNow), again = did.map(id => fresh.find(p => p.participantId === id)).find(Boolean);
    return again || fresh.find(p => p.online) || fresh[0] || null;
  }
  // 平台要挑人時先挑認領人、再挑卡片負責人（在名單上＝叫得醒、不是唯讀，符合預設挑人資格）；都不是＝null，照在線、最閒挑
  async function mineOf(c, list) {
    const cl = (await claimsOf(orm, [c.seq])).get(c.seq)?.by;
    for (const [id, why] of [[cl, '認領人'], [c.owner_id, '卡片負責人']]) { const p = id && list.find(x => x.participantId === id && pickableNow(x)); if (p) return { p, why }; }
    return null;
  }
  const show = p => { const { seen, ...x } = p; return { ...x, lastSeenAt: seen ? new Date(seen).toISOString() : null }; };
  // 給 AI 的錯誤訊息用：一行一位
  const line = p => `${clean(p.name, 20)}（${p.participantId}，${p.online ? '在線' : '不在線'}、手上 ${p.busy} 張${p.didSameRole ? '、做過這張卡同角色的步驟' : ''}${p.duty ? '、' + p.duty : ''}）`;

  // 這一步過了之後馬上會開、而且要挑人的步驟（還要等別的步驟的，由最後做完的那位挑）
  function opens(c, f, steps, stepId, choice = null) {
    const after = choice ? descendants(f.flow, stepId) : new Set(); // 改選：後面做過的要重來
    const closed = new Set(steps.filter(s => ['done', 'skipped', 'notRun'].includes(s.status) && !(choice && after.has(s.stepId))).map(s => s.stepId)), size = f.v2.size;
    const choices = Object.fromEntries([...choicesOf(f.flow, f.v2.events)].map(([k, v]) => [k, v.optionId]));
    const at = (done, ch) => pathState(f.flow, { choice: ch, closed: id => done.has(id), size });
    const now = at(new Set([...closed].filter(id => id !== stepId)), choices), then = at(new Set([...closed, stepId]), { ...choices, ...(choice ? { [stepId]: choice } : {}) });
    return f.flow.steps.filter(s => s.id !== stepId && then.get(s.id) === 'open' && (choice || now.get(s.id) !== 'open') && pickable(c, f, s) && !steps.find(x => x.stepId === s.id)?.noDoer);
  }
  async function picksFor(c, f, steps, stepId, choice = null) {
    const out = [];
    for (const s of opens(c, f, steps, stepId, choice)) {
      const d = doerOf(c, f, s), list = await candidates(c, f, s);
      const mine = await mineOf(c, list);
      out.push({ step: s, kept: given(d) || d?.how === 'again' ? d : null, list, best: mine?.p || best(list, sameRole(c, f, s)), mine: !!mine });
    }
    return out;
  }
  const nextView = (f, x) => ({ stepId: x.step.id, name: x.step.name, roles: rolesOf(x.step), required: !x.kept, ...(x.kept ? { current: { participantId: x.kept.id, name: f.people.get(x.kept.id)?.name || '?' } } : {}), ...(x.best ? { suggested: x.best.participantId } : {}), candidates: x.list.map(show) });

  // 標完成／選答案帶的 next：[{ stepId, to }]（只有一步要挑時 stepId 可以不帶）。回要寫進去的人選；不寫資料庫
  function readNext(raw) {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.length > 10 || raw.some(x => !x || typeof x !== 'object' || typeof x.to !== 'string' || (x.stepId !== undefined && typeof x.stepId !== 'string'))) throw invalid('next 要是 [{ stepId, to }]，to 是 participantId');
    return raw;
  }
  async function plan(c, f, steps, stepId, me, raw, { choice = null, must = true } = {}) {
    const given = readNext(raw), picks = await picksFor(c, f, steps, stepId, choice), rows = [];
    for (const g of given) {
      const x = g.stepId ? picks.find(p => p.step.id === g.stepId) : picks.length === 1 ? picks[0] : null;
      if (!x) throw invalid(picks.length ? 'next 的 stepId 要是接下來要挑人的步驟：' + picks.map(p => `${p.step.id}（${clean(p.step.name)}）`).join('、') : '接下來沒有要挑人的步驟，不用帶 next');
      if (!x.list.some(p => p.participantId === g.to)) throw invalid(`「${clean(x.step.name)}」不能給這一位；可以給：` + x.list.slice(0, SHOW).map(line).join('；'));
      if (rows.some(r => r.stepId === x.step.id)) throw invalid('next 同一步只能給一位');
      rows.push({ stepId: x.step.id, name: x.step.name, to: g.to, how: 'picked', kept: x.kept?.id === g.to });
    }
    const left = picks.filter(x => !x.kept && !rows.some(r => r.stepId === x.step.id));
    if (left.length && me.kind === 'ai' && must) throw new ApiError(409, 'NEXT_REQUIRED', left.map(x => `標完成要指定下一步「${clean(x.step.name)}」給誰（可以給自己）：再呼叫一次，加 next=[{stepId:"${x.step.id}", to:"p_…"}]。可以給：${x.list.slice(0, SHOW).map(line).join('；')}${x.list.length > SHOW ? `；另外 ${x.list.length - SHOW} 位` : ''}`).join('\n'),
      { candidates: left.map(x => ({ stepId: x.step.id, name: x.step.name, candidates: x.list.map(show) })) });
    if (must) for (const x of left) if (x.best) rows.push({ stepId: x.step.id, name: x.step.name, to: x.best.participantId, how: x.mine ? 'mine' : 'default' });
    return rows.filter(r => !r.kept);
  }
  // 指定人選要寫的句子，跟讓下一步開始的那筆放同一個 batch：分開寫的話，中間有人打開卡片，平台會先挑別人
  // written＝那筆真的寫進去才寫的條件 [sql, 參數]
  function writes(c, f, me, rows, [where, args] = ['', []]) {
    const at = nowIso(), stmts = [];
    for (const r of rows) {
      stmts.push(['INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) SELECT ?,?,?,?,?,?,?,?,?' + where, [c.seq, r.stepId, null, 'assign', null, JSON.stringify({ to: r.to, how: r.how }), r.reason || null, me.id, at, ...args]]);
      const [sql, values] = logStmt(c, me, `流程「${r.name}」指定給 ${f.people.get(r.to)?.name || '?'}${r.how === 'default' ? '（沒挑，平台預設）' : r.how === 'mine' ? '（沒挑，給這張卡的負責人）' : ''}${r.reason ? '：' + r.reason : ''}`);
      stmts.push([sql + where, [...values, ...args]]);
      // 換人做：原本被叫的人那則「輪到你做」不用再回（同一步只留現在做的人）
      if (r.how === 'reassign' || r.how === 'again') stmts.push([`UPDATE notifications SET status = 'acked', acked_at = ? WHERE status = 'pending' AND recipient_id <> ? AND message_id IN (SELECT id FROM messages WHERE request_id ILIKE ? ESCAPE '!')`, [at, r.to, `flowdoer!_${c.seq}!_${String(r.stepId).replace(/[!%_]/g, m => '!' + m)}!_%`]]);
    }
    return stmts;
  }
  const logStmt = (c, me, t) => ['INSERT INTO card_log (card_seq, at, by_id, via, text) SELECT ?,?,?,?,?', [c.seq, nowIso(), me ? me.id : 'system', me ? (me.kind === 'human' ? '網頁' : 'API') : '系統', t.slice(0, 500)]];
  const log = (c, me, t) => { const [sql, args] = logStmt(c, me, t); return db.run(sql, ...args); };

  // 卡片重算時：輪到了還沒人做就由平台挑、叫醒那一位（各只一次）；把「誰做」放到 steps[].doer
  // ctx.system＝排程或自動步驟觸發，me 只是借名，不算他看過
  async function run(c, f, steps, ctx, me, leads, shaOf = () => null) {
    const actor = ctx?.system ? null : me, resets = resetsOf(f.v2.events), stopped = steps.some(s => s.stopped);
    const meLead = !!me && (leads.includes(me.id) || await isManager(ctx, me, c.project));
    const old = ['已封存', '已完成'].includes(c.status) && !f.v2.lock.state; // 套流程之前就完成的卡不動
    const firstWakeSince = Math.min(FIRST_WAKE_DEPLOYED_AT, Date.now() - DAY);
    // 舊卡第一次被讀時也會自動鎖版，只有開卡、手動鎖版或實際重開才算新的輪次。
    const lockedAt = f.v2.lock.set_by === 'system' ? c.created_at : f.v2.lock.at;
    const firstTurn = s => [lockedAt, resets.at.get(s.id)].some(at => Date.parse(at) >= firstWakeSince);
    for (const cur of steps) {
      const s = f.flow.steps.find(x => x.id === cur.stepId);
      const first = s && !(s.dependsOn || []).length;
      const newTurn = s && (!first || firstTurn(s));
      // 整批的步驟（推主分支、部署）不挑人，輪到時每張卡每輪通知擔任的人一次
      if (s && isV2(s) && s.scope === 'batch' && !isDecision(s) && !s.auto && !cur.branch && cur.status === 'ready' && cur.phase === 'doing' && !cur.stopped && !stopped && !old && c.status !== '已封存') {
        const list = pool(c, f, s), since = resets.seq.get(s.id) || 0, who = clean(rolesOf(s).join('、') || list.map(p => p.name).join('、'));
        if (newTurn && list.length) await once(c, f, s, since, 'doer', list.map(p => p.id), actor, () => `[通知] ${cardKey(c)}「${clean(s.name)}」輪到 ${who}（整批：跟同一批的卡一起做）。${expiredText(c, f, s)}
${turnText({ cardId: cardKey(c), s: cur, events: f.v2.events, ai: list.every(p => p.kind === 'ai') })}`);
        if (list.length) await approved(c, f, s, cur, since, list.map(p => p.id), actor, shaOf(s));
        else if (newTurn && leads.length) await once(c, f, s, since, 'nobody', leads, actor, () => `[通知] ${cardKey(c)}「${clean(s.name)}」輪到 ${who}，但現在沒有人擔任${expiredText(c, f, s) || '（或 Token 過期）'}，請你處理。`);
        continue;
      }
      if (!s || !doable(s) || cur.branch || cur.status === 'notRun') continue;
      // 退回重做：這一步之前做完過、又被退回（只是在退回範圍裡、還沒做過的不算）
      const open = cur.status === 'ready' && !cur.stopped && !stopped && !old && c.status !== '已封存', redo = resets.seq.has(s.id) && f.marks.some(m => m.step_id === s.id && ['done', 'skipped'].includes(m.status));
      let d = doerOf(c, f, s);
      if (open && newTurn && !cur.noDoer && pickable(c, f, s) && !given(d) && d?.how !== 'again') {
        const list = await candidates(c, f, s), mine = await mineOf(c, list), b = mine?.p || best(list, sameRole(c, f, s));
        if (b) {
          const last = f.v2.events.at(-1)?.seq || 0, at = nowIso(), value = JSON.stringify({ to: b.participantId, how: mine ? 'mine' : 'auto' });
          const w = await db.run(`INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) SELECT ?,?,?,?,?,?,?,?,?
            WHERE NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND ev = 'assign' AND seq > ?)`, c.seq, s.id, null, 'assign', null, value, null, 'system', at, c.seq, s.id, last);
          if (w.changes) await log(c, null, `流程「${s.name}」平台挑 ${b.name}${mine ? '（' + mine.why + '）' : ''}`);
          f.v2.events = await db.all('SELECT * FROM card_step_events WHERE card_seq = ? ORDER BY seq', c.seq);
          d = doerOf(c, f, s);
        } else { d = null; if (leads.length) await once(c, f, s, resets.seq.get(s.id) || 0, 'nobody', leads, actor, () => `[通知] ${cardKey(c)}「${clean(s.name)}」輪到 ${clean(rolesOf(s).join('、'))}，但目前沒有人在線可自動指派，請你打開卡片指定一位。${expiredText(c, f, s)}`); }
      }
      if (d) cur.doer = { participantId: d.id, name: f.people.get(d.id)?.name || '?', how: d.how, ...(f.people.get(d.id) && !online(f.people.get(d.id)) ? { offline: true } : {}), ...(d.byId && d.byId !== 'system' ? { by: { participantId: d.byId, name: f.people.get(d.byId)?.name || '?' } } : {}), ...(d.at ? { at: d.at } : {}), ...(d.reason ? { reason: d.reason } : {}) };
      const many = pickable(c, f, s);
      if (many && ['ready', 'pending'].includes(cur.status) && me && (d?.id === me.id || meLead) && (d || open)) cur.canAssign = true;
      // 輪到了就叫（第一步也叫，不再靠接單）；已確定執行者時也轉移卡片負責人
      if (!open || cur.phase !== 'doing' || cur.noDoer) continue;
      // 手動改派及平台保護通過各是獨立的通知。
      if (!newTurn && !(d?.how === 'reassign' && Date.parse(d.at) >= firstWakeSince)) {
        if (d) await approved(c, f, s, cur, resets.seq.get(s.id) || 0, [d.id], actor, shaOf(s));
        continue;
      }
      if (!d) { if (!many && rolesOf(s).length && !pool(c, f, s).length && leads.length) await once(c, f, s, resets.seq.get(s.id) || 0, 'nobody', leads, actor, () => `[通知] ${cardKey(c)}「${clean(s.name)}」輪到 ${clean(rolesOf(s).join('、'))}，但現在沒有人擔任${expiredText(c, f, s) || '（或 Token 過期）'}，請你處理。`); continue; }
      cur.doerWoken = true;
      await follow(c, f, s, d, Math.max(resets.seq.get(s.id) || 0, given(d) ? d.seq : 0));
      const recipient = f.people.get(d.id);
      const forRecipient = cur.skills?.length && recipient?.kind === 'ai' ? { ...cur, skills: await withSkillInstallation(orm, c.project, cur.skills, d.id) } : cur;
      await once(c, f, s, Math.max(resets.seq.get(s.id) || 0, given(d) ? d.seq : 0), 'doer', [d.id], actor, () => {
        const p = f.people.get(d.id), how = { picked: '，' + (f.people.get(d.byId)?.name || '前一步') + ' 指定的', default: '，前一步沒挑、平台預設', auto: '，平台挑的', mine: '，這張卡是你負責的', reassign: '，' + (f.people.get(d.byId)?.name || '?') + ' 改給你' + (d.reason ? `：${clean(d.reason, 120)}` : ''), again: '，退回重做' }[d.how] || '';
        return `[通知] ${cardKey(c)}「${clean(s.name)}」輪到你做${redo && d.how !== 'again' && d.how !== 'reassign' ? '（退回重做）' : ''}${how}。\n${turnText({ cardId: cardKey(c), s: forRecipient, events: f.v2.events, ai: p?.kind === 'ai', redone: redo })}`;
      }, given(d) ? d.byId : null);
      await approved(c, f, s, cur, resets.seq.get(s.id) || 0, [d.id], actor, shaOf(s));
    }
  }
  // 人按了同意，叫醒做的人、寫明版本和還缺哪幾項（同一版只叫一次）
  async function approved(c, f, s, cur, since, ids, actor, agreed) {
    const sys = (cur.conditions || []).find(x => x.type === 'protect' && x.approval?.done);
    if (!sys) return;
    const sha = String(agreed || sys.sha || '');
    await once(c, f, s, since, ('agreed:' + sha).slice(0, 32), ids, actor, () => `[通知] ${cardKey(c)}「${clean(s.name)}」人已按同意${sha ? `版本 ${sha}` : ''}。\n${afterSteps(cur, cardKey(c))}`);
  }
  // 輪到誰做，卡片負責人就轉給那一位（每一步每一輪只轉一次，同時做的幾步不會來回搶）
  async function follow(c, f, s, d, since) {
    if (c.owner_id === d.id || f.people.get(d.id)?.status !== 'active') return;
    const v = JSON.stringify({ to: d.id }), at = nowIso();
    const r = await db.run(`INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) SELECT ?,?,?,?,?,?,?,?,?
      WHERE NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = 'owner' AND ev = 'ask' AND value = ? AND seq > ?)`, c.seq, s.id, 'owner', 'ask', null, v, c.owner_id || null, 'system', at, c.seq, s.id, v, since); // reason＝轉之前的負責人
    if (!r.changes) return;
    await db.run('UPDATE cards SET owner_id = ?, updated_at = ?, version = version + 1 WHERE seq = ?', d.id, at, c.seq);
    await log(c, null, `流程轉給 ${f.people.get(d.id)?.name || "?"}（輪到「${clean(s.name)}」）`);
    Object.assign(c, { owner_id: d.id, updated_at: at, version: (c.version || 0) + 1 });
    f.v2.events = await db.all('SELECT * FROM card_step_events WHERE card_seq = ? ORDER BY seq', c.seq);
  }
  // 一輪只通知一次；自己動手的人不通知自己（回應裡就有下一步）
  // 訊息發成功才記「已通知」；中途斷掉下次還會再發（requestId 固定，不會發兩則）
  async function once(c, f, s, since, cid, ids, actor, body, byId = null) {
    const todo = ids.filter(id => !f.v2.events.some(e => e.step_id === s.id && e.condition_id === cid && e.ev === 'ask' && e.value === JSON.stringify({ to: id }) && e.seq > since));
    if (!todo.length) return;
    const fresh = todo.filter(id => id !== actor?.id);
    if (fresh.length) {
      // 訊息要有作者：指定的人、動手的人、卡片負責人、其他成員，不能是收件人自己
      const ok = id => { const p = f.people.get(id); return p?.status === 'active' && ['ai', 'human'].includes(p.kind) && projectsOf(p).includes(c.project) && !roIn(p, c.project) && !fresh.includes(id); };
      const author = [byId, actor?.id, c.owner_id, ...f.people.keys()].find(ok);
      if (!author) return;
      try {
        await createMessage({}, f.people.get(author), { project: c.project, text: body() + '\n（平台自動發）', recipientIds: fresh, replyFrom: [fresh[0]], requestId: `flowdoer_${c.seq}_${s.id}_${cid}_${since}_${fresh[0]}`.slice(0, 120) }, { systemNotice: true });
      } catch (e) {
        if (e?.code !== 'IDEMPOTENCY_CONFLICT') { console.error('流程通知沒發成功，下次再發', c.seq, s.id, e?.code || e?.message); return; } // 同一則發過了才往下記
      }
    }
    for (const id of todo) {
      const v = JSON.stringify({ to: id });
      await db.run(`INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) SELECT ?,?,?,?,?,?,?,?,?
        WHERE NOT EXISTS (SELECT 1 FROM card_step_events WHERE card_seq = ? AND step_id = ? AND condition_id = ? AND ev = 'ask' AND value = ? AND seq > ?)`, c.seq, s.id, cid, 'ask', null, v, null, 'system', nowIso(), c.seq, s.id, cid, v, since);
    }
    f.v2.events = await db.all('SELECT * FROM card_step_events WHERE card_seq = ? ORDER BY seq', c.seq);
  }
  // 給 AI 讀卡用：輪到我、標完成要挑誰；我能改派的步驟的候選人
  async function forAi(c, f, steps, me, mine) {
    const next = [];
    for (const cur of steps) {
      const s = f.flow.steps.find(x => x.id === cur.stepId);
      if (cur.canAssign && cur.status === 'ready') cur.candidates = (await candidates(c, f, s)).map(show);
      if (cur.version === 2 && cur.status === 'ready' && cur.phase === 'doing' && !cur.decision && !cur.auto && mine(cur)) next.push(...(await picksFor(c, f, steps, cur.stepId)).map(x => ({ after: cur.stepId, ...nextView(f, x) })));
    }
    return next;
  }

  async function open(params, me, ctx, decision = false) {
    const seq = await cardSeqByKey(params.id), c = seq ? await db.get('SELECT * FROM cards WHERE seq = ?', seq) : null;
    if (!c || !projectsOf(me).includes(c.project)) throw new ApiError(404, 'NOT_FOUND', '找不到這張卡');
    const f = await approvals.loadFlow(c, ctx);
    if (!f.v2) throw new ApiError(409, 'FLOW_V2_OFF', '這張卡沒用流程新版');
    const s = f.flow.steps.find(x => x.id === params.stepId);
    if (!s || !(doable(s) || (decision && isV2(s) && isDecision(s)))) throw invalid('這一步不能指定給誰（要是新版、每卡一步、要人做的步驟）');
    const w = await approvals.cardWorkflow(c, ctx, f, me);
    return { c, f, s, w, cur: w.steps.find(x => x.stepId === s.id) };
  }
  // 畫面挑人用：這一步做完，下一步要給誰；這一步現在給誰、能改給誰
  route('GET', '/api/cards/:id/steps/:stepId/people', async ({ ctx, me, params, url }) => {
    const { c, f, s, w, cur } = await open(params, me, ctx, true);
    if (isDecision(s)) { // 決策點：選這個答案之後，哪幾步要挑人；只有能選的人（含代選的專案負責人）讀得到
      const opt = s.decision.options.find(o => o.id === url.searchParams.get('optionId'));
      if (!opt) throw invalid('決策點要帶 optionId，是這一題的答案：' + s.decision.options.map(o => `${o.id}（${clean(o.label)}）`).join('、'));
      if (!cur?.decision?.canChoose) throw new ApiError(403, 'NOT_CHOOSER', '只有設定的人或專案負責人能看');
      return { stepId: s.id, canAssign: false, candidates: [], next: (await picksFor(c, f, w.steps, s.id, opt.id)).map(x => nextView(f, x)) };
    }
    return { stepId: s.id, ...(cur.doer ? { doer: cur.doer } : {}), canAssign: !!cur.canAssign, candidates: pickable(c, f, s) ? (await candidates(c, f, s)).map(show) : [], next: (['ready', 'review'].includes(cur.status) ? await picksFor(c, f, w.steps, s.id) : []).map(x => nextView(f, x)) };
  });
  // 改給同角色的別人：現在做的人或專案負責人，要寫原因
  route('POST', '/api/cards/:id/steps/:stepId/assign', async ({ ctx, me, params, req }) => {
    const b = await readJson(req), { c, f, s, w, cur } = await open(params, me, ctx);
    await assertWritable(me, c.project);
    if (cur.branch || cur.status === 'notRun') throw new ApiError(409, 'STEP_NOT_READY', '這張卡不走這一步');
    if (w.steps.some(x => x.stopped)) throw new ApiError(409, 'CARD_STOPPED', '這張卡已整張停掉，要專案負責人處理');
    if (!['ready', 'pending'].includes(cur.status)) throw new ApiError(409, 'STEP_CLOSED', '這一步已經標完成，不能改派；要重做先退回');
    if (!pickable(c, f, s)) throw invalid('這一步只有一位能做，或是直接指定了人；要換人請專案負責人改流程設定');
    if (!cur.doer && cur.status === 'pending') throw new ApiError(409, 'STEP_NOT_READY', '還沒輪到這一步，也還沒指定給誰；由前一步的人標完成時指定');
    if (cur.doer?.participantId !== me.id && !await isManager(ctx, me, c.project)) throw new ApiError(403, 'FORBIDDEN', `只有現在做的人${cur.doer ? '（' + clean(cur.doer.name, 20) + '）' : ''}、專案負責人或管理員能改派`);
    const list = await candidates(c, f, s), p = list.find(x => x.participantId === b?.to);
    if (!p) throw invalid('to 要是這一步可以做的人：' + list.slice(0, SHOW).map(line).join('；'));
    if (p.participantId === cur.doer?.participantId) throw new ApiError(409, 'SAME_DOER', '現在就是這一位');
    const reason = text(b.reason, 300);
    if (!reason) throw invalid('改派要寫原因（reason）');
    await db.batch(writes(c, f, me, [{ stepId: s.id, name: s.name, to: p.participantId, how: 'reassign', reason }]));
    return approvals.after(c, ctx, me);
  });
  return { run, plan, writes, forAi, doerOf, given: (c, f, s) => { const d = doerOf(c, f, s); return given(d) ? d : null; } };
}
