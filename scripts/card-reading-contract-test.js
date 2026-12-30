// 讀卡片：清單（每個篩選、看板順序、增量、計數、搜尋）、單張、時程、統計。回應內容、錯誤代碼、排序、誰看得到什麼。
// 用法：node scripts/card-reading-contract-test.js
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('card-reading-contract', { cardStaleHours: '0' });
const { db, call, ok, fails, person, ai } = kit;
const A = '預設專案', B = '第二專案';
const tick = () => new Promise(resolve => setTimeout(resolve, 4)); // 每個動作的時間都不同，排序才固定
try {
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A, B]), amy = await person('Amy', [A]), out = await person('Out', []);
  const bot = await ai(lead, 'Bot', [A]), wide = await ai(lead, 'Wide', [A, B]);
  let made = 0;
  const create = async (more = {}, who = lead) => { await tick(); return (await ok(who, '/api/cards', 'POST', { project: A, type: '工作', title: `Card ${++made}`, requestId: `card-${made}`, ...more })).cardId; };
  const patch = async (id, body, who = lead) => { await tick(); return ok(who, `/api/cards/${id}`, 'PATCH', { ...body, version: (await ok(who, `/api/cards/${id}`)).version }); };
  const say = async (who, text, more = {}) => { await tick(); return (await ok(who, '/api/messages', 'POST', { project: A, text, requestId: `m${++made}`, ...more })).messageId; };
  const attach = async (id, messageId, who = lead) => { await tick(); await ok(who, `/api/cards/${id}/messages`, 'POST', { messageId }); };

  // 各種狀態、類型、負責人
  const idea = await create({ next: 'Think about 50% off' }), todo = await create({ status: '待處理', ownerId: amy.id }), doing = await create({ status: '進行中', ownerId: bot.id }, bot);
  const blocked = await create({ type: '阻塞', blocker: 'Waiting', waitForId: amy.id }), decision = await create({ type: '決策', question: 'Which?', deciderId: lead.id }, bot);
  const diary = await create({ type: '人類紀錄' }), far = await create({ project: B, status: '進行中' });
  const checking = await create({ status: '進行中', ownerId: bot.id }, bot), finished = await create({ ownerId: bot.id, status: '進行中' }, bot), accepted = await create(), archived = await create(), farDone = await create({ project: B });
  await attach(checking, await say(bot, `[完成] ${checking} ready`), bot);
  await ok(bot, `/api/cards/${checking}/handover`, 'POST', { toId: lead.id, note: 'Check it' });
  await patch(finished, { status: '已完成' }, bot);
  for (const id of [accepted, archived, farDone]) await patch(id, { status: '已完成' });
  await patch(archived, { status: '已封存' });
  const child = await create({ parent: todo }), waiter = await create({ status: '待處理' });
  await ok(lead, `/api/cards/${waiter}/links`, 'POST', { kind: 'blockedBy', cardId: doing });
  await ok(lead, `/api/cards/${doing}/takeover`, 'POST', { reason: 'Mine' });
  await ok(lead, `/api/cards/${diary}/notes`, 'POST', { text: 'First' }); await ok(lead, `/api/cards/${diary}/notes`, 'POST', { text: 'Second' });
  await ok(lead, `/api/cards/${idea}/notes`, 'POST', { text: 'On a work card' });
  await attach(todo, await say(lead, 'Talk')); await attach(todo, await say(lead, 'More talk')); await attach(todo, await say(lead, '[通知] Not talk'));
  await patch(diary, { status: '已完成', mergedInto: idea }, bot).catch(error => kit.note('merge', error.message.slice(0, 80)));
  await ok(lead, `/api/projects/${A}/docs?name=file.md&cardId=${todo}`, 'POST', new TextEncoder().encode('x'));
  const board = await ok(admin, `/api/projects/${A}/statuses`, 'POST', { name: 'Later', category: '待處理', color: 'violet' });
  const later = board.items.find(item => item.name === 'Later').id;
  await ok(lead, `/api/cards/${waiter}/board-status`, 'PUT', { statusId: later });
  await db.run("INSERT INTO card_flows (card_seq, flow_id, revision, snapshot, set_by, at) SELECT seq, 'main', 1, '{\"id\":\"main\",\"steps\":[]}', 'x', '2026-01-01T00:00:00.000Z' FROM cards WHERE title = 'Card 1'");

  // 清單：每個篩選，人和 AI 都看
  const list = (query, who = lead) => [who, `/api/cards?${query}`];
  const everyone = [admin, lead, amy, bot, wide, out];
  for (const query of ['', 'status=open', 'status=已完成', 'status=已封存', 'status=受阻', 'include=archived', 'counts=1', `counts=1&project=${A}`, `project=${A}`, `project=${B}`, 'project=mine', 'type=人類紀錄', 'type=決策', 'column=待確認', 'order=board&status=open', 'order=board&column=待確認', `order=board&status=open&project=${A}`])
    for (const who of everyone) await call(...list(query, who));
  for (const query of [`owner=${bot.id}`, `owner=${bot.id}&status=open`, `parent=${todo}`, 'flowId=main', 'flowId=nope', 'brief=1', 'brief=1&status=open', 'limit=3', 'limit=3&offset=2', 'limit=3&status=open', 'limit=3&status=open&offset=3', 'limit=2&order=board&status=open', 'limit=2&order=board&status=open&offset=2', 'offset=-5', 'offset=x', 'limit=3&include=archived&offset=100']) await ok(...list(query));
  for (const query of ['status=x', 'type=x', 'project=nope', 'limit=0', 'limit=x', 'column=x', 'column=待確認&status=open', 'order=x&status=open', 'order=board', `order=board&status=open&owner=${bot.id}`, 'order=board&status=open&since=2026-01-01T00:00:00.000Z', 'q=x', 'parent=nope']) await call(...list(query));
  await call(...list(`parent=${far}`, amy));

  const search = async (...args) => { await db.run("DELETE FROM app_settings WHERE key LIKE 'sq:%'"); return call(...args); }; // 每分鐘 10 次的上限，每次都歸零
  // 搜尋：標題、下一步、卡號（有沒有專案代號都行）、特殊字元
  for (const query of ['q=card', 'q=CARD&limit=3', 'q=50%25', 'q=50_', `q=${todo}`, `q=${todo.toLowerCase()}`, 'q=C-102', 'q=2', `q=2&project=${A}`, `q=2&project=${B}`, 'q=nothing', 'q=card&status=open', 'q=card&status=已完成', 'q=card&include=archived', `q=Card&project=${A}&include=archived`]) for (const who of [lead, bot]) await search(...list(query, who));
  for (const query of ['q=card', `q=${todo}`, 'q=card&limit=2', 'q=card&limit=2&offset=2', `q=card&project=${A}`]) for (const who of [lead, amy, bot]) await search(who, `/api/search?${query}`);

  // 增量：時間、時間|序號、只改順序的卡、過時的卡
  const times = (await db.all('SELECT updated_at AS t, seq FROM cards ORDER BY updated_at, seq'));
  const middle = times[Math.floor(times.length / 2)];
  for (const since of ['2026-01-01T00:00:00.000Z', middle.t, `${middle.t}|${middle.seq}`, `${middle.t}|x`, '2999-01-01T00:00:00.000Z']) for (const who of [lead, amy, bot]) { await ok(...list(`since=${since}`, who)); await ok(...list(`since=${since}&limit=2`, who)); }
  await ok(lead, `/api/cards/${idea}/board-order`, 'PUT', { before: waiter });
  for (const who of [lead, bot]) await ok(...list('since=2999-01-01T00:00:00.000Z', who));
  await ok(...list(`since=2026-01-01T00:00:00.000Z&type=人類紀錄`)); await ok(...list(`since=2026-01-01T00:00:00.000Z&project=${B}`, wide));

  // 單張
  for (const id of [idea, todo, doing, blocked, decision, diary, far, checking, finished, accepted, archived, child, waiter]) for (const who of [lead, amy, bot]) await call(who, `/api/cards/${id}`);
  for (const id of [todo, decision, diary]) await call(bot, `/api/cards/${id}?brief=1`);
  for (const id of ['nope', 'ZZZ-1', 'C-1', 'C-999', 'C-102', todo.toLowerCase()]) await call(lead, `/api/cards/${id}`);
  await call(out, `/api/cards/${todo}`); await call(null, `/api/cards/${todo}`);

  // 統計和時程
  const now = Date.now(), iso = ms => new Date(ms).toISOString();
  const stats = days => `/api/projects/${A}/card-stats?days=${days}`;
  for (const who of everyone) await call(who, stats(`${iso(now - 86400_000)},${iso(now - 3600_000)}`));
  for (const days of ['', 'x', `${iso(now)},${iso(now - 1000)}`, iso(now - 40 * 86400_000), Array.from({ length: 32 }, (_, i) => iso(now - (32 - i) * 1000)).join(',')]) await fails(400, 'INVALID_REQUEST', lead, stats(days));
  await call(lead, `/api/projects/nope/card-stats?days=${iso(now)}`);
  const release = await create({ title: 'v1.0.0 First' });
  await ok(lead, `/api/cards/${release}/release`, 'PUT', { version: 1, isRelease: true });
  await ok(lead, `/api/cards/${todo}/release`, 'PUT', { version: (await ok(lead, `/api/cards/${todo}`)).version, releaseCardId: release });
  const timeline = (from, to, project = A) => `/api/projects/${project}/timeline?from=${from}&to=${to}`;
  for (const who of everyone) await call(who, timeline(iso(now - 86400_000), iso(now + 86400_000)));
  await ok(lead, timeline(iso(now + 80_000_000), iso(now + 86400_000)));
  for (const [from, to] of [['x', iso(now)], [iso(now), iso(now)], ['', '']]) await fails(400, 'INVALID_REQUEST', lead, timeline(from, to));
  await call(lead, timeline(iso(now - 1000), iso(now), 'nope'));

  // 其他讀卡片的地方：團隊、我的狀態、收件匣、MCP
  for (const who of [lead, amy, bot]) { await call(who, '/api/team/status'); await call(who, '/api/response-items'); }
  for (const args of [{}, { status: 'open' }, { full: true }, { q: 'card' }]) await search(bot, '/api/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'aigile_cards', arguments: args } });
  await call(bot, '/api/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'aigile_card_get', arguments: { cardId: todo } } });
  console.log('card-reading-contract-test：全部通過');
} catch (error) {
  console.error('card-reading-contract-test 失敗：', error);
  process.exitCode = 1;
} finally {
  await kit.close();
}
