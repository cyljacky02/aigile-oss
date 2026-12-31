// 裝置和配對碼：裝置叫什麼名字、清單、登出、配對碼幾分鐘有效、只能用一次、猜錯幾次全部作廢、同時猜。
// 用法：node scripts/device-contract-test.js
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { contractKit } from './contract-kit.mjs';

const A = '預設專案', MINUTE = 60_000, DAY = 86_400_000, PASS = 'correct horse';
const { now } = Date; let ahead = 0; Date.now = () => now() + ahead; const later = ms => { ahead += ms; };
const kit = await contractKit('device', { loginFailLimit: '100000' }), { db, call, ok, person, ai, note } = kit;
const said = ({ status, body }) => (status < 300 ? 'ok' : `${status} ${body.error.code}`), sha = text => createHash('sha256').update(text).digest('hex');
/** 每次換一個 IP，才不會先被 IP 的限制擋下 */
let ip = 0; const post = async (url, body, headers = {}) => { const response = await kit.app(new Request(`http://localhost${url}`, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': `10.0.${++ip >> 8}.${ip & 255}`, ...headers }, body: JSON.stringify(body) }), 'http://localhost'); return { status: response.status, body: await response.json() }; };
const pair = (code, headers) => post('/api/auth/pair', { code }, headers), newCode = async who => (await ok(who, '/api/devices/pair-code', 'POST', {})).code, on = (who, { body }) => ({ ...who, token: body.token });
const codes = async () => (await db.all('SELECT code, used_at, expires_at FROM pair_codes')).filter(({ used_at, expires_at }) => !used_at && expires_at > Date.now()).map(({ code }) => code), wrong = async () => { for (;;) { const code = String(Math.floor(Math.random() * 1e8)).padStart(8, '0'); if (!(await codes()).includes(code)) return code; } };

try {
  const boss = await kit.signIn(await person('Boss', [A])), amy = await person('Amy', [A]), ben = await person('Ben', [A]), bot = await ai(amy, 'Bot', [A]);
  // ---------- 名字：瀏覽器和系統 ----------
  const agents = { '': '其他', 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit Chrome/120.0 Safari/537': 'Chrome · Windows', 'Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537 Edg/120': 'Edge · Windows', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14) Version/17 Safari/605': 'Safari · Mac', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17 like Mac OS X) Version/17 Mobile Safari/604': 'Safari · iPhone', 'Mozilla/5.0 (iPad; CPU OS 17 like Mac OS X) Safari/604': 'Safari · iPad', 'Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile Safari/537': 'Chrome · Android', 'Mozilla/5.0 (X11; Linux x86_64; rv:120) Gecko Firefox/120': 'Firefox · Linux', 'Mozilla/5.0 (X11; Linux) Chrome/120 Safari/537 OPR/100': 'Opera · Linux', 'curl/8.0': '其他' };
  const nameOf = async ({ body }) => (await db.get('SELECT label FROM devices WHERE token_hash = ?', sha(body.token))).label; for (const [agent, label] of Object.entries(agents)) assert.equal(await nameOf(await pair(await newCode(amy), { 'user-agent': agent })), label, agent);
  await ok(amy, '/api/me/password', 'PUT', { username: 'amy1', newPassword: PASS }); const signed = agent => post('/api/auth/password', { username: 'amy1', password: PASS }, { 'user-agent': agent }); assert.deepEqual([await nameOf(await signed('Mozilla/5.0 (iPhone) Safari/604')), await nameOf(await signed('curl'))], ['帳號密碼登入 · Safari（iPhone）', '帳號密碼登入 · 其他']); await db.run('UPDATE devices SET revoked_at = 1 WHERE participant_id = ?', amy.id);

  // ---------- 清單、登出 ----------
  const phone = on(amy, await pair(await newCode(amy))); later(MINUTE); const laptop = on(amy, await pair(await newCode(amy))); const list = async who => (await ok(who, '/api/devices')).items, [newest, oldest] = await list(laptop); assert.deepEqual([newest.current, oldest.current, Object.keys(newest).toSorted()], [true, false, ['createdAt', 'current', 'id', 'label', 'lastUsedAt']]); assert.deepEqual((await list(amy)).map(({ current }) => current), [false, false], '用登入碼的不是任何一台'); const saved = await db.get('SELECT * FROM devices WHERE id = ?', newest.id); assert.equal(saved.token_hash, sha(laptop.token)); assert.equal(saved.expires_at - saved.created_at, 30 * DAY); assert.doesNotMatch(JSON.stringify(saved), new RegExp(laptop.token));
  assert.deepEqual([said(await call(bot, '/api/devices')), said(await call(bot, '/api/devices/x/logout', 'POST', {})), said(await call(bot, '/api/devices/pair-code', 'POST', {}))], ['403 FORBIDDEN', '403 FORBIDDEN', '403 FORBIDDEN']);
  const logOut = (who, id) => call(who, `/api/devices/${id}/logout`, 'POST', {}); assert.deepEqual([said(await logOut(ben, oldest.id)), said(await logOut(amy, 'nope'))], ['404 NOT_FOUND', '404 NOT_FOUND'], '不能登出別人的'); assert.deepEqual((await logOut(laptop, oldest.id)).body, { ok: true, current: false }); assert.deepEqual([said(await call(phone, '/api/me')), said(await logOut(laptop, oldest.id)), (await list(laptop)).length], ['401 INVALID_TOKEN', '404 NOT_FOUND', 1]); assert.deepEqual((await logOut(laptop, newest.id)).body, { ok: true, current: true }); assert.equal(said(await call(laptop, '/api/me')), '401 INVALID_TOKEN');
  const tablet = on(amy, await pair(await newCode(amy))), other = on(amy, await pair(await newCode(amy))); assert.deepEqual((await call(tablet, '/api/auth/logout', 'POST', {})).body, { ok: true }); assert.deepEqual([said(await call(tablet, '/api/me')), said(await call(other, '/api/me'))], ['401 INVALID_TOKEN', 'ok'], '只登出這台'); assert.deepEqual([said(await call(amy, '/api/auth/logout', 'POST', {})), said(await call(amy, '/api/me')), said(await call(bot, '/api/auth/logout', 'POST', {})), said(await call(bot, '/api/me'))], ['ok', 'ok', 'ok', 'ok'], '登入碼和 AI Token 不會因此失效'); await db.run('UPDATE devices SET expires_at = ? WHERE participant_id = ?', Date.now() - 1, amy.id); assert.deepEqual(await list(amy), [], '過期的不列');

  // ---------- 配對碼 ----------
  const made = await ok(amy, '/api/devices/pair-code', 'POST', {}); assert.match(made.code, /^\d{8}$/); assert.ok(Math.abs(Date.parse(made.expiresAt) - Date.now() - 5 * MINUTE) < 2000); const second = await newCode(amy); assert.deepEqual(await codes(), [second], '新的一產生，舊的就作廢'); assert.equal(said(await pair(made.code)), '400 LOGIN_FAILED');
  const joined = await pair(` ${second.slice(0, 4)}-${second.slice(4)} `); assert.deepEqual([joined.status, joined.body.participant.name], [200, 'Amy']); assert.match(joined.body.token, /^dv_/); assert.equal(said(await pair(second)), '400 LOGIN_FAILED', '只能用一次');
  const slow = await newCode(amy); later(4 * MINUTE + 50_000); const inTime = await newCode(ben); assert.equal(said(await pair(slow)), 'ok'); later(5 * MINUTE + 1000); assert.equal(said(await pair(inTime)), '400 LOGIN_FAILED'); const disabled = await newCode(ben); await db.run("UPDATE participants SET status = 'disabled' WHERE id = ?", ben.id); assert.equal(said(await pair(disabled)), '400 LOGIN_FAILED'); await db.run("UPDATE participants SET status = 'active' WHERE id = ?", ben.id);
  for (const bad of ['1234567', '123456789', '', null, 'abcdefgh']) assert.equal(said(await pair(bad)), '400 LOGIN_FAILED'); await db.run('DELETE FROM login_fails'); await pair('123'); assert.equal(await db.get("SELECT 1 AS x FROM login_fails WHERE username = '#pair'") ?? null, null, '不是八位數不算猜');

  // ---------- 猜錯五次，全部作廢 ----------
  const guesses = async () => (await db.get("SELECT count FROM login_fails WHERE username = '#pair'"))?.count ?? 0; let mine = await newCode(amy), hers = await newCode(ben); for (let i = 0; i < 4; i++) await pair(await wrong()); assert.deepEqual([await guesses(), (await codes()).length], [4, 2]); assert.equal(said(await pair(mine)), 'ok', '第五次是對的'); assert.equal(await guesses(), 4, '對的不算，但也不歸零'); await pair(await wrong()); assert.deepEqual([await codes(), await guesses()], [[], 0], '全部作廢，重新算'); assert.equal(said(await pair(hers)), '400 LOGIN_FAILED'); await db.run('DELETE FROM login_fails');
  // 隔五分鐘重新算
  hers = await newCode(ben); for (let i = 0; i < 4; i++) await pair(await wrong()); later(5 * MINUTE + 1000); hers = await newCode(ben); await pair(await wrong()); assert.deepEqual([await guesses(), await codes()], [1, [hers]]); await db.run('DELETE FROM login_fails');
  // 同時猜：對的混在後面也猜不到
  mine = await newCode(amy); const bad = await Promise.all(Array.from({ length: 9 }, wrong)), burst = await Promise.all([...bad, mine].map(code => pair(code))); assert.ok(burst.every(reply => said(reply) === '400 LOGIN_FAILED'), '第十個是對的，但已經作廢'); assert.deepEqual(await codes(), []);
  // 同一個碼同時用：只有一台成功
  await db.run('DELETE FROM login_fails'); mine = await newCode(amy); const both = (await Promise.all([pair(mine), pair(mine), pair(mine)])).map(said).toSorted(); assert.deepEqual(both, ['400 LOGIN_FAILED', '400 LOGIN_FAILED', 'ok']);
  // 用過、很舊的碼會清掉；別人還沒用的留著
  await db.run('DELETE FROM pair_codes'); await db.run('INSERT INTO pair_codes (code, participant_id, created_at, expires_at) VALUES (?, ?, 1, ?), (?, ?, 1, ?)', '00000001', ben.id, Date.now() - DAY - 1000, '00000002', ben.id, Date.now() - DAY + MINUTE); await newCode(amy); assert.deepEqual((await db.all("SELECT code FROM pair_codes WHERE participant_id = ?", ben.id)).map(({ code }) => code), ['00000002']);
  // 重設登入留下的提醒，登入後就清掉
  await db.run("INSERT INTO app_settings (key, value) VALUES (?, '1')", `relogin:${amy.id}`); await db.run('DELETE FROM login_fails'); await pair(await newCode(amy)); assert.equal(await db.get('SELECT 1 AS x FROM app_settings WHERE key = ?', `relogin:${amy.id}`) ?? null, null); note('login reply', Object.keys((await pair(await newCode(amy))).body).toSorted()); await ok(boss, '/api/me');
  console.log('device-contract-test：全部通過');
} finally { await kit.close(); }
