// 加入這個站：第一位、關閉註冊、群組密碼、次數限制、人機驗證、帳號密碼、名稱規則；預設管理員；訊息裡的密鑰檢查。
// 用法：node scripts/new-people-contract-test.js
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createApp } from '../src/core.ts';
import { tokenKey } from '../src/tokens.ts';
import { dbStorage } from '../src/storage-db.ts';
import { contractKit } from './contract-kit.mjs';

const A = '預設專案', B = '第二專案';
// 三個站各寫一份紀錄
const { CONTRACT_LOG } = process.env, logTo = part => { if (CONTRACT_LOG) process.env.CONTRACT_LOG = `${CONTRACT_LOG}.${part}`; };
const from = (ip, name = 'visitor') => ({ name, headers: { 'x-forwarded-for': `${ip}, 10.0.0.1` } });
const PEOPLE = "SELECT name, role, kind, status, projects, is_admin, platform_role, token LIKE 'h:%' AS hashed, token_expires_at > 0 AS expires, last_seen_at > 0 AS seen, length(code) AS code FROM participants ORDER BY rowid";

// ---------- 一般的加入 ----------
{
  logTo('join'); const kit = await contractKit('new-people', { joinLimitPerHour: '4' }), { db, call, ok, fails, note, outcomes } = kit;
  try {
    const join = (body, who = null) => call(who, '/api/join', 'POST', body);
    for (const body of [{}, { name: '' }, { name: 5 }, { name: 'a b' }, { name: 'a@b' }, { name: 'x'.repeat(41) }, { name: '所有人' }, { name: '平台通知' }]) await join(body);
    outcomes('INVALID_REQUEST×8');
    // 兩個人同時當第一位：只有一位是管理員
    const both = await Promise.all([join({ name: 'First', role: 'PO' }), join({ name: 'Second', role: 'x'.repeat(40) })]); assert.deepEqual(both.map(({ status }) => status), [201, 201]);
    assert.deepEqual((await db.all('SELECT is_admin, platform_role, projects FROM participants ORDER BY is_admin DESC')).map(row => [row.is_admin, row.platform_role, row.projects]), [[1, 'admin', `${A},${B}`], [0, 'none', '']]);
    const boss = { name: 'boss', token: both.find(({ body }) => body.participant.isAdmin).body.token };
    // 名稱：在每個專案都有的人占用；只在某個專案的不算
    await db.run('UPDATE participants SET projects = ? WHERE is_admin = 0', A);
    const [{ name: adminName }] = await db.all('SELECT name FROM participants WHERE is_admin = 1'), other = adminName === 'First' ? 'Second' : 'First';
    kit.outcomes('ok×2'); await fails(409, 'NAME_TAKEN', null, '/api/join', 'POST', { name: adminName }); await ok(null, '/api/join', 'POST', { name: ` ${other} ` });
    // 停用的人不占名字
    await db.run("INSERT INTO participants (id, kind, name, code, token, status, projects, created_at, updated_at) VALUES ('p_gone', 'human', 'Gone', 'GONE', 'h:gone', 'disabled', ?, 'x', 'x')", `${A},${B}`); await ok(null, '/api/join', 'POST', { name: 'Gone' });
    // 帳號密碼
    for (const more of [{ username: 'amy-lee' }, { username: 'admin', password: 'pass-word-1' }, { username: 'a', password: 'pass-word-1' }, { username: 'amy-lee', password: 'x' }, { username: 'amy-lee', password: 'pass-word-1', passwordAgain: 'other' }, { username: 'amy-lee', password: 'pass-word-1', passwordAgain: 'pass-word-1' }]) await join({ name: 'Amy', ...more });
    await join({ name: 'Amy2', username: 'AMY-LEE', password: 'pass-word-1' }); // 帳號被用掉
    // 兩個人同時搶同一個帳號：後到的整個不算，不留下沒有帳號的人
    const race = await Promise.all([join({ name: 'Race1', username: 'race', password: 'pass-word-1' }), join({ name: 'Race2', username: 'race', password: 'pass-word-1' })]); assert.deepEqual(race.map(({ status }) => status).sort(), [201, 409]);
    assert.equal(Number((await db.get("SELECT COUNT(*) AS n FROM participants WHERE name IN ('Race1', 'Race2')")).n), 1);
    note('credentials', await db.all('SELECT p.name IN (\'Race1\', \'Race2\') AS race, c.username FROM credentials c JOIN participants p ON p.id = c.participant_id ORDER BY c.username'));
    note('people', (await db.all(PEOPLE)).map(({ name, ...row }) => ({ ...row, name: /First|Second|Race/.test(name) ? '<raced>' : name })).slice(2));
    // 同一個 IP 一小時只能註冊幾個
    for (const name of ['N1', 'N2', 'N3', 'N4', 'N5']) await join({ name }, from('1.1.1.1')); await join({ name: 'bad name' }, from('2.2.2.2')); await join({ name: 'N6' }, from('2.2.2.2')); await join({ name: 'N7' });
    assert.ok((await join({ name: 'N8' }, from('1.1.1.1'))).body.error.retryAfter ?? true);
    // 關掉註冊
    await kit.signIn(boss); await ok(boss, '/api/group/settings', 'PUT', { openJoin: false }); await fails(403, 'JOIN_CLOSED', null, '/api/join', 'POST', { name: 'Late' });
    // 群組密碼：沒填不算猜錯，錯 10 次就要等
    await ok(boss, '/api/group/settings', 'PUT', { openJoin: true, roomCode: 'open-sesame' });
    for (const roomCode of [undefined, ' ', ...Array(10).fill('wrong'), 'open-sesame']) await join({ name: 'Guess', roomCode }, from('3.3.3.3'));
    await join({ name: 'Guess', roomCode: 'open-sesame' }, from('4.4.4.4'));
    outcomes('NAME_TAKEN ok×2 INVALID_REQUEST×5 ok USERNAME_TAKEN ok USERNAME_TAKEN ok×4 TOO_MANY_SIGNUPS INVALID_REQUEST ok×2 TOO_MANY_SIGNUPS ok JOIN_CLOSED ok ROOM_CODE_REQUIRED×2 FORBIDDEN×10 TOO_MANY_ATTEMPTS ok');

    // ---------- 密鑰檢查 ----------
    await ok(boss, '/api/group/settings', 'PUT', { roomCode: '' }); const bot = await kit.ai(boss, 'Bot', [A]), human = await kit.person('Human', [A]), plain = 'P'.repeat(43);
    await db.run("INSERT INTO launchers (id, owner_id, name, token_hash, created_at) VALUES ('ln_1', 'x', 'x', ?, 1)", (await tokenKey('lk_' + 'L'.repeat(43))).slice(2));
    await db.run("INSERT INTO participants (id, kind, name, code, token, created_at, updated_at) VALUES ('p_old', 'human', 'Old', 'OLDX', ?, 'x', 'x')", plain); // 還沒轉成雜湊的舊資料
    let n = 0; const say = text => call(boss, '/api/messages', 'POST', { project: A, requestId: `s${++n}`, text });
    const secrets = { link: 'see /api/setup/p_abc.ABCDEFGHIJKLMNOPQRST', ai: `T=${bot.token}`, human: human.token, device: `(${boss.token})`, launcher: `lk_${'L'.repeat(43)}`, old: plain, late: `${Array.from({ length: 19 }, (_, i) => String(i).padStart(2, '0') + 'z'.repeat(34)).join(' ')} ${bot.token}` };
    const harmless = { hash: 'a'.repeat(64), short: 'x'.repeat(31), long: 'x'.repeat(70), glued: `x${bot.token}`, format: '/api/setup/<id>.<secret>', device: `dv_${'q'.repeat(43)}`, launcher: `lk_${'q'.repeat(43)}`, twentyfirst: `${Array.from({ length: 20 }, (_, i) => String(i).padStart(2, '0') + 'z'.repeat(34)).join(' ')} ${bot.token}` };
    for (const text of Object.values(secrets)) await say(text);
    outcomes('ok×3 SECRET_IN_TEXT×7'); for (const text of Object.values(harmless)) await say(text); outcomes('ok×8');
    note('blocked', Object.keys(secrets));
  } finally { await kit.close(); }
}

// ---------- 人機驗證 ----------
{
  logTo('captcha'); const seen = []; let answer = '{"success":true}';
  const server = createServer((req, res) => { let text = ''; req.on('data', part => { text += part; }).on('end', () => { seen.push(Object.fromEntries(new URLSearchParams(text))); res.end(answer); }); }); await new Promise(done => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${server.address().port}`, kit = await contractKit('new-people-captcha', { turnstileSiteKey: 'site', turnstileSecret: 'secret', turnstileVerifyUrl: url, roomCode: 'env-code' });
  const join = (body, who = from('5.5.5.5')) => kit.call(who, '/api/join', 'POST', body);
  try {
    await join({ name: 'A', roomCode: 'env-code' }); await join({ name: 'A', turnstileToken: 't'.repeat(3000), roomCode: 'wrong' }); await join({ name: 'A', turnstileToken: 't', roomCode: 'env-code' });
    answer = '{"success":false}'; await join({ name: 'B', turnstileToken: 't', roomCode: 'env-code' }); answer = 'broken'; await join({ name: 'B', turnstileToken: 't', roomCode: 'env-code' }); server.close(); server.closeAllConnections(); await join({ name: 'B', turnstileToken: 't', roomCode: 'env-code' });
    assert.deepEqual(seen.map(item => [item.secret, item.response.length, item.remoteip]), [['secret', 2048, '5.5.5.5'], ...Array(3).fill(['secret', 1, '5.5.5.5'])]);
    kit.outcomes('CAPTCHA_REQUIRED FORBIDDEN ok CAPTCHA_FAILED CAPTCHA_UNAVAILABLE×2');
  } finally { server.close(); await kit.close(); }
}

// ---------- 預設管理員 ----------
{
  logTo('default'); const config = { defaultAdmin: '1', adminPassword: 'first-pass-1', openJoin: '1', rateLimitPerMin: '100000' }, kit = await contractKit('new-people-default', config), { db } = kit;
  try {
    // 好幾台伺服器同時啟動，每台同時有好幾個請求：只建一位
    const apps = [1, 2, 3, 4].map(() => createApp({ db, storage: dbStorage(db), docText: '', config }));
    const login = (app, body) => app(new Request('http://localhost/api/auth/password', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), 'http://localhost');
    const first = await Promise.all(apps.flatMap(app => [login(app, { username: 'admin', password: 'first-pass-1' }), app(new Request('http://localhost/api/health'), 'http://localhost'), app(new Request('http://localhost/api/health'), 'http://localhost')]));
    assert.deepEqual([...new Set(first.map(({ status }) => status))], [200]);
    kit.note('default admin', { people: await db.all(PEOPLE), credentials: await db.all('SELECT username FROM credentials'), settings: await db.all("SELECT split_part(key, ':', 1) AS key, value FROM app_settings WHERE key LIKE 'must_change_cred:%' OR key IN ('setup_wizard', 'first_human_lock') ORDER BY 1") });
    assert.equal(Number((await db.get("SELECT COUNT(*) AS n FROM participants WHERE kind = 'human'")).n), 1);
    // 第一次登入要先改帳號和密碼
    assert.equal(Number((await db.get("SELECT COUNT(*) AS n FROM app_settings s JOIN participants p ON s.key = 'must_change_cred:' || p.id")).n), 1);
    // 已經有人就不建；最後一位停用了也不會再建出第二個 admin 帳號
    await db.run("UPDATE participants SET status = 'disabled'"); const again = createApp({ db, storage: dbStorage(db), docText: '', config });
    const { status, body } = await again(new Request('http://localhost/api/health'), 'http://localhost').then(async response => ({ status: response.status, body: await response.json() })); kit.note('admin account already used', { status, code: body.error?.code, people: Number((await db.get('SELECT COUNT(*) AS n FROM participants')).n) });
  } finally { await kit.close(); }
}
console.log('new-people-contract-test：全部通過');
