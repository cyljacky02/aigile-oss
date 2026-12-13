// Cloud-agent backup for an external secretary's overdue work, through the
// owner's HTTP API, the ChatGPT MCP endpoint, the rule tick and the existing
// cloud-agent runner against a local fake model endpoint (no paid model call).
// Backup is off by default; it starts only for a cloud agent the owner chose with
// the extra cost authorized, on the terms authorized. Before taking over and on
// every tool call it is held to the owner's current rights, the secretary's
// delegation and the sharing policy. A takeover, the secretary arriving late,
// retries and a second process together leave one note and one task result, and
// the activity log names the owner, the backup executor, the basis and the result.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.js';
import { appCaller } from './test-call.js';
import { openTestDb } from './test-db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-secretary-backup-'));
const db = await openTestDb(path.join(dir, 'switch.db'));
const issuer = 'https://aigile.example', endpoint = '/api/chatgpt/mcp';
const A = '預設專案', B = '第二專案';
const WORK_UA = 'openai-mcp/1.0.0 (Codex)';
const minutes = n => n * 60_000;
const key = randomBytes(32);
const hook = { mode: 'webhook', url: 'https://connectors.api.openai.com/hooks/work', secret: 'whsec_' + key.toString('base64') };

// ---- Local fake model endpoint: the only place a model is "called" ----
const modelCalls = [];
let modelDown = false;
const plans = new Map();
const usage = { prompt_tokens: 300, completion_tokens: 50, total_tokens: 350 };
const say = text => Response.json({ choices: [{ message: { role: 'assistant', content: text } }], usage });
const callTool = (name, args) => Response.json({ choices: [{ message: { role: 'assistant', content: '',
  tool_calls: [{ id: 'c' + Math.random().toString(36).slice(2, 8), type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }], usage });
const briefOf = body => body.messages.find(m => m.role === 'user')?.content ?? '';
const defaultPlan = [
  c => callTool('aigile_card_get', { cardId: c.card }),
  c => callTool('aigile_post', { project: c.project, cardId: c.card, text: `[通知] ${c.card} 仍受阻，等 Dev 補資料`, recipientIds: [c.owner] }),
  () => say('已留言。'),
];
async function cloudFetch(url, init = {}) {
  const body = init.body ? JSON.parse(init.body) : null;
  if (body?.max_tokens === 16) return say('OK');
  if (modelDown) throw new TypeError('fetch failed');
  const brief = briefOf(body);
  const m = /受阻卡 (\S+?)（專案 (.+?)）/.exec(brief);
  modelCalls.push({ url: String(url), backup: !!m, tools: body.tools.map(t => t.function.name), card: m?.[1], body });
  if (!m) return say('team reply');
  const ctx = { card: m[1], project: m[2], owner: /recipientIds 放主人 (\S+?)。/.exec(brief)[1] };
  const step = body.messages.filter(x => x.role === 'assistant').length;
  const plan = plans.get(ctx.card) ?? defaultPlan;
  return (plan[step] ?? (() => say('結束。')))(ctx);
}
const toolResults = card => modelCalls.filter(c => c.card === card).at(-1)?.body.messages.filter(x => x.role === 'tool').map(x => x.content) ?? [];

const config = { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0', appUrl: issuer, masterKey: 'local fixture', cloudAuto: '0', cloudFetch,
  eventFetch: async (destination, init) => {
    const body = JSON.parse(init.body);
    return Response.json(body.type === 'verification' ? { challenge: body.challenge } : {}, { status: 200 });
  } };
const app = createApp({ db, storage: dbStorage(db), docText: '', config });
const second = createApp({ db, storage: dbStorage(db), docText: '', config });
const call = appCaller(app);
const api = async (token, p, method = 'GET', body, raw) => {
  const res = await call(token, p, method, body, raw);
  assert.ok(res.status < 300, `${method} ${p}: ${res.status} ${res.text}`);
  return res.body;
};
const settle = async () => { await app.flushBackground(); await app.flushBackground(); };
const drain = async (which = app) => { await settle(); await which.cloudDrain(); await settle(); };
const tick = async (offset, which = app) => { await which.runRules({ now: Date.now() + offset }); await settle(); };

try {
  const owner = await api(null, '/api/join', 'POST', { name: 'Owner', role: 'PO' });
  const ownerId = owner.participant.participantId;
  const dev = await api(null, '/api/join', 'POST', { name: 'Dev', role: 'PG' });
  for (const id of [ownerId, dev.participant.participantId]) await api(owner.token, `/api/participants/${id}/projects`, 'PUT', { projects: [A, B] });
  const card = (token, project, title, fields = {}) => api(token, '/api/cards', 'POST', { project, title, requestId: title, ...fields });
  const anchor = await card(owner.token, A, 'Anchor', { status: '進行中' });

  // The secretary, connected over OAuth and tracking blocked cards.
  const agent = await api(owner.token, '/api/my-ais', 'POST', { runtime: 'external', name: 'Secretary', projects: [A, B] });
  const agentId = agent.participantId;
  const params = { client_id: 'https://chatgpt.com/oauth/client.json', resource: issuer + endpoint,
    redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' };
  const consent = await api(owner.token, '/api/chatgpt/consent', 'POST', { decision: 'allow', aiId: agentId, project: A, cardId: anchor.cardId,
    query: new URLSearchParams({ ...params, scope: 'cards.read events.subscribe cards.write', response_type: 'code', state: 'random',
      code_challenge_method: 'S256', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM' }).toString() });
  const code = new URL(consent.redirect).searchParams.get('code');
  const token = (await api(null, '/api/chatgpt/token', 'POST', new URLSearchParams({ ...params, code,
    grant_type: 'authorization_code', code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk' }), true)).access_token;
  let rpcId = 0;
  const rpc = async (method, p) => {
    const res = await app(new Request('http://localhost' + endpoint, { method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params: { ...p, _meta: { 'openai/session': 'work-run' } } }),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, 'User-Agent': WORK_UA } }), 'http://localhost');
    return res.json();
  };
  const tool = async (name, args) => {
    const out = await rpc('tools/call', { name, arguments: args });
    return out.error ? { error: out.error } : out.result.structuredContent ?? JSON.parse(out.result.content[0].text);
  };
  assert.ok((await rpc('events/subscribe', { name: 'aigile.blocked_cards', arguments: {}, delivery: hook })).result.id);
  const taskOf = async cardId => (await tool('aigile_blocked_cards', {})).blocked.find(b => b.cardId === cardId);
  const update = (alertId, state, taskVersion) => tool('aigile_blocked_card_update', { alertId, state, taskVersion });
  const chases = async () => (await api(owner.token, '/api/notifications')).items.filter(n => n.sender?.system && n.preview.startsWith('[追蹤]'));
  // Every page of the owner's activity view, newest first.
  const activity = async () => {
    const items = [];
    for (let before = ''; ;) {
      const page = await api(owner.token, `/api/my-ais/${agentId}/secretary/activity?limit=100${before}`);
      items.push(...page.items);
      if (!page.nextBefore) return items;
      before = '&before=' + page.nextBefore;
    }
  };
  const backupLog = async () => (await activity()).filter(x => x.action.startsWith('secretary.backup.'));
  const report = async cardId => (await api(owner.token, `/api/my-ais/${agentId}/secretary/recovery`)).items.find(i => i.cardId === cardId);
  const backupUrl = `/api/my-ais/${agentId}/secretary/backup`;
  const runsOf = async ai => db.all('SELECT * FROM cloud_runs WHERE ai_id = ? ORDER BY started_at, id', ai);
  const notesOn = async (cardId, author) => db.all(`SELECT m.* FROM messages m JOIN card_msgs cm ON cm.message_id = m.id
    WHERE cm.card_seq = (SELECT c.seq FROM cards c JOIN secretary_alerts a ON a.card_uid = c.uid WHERE a.card_number = ? LIMIT 1)
      AND m.author_id = ?`, cardId, author);
  // Blocked by another member; past the time limit the secretary is re-notified once, then it is overdue.
  const block = async (title, project = A) => {
    const c = await card(dev.token, project, title, { status: '受阻', blocker: 'Waiting for ' + title });
    await settle();
    return { ...c, alertId: (await taskOf(c.cardId)).alertId };
  };
  const overdue = async () => { await tick(minutes(61)); await tick(minutes(125)); };

  // Two cloud agents of the owner, one per project, on a fake OpenAI-compatible endpoint.
  const cloudAgent = async (project, name) => {
    const mc = `/api/projects/${encodeURIComponent(project)}/model-connections`;
    const conn = (await api(owner.token, mc, 'POST', { kind: 'openai', name: 'Fake ' + project, key: 'sk-local-fake-' + project.length, models: ['fake-1'] })).connection;
    assert.equal((await api(owner.token, `${mc}/${conn.id}/test`, 'POST', {})).ok, true);
    return (await api(owner.token, '/api/my-ais', 'POST', { runtime: 'cloud', connectionId: conn.id, model: 'fake-1', project, roleKey: 'PO', role: 'PO',
      name, duties: '接手逾時工作', style: '簡短', autonomy: '中', mustConfirm: '無', handoff: '寫清楚' })).participantId;
  };
  const CA = await cloudAgent(A, 'BackupA');
  const CB = await cloudAgent(B, 'BackupB');

  // ---- Off by default ----
  let view = await api(owner.token, backupUrl);
  assert.deepEqual(view.items, []);
  assert.deepEqual(view.candidates.map(c => [c.backupId, c.project, c.terms.model]).sort(), [[CA, A, 'fake-1'], [CB, B, 'fake-1']].sort());
  const off = await block('Off');
  await overdue();
  assert.equal((await chases()).length, 1, 'without a backup the owner is reminded');
  assert.equal((await runsOf(CA)).length + (await runsOf(CB)).length, 0, 'no cloud run starts');
  assert.equal(modelCalls.length, 0, 'no model is called');
  assert.equal((await taskOf(off.cardId)).task.state, 'pending', 'the work stays open');
  assert.deepEqual(await backupLog(), []);
  console.log('Backup: off by default, an overdue task stays open and the owner is reminded');

  // ---- Turning it on needs a specific cloud agent of the owner and an explicit cost authorization ----
  const put = (tok, body) => call(tok, backupUrl, 'PUT', body);
  assert.equal((await put(owner.token, { backupId: CA })).body.error.code, 'COST_NOT_AUTHORIZED');
  assert.equal((await put(owner.token, { backupId: CA, costAuthorized: 'yes' })).body.error.code, 'COST_NOT_AUTHORIZED');
  assert.equal((await put(owner.token, { backupId: agentId, costAuthorized: true })).status, 404, 'only a cloud agent can back up');
  assert.equal((await put(owner.token, { backupId: CA, costAuthorized: true, dailyLimit: 0 })).status, 400);
  assert.equal((await put(dev.token, { backupId: CA, costAuthorized: true })).status, 404, 'only the owner sets it');
  assert.deepEqual((await api(owner.token, backupUrl)).items, [], 'a refused request turns nothing on');
  view = await api(owner.token, backupUrl, 'PUT', { backupId: CA, costAuthorized: true, dailyLimit: 5 });
  assert.deepEqual(view.items.map(i => [i.project, i.backupId, i.status, i.dailyLimit, i.terms.model, i.terms.maxTokens]), [[A, CA, 'active', 5, 'fake-1', 50000]]);
  let log = await backupLog();
  assert.deepEqual(log.map(x => [x.action, x.result, x.executorId, x.basis]), [['secretary.backup.enable', 'allowed', ownerId, 'owner']]);
  console.log('Backup: enabling needs the owner, one of their cloud agents and an explicit cost authorization');

  // ---- A change to the cost terms voids the authorization ----
  await api(owner.token, `/api/my-ais/${CA}/cloud`, 'PATCH', { maxTokens: 80000 });
  assert.equal((await api(owner.token, backupUrl)).items[0].status, 'cost_changed');
  const cost = await block('Cost');
  await overdue();
  assert.equal((await chases()).length, 2);
  assert.equal((await runsOf(CA)).length, 0, 'no run on terms the owner did not authorize');
  log = await backupLog();
  assert.ok(log.some(x => x.action === 'secretary.backup.takeover' && x.result === 'refused' && x.reason === 'cost_changed' && x.workId === cost.alertId));
  view = await api(owner.token, backupUrl, 'PUT', { backupId: CA, costAuthorized: true, dailyLimit: 5 });
  assert.equal(view.items[0].status, 'active');
  assert.equal(view.items[0].terms.maxTokens, 80000);
  console.log('Backup: changed cost terms stop the backup until the owner authorizes again');

  // ---- Takeover: one claim and one run, whatever processes and retries do; the secretary arriving late writes nothing ----
  const take = await block('Takeover');
  const other = off.cardId;
  plans.set(take.cardId, [
    () => callTool('aigile_card_get', { cardId: other }),
    () => callTool('aigile_card_update', { cardId: take.cardId, status: '進行中' }),
    c => callTool('aigile_post', { project: B, cardId: other, text: '[通知] wrong card' }),
    c => callTool('aigile_post', { project: c.project, cardId: c.card, text: '[接單] 我來做' }),
    c => callTool('aigile_post', { project: c.project, cardId: c.card, text: '[通知] ping Dev', recipientIds: [dev.participant.participantId] }),
    c => callTool('aigile_card_get', { cardId: c.card }),
    c => callTool('aigile_post', { project: c.project, cardId: c.card, text: `[通知] ${c.card} 仍受阻，等 Dev 補資料`, recipientIds: [c.owner] }),
    c => callTool('aigile_post', { project: c.project, cardId: c.card, text: '[通知] 再說一次', recipientIds: [c.owner] }),
    () => say('已留言。'),
  ]);
  await tick(minutes(61));
  const at = Date.now() + minutes(125);
  await Promise.all([app.runRules({ now: at }), second.runRules({ now: at })]);
  await tick(minutes(126));
  await tick(minutes(127), second);
  assert.equal((await chases()).length, 2, 'a takeover replaces the owner reminder');
  let runs = await runsOf(CA);
  assert.equal(runs.length, 1, 'one run for one takeover');
  assert.ok(runs[0].takeover_id);
  let task = (await taskOf(take.cardId)).task;
  assert.deepEqual([task.state, task.surface], ['in_progress', 'backup']);
  assert.equal((await report(take.cardId)).reason, 'backup');
  // The secretary arrives late: it may read, but the claim is the backup's.
  let late = await update(take.alertId, 'in_progress', task.version);
  assert.equal(late.error?.code, 'TASK_CHANGED');
  late = await update(take.alertId, 'completed', task.version);
  assert.equal(late.error?.code, 'TASK_CHANGED');
  // The team still hands work to the same cloud agent directly while the backup run waits.
  const teamMsg = await api(dev.token, '/api/messages', 'POST', { requestId: 'team-1', project: A, text: '@BackupA 幫我看一下', recipientIds: [CA], replyFrom: [CA] });
  await settle();
  assert.equal((await runsOf(CA)).filter(r => r.result === 'running').length, 2, 'a backup run does not hold back team work');
  await Promise.all([drain(app), drain(second)]);
  await drain();
  runs = await runsOf(CA);
  assert.deepEqual(runs.map(r => r.result).sort(), ['replied', 'replied']);
  const teamReply = (await db.all('SELECT text FROM messages WHERE author_id = ? AND reply_to = ?', CA, teamMsg.messageId));
  assert.deepEqual(teamReply.map(m => m.text), ['[回覆] team reply'], 'team work is answered as before');
  const backupCalls = modelCalls.filter(c => c.backup);
  assert.ok(backupCalls.every(c => c.tools.slice().sort().join() === 'aigile_card_get,aigile_history,aigile_post'), 'the backup only gets the read and note tools');
  assert.ok(modelCalls.filter(c => !c.backup).every(c => c.tools.includes('aigile_card_update')), 'team runs keep their usual tools');
  const seen = toolResults(take.cardId);
  assert.equal(seen.filter(t => t.startsWith('沒有執行')).length, 5, 'reading another card, changing cards, writing elsewhere, claiming and pinging without remind rights are refused');
  assert.match(seen.at(-1), /IDEMPOTENCY_CONFLICT|requestId/, 'a second, different note under the same action id is refused');
  const notes = await notesOn(take.cardId, CA);
  assert.equal(notes.length, 1, 'exactly one note');
  assert.match(notes[0].text, /^\[通知\]/);
  assert.match(notes[0].request_id, /^backup_tko_/);
  assert.ok((await api(owner.token, '/api/notifications')).items.some(n => n.messageId === notes[0].id), 'the owner is notified by the note');
  task = (await taskOf(take.cardId)).task;
  assert.deepEqual([task.state, task.surface], ['completed', 'backup']);
  const done = await report(take.cardId);
  assert.deepEqual([done.result, done.evidence], ['recovered', 'backup']);
  // Late results from the original are a duplicate or refused, never a second result.
  assert.equal((await update(take.alertId, 'completed', task.version)).duplicate, true);
  assert.equal((await update(take.alertId, 'failed', task.version)).error?.code, 'TASK_CLOSED');
  assert.equal((await update(take.alertId, 'in_progress', 0)).error?.code, 'TASK_CLOSED');
  await tick(minutes(400));
  await drain();
  assert.equal((await runsOf(CA)).length, 2);
  assert.equal((await notesOn(take.cardId, CA)).length, 1);
  assert.equal((await chases()).length, 2);
  log = (await backupLog()).filter(x => x.workId === take.alertId);
  const taken = log.find(x => x.action === 'secretary.backup.takeover');
  assert.deepEqual([taken.result, taken.executorId, taken.ownerId, taken.agentId, taken.basis, taken.reason, taken.source],
    ['backup', CA, ownerId, agentId, 'delegation', 'read_no_result', 'background']);
  assert.equal(log.filter(x => x.action === 'secretary.backup.takeover').length, 1, 'one takeover recorded');
  const result = log.find(x => x.action === 'secretary.backup.result');
  assert.deepEqual([result.result, result.executorId, result.after.task, result.after.cardId], ['allowed', CA, 'completed', take.cardId]);
  assert.ok(log.filter(x => x.result === 'refused').every(x => x.executorId === CA && ['outside_task', 'not_permitted'].includes(x.reason)));
  console.log('Backup: one takeover, one note and one result across processes and retries; the late secretary is refused; team work is unaffected');

  // ---- The secretary claiming at the same moment: exactly one of them holds the task ----
  const race = await block('Race');
  await tick(minutes(61));
  const version = (await taskOf(race.cardId)).task.version;
  const [claim] = await Promise.all([update(race.alertId, 'in_progress', version), tick(minutes(125))]);
  const raced = await db.get('SELECT * FROM secretary_takeovers WHERE item_id = ?', race.alertId);
  assert.ok(!!raced !== !claim.error, 'either the backup or the secretary holds the task, never both');
  if (raced) await drain();
  else assert.equal((await update(race.alertId, 'completed', version + 1)).task.state, 'completed');
  assert.equal((await taskOf(race.cardId)).task.state, 'completed');
  assert.equal((await chases()).length, 2);
  console.log('Backup: a concurrent claim by the secretary and a takeover leave one executor');

  // ---- The cloud agent's own retry: the claim holds and the note is still written once ----
  const retry = await block('Retry');
  await overdue();
  modelDown = true;
  await drain();
  let run = (await runsOf(CA)).find(r => r.result === 'running');
  assert.ok(run?.takeover_id && run.retry_at > Date.now(), 'unreachable: the existing ten-minute retry is scheduled');
  task = (await taskOf(retry.cardId)).task;
  assert.deepEqual([task.state, task.surface], ['in_progress', 'backup']);
  assert.equal((await update(retry.alertId, 'in_progress', task.version)).error?.code, 'TASK_CHANGED');
  modelDown = false;
  await db.run('UPDATE cloud_runs SET retry_at = 1 WHERE id = ?', run.id);
  await Promise.all([drain(app), drain(second)]);
  assert.equal((await notesOn(retry.cardId, CA)).length, 1);
  assert.equal((await taskOf(retry.cardId)).task.state, 'completed');
  console.log('Backup: a model retry keeps the claim and still writes once');

  // ---- Losing write rights in one project stops that backup only ----
  await api(owner.token, backupUrl, 'PUT', { backupId: CB, costAuthorized: true });
  const inA = await block('A side');
  const inB = await block('B side', B);
  await overdue();
  assert.equal((await db.all("SELECT * FROM secretary_takeovers WHERE state = 'running'")).length, 2, 'both projects were taken over');
  await api(owner.token, `/api/my-ais/${agentId}/secretary`, 'PUT', { preset: 'Assistant', projects: [A, B], overrides: { [B]: { preset: 'Observer' } } });
  await drain();
  assert.equal((await taskOf(inA.cardId)).task.state, 'completed', 'project A is unaffected');
  assert.equal((await notesOn(inA.cardId, CA)).length, 1);
  assert.equal((await notesOn(inB.cardId, CB)).length, 0, 'no note without the secretary\'s write right');
  assert.ok(toolResults(inB.cardId).some(t => t.includes('沒有留言權限')));
  task = (await taskOf(inB.cardId)).task;
  assert.equal(task.state, 'pending', 'the task goes back to the secretary');
  await tick(minutes(130));
  const told = (await chases()).filter(c => c.preview.includes(inB.cardId));
  assert.equal(told.length, 1);
  assert.match(told[0].preview, /雲端備援也沒能完成/);
  assert.equal((await report(inB.cardId)).result, 'open');
  log = (await backupLog()).filter(x => x.workId === inB.alertId);
  assert.ok(log.some(x => x.action === 'secretary.backup.write' && x.result === 'refused' && x.reason === 'not_permitted' && x.executorId === CB));
  assert.ok(log.some(x => x.action === 'secretary.backup.result' && x.result === 'failed'));
  // The original may still finish the handed-back task.
  assert.equal((await update(inB.alertId, 'in_progress', task.version)).task.state, 'in_progress');
  await api(owner.token, `/api/my-ais/${agentId}/secretary`, 'PUT', { preset: 'Assistant', projects: [A, B] });
  console.log('Backup: a downgrade in one project stops that backup and hands the task back; the other project is unaffected');

  // ---- Refusals keep the work and remind the owner: unavailable agent, owner decision, daily limit, switched off ----
  await api(owner.token, `/api/my-ais/${CA}/disable`, 'POST', {});
  const down = await block('Down');
  await overdue();
  await api(owner.token, `/api/my-ais/${CA}/enable`, 'POST', {});
  const decide = await block('Decide');
  await update(decide.alertId, 'awaiting_owner', 0);
  await tick(minutes(130));
  view = await api(owner.token, backupUrl, 'PUT', { backupId: CA, costAuthorized: true, dailyLimit: 1 });
  const limit = await block('Limit');
  await overdue();
  const refusals = (await backupLog()).filter(x => x.action === 'secretary.backup.takeover' && x.result === 'refused');
  for (const [c, why] of [[down, 'backup_unavailable'], [decide, 'awaiting_owner'], [limit, 'daily_limit']]) {
    assert.ok(refusals.some(x => x.workId === c.alertId && x.reason === why), why);
    assert.ok((await chases()).some(x => x.preview.includes(c.cardId)), 'owner reminded: ' + why);
    assert.equal(await db.get('SELECT 1 AS x FROM secretary_takeovers WHERE item_id = ?', c.alertId), null);
  }
  const before = (await backupLog()).length;
  await api(owner.token, `${backupUrl}/${view.items.find(i => i.project === A).id}`, 'DELETE');
  const offAgain = await block('Switched off');
  await overdue();
  assert.equal(await db.get('SELECT 1 AS x FROM secretary_takeovers WHERE item_id = ?', offAgain.alertId), null);
  assert.ok((await chases()).some(x => x.preview.includes(offAgain.cardId)));
  assert.deepEqual((await backupLog()).slice(0, (await backupLog()).length - before).map(x => x.action), ['secretary.backup.disable']);
  console.log('Backup: an unavailable agent, an owner decision, the daily limit or switching it off keep the work and remind the owner');

  // ---- The owner's view and the audit trail ----
  view = await api(owner.token, backupUrl);
  // The downgrade in B ended B's cost authorization; restoring the delegation did not revive it.
  assert.deepEqual(view.items.map(i => i.project), []);
  assert.ok((await backupLog()).some(x => x.action === 'secretary.backup.end' && x.project === B && x.reason === 'not_permitted'));
  assert.ok(view.takeovers.some(t => t.cardId === take.cardId && t.state === 'completed' && t.name === 'BackupA'));
  assert.ok(view.takeovers.some(t => t.cardId === inB.cardId && t.state === 'failed'));
  assert.ok(modelCalls.every(c => c.url === 'https://api.openai.com/v1/chat/completions'), 'only the local fake endpoint answered');
  const audit = JSON.stringify((await api(owner.token, '/api/audit-log')).items);
  assert.ok(!audit.includes('sk-local-fake') && !audit.includes(hook.secret));
  console.log(`Backup: ${modelCalls.length} fake model calls, no paid model, no secrets in the audit log`);
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
