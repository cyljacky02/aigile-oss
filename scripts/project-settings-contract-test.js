// 專案設定：清單、收藏、異動紀錄、名稱與描述、可見度、程式庫與讀取金鑰、代號、網址英文名、私訊開關。
// 用法：node scripts/project-settings-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('project-settings-contract', { peopleCheckMs: '1' });
const { db, call, ok, note, outcomes, person, ai } = kit;
const A = '預設專案', B = '第二專案';
try {
  const admin = await person('Admin', [A, B]), lead = await person('Lead', [A, B]), amy = await person('Amy', [A]), viewer = await person('Viewer', [A]), out = await person('Out', []);
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: lead.id, leaderOf: [A] }, { id: viewer.id, readOnlyIn: [A] }] });
  const bot = await ai(amy, 'Bot', [A]);
  const everyone = [admin, lead, amy, viewer, out, bot, null];
  const make = async (name, more) => (await ok(admin, '/api/projects', 'POST', { name, ...more })).id;
  const secret = await make('Secret', { visibility: 'private', slug: 'secret', code: 'SEC' }), old = await make('Old', { slug: 'old', code: 'OLD' });
  await ok(admin, `/api/projects/${old}/archive`, 'POST');
  const project = (id, what = '') => `/api/projects/${id}${what && `/${what}`}`;
  const saved = async what => note(what, {
    projects: await db.all('SELECT name, visibility, archived FROM projects ORDER BY rowid'),
    descriptions: await db.all('SELECT project, description FROM project_descriptions ORDER BY description'),
    settings: await db.all("SELECT split_part(key, ':', 1) AS kind, split_part(key, ':', 2) AS id, CASE WHEN key LIKE 'repokeys:%' THEN (SELECT string_agg(k, ',' ORDER BY k) FROM jsonb_object_keys(value::jsonb) k) ELSE value END AS value FROM app_settings WHERE key ~ '^(repo|repokeys|dm|slug|pcode|pcodeold):' ORDER BY 1, 3"),
    claims: await db.all('SELECT kind, value, project_id FROM project_identity_claims ORDER BY kind, value'),
    events: await db.all('SELECT project_id, actor_id, text FROM project_events ORDER BY id'),
  });

  // ---------- 誰能看、誰能改 ----------
  const lists = async () => { for (const who of everyone) await call(who, '/api/projects'); };
  await lists();
  const edits = [['PATCH', '', { name: 'New' }], ['PUT', 'visibility', { visibility: 'open' }], ['PUT', 'repo', { url: 'https://github.com/a/b' }], ['PUT', 'code', { code: 'NEW' }], ['PUT', 'slug', { slug: 'new' }], ['PUT', 'dm', { on: true }], ['PUT', 'preference', { starred: true }], ['GET', 'events']];
  for (const [method, what, body] of edits) {
    for (const who of [amy, viewer, out, bot, null]) for (const id of [A, secret]) await call(who, project(id, what), method, body);
    for (const id of [B, secret]) await call(lead, project(id, what), method, body); // 負責人只管自己的專案
    for (const id of ['nope', old]) await call(admin, project(id, what), method, body);
  }
  await saved('who may edit'); outcomes('ok×16 INVALID_TOKEN NOT_ADMIN NOT_FOUND READ_ONLY NOT_FOUND NOT_ADMIN NOT_FOUND FORBIDDEN NOT_FOUND INVALID_TOKEN×2 NOT_ADMIN NOT_FOUND×2 ok NOT_ADMIN NOT_FOUND READ_ONLY NOT_FOUND NOT_ADMIN NOT_FOUND FORBIDDEN NOT_FOUND INVALID_TOKEN×2 NOT_ADMIN NOT_FOUND×2 PROJECT_ARCHIVED NOT_ADMIN NOT_FOUND READ_ONLY NOT_FOUND NOT_ADMIN NOT_FOUND FORBIDDEN NOT_FOUND INVALID_TOKEN×2 NOT_ADMIN NOT_FOUND×2 ok NOT_ADMIN NOT_FOUND READ_ONLY NOT_FOUND NOT_ADMIN NOT_FOUND NOT_ADMIN NOT_FOUND INVALID_TOKEN×2 NOT_ADMIN NOT_FOUND×2 ok NOT_ADMIN NOT_FOUND READ_ONLY NOT_FOUND NOT_ADMIN NOT_FOUND NOT_ADMIN NOT_FOUND INVALID_TOKEN×2 NOT_ADMIN NOT_FOUND×2 ok NOT_ADMIN NOT_FOUND READ_ONLY NOT_FOUND NOT_ADMIN NOT_FOUND FORBIDDEN NOT_FOUND INVALID_TOKEN×2 NOT_ADMIN NOT_FOUND×2 ok×2 NOT_FOUND READ_ONLY NOT_FOUND FORBIDDEN NOT_FOUND FORBIDDEN NOT_FOUND INVALID_TOKEN×2 ok NOT_FOUND FORBIDDEN×2 ok NOT_FOUND ok NOT_FOUND NOT_ADMIN NOT_FOUND ok NOT_FOUND INVALID_TOKEN×2 ok NOT_FOUND ok×2');

  // ---------- 名稱、描述、可見度、私訊 ----------
  for (const body of [{}, { name: '' }, { name: 'x'.repeat(21) }, { name: 'a,b' }, { name: 'a\nb' }, { name: 'Secret' }, { name: B }, { name: 'Old' }, { name: A }, { name: ' Main ' }, { description: 5 }, { description: 'x'.repeat(41) }, { description: '👍'.repeat(40) }, { description: '' }, { description: ' About ' }, { description: 'About' }, { name: A, description: 'Both' }, { name: '', description: 'x' }]) await call(lead, project(A), 'PATCH', body);
  for (const visibility of [undefined, 'x', 'open', 'open', 'private', 'review']) await call(lead, project(A, 'visibility'), 'PUT', { visibility });
  for (const on of [undefined, 'x', 1, true, true, false]) await call(lead, project(A, 'dm'), 'PUT', { on });
  await saved('names'); outcomes('INVALID_REQUEST×5 ok NAME_TAKEN ok×3 INVALID_REQUEST×2 ok×5 INVALID_REQUEST×3 ok×4 INVALID_REQUEST×3 ok×3');

  // ---------- 收藏、異動紀錄 ----------
  for (const body of [{}, { starred: 'x' }, { visit: false }, { starred: true }, { visit: true }, { starred: false, visit: true }, { starred: true }]) await call(amy, project(A, 'preference'), 'PUT', body);
  for (const limit of ['', '?limit=2', '?limit=0', '?limit=x', '?limit=999']) await call(amy, project(A, 'events') + limit);
  await lists();

  // ---------- 程式庫 ----------
  const repo = (body, who = lead) => call(who, project(A, 'repo'), 'PUT', body);
  const url = 'https://github.com/a/b', other = 'https://github.com/a/c';
  for (const body of [{}, { branch: 'x' }, { url: 'x' }, { url: 'ftp://a/b' }, { url: `https://a/${'x'.repeat(300)}` }, { url: 'https://me:pw@github.com/a/b' }, { url: `${url}?token=1` }, { url: 'https://github.com/ghp_abc/b' }, { url, branch: 'a b' }, { url, branch: 'x'.repeat(101) }, { url }, { url: ` ${url} `, branch: 'dev/1.0' }]) await repo(body);
  const item = more => ({ url, primary: true, ...more }), second = more => ({ url: other, primary: false, name: 'c', ...more });
  for (const items of ['x', Array(6).fill(item()), [null], ['x'], [{ url }], [{ url: 5, primary: true }], [item({ url: '' })], [item({ name: 5 })], [item(), second()], [item({ name: 'c' }), second()], [item({ primary: false })], [item({ name: 'b' }), second({ primary: true })],
    [item({ clearReadKey: 'x' })], [item({ readKey: 5 })], [item({ readKey: ' ' })], [item({ readKey: 'a b' })], [item({ readKey: '中' })], [item({ readKey: 'x'.repeat(256) })],
    [item({ readKey: 'key1' })], [item()], [item({ url: `${url}.git/` })], [item({ readKey: 'key2' })], [item({ name: 'b', readKey: 'k1' }), second({ url: `${url}.git`, readKey: 'k2' })], [item({ name: 'b', readKey: 'k1' }), second({ url, clearReadKey: true })],
    [item({ name: 'b' }), second({ readKey: 'a-long-read-key', branch: 'dev' })]]) { await repo({ items }); if (items.length === 2) note('keys', await db.all("SELECT (SELECT string_agg(k, ',' ORDER BY k) FROM jsonb_object_keys(value::jsonb) k) AS urls FROM app_settings WHERE key = ?", `repokeys:${A}`)); }
  await repo({ url }); // 有好幾個程式庫時，舊格式不能蓋掉
  await call(amy, '/api/projects'); await call(bot, '/api/me'); await saved('repositories'); outcomes('INVALID_REQUEST×3 ok×15 INVALID_TOKEN ok INVALID_REQUEST×9 ok×2 INVALID_REQUEST×18 ok×4 INVALID_REQUEST×2 ok INVALID_REQUEST ok×2');
  const secrets = await db.all("SELECT value FROM app_settings WHERE key LIKE 'repokeys:%'");
  assert.equal(secrets.length, 1); assert.ok(!secrets[0].value.includes('a-long-read-key'), '讀取金鑰要加密');
  await repo({ items: [item({ name: 'b', clearReadKey: true }), second({ clearReadKey: true })] }); await repo({ items: [] }); await repo({ url: '' });
  await db.run("UPDATE app_settings SET value = ? WHERE key = ?", JSON.stringify({ url, branch: 'main' }), `repo:${A}`); await call(amy, '/api/projects'); // 舊資料
  await db.run("UPDATE app_settings SET value = 'broken' WHERE key IN (?, ?)", `repo:${A}`, `dm:${A}`); await call(amy, '/api/projects');

  // ---------- 代號 ----------
  const { cardId } = await ok(lead, '/api/cards', 'POST', { project: A, title: 'Card', requestId: 'card', ownerId: amy.id });
  await call(admin, `/api/cards/${cardId}?brief=1`);
  for (const code of [undefined, '', 'A', 'ABCDEF', 'A1', 'sec', 'OLD', 'abc', 'ABC', 'XYZ', 'ABC']) await call(admin, project(A, 'code'), 'PUT', { code });
  await call(admin, project(B, 'code'), 'PUT', { code: 'XYZ' }); await call(lead, project(A, 'code'), 'PUT', { code: 'LEAD' });
  note('old card numbers', [(await call(admin, `/api/cards/${cardId}?brief=1`)).body.cardId]);
  await saved('codes'); outcomes('ok×7 INVALID_REQUEST×5 CODE_TAKEN×2 ok×4 CODE_TAKEN NOT_ADMIN ok');

  // ---------- 網址英文名 ----------
  for (const slug of [undefined, '', 'a', '-ab', 'a b', 'A_B!', '中文', 'x'.repeat(41), 'api', 'hub', 'secret', 'old', B, 'Good-Name', 'good-name', 'other', '']) await call(admin, project(A, 'slug'), 'PUT', { slug });
  await call(admin, project(secret), 'PATCH', { name: 'My App 2.0' }); await call(admin, project(secret, 'slug'), 'PUT', {}); await call(admin, project(B, 'slug'), 'PUT', { slug: 'my-app-2-0' });
  await call(admin, project(B, 'slug'), 'PUT', { slug: 'other' });
  await saved('slugs'); outcomes('ok×2 INVALID_SLUG×8 SLUG_TAKEN ok INVALID_SLUG ok×6 SLUG_TAKEN ok'); await lists();
  outcomes('ok×6 INVALID_TOKEN');
  console.log('project-settings-contract-test：全部通過');
} finally {
  await kit.close();
}
