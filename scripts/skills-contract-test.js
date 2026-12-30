// 技能庫的 23 支 API：上傳、核准、共用、發給誰、允許腳本、同步。回應內容、錯誤代碼、檢查順序、留下的紀錄和私訊。
// 用法：node scripts/skills-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('skills-contract');
const { db, call, ok, fails, person, ai } = kit;
const A = '預設專案', B = '第二專案';
const lib = `/api/projects/${A}/skills`, libB = `/api/projects/${B}/skills`, shared = '/api/skills/shared';
const md = (name, more = '') => ({ path: 'SKILL.md', text: `---\nname: ${name}\ndescription: "About ${name}"\n${more}---\nBody` });
const script = text => ({ path: 'scripts/run.sh', text });
try {
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A, B]), amy = await person('Amy', [A, B]), viewer = await person('Viewer', [A]), out = await person('Out', []);
  const second = await person('Second', [A, B]);
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: lead.id, leaderOf: [A, B] }, { id: second.id, leaderOf: [A] }] });
  await call(admin, '/api/members/matrix', 'PUT', { changes: [{ id: viewer.id, readOnlyIn: [A], readOnly: [A] }] });
  const bot = await ai(lead, 'Bot', [A]), both = await ai(amy, 'Both', [A, B]), other = await ai(amy, 'Other', [B]);
  const view = async who => { await ok(who, '/api/skills'); await ok(who, lib); };

  // 範本
  await call(bot, '/api/skill-templates');
  const templates = await ok(amy, '/api/skill-templates');
  await ok(amy, '/api/skill-templates?lang=en');

  // 上傳：專案 → 身分 → 內容 → 發給誰
  const up = (who, files, more = {}, path = lib) => [who, path, 'POST', { files, ...more }];
  await fails(404, 'NOT_FOUND', ...up(lead, [], {}, '/api/projects/nope/skills'));
  await fails(403, 'FORBIDDEN', ...up(bot, []));
  await fails(403, 'FORBIDDEN', ...up(out, []));
  await call(...up(viewer, []));
  const wrong = [undefined, 'x', [], [null], [{ path: '../x', text: '' }], [{ path: '/x', text: '' }], [{ path: 'a b', text: '' }], [{ path: 'x'.repeat(201), text: '' }], [md('x'), md('x')], [{ path: 'SKILL.md', text: 5 }], [{ path: 'SKILL.md', text: 'a\u0000' }],
    [{ path: 'README.md', text: 'x' }], [{ path: 'SKILL.md', text: 'no frontmatter' }], [{ path: 'SKILL.md', text: '---\nname: x\n---\n' }], [md('Bad_Name')], [md('x'.repeat(65))], Array.from({ length: 101 }, (_, i) => ({ path: `f${i}`, text: '' })), [md('big'), { path: 'big.txt', text: 'x'.repeat(1024 * 1024) }],
    [{ path: '.claude-plugin/plugin.json', text: 'x' }], [{ path: '.claude-plugin/plugin.json', text: '{"name":"Bad Name"}' }], [{ path: '.claude-plugin/plugin.json', text: '{"name":"pack"}' }]];
  for (const files of wrong) await fails(400, 'INVALID_REQUEST', ...up(amy, files));
  await fails(400, 'SECRET_IN_TEXT', ...up(amy, [md('x'), { path: 'key.txt', text: '-----BEGIN PRIVATE KEY-----' }]));
  await call(...up(amy, [md('x'), { path: 'key.txt', text: bot.token }]));
  const plain = [md('plain')];
  for (const more of [{ roles: ['PG'], aiIds: [bot.id] }, { roles: ['Nope'] }, { aiIds: ['nope'] }, { aiIds: [other.id] }, { roles: Array.from({ length: 31 }, (_, i) => `r${i}`) }, { aiIds: Array.from({ length: 51 }, (_, i) => `a${i}`) }]) await fails(400, 'INVALID_REQUEST', ...up(amy, plain, more));
  const first = await ok(...up(amy, [md('plain'), { path: './docs\\guide.md', text: 'Guide' }]));
  assert.deepEqual([first.status, first.version], ['published', 1], '純文字直接上架');
  await fails(409, 'SAME_CONTENT', ...up(amy, [md('plain'), { path: 'docs/guide.md', text: 'Guide' }]));
  assert.equal((await ok(...up(amy, [md('plain'), { path: 'docs/guide.md', text: 'Guide' }], { roles: ['PG', 'QA', 'PG'] }))).version, 2, '只改發給誰也算新版');
  await fails(409, 'NAME_CLASH', ...up(lead, [md('plain')], {}, libB));
  await ok(...up(lead, [md('plain')], { aiIds: [other.id] }, libB));

  // 含腳本：成員送的要核准，不能核准自己的
  const risky = await ok(...up(amy, [md('risky'), script('echo 1'), { path: 'tests/a.test.js', text: 'x' }]));
  assert.equal(risky.status, 'pending');
  await fails(404, 'NOT_FOUND', viewer, `/api/skills/${risky.skillId}`);
  for (const who of [amy, lead, second]) await ok(who, `/api/skills/${risky.skillId}`);
  assert.ok(JSON.stringify(await ok(lead, '/api/response-items')).includes(risky.skillId), '收件匣列得到等核准的');
  await view(amy); await view(lead); await view(viewer); await view(bot);
  await fails(403, 'FORBIDDEN', out, lib);
  await fails(404, 'NOT_FOUND', lead, '/api/projects/nope/skills');
  const review = (id, body, who = lead) => [who, `/api/skills/${id}/review`, 'POST', body];
  await fails(404, 'NOT_FOUND', ...review('nope', {}));
  await fails(404, 'NOT_FOUND', ...review(risky.skillId, {}, out));
  await fails(403, 'NOT_LEADER', ...review(risky.skillId, {}, amy));
  await fails(400, 'INVALID_REQUEST', ...review(risky.skillId, { action: 'x' }));
  await fails(400, 'INVALID_REQUEST', ...review(risky.skillId, { action: 'reject', note: ' ' }));
  await ok(...review(risky.skillId, { action: 'reject', note: ' Too risky ' }));
  await fails(409, 'NOT_PENDING', ...review(risky.skillId, { action: 'approve' }));
  await ok(...up(amy, [md('risky'), script('echo 2')]));
  const third = await ok(...up(amy, [md('risky'), script('echo 3')]));
  await ok(...review(third.skillId, { action: 'approve', note: 'Fine' }));
  const mine = await ok(...up(lead, [md('own-script'), script('echo own')], { aiIds: [bot.id] }));
  await fails(403, 'SELF_REVIEW', ...review(mine.skillId, { action: 'approve' }));
  await view(amy);

  // 技能包
  const pack = extra => [{ path: '.claude-plugin/plugin.json', text: '{"name":"pack"}' }, { path: 'skills/one/SKILL.md', text: 'x' }, { path: 'skills/one/scripts/a.py', text: 'x' }, { path: 'agents/helper.md', text: 'x' }, ...extra];
  const packed = await ok(...up(lead, pack([])));
  assert.deepEqual(packed.pack, { skills: 1, agents: 1, files: 4, runs: 1 });
  await ok(...up(lead, pack([{ path: 'hooks/hook.json', text: '{}' }])));
  await ok(lead, `/api/skills/${(await ok(lead, lib)).items.find(item => item.name === 'pack').skillId}`);

  // 改發給誰
  const to = (name, body, who = lead) => [who, `${lib}/${name}/target`, 'PUT', body];
  await fails(403, 'NOT_LEADER', ...to('plain', {}, amy));
  await fails(404, 'NOT_FOUND', ...to('nope', {}));
  await fails(400, 'INVALID_REQUEST', ...to('plain', { roles: ['Nope'] }));
  await ok(...to('plain', { aiIds: [both.id] }));
  await ok(...to('plain', { roles: ['BU'] }));
  await ok(...to('plain', {}));
  await fails(409, 'NAME_CLASH', lead, `${libB}/plain/target`, 'PUT', { roles: ['PG'] });

  // 平台共用區
  await fails(403, 'FORBIDDEN', bot, shared, 'POST', {});
  await fails(400, 'INVALID_REQUEST', amy, shared, 'POST', {});
  const common = await ok(amy, shared, 'POST', { files: [md('common')] });
  assert.equal(common.status, 'pending');
  await fails(404, 'NOT_FOUND', lead, `${lib}/shared/common/use`, 'POST', {});
  await fails(403, 'NOT_LEADER', ...review(common.skillId, { action: 'approve' }));
  await ok(...review(common.skillId, { action: 'approve' }, admin));
  await fails(409, 'SAME_CONTENT', admin, shared, 'POST', { files: [md('common')] });
  const use = (verb, name, body = {}, who = lead, path = lib) => [who, `${path}/shared/${name}/${verb}`, verb === 'target' ? 'PUT' : 'POST', body];
  for (const verb of ['use', 'target', 'unuse', 'copy']) {
    await fails(403, 'NOT_LEADER', ...use(verb, 'common', {}, amy));
    await fails(404, 'NOT_FOUND', ...use(verb, 'nope'));
  }
  await fails(400, 'INVALID_REQUEST', ...use('use', 'common', { roles: ['Nope'] }));
  await ok(...use('use', 'common', { roles: ['PG'] }));
  await fails(409, 'ALREADY_USED', ...use('use', 'common'));
  await ok(...use('use', 'common', {}, lead, libB));
  await fails(409, 'NAME_CLASH', ...up(lead, [md('common')]));
  await ok(...use('target', 'common', { aiIds: [both.id] }));
  await ok(...use('target', 'common', {}));
  const newer = await ok(admin, shared, 'POST', { files: [md('common'), script('echo common')] });
  await ok(amy, `/api/skills/${newer.skillId}`);
  await ok(lead, `/api/skills/${newer.skillId}?project=${A}`);
  await call(bot, `/api/skills/${newer.skillId}`);
  await view(amy); await view(admin);
  await ok(...use('unuse', 'common', {}, lead, libB));
  assert.equal((await ok(...use('copy', 'common'))).project, A);
  await fails(404, 'NOT_FOUND', ...use('copy', 'common'));
  await ok(...use('use', 'common', { aiIds: [other.id] }, lead, libB));
  await ok(admin, shared, 'POST', { files: pack([{ path: 'x.txt', text: 'shared' }]) });
  await fails(409, 'NAME_CLASH', ...use('use', 'pack', {}, lead, libB));

  // 複製成專案技能：同名、還在等核准的上傳照樣等核准
  await ok(admin, shared, 'POST', { files: [md('twin')] });
  await ok(...use('use', 'twin', { roles: ['BU'] }, lead, libB));
  await ok(...up(amy, [md('twin'), script('echo twin')], { aiIds: [other.id] }, libB));
  assert.equal((await ok(...use('copy', 'twin', {}, lead, libB))).version, 2);
  assert.deepEqual((await ok(lead, libB)).items.filter(item => item.name === 'twin').map(item => item.status), ['published', 'pending']);

  // AI 看到的、允許腳本
  await fails(403, 'FORBIDDEN', lead, '/api/me/skills');
  const seen = async who => (await ok(who, '/api/me/skills')).items;
  const items = await seen(bot);
  const files = id => [bot, `/api/me/skills/${id}/files`];
  await fails(403, 'FORBIDDEN', lead, `/api/me/skills/${mine.skillId}/files`);
  await fails(404, 'NOT_FOUND', ...files('nope'));
  await fails(403, 'NOT_ALLOWED', ...files(mine.skillId));
  await ok(...files(items.find(item => item.name === 'plain').skillId));
  const allow = (skillId, body, who = lead, target = bot) => [who, `/api/my-ais/${target.id}/skills/${skillId}`, 'PUT', body];
  await call(...allow(mine.skillId, {}, bot));
  await fails(404, 'NOT_FOUND', ...allow(mine.skillId, {}, amy));
  await fails(404, 'NOT_FOUND', ...allow('nope', { allow: true }));
  await ok(...allow(mine.skillId, { allow: true }));
  await ok(...allow(mine.skillId, { allow: true }));
  await ok(...files(mine.skillId));
  await ok(...allow(mine.skillId, { allow: 'yes' }));
  await fails(403, 'NOT_ALLOWED', ...files(mine.skillId));
  await ok(lead, `/api/my-ais/${bot.id}/skills`);
  await ok(lead, '/api/my-ais');

  // 同步：允許、叫醒、範圍不能混。待命中（watcher 連過來）的才算還在等
  for (const waiting of [bot, both]) await ok({ ...waiting, headers: { 'x-aigile-source': 'watcher' } }, '/api/me/skills');
  const sync = (body, who = lead) => [who, '/api/skill-sync', 'POST', body];
  await call(...sync({}, bot));
  for (const body of [{}, { aiIds: 'x' }, { aiIds: [1] }, { aiIds: [bot.id], allow: 'x' }, { aiIds: [bot.id], allow: [{ aiId: bot.id }] }, { aiIds: [bot.id], project: 5 }, { aiIds: [bot.id], project: 'nope' }, { aiIds: [bot.id], project: B }, { aiIds: [bot.id], allow: [{ aiId: bot.id, skillId: 'nope' }] }]) await fails(400, 'INVALID_REQUEST', ...sync(body));
  await fails(404, 'NOT_FOUND', ...sync({ aiIds: [both.id] }));
  await ok(...sync({ aiIds: [bot.id, bot.id], project: A, allow: [{ aiId: bot.id, skillId: mine.skillId }] }));
  await fails(409, 'SYNC_BUSY', ...sync({ aiIds: [bot.id] }));
  await fails(409, 'SYNC_BUSY', lead, `/api/my-ais/${bot.id}/skills/sync`, 'POST', {});
  await fails(404, 'NOT_FOUND', lead, '/api/my-ais/nope/skills');
  await ok(lead, '/api/skill-sync');
  await ok(lead, `/api/skill-sync?ids=${bot.id},nope`);
  const status = (body, who = bot) => [who, '/api/me/skills/sync-status', 'POST', body];
  await fails(403, 'FORBIDDEN', ...status({}, lead));
  await fails(400, 'INVALID_REQUEST', ...status({ state: 'x' }));
  await ok(...status({ state: 'running' }));
  await ok(...status({ state: 'running', project: A, tool: 'claude', setupSha: 'a'.repeat(64) }));
  await ok(lead, '/api/skill-sync');
  await ok(...status({ state: 'failed', project: A, tool: 'nope', lastLine: ' Went \n wrong ' }));
  await ok(...status({ state: 'failed', lastLine: `Token ${bot.token}` }));
  await ok(lead, '/api/skill-sync');
  const installed = (body, who = bot) => [who, '/api/me/skills/installed', 'POST', body];
  await fails(403, 'FORBIDDEN', ...installed({}, lead));
  for (const body of [{}, { skillIds: [1] }, { skillIds: Array.from({ length: 201 }, (_, i) => `s${i}`) }]) await fails(400, 'INVALID_REQUEST', ...installed(body));
  await fails(409, 'SYNC_SCOPE_GONE', ...installed({ skillIds: [], project: B }));
  const now = await seen(bot), ids = now.map(item => item.skillId);
  await ok(...installed({ skillIds: [...ids, 'nope'], places: { [mine.skillId]: 'shared', [ids[0]]: 'own' }, tool: 'claude', project: A, sharedOthers: ['other-skill', 'Bad Name', 5] }));
  await ok(lead, '/api/skill-sync');
  await ok(...sync({ aiIds: [both.id], project: B }, amy));
  await fails(409, 'SYNC_BUSY', ...sync({ aiIds: [other.id, both.id] }, amy));
  await ok(...installed({ skillIds: (await seen(both)).map(item => item.skillId) }, both));
  await ok(...installed({ skillIds: [], project: B, setupSha: 'b'.repeat(64) }, both));
  await ok(amy, '/api/skill-sync');
  await ok(...up(amy, [md('plain'), { path: 'docs/guide.md', text: 'Guide 2' }]));
  await ok(lead, '/api/skill-sync');
  await ok(lead, lib);

  // 流程指定的技能：沒發給這隻 AI 也拿得到；指定舊版就拿舊版
  const card = await ok(bot, '/api/cards', 'POST', { project: A, type: '工作', title: 'Card', requestId: 'card-1', ownerId: bot.id });
  const { seq } = await db.get('SELECT seq FROM cards ORDER BY seq DESC LIMIT 1');
  assert.ok(card);
  await ok(...to('risky', { aiIds: [both.id] }));
  await db.run("INSERT INTO card_flows (card_seq, flow_id, revision, snapshot, set_by, at, state) VALUES (?, 'main', 1, '{}', ?, '2026-01-01T00:00:00.000Z', ?)", seq, lead.id, JSON.stringify({ skillTurns: [{ ai: bot.id, refs: [{ name: 'risky', version: null }, { name: 'plain', version: 1 }] }] }));
  assert.deepEqual((await seen(bot)).filter(item => ['risky', 'plain'].includes(item.name)).map(item => [item.name, item.version, item.own]), [['plain', 1, true], ['risky', 3, true]]);

  // 下架
  const remove = (name, who = lead) => [who, `${lib}/${name}/remove`, 'POST', {}];
  await fails(403, 'NOT_LEADER', ...remove('plain', amy));
  await fails(404, 'NOT_FOUND', ...remove('nope'));
  await ok(...remove('plain'));
  await fails(404, 'NOT_FOUND', ...remove('plain'));
  await fails(403, 'NOT_ADMIN', lead, `${shared}/common/remove`, 'POST', {});
  await ok(admin, `${shared}/common/remove`, 'POST', {});
  await fails(404, 'NOT_FOUND', admin, `${shared}/common/remove`, 'POST', {});
  await fails(409, 'NOT_PUBLISHED', ...use('copy', 'common', {}, lead, libB));
  await fails(409, 'NAME_CLASH', ...use('target', 'common', {}, lead, libB));
  await ok(...use('target', 'common', { roles: ['BU'] }, lead, libB));
  await ok(lead, '/api/skill-sync'); await ok(amy, '/api/skill-sync');
  await view(admin);

  // 知識庫整理的範本：設定頁看得到有沒有裝
  const template = templates.items.find(item => item.name === 'kb-curation');
  await ok(...up(lead, [{ path: 'SKILL.md', text: template.text }]));
  await ok(lead, lib);
  await ok(lead, `/api/projects/${A}/kb/settings`);

  for (const [table, columns, order] of [['skills', 'project, name, version, description, sha256, size, has_scripts, roles, status, uploaded_by, reviewed_by, review_note, length(files) AS files', 'rowid'], ['skill_uses', 'project, name, roles, by_id', 'rowid'], ['skill_allows', 'ai_id, skill_id, by_id', 'rowid'],
    ['skill_installs', 'ai_id, skill_id, place', 'rowid'], ['skill_syncs', 'ai_id, requested_by, ok, last_line, tool, setup_sha', 'rowid'], ['dms', 'human_id, ai_id, from_id, text, project', 'rowid'], ['file_blobs', '*', 'rowid']])
    for (const row of await db.all(`SELECT ${columns} FROM ${table} ORDER BY ${order}`).catch(() => [])) kit.note(table, row);
  console.log('skills-contract-test：全部通過');
} catch (error) {
  console.error('skills-contract-test 失敗：', error);
  process.exitCode = 1;
} finally {
  await kit.close();
}
