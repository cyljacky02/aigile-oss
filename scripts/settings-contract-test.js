// 設定：自己的資料與偏好、新手上路、群組名稱與加入設定、AI 工具開關、平台設定、即時通道狀態。
// 用法：node scripts/settings-contract-test.js
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('settings-contract', { peopleCheckMs: '1' });
const { db, call, ok, fails, note, outcomes, person, ai } = kit;
const A = '預設專案', B = '第二專案';
try {
  const admin = await person('Admin', [A, B]), amy = await person('Amy', [A]), ben = await person('Ben', [B]), viewer = await person('Viewer', [A]);
  const bot = await ai(amy, 'Bot', [A]);
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: viewer.id, readOnlyIn: [A] }] });
  const everyone = [admin, amy, viewer, bot, null];
  const saved = async what => note(what, {
    settings: await db.all("SELECT key, CASE WHEN key = 'room_code' AND value <> '' THEN 'hashed' ELSE value END AS value FROM app_settings WHERE key IN ('group_name', 'open_join', 'room_code', 'launch_transport', 'ai_tools', 'setup_wizard', 'recovery_days', 'file_ttl') ORDER BY key"),
    prefs: await db.all("SELECT p.name, s.value FROM app_settings s JOIN participants p ON s.key = 'prefs:' || p.id ORDER BY p.rowid"),
    events: await db.all("SELECT project_id, actor_id, text FROM project_events WHERE project_id = '_group' ORDER BY id"),
    audit: await db.all('SELECT workspace_id, project, actor_id, action, target_id, detail FROM audit_log ORDER BY seq'),
  });

  // ---------- 自己的資料 ----------
  for (const who of everyone) for (const path of ['/api/me', '/api/me?brief=1']) await call(who, path);
  for (const who of [amy, bot]) for (const body of [{}, { name: '' }, { name: 'a b' }, { name: 'x'.repeat(41) }, { name: 'Viewer' }, { avatar: 'abc' }, { avatar: '👩‍💻' }, { avatar: '' }, { name: 'Ben' }, { name: 'Amy', avatar: 'A' }]) await call(who, '/api/me', 'PATCH', body);
  await call(admin, '/api/me', 'PATCH', { name: 'Bot' }); await call(viewer, '/api/me', 'PATCH', { avatar: 'V' }); await call(ben, '/api/me', 'PATCH', { name: 'Benny' });
  note('people', await db.all('SELECT name, avatar FROM participants ORDER BY rowid'));

  // ---------- 偏好、新手上路 ----------
  const prefs = (body, who = amy) => call(who, '/api/me/prefs', 'PUT', body);
  for (const who of [bot, viewer, null]) await prefs({ style: 'b' }, who);
  for (const body of [{}, { style: 'z' }, { style: null }, { onboard: null }, { onboard: [] }, { onboard: 'x' }, { onboard: { other: true } }, { onboard: { walked: false } }, { onboard: { dismissed: 1 } }, { onboard: { collapsed: 'x' } }, { style: 'z', onboard: [] }]) await prefs(body);
  for (const body of [{ style: 'b' }, { onboard: { collapsed: true } }, { onboard: { walked: true } }, { onboard: { walked: true, collapsed: false }, style: 'c' }, { onboard: {} }]) await prefs(body);
  await saved('preferences'); outcomes('ok×14 INVALID_TOKEN×2 INVALID_REQUEST×4 NAME_TAKEN INVALID_REQUEST ok×4 INVALID_REQUEST×4 FORBIDDEN INVALID_REQUEST ok×2 FORBIDDEN×2 NAME_TAKEN READ_ONLY ok FORBIDDEN READ_ONLY INVALID_TOKEN INVALID_REQUEST×11 ok×5');
  await ok(bot, '/api/me/runtime', 'POST', {});
  await ok(bot, '/api/messages', 'POST', { project: A, text: '[需確認] Ready?', requestId: 'ask', recipientIds: [amy.id], replyFrom: [amy.id] });
  await call(amy, '/api/me');
  const { items: [asked] } = await ok(amy, '/api/messages?limit=1');
  await ok(amy, '/api/messages', 'POST', { project: A, text: 'Yes', requestId: 'answer', replyToMessageId: asked.messageId });
  await call(amy, '/api/me'); await call(amy, '/api/me'); await saved('all steps done'); outcomes('ok×7');
  await prefs({ onboard: { dismissed: true } }, ben); await call(ben, '/api/me');
  await prefs({ onboard: { dismissed: false } }, ben); await call(ben, '/api/me');
  for (const value of ['[]', 'broken', '{"style":"gone","onboard":{"walkedAt":"x"}}']) { await db.run('UPDATE app_settings SET value = ? WHERE key = ?', value, `prefs:${ben.id}`); await call(ben, '/api/me'); }

  // ---------- 群組 ----------
  await db.run("INSERT INTO app_settings (key, value) VALUES ('setup_wizard', 'pending') ON CONFLICT (key) DO UPDATE SET value = 'pending'");
  for (const who of [admin, amy]) await call(who, '/api/me?brief=1');
  for (const who of everyone) { await call(who, '/api/group'); await call(who, '/api/setup-wizard/done', 'POST'); for (const path of ['/api/group/settings', '/api/group/events', '/api/admin/realtime', '/api/ai-tools', '/api/platform/settings']) await call(who, path); }
  await call(admin, '/api/me?brief=1');
  for (const [path, body] of [['/api/group', { name: 'X' }], ['/api/group/settings', { openJoin: true }], ['/api/ai-tools', { off: ['codex'] }], ['/api/ai-tools/transport', { transport: 'rest' }], ['/api/platform/settings', { fileTtlHours: 48 }]]) for (const who of [amy, viewer, bot, null]) await call(who, path, 'PUT', body);
  for (const name of [undefined, '', ' ', 'x'.repeat(31), 'a\nb', ' Team ', 'Team', 'Crew']) { await call(admin, '/api/group', 'PUT', { name }); await call(null, '/api/group'); }
  for (const body of [{}, { openJoin: 'x' }, { roomCode: 'abc' }, { roomCode: 'x'.repeat(65) }, { roomCode: 'a bcd' }, { name: '' }, { name: 'a\nb', openJoin: false }, { openJoin: false }, { openJoin: false }, { openJoin: true, roomCode: 'secret1', name: 'All' }, { roomCode: null }, { roomCode: 12345 }, { roomCode: '' }, { name: 'All' }]) await call(admin, '/api/group/settings', 'PUT', body);
  for (const limit of ['', '?limit=2', '?limit=0', '?limit=x', '?limit=999']) await call(admin, `/api/group/events${limit}`);
  await saved('group'); outcomes('ok×17 NOT_ADMIN×4 ok NOT_ADMIN ok READ_ONLY NOT_ADMIN×3 ok NOT_ADMIN ok NOT_ADMIN×4 FORBIDDEN NOT_ADMIN ok INVALID_TOKEN×6 ok NOT_ADMIN READ_ONLY NOT_ADMIN INVALID_TOKEN NOT_ADMIN READ_ONLY NOT_ADMIN INVALID_TOKEN NOT_ADMIN READ_ONLY NOT_ADMIN INVALID_TOKEN NOT_ADMIN READ_ONLY NOT_ADMIN INVALID_TOKEN NOT_ADMIN READ_ONLY NOT_ADMIN INVALID_TOKEN INVALID_REQUEST ok INVALID_REQUEST ok INVALID_REQUEST ok INVALID_REQUEST ok INVALID_REQUEST ok×8 INVALID_REQUEST×6 ok×12');

  // ---------- AI 工具 ----------
  for (const transport of [undefined, 'x', 'rest', 'mcp', 'rest']) await call(admin, '/api/ai-tools/transport', 'PUT', { transport });
  const { tools } = await ok(amy, '/api/ai-tools'), keys = tools.map(({ key }) => key);
  for (const off of [undefined, 'codex', [1], ['nope'], keys, [], ['codex'], ['codex', 'codex'], ['claude'], []]) await call(admin, '/api/ai-tools', 'PUT', { off });
  for (const value of ['broken', '{"off":"x"}', '{"off":["nope","codex","codex"]}', JSON.stringify({ off: keys })]) { await db.run("UPDATE app_settings SET value = ? WHERE key = 'ai_tools'", value); await call(amy, '/api/ai-tools'); }
  await saved('tools'); outcomes('INVALID_REQUEST×2 ok×4 INVALID_REQUEST×4 LAST_TOOL ok×9');

  // ---------- 平台 ----------
  const platform = body => call(admin, '/api/platform/settings', 'PUT', body);
  for (const body of [{}, { fileTtlHours: 'x' }, { fileTtlHours: 0 }, { fileTtlHours: 48 }, { recoveryDays: 'x' }, { recoveryDays: 0 }, { recoveryDays: 14 }]) await platform(body);
  await kit.signIn(admin);
  for (const body of [{ recoveryDays: 14 }, { recoveryDays: 14, fileTtlHours: 'x' }, { recoveryDays: 30, fileTtlHours: 72 }, { fileTtlHours: 24 }, { recoveryDays: 9999 }]) await platform(body);
  await call(admin, '/api/platform/settings'); await saved('platform'); outcomes('INVALID_REQUEST×5 PASSWORD_REQUIRED×2 ok INVALID_REQUEST ok×2 INVALID_REQUEST ok');
  await fails(404, 'NOT_FOUND', admin, '/api/platform/nope');
  outcomes('NOT_FOUND');
  console.log('settings-contract-test：全部通過');
} finally {
  await kit.close();
}
