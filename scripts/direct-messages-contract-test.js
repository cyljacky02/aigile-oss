// 私訊自己的 AI、頭像（直接換、AI 提案、換回上一張）、專案自訂角色（AI 提案、建立、修改、刪除）。
// 回應內容、錯誤代碼、檢查順序、資料庫裡留下什麼、推了哪些即時通知。用法：node scripts/direct-messages-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('direct-messages-contract');
const { app, db, call, ok, fails, note, person, ai, pushed } = kit;
const A = '預設專案', B = '第二專案';
const png = (...rest) => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, ...rest]);
try {
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A, B]), amy = await person('Amy', [A]), viewer = await person('Viewer', [A]);
  const bot = await ai(lead, 'Bot', [A]), mate = await ai(lead, 'Mate', [A, B]), hers = await ai(amy, 'Hers', [A]), silent = await ai(viewer, 'Silent', [A]), farOnly = await ai(lead, 'FarOnly', [B]);
  const names = new Map(Object.entries({ admin, lead, amy, viewer, bot, mate, hers, silent, farOnly }).map(([name, { id }]) => [id, name]));
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: viewer.id, readOnlyIn: [A] }, { id: lead.id, leaderOf: [A] }] });
  /** 做一件事，記下推給畫面的通知 */
  const watched = async (what, work) => { pushed(); const result = await work(); await app.flushBells(); note(`live: ${what}`, pushed().map(({ ids, ...event }) => ({ ...event, to: ids.map(id => names.get(id)) }))); return result; };
  const saved = async what => note(what, {
    dms: await db.all('SELECT human_id, ai_id, from_id, text, project FROM dms ORDER BY seq'),
    notifications: await db.all("SELECT recipient_id, reasons, status, acked_at IS NOT NULL AS acked FROM notifications WHERE reasons = '[\"dm\"]' ORDER BY rowid"),
    avatars: await db.all("SELECT a.participant_id, a.mime, length(a.data) AS size FROM avatars a JOIN participants p ON p.id = replace(a.participant_id, 'prev:', '') ORDER BY p.rowid, a.participant_id LIKE 'prev:%'"),
    versions: await db.all('SELECT name, avatar_v > 0 AS has_image FROM participants ORDER BY rowid'),
    proposals: await db.all('SELECT id, human_id, ai_id, dm_id, mime, status, data IS NULL AS cleared, decided_at IS NOT NULL AS decided FROM avatar_proposals ORDER BY created_at, id'),
    settings: (await db.all("SELECT key, value FROM app_settings WHERE key LIKE 'roles:%' OR key LIKE 'rprop:%' ORDER BY (value::jsonb->>'createdAt')::bigint NULLS FIRST, key")).map(({ key, value }) => [key.split(':')[0], JSON.parse(value)]),
  });

  // ---------- 私訊：開關、兩方、內容 ----------
  let sent = 0;
  const dm = (who, more = {}) => [who, '/api/dm', 'POST', { aiId: bot.id, text: 'Hello', requestId: `dm-${++sent}`, ...more }];
  for (const who of [lead, amy, admin, bot, silent]) await call(...dm(who)); // 還沒開放
  for (const who of [amy, bot]) await call(who, `/api/projects/${A}/dm`, 'PUT', { on: true });
  for (const on of [undefined, 'yes', 1]) await fails(400, 'INVALID_REQUEST', lead, `/api/projects/${A}/dm`, 'PUT', { on });
  await fails(404, 'NOT_FOUND', lead, '/api/projects/nope/dm', 'PUT', { on: true });
  await ok(lead, `/api/projects/${A}/dm`, 'PUT', { on: true });
  await watched('person to AI', () => ok(...dm(lead)));
  await watched('AI to person', () => ok(...dm(bot, { aiId: 'ignored', text: ' Hi back ' })));
  for (const more of [{ aiId: undefined }, { aiId: 'nope' }, { aiId: hers.id }, { aiId: amy.id }, { text: undefined }, { text: '  ' }, { text: 'x'.repeat(2001) }, { text: `Token ${bot.token}` }, { requestId: undefined }, { requestId: 'x'.repeat(129) }]) await call(...dm(lead, more));
  for (const project of [A, B, 'nope']) await ok(...dm(lead, { aiId: mate.id, project }));
  await fails(403, 'DM_DISABLED', ...dm(lead, { aiId: farOnly.id }));
  for (const who of [viewer, silent]) await call(...dm(who, { aiId: silent.id }));
  const again = { aiId: bot.id, text: 'Again', requestId: 'again' };
  for (const body of [again, again, { ...again, text: 'Changed' }, { ...again, aiId: mate.id }]) await call(lead, '/api/dm', 'POST', body);
  await saved('messages');

  // ---------- 讀私訊 ----------
  const read = (who, params = '') => call(who, `/api/dm${params}`);
  for (const [who, params] of [[bot, ''], [bot, '?aiId=nope'], [mate, '?limit=1'], [lead, ''], [lead, '?aiId=nope'], [amy, `?aiId=${bot.id}`], [hers, ''], [bot, '?limit=0'], [bot, '?after=x'], [bot, '?after=1&limit=1']]) await read(who, params);
  await saved('read by the AI'); // AI 讀不會標已讀
  await read(lead, `?aiId=${bot.id}`); await saved('read by the person');
  for (const who of [lead, amy, admin, bot]) await call(who, '/api/dm/summary');
  let after = 0, pages = 0;
  do { const { body } = await read(lead, `?aiId=${mate.id}&limit=1&after=${after}`); after = body.nextAfter; pages++; if (!body.hasMore) break; } while (pages < 10);
  assert.ok(pages > 1 && pages < 10);

  // ---------- 頭像：直接換 ----------
  const image = '/api/me/avatar';
  for (const bytes of [new Uint8Array(0), new Uint8Array([1, 2, 3]), new Uint8Array(200 * 1024 + 1)]) await call(amy, image, 'PUT', bytes);
  for (const who of [bot]) for (const method of ['PUT', 'DELETE']) await call(who, image, method, method === 'PUT' ? png(1) : undefined);
  await ok(amy, image, 'PUT', png(1));
  await ok(amy, image, 'PUT', new Uint8Array([255, 216, 255, 224, 1, 2, 3, 4, 5, 6, 7, 8]));
  for (const [who, id] of [[lead, bot.id], [lead, hers.id], [bot, bot.id], [amy, 'nope']]) { await call(who, `/api/my-ais/${id}/avatar`, 'PUT', png(2)); await call(who, `/api/my-ais/${id}/avatar/prev`); await call(who, `/api/my-ais/${id}/avatar/revert`, 'POST'); }
  for (const id of [amy.id, bot.id, lead.id, 'nope']) await call(lead, `/api/avatars/${id}`);
  await call(amy, `${image}/prev`); await fails(404, 'NOT_FOUND', amy, `${image}/revert`, 'POST');
  await saved('avatars');

  // ---------- 頭像提案 ----------
  const propose = (who, params = '', bytes = png(9)) => call(who, `/api/avatar-proposals${params}`, 'POST', bytes);
  for (const who of [lead, silent, farOnly]) await propose(who);
  for (const bytes of [new Uint8Array(0), new Uint8Array([1]), new Uint8Array(200 * 1024 + 1)]) await propose(bot, '', bytes);
  const { body: forLead } = await watched('avatar proposal', () => propose(bot, `?note=${'Nice '.repeat(50)}`));
  const { body: forSelf } = await propose(bot, '?for=self&note=Me');
  const { body: skipped } = await propose(mate), { body: old } = await propose(mate, '?for=other');
  await db.run('UPDATE avatar_proposals SET created_at = 1 WHERE id = ?', old.proposalId);
  const proposal = (id, action) => `/api/avatar-proposals/${id}/${action}`;
  for (const who of [lead, bot, amy]) await call(who, proposal(forLead.proposalId, 'image'));
  await fails(404, 'NOT_FOUND', lead, proposal('ap_nope', 'image'));
  await fails(410, 'GONE', lead, proposal(old.proposalId, 'image'));
  await call(lead, '/api/dm/summary'); await read(lead, `?aiId=${bot.id}`);
  for (const action of ['apply', 'skip']) for (const who of [bot, amy]) await call(who, proposal(forLead.proposalId, action), 'POST');
  await ok(lead, proposal(forLead.proposalId, 'apply'), 'POST');
  await fails(409, 'PROPOSAL_CLOSED', lead, proposal(forLead.proposalId, 'apply'), 'POST');
  await fails(409, 'PROPOSAL_CLOSED', lead, proposal(old.proposalId, 'apply'), 'POST');
  await ok(lead, proposal(forSelf.proposalId, 'apply'), 'POST');
  for (let i = 0; i < 2; i++) await ok(lead, proposal(skipped.proposalId, 'skip'), 'POST');
  await ok(lead, proposal(old.proposalId, 'skip'), 'POST');
  await saved('proposals decided');
  await call(lead, '/api/dm/summary'); await read(lead, `?aiId=${bot.id}`); await read(bot);
  for (let i = 0; i < 3; i++) { await call(lead, `${image}/prev`); await call(lead, `${image}/revert`, 'POST'); await call(lead, `/api/my-ais/${bot.id}/avatar/revert`, 'POST'); }
  await saved('reverted');
  await ok(lead, image, 'DELETE'); await ok(lead, `/api/my-ais/${bot.id}/avatar`, 'DELETE'); await ok(amy, image, 'DELETE'); await saved('avatars removed');

  // ---------- 角色提案 ----------
  const settings = { duties: 'Do', style: 'Calm', autonomy: 'Some', mustConfirm: 'Push', handoff: 'Lead' };
  const role = (who, more = {}) => [who, '/api/role-proposals', 'POST', { project: A, key: 'qc', role: 'Tester', ...settings, ...more }];
  for (const who of [lead, silent, farOnly]) await call(...role(who));
  for (const more of [{ project: undefined }, { project: B }, { project: 'nope' }, { role: '' }, { role: 'x'.repeat(11) }, { role: 'a\nb' }, { key: 'x' }, { key: 'ABCDE' }, { key: 'A1' }, { duties: '' }, { style: 'x'.repeat(5000) }]) await call(...role(bot, more));
  await fails(403, 'DM_DISABLED', ...role(mate, { project: B }));
  const { proposalId: first } = await ok(...role(bot, { note: ' Please ', requestId: 'role-1' }));
  await ok(...role(bot, { requestId: 'role-1' })); // 重送
  const { proposalId: taken } = await ok(...role(bot, { key: 'PG', role: 'Clash' }));
  const { proposalId: second } = await ok(...role(bot)), { proposalId: third } = await ok(...role(hers, { key: 'zz', role: 'Hers' })), { proposalId: late } = await ok(...role(bot, { key: 'YY' }));
  await db.run("UPDATE app_settings SET value = jsonb_set(value::jsonb, '{createdAt}', '1')::text WHERE key = ?", `rprop:${late}`);
  await read(lead, `?aiId=${bot.id}`); await read(amy, `?aiId=${hers.id}`); await read(bot); await call(lead, '/api/dm/summary');
  const make = (id, who = lead, body = {}) => [who, `/api/role-proposals/${id}/create`, 'POST', body];
  await fails(404, 'NOT_FOUND', ...make('rp_nope'));
  for (const who of [bot, amy]) await call(...make(first, who));
  await fails(403, 'FORBIDDEN', ...make(third, amy)); // 不是負責人
  await fails(409, 'PROPOSAL_CLOSED', ...make(late));
  await fails(409, 'ROLE_CONFLICT', ...make(taken));
  await fails(400, 'INVALID_REQUEST', ...make(first, lead, { role: '' }));
  await ok(...make(first, lead, { role: 'Checker' }));
  await fails(409, 'PROPOSAL_CLOSED', ...make(first));
  await fails(409, 'ROLE_CONFLICT', ...make(second));
  await ok(...make(taken, lead, { key: 'OPS' }));
  for (const who of [amy, bot]) await call(who, `/api/role-proposals/${second}/skip`, 'POST');
  for (let i = 0; i < 2; i++) await ok(lead, `/api/role-proposals/${second}/skip`, 'POST');
  await read(lead, `?aiId=${bot.id}`); await call(lead, '/api/dm/summary'); await saved('roles created');

  // ---------- 管理自訂角色 ----------
  const manage = (key, body, who = lead, project = A) => [who, `/api/projects/${project}/roles/${key}`, 'PUT', body];
  for (const who of [amy, bot]) await call(...manage('QC', { status: 'disabled' }, who));
  await fails(404, 'NOT_FOUND', ...manage('QC', {}, admin, 'nope')); await fails(404, 'NOT_FOUND', ...manage('NO', {}));
  for (const body of [{ status: 'x' }, { role: '' }, { role: 'Clash' }, { duties: '' }]) await call(...manage('QC', body));
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: amy.id, projectRoles: { [A]: 'Checker' } }] }).catch(() => {});
  await call(admin, `/api/participants/${amy.id}/project-roles`, 'PUT', { projectRoles: { [A]: 'Checker' }, roles: { [A]: 'Checker' } });
  await ok(...manage('QC', { role: 'Inspector', key: 'IGNORED', duties: 'More' }));
  note('role renamed for people', await db.all("SELECT value FROM app_settings WHERE key = 'project_roles'"));
  for (const status of ['disabled', 'active']) await ok(...manage('QC', { status }));
  const remove = (key, who = lead) => [who, `/api/projects/${A}/roles/${key}`, 'DELETE'];
  for (const who of [amy, bot]) await call(...remove('OPS', who));
  await fails(404, 'NOT_FOUND', ...remove('NO'));
  await call(...remove('QC')); await ok(...remove('OPS')); await saved('roles managed');
  note('project events', await db.all('SELECT text FROM project_events ORDER BY rowid'));

  // ---------- 關閉之後：看得到，不能送 ----------
  await ok(lead, `/api/projects/${A}/dm`, 'PUT', { on: false });
  await read(lead, `?aiId=${bot.id}&limit=1`); await fails(403, 'DM_DISABLED', ...dm(lead)); await propose(bot); await call(...role(bot));
  console.log('direct-messages-contract-test：全部通過');
} finally {
  await kit.close();
}
