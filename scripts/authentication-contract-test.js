// 驗證身分：Token 怎麼帶、裝置、登入碼、AI Token 各什麼時候有效、舊的原文 Token、每分鐘次數上限、使用中自動展延、MCP 和一般 API 一樣。
// 用法：node scripts/authentication-contract-test.js
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createApp } from '../src/core.ts';
import { dbStorage } from '../src/storage-db.ts';
import { contractKit } from './contract-kit.mjs';
import { hashOf } from './test-token.js';

const A = '預設專案', MINUTE = 60_000, DAY = 86_400_000;
const { now } = Date; let ahead = 0; Date.now = () => now() + ahead; const later = ms => { ahead += ms; };
const kit = await contractKit('authentication'), { db, person, ai, note } = kit;
const server = (config = {}, wrapped = db) => { const app = createApp({ db: wrapped, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0', ...config } }); return async (headers, url = '/api/me', method = 'GET', body) => { const response = await app(new Request('http://localhost' + url, { method, headers: typeof headers === 'string' ? { authorization: `Bearer ${headers}` } : headers, body }), 'http://localhost'); const text = await response.text(); let json = null; try { json = JSON.parse(text); } catch { /* 不是 JSON */ } return { status: response.status, body: json, headers: response.headers }; }; };
const first = server();
/** 結果：成功是名字，失敗是狀態、代碼、訊息 */
const said = ({ status, body }) => (status < 300 ? body.name : `${status} ${body.error.code} ${body.error.message}`);
const row = ({ id }) => db.get('SELECT * FROM participants WHERE id = ?', id), set = ({ id }, changes) => db.run(`UPDATE participants SET ${Object.keys(changes).map(key => `${key} = ?`).join(', ')} WHERE id = ?`, ...Object.values(changes), id);

try {
  const boss = await person('Boss', [A]), code = boss.token; await kit.signIn(boss); const amy = await person('Amy', [A]), bot = await ai(amy, 'Bot', [A]);
  const device = await db.get("SELECT * FROM devices WHERE token_hash = ?", createHash('sha256').update(boss.token).digest('hex')), setDevice = changes => db.run(`UPDATE devices SET ${Object.keys(changes).map(key => `${key} = ?`).join(', ')} WHERE id = ?`, ...Object.values(changes), device.id), unknown = '401 INVALID_TOKEN Token 不存在、已重設或已撤銷', missing = '401 INVALID_TOKEN 缺少 Authorization: Bearer <token>';

  // ---------- 怎麼帶 ----------
  for (const headers of [{}, { authorization: '' }, { authorization: 'Bearer ' }, { authorization: 'Bearer    ' }, { authorization: amy.token }, { authorization: `bearer ${amy.token}` }, { authorization: `Basic ${amy.token}` }, { cookie: `token=${amy.token}` }]) assert.equal(said(await first(headers)), missing, JSON.stringify(headers));
  assert.equal(said(await first({}, `/api/me?token=${amy.token}`)), missing, '不收網址裡的'); assert.equal(said(await first({ authorization: `Bearer   ${amy.token}  ` })), 'Amy', '前後空白不算'); assert.equal(said(await first('nobody')), unknown); assert.equal((await first({}, '/api/health')).status, 200, '不用登入的照常');
  // ---------- 三種 Token ----------
  const kinds = {}; for (const [what, token] of [['device', boss.token], ['person code', amy.token], ['AI token', bot.token]]) { const { status, body } = await first(token); assert.equal(status, 200, what); kinds[what] = [body.name, body.authKind, body.loginProvider, body.deviceId === device.id]; } note('kinds', kinds); assert.deepEqual(kinds.device.slice(1), ['device', 'local', true]); assert.deepEqual(kinds['person code'].slice(1, 3), ['code', 'local']);
  // ---------- 資料庫只認雜湊 ----------
  const hash = (await row(amy)).token; assert.equal(hash, hashOf(amy.token)); assert.equal(said(await first(hash)), unknown, '拿雜湊本身登入不算'); await set(amy, { token: 'h:not-a-real-hash' }); assert.equal(said(await first('h:not-a-real-hash')), unknown);
  // 舊資料是原文：伺服器第一次收到請求就全部轉成雜湊；之後才冒出來的，用到時再轉
  await set(amy, { token: 'old plain token' }); await set(bot, { token: 'old AI token' }); assert.equal(said(await server()('old plain token')), 'Amy'); assert.deepEqual([(await row(amy)).token, (await row(bot)).token], [hashOf('old plain token'), hashOf('old AI token')]);
  await set(bot, { token: 'plain again' }); assert.equal(said(await first('plain again')), 'Bot'); assert.equal((await row(bot)).token, hashOf('plain again')); await set(amy, { token: hashOf(amy.token) }); await set(bot, { token: hashOf(bot.token) });

  // ---------- 什麼時候失效 ----------
  const loggedOut = '401 INVALID_TOKEN 這台裝置已登出，請重新配對或用登入碼登入'; assert.equal(said(await first('dv_nobody')), loggedOut); await setDevice({ revoked_at: Date.now() }); assert.equal(said(await first(boss.token)), loggedOut); await setDevice({ revoked_at: null, expires_at: Date.now() - 1 }); assert.equal(said(await first(boss.token)), '401 TOKEN_EXPIRED 這台裝置太久沒使用，登入已過期，請重新配對'); await setDevice({ expires_at: Date.now() + DAY }); assert.equal(said(await first(boss.token)), 'Boss');
  for (const status of ['disabled', 'deleted']) { await set(amy, { status }); assert.equal(said(await first(amy.token)), unknown); assert.equal(said(await first(bot.token)), '401 INVALID_TOKEN 所屬人類已離開群組', 'AI 跟著主人'); } await set(amy, { status: 'active' }); await set(bot, { status: 'disabled' }); assert.equal(said(await first(bot.token)), unknown); await set(bot, { status: 'active' }); assert.equal(said(await first(bot.token)), 'Bot');
  await set(boss, { status: 'disabled' }); assert.equal(said(await first(boss.token)), unknown, '裝置也跟著停用'); await set(boss, { status: 'active' });
  await set(bot, { token_expires_at: Date.now() - 1 }); assert.equal(said(await first(bot.token)), '401 TOKEN_EXPIRED Token 已過期，請所屬人類在網頁重新產生'); await set(bot, { token_expires_at: 0 }); assert.equal(said(await first(bot.token)), 'Bot', '0 是不過期'); await set(bot, { token_expires_at: Date.now() + DAY }); assert.equal(said(await first(bot.token)), 'Bot');
  await set(amy, { token_expires_at: Date.now() - DAY }); assert.equal(said(await first(amy.token)), 'Amy', '人的登入碼不過期');
  // 多種問題同時有：先說哪一個
  await set(amy, { status: 'disabled' }); await set(bot, { token_expires_at: 1 }); assert.match(said(await first(bot.token)), /所屬人類/); await set(amy, { status: 'active' }); await set(bot, { token_expires_at: Date.now() + DAY });
  // 公司帳號的裝置：這個站沒有設定公司登入
  await setDevice({ login_provider: 'directory' }); assert.equal(said(await first(boss.token)), '401 DIRECTORY_REAUTH_REQUIRED 公司登入須重新確認'); await setDevice({ login_provider: 'local' });

  // ---------- 使用中自動展延 ----------
  const read = async () => { const { last_used_at, expires_at } = await db.get('SELECT * FROM devices WHERE id = ?', device.id), { last_seen_at, token_expires_at } = await row(boss); return { last_used_at, expires_at, last_seen_at, token_expires_at }; }, used = async (token, headers = {}) => { const before = await read(); assert.equal((await first({ authorization: `Bearer ${token}`, ...headers })).status, 200); const after = await read(); return Object.keys(after).filter(key => after[key] !== before[key]); };
  later(2 * MINUTE); assert.deepEqual(await used(boss.token), ['last_used_at', 'expires_at', 'last_seen_at', 'token_expires_at']); const { last_used_at, expires_at, last_seen_at, token_expires_at } = await read(); assert.deepEqual([(expires_at - last_used_at) / DAY, (token_expires_at - last_seen_at) / DAY], [30, 30]);
  later(59_000); assert.deepEqual(await used(boss.token), []); later(2_000); assert.equal((await used(boss.token)).length, 4); later(4 * MINUTE); assert.deepEqual(await used(boss.token, { 'x-aigile-bg': '1' }), []); later(61_000); assert.equal((await used(boss.token, { 'x-aigile-bg': '1' })).length, 4);
  later(2 * MINUTE); await set(boss, { last_seen_at: Date.now() }); assert.deepEqual(await used(boss.token), ['last_used_at', 'expires_at'], '剛在別台裝置用過'); await db.run('UPDATE participants SET token = ? WHERE id = ?', hashOf(code), boss.id); later(2 * MINUTE); assert.deepEqual(await used(code), ['last_seen_at', 'token_expires_at'], '登入碼沒有裝置');
  const expiry = (await row(bot)).token_expires_at; later(MINUTE); await first(bot.token); assert.equal((await row(bot)).token_expires_at, expiry, 'AI 不展延'); assert.ok(Date.now() - (await row(bot)).last_seen_at < 5_000);
  assert.equal((await server({ humanTokenTtlHours: '2' })(boss.token)).status, 200); later(2 * MINUTE); await server({ humanTokenTtlHours: '2' })(boss.token); { const it = await read(); assert.deepEqual([it.expires_at - it.last_used_at, it.token_expires_at - it.last_seen_at], [7_200_000, 7_200_000]); } later(2 * MINUTE); await first(boss.token);

  // ---------- 每分鐘次數 ----------
  const three = server({ rateLimitPerMin: '3' }), tries = async (token, n, url) => { const got = []; for (let i = 0; i < n; i++) { const reply = await three(token, url); got.push(reply.status === 429 ? [reply.body.error.code, reply.body.error.message, reply.headers.get('retry-after') === String(reply.body.error.retryAfter ?? reply.headers.get('retry-after'))] : reply.status); } return got; }, limited = ['RATE_LIMITED', '請求頻率超過限制', true];
  assert.deepEqual(await tries(amy.token, 5), [200, 200, 200, limited, limited]); assert.deepEqual(await tries(boss.token, 1), [200], '每個人各自算'); assert.deepEqual(await tries(bot.token, 1), [200], 'AI 跟主人分開算'); later(20_000); const wait = Number((await three(amy.token)).headers.get('retry-after')); assert.ok(wait >= 38 && wait <= 40, String(wait)); later(41_000); assert.deepEqual(await tries(amy.token, 1), [200], '一分鐘後重新算');
  assert.deepEqual(await tries(amy.token, 3, '/api/cards/NOPE-1'), [404, 404, limited], '失敗的也算'); await db.run('UPDATE participants SET token = ? WHERE id = ?', hashOf(code), boss.id); later(61_000); assert.deepEqual([...await tries(boss.token, 2), ...await tries(code, 2)], [200, 200, 200, limited], '同一個人的裝置和登入碼一起算');
  await set(bot, { token_expires_at: 1 }); later(61_000); assert.deepEqual(await tries(bot.token, 4), [401, 401, 401, 401], '過期的不算次數'); await set(bot, { token_expires_at: Date.now() + DAY }); assert.deepEqual(await tries(bot.token, 1), [200]);
  const normal = server({ rateLimitPerMin: undefined }); let count = 0; later(61_000); while ((await normal(amy.token)).status === 200 && count < 200) count++; assert.equal(count, 120);
  // 超過次數就不寫在線時間
  later(61_000); await tries(bot.token, 3); await set(bot, { last_seen_at: 5 }); assert.deepEqual(await tries(bot.token, 1), [limited]); assert.equal((await row(bot)).last_seen_at, 5);

  // ---------- MCP ----------
  const mcp = async (token, method = 'POST') => { const { status, body } = await first({ ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' }, '/api/mcp', method, method === 'POST' ? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) : undefined); return [status, body?.error?.code ?? body?.result ?? null]; };
  later(61_000); assert.deepEqual([await mcp(null), await mcp('nobody'), await mcp(amy.token), await mcp(bot.token), await mcp(bot.token, 'GET')], [[401, 'INVALID_TOKEN'], [401, 'INVALID_TOKEN'], [403, 'FORBIDDEN'], [200, {}], [405, null]]);
  await set(bot, { token_expires_at: 1 }); assert.deepEqual(await mcp(bot.token), [401, 'TOKEN_EXPIRED']); await set(bot, { token_expires_at: 0 });
  console.log('authentication-contract-test：全部通過');
} finally { await kit.close(); }
