// AI 的工作記憶和上線狀態：存、合併、檢查、誰看得到、重新接上的摘要、登記待命、叫醒次數和上限、運行狀態。
// 用法：node scripts/ai-state-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('ai-state-contract');
const { app, db, call, ok, fails, note, person, ai, pushed } = kit;
const A = '預設專案', B = '第二專案';
const cursor = seq => `cur_${btoa(JSON.stringify({ s: seq })).replace(/=+$/, '')}`;
try {
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A, B]), amy = await person('Amy', [A]), ben = await person('Ben', [B]);
  const bot = await ai(lead, 'Bot', [A]), mate = await ai(lead, 'Mate', [A]), far = await ai(ben, 'Far', [B]), off = await ai(amy, 'Off', [A]);
  const saved = async what => note(what, {
    states: await db.all('SELECT participant_id, state FROM ai_state ORDER BY participant_id = ? DESC, updated_at', bot.id),
    settings: (await db.all("SELECT key, value FROM app_settings WHERE key LIKE 'online%' OR key LIKE 'runtime:%' ORDER BY split_part(key, ':', 1), (SELECT rowid FROM participants WHERE id = split_part(key, ':', 2))")).map(({ key, value }) => [key, JSON.parse(value)]),
    wakes: await db.all('SELECT name, wake_count, wake_day IS NOT NULL AS has_day, wake_at > 0 AS woken FROM participants ORDER BY rowid'),
    dms: await db.all('SELECT human_id, ai_id, from_id, text, project FROM dms ORDER BY seq'),
  });

  // ---------- 工作記憶：格式 ----------
  const state = '/api/me/state';
  const put = (body, who = bot, method = 'PUT') => call(who, state, method, body);
  for (const method of ['PUT', 'PATCH']) await fails(403, 'FORBIDDEN', lead, state, method, {});
  await fails(403, 'FORBIDDEN', lead, state);
  await ok(bot, state);
  const task = { title: 'MAIN-1 Fix login', stage: 'Tests', sha: 'a'.repeat(40), cardId: 'MAIN-1' };
  for (const body of [[], 'text', 5, null, { currentTask: 'x' }, { currentTask: [] }, { currentTask: {} }, { currentTask: { title: ' ' } }, { currentTask: { title: 'x', sha: 'abc' } }, { currentTask: { title: 'x', sha: 'a'.repeat(41) } },
    { currentTask: { title: 'x', cardId: 'nope' } }, { currentTask: { title: 'x', cardId: 'MAIN-123456789' } }, { backlog: 'x' }, { backlog: Array(21).fill({ title: 'x' }) }, { backlog: ['x'] }, { backlog: [null] }, { backlog: [{}] }, { backlog: [{ title: 'x', cardId: 'x' }] },
    { wakeMode: 'x' }, { messagesCursor: 5 }, { messagesCursor: 'x' }, { messagesCursor: 'cur_x' }, { messagesCursor: `cur_${'a'.repeat(65)}` }, { cardsSince: 'x' }, { cardsSince: 5 }, { cardsSince: '2026-99-99T00:00:00Z' },
    { currentTask: { title: `Token ${'a'.repeat(43)}` } }, { backlog: [{ title: 'x', trigger: bot.token }] }, { backlog: Array(20).fill({ title: '長'.repeat(100), trigger: '長'.repeat(100) }) }]) await put(body);
  const raw = async (text, method) => { const response = await app(new Request(`http://localhost${state}`, { method, headers: { Authorization: `Bearer ${bot.token}` }, body: text }), 'http://localhost'); note(`raw ${method} ${text.length}`, { status: response.status, body: await response.json() }); };
  for (const method of ['PUT', 'PATCH']) for (const text of ['{', '', `{"currentTask":{"title":"${'x'.repeat(17000)}"}}`]) await raw(text, method);
  await put({ currentTask: { ...task, title: 'x'.repeat(150), stage: 'y'.repeat(150), extra: 1 }, backlog: [{ title: 'z'.repeat(150), trigger: 'w'.repeat(150), more: 1 }], unknown: 1, updatedAt: 'ignored' }); // 太長截斷、不認得的略過
  for (const cardsSince of ['2026-10-17T12:30:00Z', '2026-10-17T12:30:00.000Z|12']) await put({ currentTask: task, backlog: [{ title: 'Next', trigger: '', cardId: 'C-101' }], wakeMode: 'watcher', messagesCursor: cursor(3), cardsSince });
  await put({ currentTask: task, backlog: [{ title: 'Next', trigger: '', cardId: 'C-101' }], wakeMode: 'watcher', messagesCursor: cursor(3), cardsSince: '2026-10-17T12:30:00.000Z|12' }); // 沒變
  await saved('state');

  // ---------- 工作記憶：只改一部分 ----------
  const patch = (body, who) => put(body, who, 'PATCH');
  for (const body of [{ currentTask: { stage: 'Review' } }, { currentTask: { sha: null } }, { currentTask: { title: null } }, { backlog: [] }, { backlog: null }, {}, { wakeMode: null }, { messagesCursor: '' }, { currentTask: null }, { currentTask: { stage: 'No title' } }, [], null, 'x']) await patch(body);
  await patch({ currentTask: { title: 'First' } }, mate);
  await db.run("UPDATE ai_state SET state = 'null' WHERE participant_id = ?", mate.id);
  await patch({ backlog: [{ title: 'After null' }] }, mate);
  await db.run("UPDATE ai_state SET state = '{' WHERE participant_id = ?", mate.id);
  await patch({ currentTask: { title: 'After damage' } }, mate);
  await saved('state after patches');

  // ---------- 誰看得到 ----------
  await db.run("UPDATE participants SET status = 'disabled' WHERE id = ?", off.id);
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: lead.id, leaderOf: [A] }] });
  for (const who of [admin, lead, amy, ben, bot, far]) for (const id of [bot.id, far.id]) await call(who, `/api/participants/${id}/state`);
  for (const id of ['nope', lead.id, off.id]) await fails(404, 'NOT_FOUND', lead, `/api/participants/${id}/state`);

  // ---------- 重新接上 ----------
  const digest = async (who, params = '', headers = {}) => {
    const response = await app(new Request(`http://localhost/api/me/reconnect${params}`, { headers: { Authorization: `Bearer ${who.token}`, ...headers } }), 'http://localhost');
    const text = await response.text(), at = text.indexOf('## 開場摘要');
    note(`reconnect ${who.name} ${params}`, { status: response.status, type: response.headers.get('content-type'), versions: response.headers.get('x-aigile-approval-versions'), setup: at > 1000, digest: at < 0 ? text : text.slice(at) });
  };
  await digest(lead); await digest(far);
  for (let i = 0; i < 12; i++) await ok(lead, '/api/cards', 'POST', { project: A, title: `Card ${i} ${'long '.repeat(12)}`, next: i % 2 ? `Do ${'more '.repeat(12)}` : '', requestId: `card-${i}`, ownerId: bot.id });
  for (let i = 0; i < 12; i++) await ok(lead, '/api/messages', 'POST', { project: A, text: `Message ${i}\n${'text '.repeat(20)}`, requestId: `m-${i}`, recipientIds: [bot.id, mate.id], replyFrom: i % 2 ? [bot.id] : [] });
  await put({ currentTask: task, backlog: [{ title: 'Next' }], messagesCursor: cursor(2) });
  await digest(bot); await digest(bot, '?tool=codex&start=1', { 'X-Aigile-Approval-Rules': '1' }); await digest(mate);
  const env = await call(bot, '/api/me/watcher-env'); assert.ok(env.body.env.includes('AIGILE')); await fails(403, 'FORBIDDEN', lead, '/api/me/watcher-env');

  // ---------- 登記待命、核對 ----------
  const as = (source, who = bot) => ({ ...who, headers: { 'X-Aigile-Source': source } });
  const online = (who, body) => call(who, '/api/me/online', 'POST', body), check = (who, body) => call(who, '/api/me/wake-check', 'POST', body);
  const [s1, s2] = ['session-one', 'session-two'];
  for (const path of ['online', 'wake-check', 'runtime', 'wake', 'wake-cap']) await fails(403, 'FORBIDDEN', lead, `/api/me/${path}`, 'POST', {});
  for (const sid of [undefined, 'short', 'x'.repeat(65), 'bad sid!!']) { await online(bot, { sid }); await check(bot, { sid }); }
  await check(bot, { sid: s1 });
  for (const sid of [s1, s1, s2]) await online(bot, { sid });
  for (const who of [bot, as('watcher')]) for (const sid of [s1, s2]) await check(who, { sid });
  await online(as('watcher'), { sid: s1 }); await online(bot, { sid: s2, slot: 'watcher' });
  for (const body of [{ sid: s1 }, { sid: s2 }, { sid: s1, slot: 'watcher' }, { sid: s2, slot: 'watcher' }]) await check(bot, body);
  await db.run('UPDATE app_settings SET value = ? WHERE key = ?', JSON.stringify({ sid: s1, at: 'old' }), `online:${bot.id}`); // 改版前的舊資料沒有 kind
  await check(bot, { sid: s2 }); await online(bot, { sid: s2 });

  // ---------- 叫醒次數 ----------
  const wake = (who, body) => call(who, '/api/me/wake', 'POST', body);
  for (const body of [undefined, {}, { sid: s2 }, { sid: s1 }, { sid: s2, dryRun: true }, { phase: 'preflight' }, { sid: s1, dryRun: true }]) await wake(bot, body);
  await wake(as('watcher'), { sid: s1 });
  await db.run("UPDATE participants SET wake_day = '2020-01-01', wake_count = 99 WHERE id = ?", bot.id);
  await wake(bot, {}); // 新的一天
  await saved('online and wakes');

  // ---------- 叫醒上限 ----------
  pushed();
  await call(mate, '/api/me/wake-cap', 'POST', { kind: '每天', max: 3.7, pending: '4', until: '2026-12-30T04:00:00.000Z' });
  await call(mate, '/api/me/wake-cap', 'POST', { kind: '每天', max: 3 }); // 一天只通知一次
  await call(bot, '/api/me/wake-cap', 'POST', { max: -1, pending: 'x', until: 'x' });
  note('live after a cap', pushed('dm').map(({ type, ids }) => [type, ids.length]));
  await call(far, '/api/me/wake-cap', 'POST', { max: 1 });

  // ---------- 運行狀態 ----------
  const runtime = (body, who = bot) => call(who, '/api/me/runtime', 'POST', body);
  await runtime({});
  await runtime({ transport: 'connected', transportMode: 'sse', session: 'busy', wakeCapUntil: '2026-12-30T04:00:00Z', circuitOpen: 1, unackedAttention: 5.9, lastOutcome: ` a\nb${'x'.repeat(50)}`, lastError: 'e'.repeat(200) });
  await runtime({ transport: 'x', transportMode: 5, session: null, wakeCapUntil: 'x', unackedAttention: 99999, lastOutcome: 5, lastError: '\r\n' });
  await runtime({ unackedAttention: -5 }); await runtime({ unackedAttention: 'x' }, mate);
  await saved('runtime');
  await ok(lead, '/api/my-ais');

  // ---------- 心跳不排隊：別人正在寫入時照樣馬上回 ----------
  const holder = await db.pool.connect();
  await holder.query('BEGIN'); await holder.query('SELECT pg_advisory_xact_lock(764140, hashtext(current_schema()))');
  const soon = work => Promise.race([work.then(({ status }) => status), new Promise(resolve => setTimeout(resolve, 3000, 'waits'))]);
  note('while someone writes', [await soon(online(bot, { sid: s2 })), await soon(check(bot, { sid: s2 })), await soon(runtime({}))]);
  const queued = wake(bot, {});
  assert.equal(await Promise.race([queued.then(() => 'answered'), new Promise(resolve => setTimeout(resolve, 300, 'waits'))]), 'waits');
  await holder.query('ROLLBACK'); holder.release(); await queued;
  console.log('ai-state-contract-test：全部通過');
} finally {
  await kit.close();
}
