// 每一支 API 收到不合格的內容都要回 4xx，不能是 500：不是物件的 JSON、NUL 字元、網址裡的 NUL。
// 路由是從程式列出來的，新加的 API 會自動檢查。用法：node scripts/bad-input-test.js
import assert from 'node:assert/strict';
import { Hono } from 'hono';

const routes = new Set(), { route } = Hono.prototype;
Hono.prototype.route = function (path, app) { for (const each of app.routes) if (each.method !== 'ALL') routes.add(`${each.method} ${each.path}`); return route.call(this, path, app); };
const { contractKit } = await import('./contract-kit.mjs');
const kit = await contractKit('bad-input', { flowFetch: async () => new Response('{}'), cloudFetch: async () => new Response('{}') });
const { error: log } = console; console.error = () => {};
try {
  const boss = await kit.signIn(await kit.person('Boss')), { id: project } = await kit.ok(boss, '/api/projects', 'POST', { name: '專案' }), bot = await kit.ai(boss, 'Bot', [project]);
  const made = await kit.ok(boss, '/api/cards', 'POST', { title: 'T', project, ownerId: boss.id, reason: 'r', next: 'n', requestId: 'c1' }), card = made.cardId ?? made.id, before = (await kit.db.get('SELECT COUNT(*) AS n FROM cards')).n;
  const fill = path => path.replace('/api/projects/:id', `/api/projects/${project}`).replace('/api/cards/:id', `/api/cards/${card}`).replace('/api/my-ais/:id', `/api/my-ais/${bot.id}`).replace(/:\w+/g, 'zzz').replaceAll('*', 'x');
  const send = async (who, method, url, body) => { const response = await kit.app(new Request(`http://localhost${url}`, { method, headers: { authorization: `Bearer ${who.token}`, 'content-type': 'application/json' }, body }), 'http://localhost'); return [response.status, response.headers.get('content-type')?.includes('json') ? (await response.json()).error : null]; };
  // 會改到自己登入或整個站的不打；它們用同一個讀取的函式
  const SKIP = /^DELETE|logout|\/leave$|rotate-code|reissue|\/disable$|force-stop|admin\/(demo|restore)|login-code/, problems = [];
  const write = [...routes].filter(each => !each.startsWith('GET ') && !SKIP.test(each)), read = [...routes].filter(each => each.startsWith('GET ') && each.includes(':'));
  assert.ok(write.length > 200 && read.length > 50, `列出的路由太少：${write.length}、${read.length}`);
  for (const each of write) { const [method, path] = each.split(' '); for (const who of [boss, bot]) for (const body of ['null', '[]', '"x"', '1', '{"text":"a\\u0000b"}']) { const [status, error] = await send(who, method, fill(path), body); if (status === 500) problems.push(`${each} ${who.name} ${body}：${error?.message}`); } }
  for (const each of read) { const [status, error] = await send(boss, 'GET', each.slice(4).replace(/:\w+/g, '%00').replaceAll('*', 'x')); if (status === 500) problems.push(`${each}：${error?.message}`); }
  assert.deepEqual(problems, []); assert.equal((await kit.db.get('SELECT COUNT(*) AS n FROM cards')).n, before, '沒有建出東西');
  // 說得清楚哪裡不對；字面上的 \u0000 不是 NUL，照收
  const post = (text, title = 'N') => send(boss, 'POST', '/api/cards', `{"project":"${project}","ownerId":"${boss.id}","next":"n","reason":"${text}","title":"${title}","requestId":"${title}"}`);
  assert.deepEqual([(await post('a\\u0000b'))[1].message, (await send(boss, 'POST', '/api/cards', '[]'))[1].message, (await send(boss, 'GET', '/api/messages?q=a%00b'))[1].message], ['內容不能有 NUL 字元（\\u0000）', '請求內容要是 JSON 物件', '網址不能有 NUL 字元']);
  assert.equal((await post('a\\\\u0000b', 'literal'))[0], 201); assert.equal((await kit.db.get("SELECT reason FROM cards WHERE title = 'literal'")).reason, 'a\\u0000b'); assert.equal((await post('a\\\\\\u0000b', 'odd'))[0], 400);
  console.log(`bad-input-test：全部通過（${write.length + read.length} 支 API）`);
} finally { console.error = log; await kit.close(); }
