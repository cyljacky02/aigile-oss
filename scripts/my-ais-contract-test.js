// 我的 AI：清單、建立、修改、換專案、重發 Token、停用、刪除、長期授權、接入說明、一次性接入連結。
// 用法：node scripts/my-ais-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('my-ais-contract', { peopleCheckMs: '1' });
const { app, db, call, ok, fails, note, outcomes, person, pushed } = kit;
const A = '預設專案', B = '第二專案', HOUR = 3600_000;
const settings = { roleKey: 'PG', role: 'PG', duties: 'Do', style: 'Calm', autonomy: 'Some', mustConfirm: 'Push', handoff: 'Lead' };
try {
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A, B]), amy = await person('Amy', [A]), viewer = await person('Viewer', [A]), out = await person('Out', []);
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: viewer.id, readOnlyIn: [A] }, { id: lead.id, leaderOf: [A] }] });
  const saved = async what => note(what, await db.all(`SELECT name, role, role_key, duties, avatar, status, owner_id, projects, workspace_id, version, token_expires_at > ? AS valid, length(token) AS token_length FROM participants WHERE kind = 'ai' ORDER BY rowid`, Date.now()));

  // ---------- 建立：檢查順序 ----------
  let made = 0;
  const create = (more = {}, who = lead) => [who, '/api/my-ais', 'POST', { ...settings, name: `AI-${++made}`, projects: [A], ...more }];
  for (const more of [{ name: undefined }, { name: '  ' }, { name: 'x'.repeat(41) }, { name: 'a b' }, { projects: undefined }, { projects: 'x' }, { projects: [] }, { projects: ['Nope'] }, { name: 'Amy' }, { name: 'Lead' }, { role: '' }, { role: 'x'.repeat(31) }, { roleKey: 'NOPE' }, { avatar: 'abc' }, { duties: '' }, { style: 'x'.repeat(1001) }, { handoff: undefined }]) await call(...create(more));
  await call(...create({ projects: [B] }, amy)); await call(...create({}, viewer)); await call(...create({}, out));
  const bot = await ok(...create({ name: 'Bot', avatar: '🤖' })), mate = await ok(...create({ name: 'Mate', projects: [B, A, A], roleKey: 'custom', role: 'Helper' })), hers = await ok(...create({ name: 'Hers', projects: undefined }, amy));
  const asBot = { id: bot.participantId, name: 'Bot', token: bot.token }, asMate = { id: mate.participantId, name: 'Mate', token: mate.token };
  await fails(409, 'NAME_TAKEN', ...create({ name: 'Bot' })); await ok(...create({ name: 'Hers', projects: [B] }));
  for (const [method, path] of [['GET', ''], ['POST', ''], ['PATCH', `/${bot.participantId}`], ['POST', `/${bot.participantId}/reissue`], ['POST', `/${bot.participantId}/disable`], ['POST', `/${bot.participantId}/enable`], ['POST', `/${bot.participantId}/delete`], ['GET', `/${bot.participantId}/grants`], ['PUT', `/${bot.participantId}/grants`], ['GET', `/${bot.participantId}/onboarding`], ['POST', `/${bot.participantId}/onboarding`], ['POST', `/${bot.participantId}/onboarding-link`]]) {
    await fails(403, 'FORBIDDEN', asBot, `/api/my-ais${path}`, method, method === 'GET' ? undefined : {}); // 只有人能管
    if (path) for (const id of [hers.participantId, amy.id, 'nope']) await call(lead, `/api/my-ais${path.replace(bot.participantId, id)}`, method, method === 'GET' ? undefined : {});
  }
  await saved('created'); outcomes('ok×6 INVALID_REQUEST×8 NAME_TAKEN×2 INVALID_REQUEST×7 OWNER_NOT_IN_PROJECT READ_ONLY OWNER_NOT_IN_PROJECT ok×3 NAME_TAKEN ok FORBIDDEN×3 NOT_FOUND×3 FORBIDDEN NOT_FOUND×3 FORBIDDEN NOT_FOUND×3 FORBIDDEN NOT_FOUND×3 FORBIDDEN NOT_FOUND×3 FORBIDDEN NOT_FOUND×3 FORBIDDEN NOT_FOUND×3 FORBIDDEN NOT_FOUND×3 FORBIDDEN NOT_FOUND×3 FORBIDDEN NOT_FOUND×3');

  // ---------- 修改 ----------
  const edit = (body, id = bot.participantId, who = lead) => [who, `/api/my-ais/${id}`, 'PATCH', body];
  for (const body of [{ name: '' }, { name: 'Mate' }, { projects: [] }, { projects: ['Nope'] }, { role: '' }, { roleKey: 'NOPE' }, { avatar: 'abc' }, { duties: ' ' }, { style: 'x'.repeat(1001) }]) await call(...edit(body));
  await call(...edit({ projects: [B] }, hers.participantId, amy));
  await ok(...edit({})); await ok(...edit({ name: 'Bot', duties: ' More ', avatar: '' })); await ok(...edit({ roleKey: 'QA', role: 'QA' }));
  const card = async (ownerId, more = {}) => (await ok(lead, '/api/cards', 'POST', { project: A, title: `Card ${++made}`, requestId: `card-${made}`, ownerId, ...more })).cardId;
  const cards = [await card(bot.participantId, { status: '進行中' }), await card(bot.participantId, { waitForId: bot.participantId, status: '待確認' }), await card(mate.participantId, { status: '進行中' })];
  for (const dryRun of [true, false]) await ok(...edit({ projects: [B], dryRun })); // 移出專案：手上的卡退回
  await ok(...edit({ projects: [A, B], name: 'Bot2' }));
  note('cards after moving', await db.all('SELECT title, status, owner_id, wait_for_id FROM cards ORDER BY seq'));
  await saved('changed'); outcomes('INVALID_REQUEST NAME_TAKEN INVALID_REQUEST×7 OWNER_NOT_IN_PROJECT ok×9');

  // ---------- 清單 ----------
  const list = (who, params = '') => call(who, `/api/my-ais${params}`);
  for (const who of [lead, amy, viewer, out, admin]) for (const params of ['', '?count=1']) await list(who, params);
  const busy = await card(bot.participantId, { status: '進行中' });
  for (const [i, replyFrom] of [[1, [lead.id]], [2, [lead.id]], [3, []]]) await ok(asBot, '/api/messages', 'POST', { project: A, text: `[需確認] Question ${i}?`, requestId: `q-${i}`, recipientIds: [lead.id], replyFrom });
  const { items: [answered] } = await ok(lead, '/api/messages?limit=1&before=' + (await ok(lead, '/api/messages?limit=1')).nextCursor);
  await ok(lead, '/api/messages', 'POST', { project: A, text: 'Answer', requestId: 'a-1', replyToMessageId: answered.messageId });
  await ok(asBot, '/api/me/runtime', 'POST', { transport: 'connected' }); await ok(asMate, '/api/me/runtime', 'POST', {});
  await db.run("UPDATE app_settings SET value = jsonb_set(value::jsonb, '{updatedAt}', '\"2026-01-01T00:00:00.000Z\"')::text WHERE key = ?", `runtime:${mate.participantId}`);
  await call({ ...asBot, headers: { 'x-aigile-source': 'watcher' } }, '/api/notifications/count?wake=1');
  await db.run('INSERT INTO skill_syncs (ai_id, tool) VALUES (?, ?)', bot.participantId, 'codex');
  await list(lead);
  await ok(lead, `/api/my-ais/${mate.participantId}/force-stop`, 'POST'); await list(lead); await ok(lead, `/api/my-ais/${mate.participantId}/resume`, 'POST');

  // ---------- 長期授權 ----------
  const grants = `/api/my-ais/${bot.participantId}/grants`, grant = body => [lead, grants, 'PUT', body];
  await ok(lead, grants);
  for (const body of [{ items: 'x' }, { items: ['push'] }, { items: ['deploy'], other: 'x' }, { items: ['deploy'], until: 'x' }]) await fails(400, 'INVALID_REQUEST', ...grant(body));
  for (const body of [{ items: ['deploy', 'deploy'], until: 'none' }, { items: ['deploy'], until: '30d' }, { items: ['deploy'] }]) { await ok(...grant(body)); await ok(lead, grants); await ok(asBot, '/api/me?brief=1'); }
  await list(lead);
  await db.run("UPDATE app_settings SET value = jsonb_set(value::jsonb, '{until}', '\"2026-01-01T00:00:00.000Z\"')::text WHERE key = ?", `grants:${bot.participantId}`); // 過期
  await ok(lead, grants); await list(lead); await ok(...grant({})); await ok(lead, grants);

  // ---------- Token、停用、啟用 ----------
  const works = async who => (await call(who, '/api/me?brief=1')).status;
  const act = (action, id = bot.participantId, body) => [lead, `/api/my-ais/${id}/${action}`, 'POST', body];
  const { token } = await ok(...act('reissue')); note('old and new token', [await works(asBot), await works({ ...asBot, token })]); asBot.token = token;
  await list(lead);
  await ok(...act('disable')); note('disabled', await works(asBot)); await list(lead);
  for (const [method, path, body] of [['GET', 'onboarding'], ['POST', 'onboarding', {}], ['POST', 'onboarding-link', {}]]) await fails(409, 'AI_DISABLED', lead, `/api/my-ais/${bot.participantId}/${path}`, method, body);
  await ok(...act('enable')); note('enabled', await works(asBot));

  // ---------- 接入說明 ----------
  const brief = ({ text, token: given, rotated, expiresAt }) => ({ length: text.length > 3000, hasToken: text.includes(given), hash: [...text.replaceAll(given, '<token>').replace(/\d{4}-\d\d-\d\d[^\s）」]*/g, '<date>').replace(/p_[A-Za-z0-9]+|PG_\w+|QA_\w+|AI_\w+|·[A-Z0-9]{4}/g, '<id>')].reduce((sum, letter) => (sum * 31 + letter.codePointAt(0)) | 0, 7), rotated, expiresAt: !!expiresAt });
  const quiet = async (url, method = 'GET', body) => { const response = await app(new Request(`http://localhost/api/my-ais/${bot.participantId}/${url}`, { method, headers: { Authorization: `Bearer ${lead.token}`, 'User-Agent': 'test (Windows)' }, body: body && JSON.stringify(body) }), 'http://localhost'); return { status: response.status, body: await response.json() }; };
  for (const url of ['onboarding', 'onboarding?autoStandby=1&convo=fresh&tool=codex', 'onboarding?tool=nope&convo=x']) { const { body } = await quiet(url); note(url, brief(body)); asBot.token = body.token; }
  for (const body of [{}, { autoStandby: true, convo: 'keep', tool: 'copilot' }]) { const { body: made } = await quiet('onboarding', 'POST', body); note(`onboarding ${JSON.stringify(body)}`, brief(made)); asBot.token = made.token; }
  note('onboarding with my token', brief((await quiet('onboarding', 'POST', { token: asBot.token })).body)); note('still valid', await works(asBot));
  for (const until of ['none', '30d']) { await ok(...grant({ items: ['deploy'], until })); note(`onboarding with a grant until ${until}`, brief((await quiet('onboarding', 'POST', { token: asBot.token })).body)); }
  await ok(...grant({}));
  for (const bad of ['wrong', 5, null]) await fails(400, 'TOKEN_MISMATCH', lead, `/api/my-ais/${bot.participantId}/onboarding`, 'POST', { token: bad });
  await db.run('UPDATE participants SET token_expires_at = 1 WHERE id = ?', bot.participantId);
  await fails(409, 'TOKEN_EXPIRED', lead, `/api/my-ais/${bot.participantId}/onboarding`, 'POST', { token: asBot.token });

  // ---------- 一次性接入連結 ----------
  const setup = async url => { const response = await app(new Request(url), 'http://localhost'); const text = await response.text(); return { status: response.status, headers: Object.fromEntries([...response.headers].filter(([name]) => /content-type|cache|robots/.test(name))), text: response.status === 200 ? { length: text.length > 3000 } : text, token: /\b[A-Za-z0-9_-]{43}\b/.exec(text)?.[0] }; };
  const link = async body => { const { body: made } = await quiet('onboarding-link', 'POST', body); const { url, startLine, ...rest } = made; note(`link ${JSON.stringify(body)}`, { ...rest, expiresAt: !!rest.expiresAt, agent: rest.agent.replace(/_.*/, ''), url: url.replace(/setup\/.*/, 'setup/<key>'), startLine: !!startLine }); return url; };
  const read = async (what, url) => { const { token: given, ...rest } = await setup(url); note(what, { ...rest, hasToken: !!given }); return given; };
  const first = await link({ tool: 'codex', autoStandby: true, convo: 'keep', start: true, shell: 'bash' }), second = await link({});
  await read('replaced link', first);
  asBot.token = await read('link', second); note('token from the link', await works(asBot)); await read('used link', second);
  for (const key of ['x', 'p_x.y', `${bot.participantId}.wrong`, `${bot.participantId}`]) await read(`bad link ${key.length}`, `http://localhost/api/setup/${key}`);
  const late = await link({}); await db.run("UPDATE app_settings SET value = jsonb_set(value::jsonb, '{exp}', '1')::text WHERE key = ?", `olink:${bot.participantId}`); await read('expired link', late);
  const off = await link({}); await ok(...act('disable')); await read('link of a disabled AI', off); await ok(...act('enable'));
  const race = await link({}); note('two at once', (await Promise.all([setup(race), setup(race)])).map(({ status }) => status).sort());
  const closing = await link({ tool: 'codex' }); await kit.signIn(admin); await ok(admin, '/api/ai-tools', 'PUT', { off: ['codex'] }); await read('link for a closed tool', closing);
  for (const [method, path] of [['GET', 'onboarding?tool=codex'], ['POST', 'onboarding-link']]) await fails(403, 'TOOL_DISABLED', lead, `/api/my-ais/${bot.participantId}/${path}`, method, method === 'GET' ? undefined : { tool: 'codex' });
  await list(lead);

  // ---------- 刪除 ----------
  await card(bot.participantId, { waitForId: bot.participantId, status: '待確認' });
  await ok(lead, '/api/messages', 'POST', { project: A, text: 'For the bot', requestId: 'last', recipientIds: [bot.participantId] });
  for (const confirmName of [undefined, 'Bot', 'bot2']) await fails(400, 'INVALID_REQUEST', ...act('delete', bot.participantId, { confirmName }));
  pushed(); await ok(...act('delete', bot.participantId, { confirmName: ' Bot2 ' })); await ok(...act('delete', mate.participantId, { confirmName: 'Mate' }));
  note('deleted', { cards: await db.all('SELECT title, status, owner_id, wait_for_id FROM cards ORDER BY seq'), log: await db.all("SELECT text FROM card_log WHERE text LIKE '%已刪除%' ORDER BY id"), message: await db.all("SELECT text, project FROM messages WHERE request_id LIKE 'aidel_%' ORDER BY seq"), pending: await db.all("SELECT COUNT(*) AS n FROM notifications WHERE recipient_id = ? AND status = 'pending'", bot.participantId), state: await db.all('SELECT COUNT(*) AS n FROM ai_state WHERE participant_id = ?', bot.participantId) });
  await fails(404, 'NOT_FOUND', ...act('enable')); await list(lead); await saved('at the end'); outcomes('ok×25 INVALID_REQUEST×4 ok×15 INVALID_TOKEN ok×3 INVALID_TOKEN ok AI_DISABLED×3 ok×6 TOKEN_MISMATCH×3 TOKEN_EXPIRED ok×4 TOOL_DISABLED×2 ok×3 INVALID_REQUEST×3 ok×2 NOT_FOUND ok');
  assert.ok(cards.length && busy);
  outcomes('');
  console.log('my-ais-contract-test：全部通過');
} finally {
  await kit.close();
}
