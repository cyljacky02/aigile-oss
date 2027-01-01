// 本機啟動器（src/launcher-*.ts）：誰能叫哪一支、配對碼、猜錯的限制、每一筆啟動從建立到結束、資料夾登記和取消、選資料夾、停止視窗、
// 輪詢和即時通道、多久過期、清掉什麼、哪些東西只存雜湊。只測伺服器，不開瀏覽器也不跑啟動器程式。
// 標「現況」的是看起來怪、但搬的時候要先照舊的行為。腳本工作的領取和回報在 flow-scripts.ts，這裡只測輪詢有沒有帶到。
// 用法：node scripts/launcher-contract-test.js
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createApp } from '../src/core.ts';
import { createLiveHub } from '../src/messages/live.ts';
import { dbStorage } from '../src/storage-db.ts';
import { contractKit } from './contract-kit.mjs';
import { testToken } from './test-token.js';

const A = '預設專案', SECOND = 1000, MINUTE = 60_000, DAY = 86_400_000, HOME = 'D:/work';
// 時鐘停住，只有 later() 會動，才測得到剛好到期的那一刻
let clock = Date.now(); Date.now = () => clock; const later = ms => { clock += ms; };
const kit = await contractKit('launcher', { peopleCheckMs: '1', authFailLimit: '100000' }), { db, call, ok, person, ai, note } = kit;
const said = ({ status, body }) => (status < 300 ? 'ok' : `${status} ${body.error.code}`), sha = text => createHash('sha256').update(text).digest('hex');
const all = async calls => { const answers = []; for (const one of calls) answers.push(said(await one())); return answers; };
const refresh = async () => { later(10); await db.run("UPDATE app_settings SET value = value || 'x' WHERE key IN ('people_ver', 'projects_ver')"); };
const setting = async key => (await db.get('SELECT value FROM app_settings WHERE key = ?', key))?.value ?? null;
const count = async (table, where = '1 = 1', ...args) => (await db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, ...args)).n;

// ---------- 配對 ----------
let ip = 0; const nextIp = () => `10.1.${++ip >> 8}.${ip & 255}`;
const newOtp = async who => (await ok(who, '/api/launcher/otp', 'POST')).otp;
const usePair = (body, from = nextIp()) => call({ name: 'computer', headers: { 'cf-connecting-ip': from } }, '/api/launcher/pair', 'POST', { workspace: HOME, ...body });
const CAPABLE = { 'x-aigile-local-consent': '1' };
/** 配好的一台電腦，可以直接拿來 call */
const pair = async (who, body = {}) => {
  const answer = await usePair({ otp: await newOtp(who), name: 'PC', platform: 'win32', folderControl: 1, ...body });
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  return { name: 'PC', id: answer.body.launcherId, token: answer.body.token, generation: answer.body.generation, headers: CAPABLE, reply: answer.body };
};
const poll = pc => ok(pc, '/api/launcher/poll');
const state = who => ok(who, '/api/launcher');

// ---------- 啟動 ----------
const launch = (who, bot, body = {}) => { later(1); return call(who, `/api/my-ais/${bot.id}/launch`, 'POST', body); };
const launched = async (who, bot, pc, body = {}) => {
  const answer = await launch(who, bot, { launcherId: pc.id, folder: HOME, tool: 'codex', ...body });
  assert.equal(said(answer), 'ok', JSON.stringify(answer.body));
  return answer.body.job.id;
};
const step = (pc, id, name, body = {}) => call(pc, `/api/launcher/jobs/${id}/${name}`, 'POST', body);
const claim = (pc, id) => step(pc, id, 'approval/claim'), accept = (pc, id, generation = pc.generation) => step(pc, id, 'approval/accept', { generation });
/** 回的是文字，裡面有 Token 自己一行，kit 的紀錄處理不了，所以自己送、去掉 Token 再記 */
const setup = async (pc, id, folder = HOME, more = {}) => {
  const response = await kit.app(new Request(`http://localhost/api/launcher/jobs/${id}/setup`, { method: 'POST', headers: { authorization: `Bearer ${pc.token}` }, body: JSON.stringify({ folder, ...more }) }), 'http://localhost'), text = await response.text();
  note('setup', [response.status, text.replace(/(tt_)?[\w-]{32,}/g, '<token>').replaceAll('\n', ' ')]);
  if (response.status === 200) assert.deepEqual([response.headers.get('content-type'), response.headers.get('cache-control')], ['text/plain; charset=utf-8', 'no-store']);
  return { status: response.status, body: response.status === 200 ? text : JSON.parse(text) };
};
const ack = (pc, id, status = 'opened', detail) => step(pc, id, 'ack', { status, detail });
const session = (pc, id, key, closed) => step(pc, id, 'session', { key, closed }), close = (pc, id) => step(pc, id, 'closed');
const cancel = (who, bot, id) => call(who, `/api/my-ais/${bot.id}/launch/${id}`, 'DELETE');
const stop = (who, bot, jobIds, action) => call(who, `/api/my-ais/${bot.id}/stop`, 'POST', { jobIds, action });
const row = id => db.get('SELECT * FROM launcher_jobs WHERE id = ?', id);
const statusOf = async (who, id) => { const { status, detail } = await ok(who, `/api/launcher/jobs/${id}`); return [status, detail]; };
/** 拿設定會換掉 AI 的 Token；要用它的身分呼叫之前換一組知道的 */
const renew = async who => { who.token = await testToken(db, who.id); await db.run('UPDATE participants SET token_expires_at = ? WHERE id = ?', clock + 30 * DAY, who.id); await refresh(); };
const KEY = letter => letter.repeat(64);
/** 走完整個流程，開好一個視窗。key：視窗的金鑰，沒給就是舊版啟動器開的 */
const opened = async (who, bot, pc, key, body = {}) => {
  const id = await launched(who, bot, pc, body), folder = body.folder ?? HOME;
  const { generation } = await db.get('SELECT generation FROM launcher_folders WHERE launcher_id = ? AND folder = ?', pc.id, folder);
  assert.deepEqual(await all([() => claim(pc, id), () => accept(pc, id, generation), () => ack(pc, id), () => setup(pc, id, folder)]), ['ok', 'ok', 'ok', 'ok']);
  if (key) assert.deepEqual((await session(pc, id, key)).body, { stop: false });
  return id;
};
/** 啟動器的每張表，用來確認被拒絕的請求什麼都沒改 */
const TABLES = ['launchers', 'launcher_regs', 'launcher_jobs', 'launcher_folders', 'launcher_folder_removals', 'launcher_pair_codes', 'launcher_pair_workspaces', 'launcher_pair_failures'];
const snapshot = async () => Object.fromEntries([...await Promise.all(TABLES.map(async table => [table, (await db.all(`SELECT * FROM ${table}`)).map(each => JSON.stringify(each)).toSorted()])), ['settings', (await db.all("SELECT key, value FROM app_settings WHERE key LIKE 'launcher%' ORDER BY key")).map(each => JSON.stringify(each))]]);

const { error: printError } = console;
try {
  const boss = await kit.signIn(await person('Boss', [A])), amy = await person('Amy', [A]), ben = await person('Ben', [A]), carl = await person('Carl', [A]);
  const bot = await ai(amy, 'Bot', [A]), bot2 = await ai(amy, 'Bot2', [A]), bens = await ai(ben, 'BenBot', [A]), carls = await ai(carl, 'CarlBot', [A]);

  // ==================== 配對碼 ====================
  const issued = await ok(amy, '/api/launcher/otp', 'POST');
  assert.deepEqual(Object.keys(issued).toSorted(), ['expiresAt', 'otp']); assert.match(issued.otp, /^[A-HJKMNP-Z2-9]{8}$/); assert.equal(Date.parse(issued.expiresAt) - clock, 10 * MINUTE);
  assert.deepEqual(await db.get('SELECT * FROM launcher_pair_codes'), { code: sha(issued.otp), owner_id: amy.id, created_at: clock, expires_at: clock + 10 * MINUTE, ai_id: null, tool: null, browser_hash: null, used_at: null }, '只存雜湊');
  const otpStatus = (who, otp) => call(who, '/api/launcher/otp/status', 'POST', { otp });
  assert.deepEqual((await otpStatus(amy, issued.otp)).body, { used: false, expired: false });
  assert.deepEqual(await all([() => otpStatus(ben, issued.otp), () => otpStatus(boss, issued.otp), () => otpStatus(amy, 'AAAAAAAA'), () => otpStatus(amy, issued.otp.toLowerCase()), () => otpStatus(amy, 5), () => otpStatus(amy)]), Array(6).fill('404 NOT_FOUND'), '別人的、沒有的、格式不對的都是找不到；查的時候小寫不算');
  // 新的碼不會讓舊的失效；資料夾不對先擋，不算猜錯
  const another = await newOtp(amy);
  for (const workspace of ['', '  ', 5, null, 'x'.repeat(501)]) assert.equal(said(await usePair({ otp: 'wrong', workspace })), '400 INVALID_REQUEST');
  assert.equal(await count('launcher_pair_failures'), 0);
  const first = await usePair({ otp: ` ${issued.otp.toLowerCase()} `, name: ` ${'n'.repeat(90)} `, platform: 'p'.repeat(40), workspace: HOME });
  assert.equal(first.status, 201); assert.deepEqual(Object.keys(first.body).toSorted(), ['base', 'generation', 'launcherId', 'name', 'ownerName', 'token']);
  assert.deepEqual([first.body.base, first.body.name, first.body.ownerName], ['http://localhost', 'n'.repeat(80), 'Amy']); assert.match(first.body.token, /^lk_[\w-]{43}$/); assert.match(first.body.generation, /^old_/, '沒說支援 folderControl 的是舊版');
  assert.deepEqual(await db.get('SELECT * FROM launchers'), { id: first.body.launcherId, owner_id: amy.id, name: 'n'.repeat(80), platform: 'p'.repeat(32), token_hash: sha(first.body.token), created_at: clock, last_seen_at: clock, machine_hash: null, revoked_at: null });
  assert.deepEqual((await otpStatus(amy, issued.otp)).body, { used: true, launcherId: first.body.launcherId, name: 'n'.repeat(80), platform: 'p'.repeat(32), folder: HOME }, '回應沒有金鑰');
  assert.equal(said(await usePair({ otp: issued.otp })), '400 INVALID_PAIR_CODE', '只能用一次'); assert.equal((await usePair({ otp: another })).body.name, '我的電腦', '沒給名稱');
  // 舊流程留下的碼（綁瀏覽器的）不能拿來配對
  const legacy = await newOtp(amy); await db.run("UPDATE launcher_pair_codes SET browser_hash = 'x' WHERE code = ?", sha(legacy)); assert.equal(said(await usePair({ otp: legacy })), '400 INVALID_PAIR_CODE');
  // 剛好十分鐘就過期；過期的說得出來
  const [slow, late] = [await newOtp(amy), await newOtp(amy)]; later(10 * MINUTE - 1); assert.equal((await usePair({ otp: slow })).status, 201); later(1);
  assert.equal(said(await usePair({ otp: late })), '400 INVALID_PAIR_CODE'); assert.deepEqual((await otpStatus(amy, late)).body, { used: false, expired: true });
  // 配上哪台只記十分鐘，下一次有人配對時清掉；碼本身過期一天後，下一次發碼時清掉
  later(10 * MINUTE); assert.equal((await otpStatus(amy, slow)).body.folder, HOME, '還沒有人配對，紀錄還在'); await usePair({ otp: await newOtp(ben) });
  assert.deepEqual((await otpStatus(amy, slow)).body, { used: true, launcherId: null, name: '', platform: '', folder: '' });
  await db.run('DELETE FROM launcher_pair_codes'); await newOtp(ben); later(10 * MINUTE + DAY); await newOtp(amy); assert.equal(await count('launcher_pair_codes'), 2, '剛好一天還留著'); later(1); await newOtp(amy); assert.deepEqual((await db.all('SELECT owner_id FROM launcher_pair_codes')).map(each => each.owner_id), [amy.id, amy.id], '別人的也一起清');
  // 三台同時用一個碼：一台成功，只多一台
  const shared = await newOtp(amy), before = await count('launchers');
  assert.deepEqual((await Promise.all([1, 2, 3].map(() => usePair({ otp: shared })))).map(said).toSorted(), ['400 INVALID_PAIR_CODE', '400 INVALID_PAIR_CODE', 'ok']); assert.equal(await count('launchers'), before + 1);

  // ---------- 猜錯 ----------
  const reset = async () => { await db.run('DELETE FROM launcher_pair_failures'); await db.run("DELETE FROM login_fails WHERE username LIKE 'launcher-pair:%'"); };
  await reset(); const wrong = (from, otp = 'AAAAAAAA') => usePair({ otp }, from), good = await newOtp(amy);
  assert.deepEqual(await all([() => wrong('1.1.1.1'), () => wrong('1.1.1.1', '短'), () => wrong('1.1.1.1', 'IIIIIIII'), () => wrong('1.1.1.1', null)]), Array(4).fill('400 INVALID_PAIR_CODE'), '格式不對的也算');
  const locked = await wrong('1.1.1.1'); assert.deepEqual([said(locked), locked.body.error.message], ['429 PAIR_RATE_LIMIT', '請在 600 秒後再試'], '第五次就鎖十分鐘');
  assert.deepEqual([said(await usePair({ otp: good }, '1.1.1.1')), said(await usePair({ otp: good, workspace: '' }, '1.1.1.1')), (await otpStatus(amy, good)).body.used], ['429 PAIR_RATE_LIMIT', '400 INVALID_REQUEST', false], '對的碼也擋，但沒用掉；資料夾先檢查');
  assert.equal(await count('launcher_pair_failures'), 5, '鎖住時不再累計'); assert.ok((await db.all('SELECT ip_key FROM launcher_pair_failures')).every(each => each.ip_key === `launcher-pair:${sha('1.1.1.1')}`), 'IP 只存雜湊');
  assert.equal((await usePair({ otp: good }, '2.2.2.2')).status, 201, '別的 IP 不受影響');
  later(10 * MINUTE - 1); assert.deepEqual([said(await wrong('1.1.1.1')), (await wrong('1.1.1.1')).body.error.message], ['429 PAIR_RATE_LIMIT', '請在 1 秒後再試']); later(1); assert.equal(said(await wrong('1.1.1.1')), '400 INVALID_PAIR_CODE'); assert.equal(await count('launcher_pair_failures'), 1, '十分鐘前的清掉，重新算');
  // 配對成功不會把次數歸零
  await reset(); for (let i = 0; i < 4; i++) await wrong('3.3.3.3'); assert.equal((await usePair({ otp: await newOtp(amy) }, '3.3.3.3')).status, 201); assert.equal(said(await wrong('3.3.3.3')), '429 PAIR_RATE_LIMIT');
  // 同時猜八次：一樣只有四次有答案
  await reset(); assert.deepEqual((await Promise.all(Array.from({ length: 8 }, () => wrong('4.4.4.4')))).map(said).toSorted(), [...Array(4).fill('400 INVALID_PAIR_CODE'), ...Array(4).fill('429 PAIR_RATE_LIMIT')]);
  // 全部加起來五十一次：大家都鎖住，管理員看得到
  await reset(); const alert = who => call(who, '/api/admin/launcher-pair-alert'); assert.deepEqual((await alert(boss)).body, { alert: null });
  for (let i = 0; i < 50; i++) await db.run('INSERT INTO launcher_pair_failures (ip_key, failed_at) VALUES (?, ?)', `launcher-pair:x${i % 20}`, clock - 10 * MINUTE + 1); assert.equal(said(await wrong('5.5.5.5')), '429 PAIR_RATE_LIMIT', '第五十一次');
  const waiting = await newOtp(amy); assert.equal(said(await usePair({ otp: waiting }, '6.6.6.6')), '429 PAIR_RATE_LIMIT', '沒猜錯過的 IP 也擋'); assert.deepEqual((await alert(boss)).body, { alert: { until: clock + 10 * MINUTE, failures: 51, sources: 21 } });
  assert.deepEqual(await all([() => alert(amy), () => alert(bot), () => alert(null)]), ['403 NOT_ADMIN', '403 NOT_ADMIN', '401 INVALID_TOKEN']); later(10 * MINUTE); assert.deepEqual((await alert(boss)).body, { alert: null }); await reset();
  for (let i = 0; i < 49; i++) await db.run('INSERT INTO launcher_pair_failures (ip_key, failed_at) VALUES (?, ?)', 'launcher-pair:x', clock); assert.equal(said(await wrong('5.5.5.5')), '400 INVALID_PAIR_CODE', '五十次還不鎖'); await reset();

  // ---------- 重新配對：帶舊金鑰、同一台電腦 ----------
  await db.run('DELETE FROM launchers'); await db.run('DELETE FROM launcher_folders'); const machine = KEY('a'), pc = await pair(amy, { machine });
  assert.match(pc.generation, /^gen_/); await db.run("UPDATE launchers SET name = 'Desk' WHERE id = ?", pc.id);
  const again = await pair(amy, { deviceToken: pc.token, name: 'other' }); assert.deepEqual([again.id, again.token, again.reply.name, again.generation], [pc.id, pc.token, 'Desk', pc.generation], '同一台、同一把金鑰、名稱不變、資料夾登記不變');
  const upgraded = await pair(amy, { deviceToken: pc.token, folderControl: 0 }); assert.match(upgraded.generation, /^old_/, '種類不同才換登記編號'); pc.generation = (await pair(amy, { deviceToken: pc.token })).generation; assert.match(pc.generation, /^gen_/);
  const benPc = await pair(ben, { deviceToken: pc.token, machine }); assert.ok(benPc.id !== pc.id && benPc.token !== pc.token, '別人的金鑰、別人的電腦都不沿用');
  const twin = await pair(amy, { machine }); assert.notEqual(twin.id, pc.id, '在線的不沿用'); await db.run('DELETE FROM launchers WHERE id = ?', twin.id);
  later(90 * SECOND - 1); const stillOn = await pair(amy, { machine }); assert.notEqual(stillOn.id, pc.id); await db.run('DELETE FROM launchers WHERE id = ?', stillOn.id); later(1);
  const moved = await pair(amy, { machine }); assert.equal(moved.id, pc.id, '九十秒沒連線就沿用'); assert.equal(said(await call(pc, '/api/launcher/me')), '401 LAUNCHER_DISABLED', '舊金鑰失效'); pc.token = moved.token;

  // ==================== 誰能叫 ====================
  const revoked = await pair(amy); await ok(amy, `/api/launchers/${revoked.id}/disable`, 'POST'); await poll(pc); await poll(benPc);
  const id = await launched(amy, bot, pc), unknown = { name: 'unknown', token: 'lk_unknown' }, unregister = (folder, generation, more = {}) => ({ folder, generation, confirmedAiIds: [], ...more });
  // 停用的人：用真的停用流程
  const carlPc = await pair(carl), carlOtp = await newOtp(carl); await poll(carlPc); const carlJob = await launched(carl, carls, carlPc); await claim(carlPc, carlJob); await accept(carlPc, carlJob);
  await kit.signIn(boss); await ok(boss, `/api/participants/${carl.id}/disable`, 'POST', {}); await refresh();
  const web = { // 路徑 → 別人（包括管理員）會看到什麼
    'GET /api/launcher': ['ok'], 'POST /api/launcher/otp': ['ok'], 'POST /api/launcher/otp/status': ['404 NOT_FOUND', { otp: good }],
    [`GET /api/launchers/${pc.id}/folder-removals/rem_x`]: ['404 NOT_FOUND'], [`POST /api/launchers/${pc.id}/folder-removals/rem_x/withdraw`]: ['404 NOT_FOUND'],
    [`POST /api/launchers/${pc.id}/unregister-folder`]: ['404 NOT_FOUND', unregister(HOME, pc.generation)], [`PATCH /api/launchers/${pc.id}`]: ['404 NOT_FOUND', { name: 'x' }], [`POST /api/launchers/${pc.id}/disable`]: ['404 NOT_FOUND'],
    [`POST /api/my-ais/${bot.id}/launch`]: ['403 FORBIDDEN', { launcherId: pc.id, folder: HOME, tool: 'codex' }], [`DELETE /api/my-ais/${bot.id}/launch/${id}`]: ['404 NOT_FOUND'], [`POST /api/my-ais/${bot.id}/stop`]: ['403 FORBIDDEN', { jobIds: [id], action: 'now' }], [`DELETE /api/my-ais/${bot.id}/launcher`]: ['404 NOT_FOUND'],
    [`GET /api/launcher/jobs/${id}`]: ['404 NOT_FOUND'], [`POST /api/launchers/${pc.id}/folder-request`]: ['404 NOT_FOUND'], [`GET /api/launchers/${pc.id}/folder-request`]: ['404 NOT_FOUND'],
  };
  const device = { 'GET /api/launcher/me': null, 'POST /api/launcher/folders': null, 'POST /api/launcher/removals/rem_x/ack': '404 NOT_FOUND', 'POST /api/launcher/upgrade-status': null, 'POST /api/launcher/folder-request/lfr_x/claim': '409 REQUEST_EXPIRED', 'POST /api/launcher/folder-request/lfr_x/result': '409 REQUEST_EXPIRED', 'GET /api/launcher/poll': null, 'GET /api/launcher/events': null,
    [`POST /api/launcher/jobs/${id}/setup`]: '410 SETUP_UNAVAILABLE', [`POST /api/launcher/jobs/${id}/approval/claim`]: '409 REQUEST_EXPIRED', [`POST /api/launcher/jobs/${id}/approval/accept`]: '409 REQUEST_EXPIRED', [`POST /api/launcher/jobs/${id}/session`]: '409 SESSION_CHANGED', [`POST /api/launcher/jobs/${id}/closed`]: '404 NOT_FOUND', [`POST /api/launcher/jobs/${id}/ack`]: '404 NOT_FOUND' };
  const ask = (who, route, body) => { const [method, url] = route.split(' '); return call(who, url, method, body); };
  let was = await snapshot();
  for (const [route, [theirs, body]] of Object.entries(web)) {
    assert.deepEqual(await all([null, pc, revoked, carl, bot, carls].map(who => () => ask(who, route, body))), ['401 INVALID_TOKEN', '401 INVALID_TOKEN', '401 INVALID_TOKEN', '401 INVALID_TOKEN', '403 FORBIDDEN', '401 INVALID_TOKEN'], route);
    if (theirs !== 'ok') assert.deepEqual(await all([ben, boss].map(who => () => ask(who, route, body))), [theirs, theirs], `別人、管理員：${route}`);
  }
  // 身分最先檢查：內容亂寫也一樣
  for (const route of Object.keys(device)) assert.deepEqual(await all([null, amy, bot, unknown, revoked].map(who => () => ask(who, route))), ['401 UNAUTHORIZED', '401 UNAUTHORIZED', '401 UNAUTHORIZED', '401 LAUNCHER_DISABLED', '401 LAUNCHER_DISABLED'], route);
  assert.deepEqual(await snapshot(), was, '被拒絕的什麼都沒改');
  // 別人的電腦（金鑰是好的）碰不到這筆啟動
  const other = { folder: HOME, generation: pc.generation, key: KEY('e'), status: 'opened' }; for (const [route, answer] of Object.entries(device)) if (answer) assert.equal(said(await ask(benPc, route, other)), answer, `別台電腦：${route}`);
  assert.deepEqual((await poll(benPc)).jobs, []); assert.equal((await row(id)).detail, 'local_consent_required');
  const binding = (who, body) => call(who, '/api/me/launcher-binding', 'POST', body); assert.deepEqual(await all([() => binding(null, {}), () => binding(pc, {}), () => binding(amy, {}), () => binding(bot, {}), () => binding(bot, { jobId: 'x', folder: 5 })]), ['401 INVALID_TOKEN', '401 INVALID_TOKEN', '403 FORBIDDEN', '400 INVALID_REQUEST', '400 INVALID_REQUEST']);

  // 主人停用後，他的電腦和還沒用的配對碼都不能用；恢復後照舊，不用重新配對
  const tokenOf = async () => (await db.get('SELECT token FROM participants WHERE id = ?', carls.id)).token, oldToken = await tokenOf(), computers = await count('launchers');
  assert.deepEqual(await all([() => call(carlPc, '/api/launcher/me'), () => call(carlPc, '/api/launcher/poll'), () => setup(carlPc, carlJob), () => usePair({ otp: carlOtp })]), ['401 LAUNCHER_DISABLED', '401 LAUNCHER_DISABLED', '401 LAUNCHER_DISABLED', '400 INVALID_PAIR_CODE']);
  assert.deepEqual([await tokenOf(), await count('launchers')], [oldToken, computers]);
  await ok(boss, `/api/participants/${carl.id}/enable`, 'POST', {}); await refresh(); assert.equal((await poll(carlPc)).launcherId, carlPc.id); await ok(boss, `/api/participants/${carl.id}/disable`, 'POST', {}); await refresh();

  // 金鑰的標頭：Bearer 大小寫都可以；十五秒內不重寫連線時間；電腦識別格式對才收
  const raw = headers => kit.app(new Request('http://localhost/api/launcher/me', { headers }), 'http://localhost').then(response => response.status); assert.deepEqual([await raw({ authorization: `bearer ${pc.token}` }), await raw({ authorization: pc.token })], [200, 401]);
  const launcherRow = each => db.get('SELECT * FROM launchers WHERE id = ?', each.id); later(MINUTE); await poll(pc); const seen = (await launcherRow(pc)).last_seen_at; assert.equal(seen, clock); later(15 * SECOND); await poll(pc); assert.equal((await launcherRow(pc)).last_seen_at, seen); later(1); await poll(pc); assert.equal((await launcherRow(pc)).last_seen_at, clock);
  for (const [value, saved] of [['DESKTOP', machine], [KEY('A'), machine], [KEY('b'), KEY('b')]]) { await ok({ ...pc, headers: { ...CAPABLE, 'x-aigile-machine': value } }, '/api/launcher/me'); assert.equal((await launcherRow(pc)).machine_hash, saved); }
  const me = await ok(pc, '/api/launcher/me'); assert.deepEqual([me.id, me.name, me.ownerId, me.ais.map(each => each.name).toSorted(), Object.keys(me.ais[0]).toSorted()], [pc.id, 'Desk', amy.id, ['Bot', 'Bot2'], ['agent', 'aiId', 'name', 'role', 'shortCode', 'status']]);
  await db.run("UPDATE launcher_jobs SET status = 'cancelled'");

  // ==================== 啟動 ====================
  // ---------- 按下去：先後順序 ----------
  const target = { launcherId: pc.id, folder: HOME, tool: 'codex' };
  assert.deepEqual(await all([() => launch(amy, { id: 'p_none' }, target), () => launch(amy, amy, target), () => launch(amy, bens, { tool: 5 }), () => launch(amy, bot, { launcherId: pc.id }), () => launch(amy, bot, { launcherId: 5, folder: HOME }), () => launch(amy, bot, { ...target, launcherId: benPc.id }), () => launch(amy, bot, { ...target, launcherId: revoked.id }), () => launch(amy, bot, { ...target, folder: 'D:/none', tool: 'nope' }), () => launch(amy, bot, {}), () => launch(amy, bot, { ...target, tool: 'nope' }), () => launch(amy, bot, { ...target, tool: undefined }), () => launch(amy, bot, { ...target, tool: 'opencode' })]),
    ['404 NOT_FOUND', '404 NOT_FOUND', '403 FORBIDDEN', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '409 WORKSPACE_CHANGED', '409 WORKSPACE_CHANGED', '409 WORKSPACE_CHANGED', '409 WORKSPACE_CHANGED', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '400 INVALID_REQUEST'], '沒選電腦時用上次登記的，還沒登記過就要選');
  await ok(amy, `/api/my-ais/${bot.id}/disable`, 'POST', {}); assert.equal(said(await launch(amy, bot, { launcherId: 5 })), '409 AI_DISABLED', '停用的比內容不對先說'); await ok(amy, `/api/my-ais/${bot.id}/enable`, 'POST', {}); await renew(bot);
  await ok(boss, '/api/ai-tools', 'PUT', { off: ['codex'] }); const toolOff = said(await launch(amy, bot, target)); note('tool off', toolOff); assert.match(toolOff, /^4\d\d TOOL/); await ok(boss, '/api/ai-tools', 'PUT', { off: [] });
  // 舊版啟動器（輪詢沒帶 local-consent）：在線才說要更新，離線先說離線，並留一筆紀錄
  await poll({ ...pc, headers: {} }); assert.equal(said(await launch(amy, bot, target)), '409 LAUNCHER_UPDATE_REQUIRED'); later(90 * SECOND); const jobsBefore = await count('launcher_jobs'); assert.equal(said(await launch(amy, bot, target)), '409 LAUNCHER_OFFLINE'); assert.equal(await count('launcher_jobs'), jobsBefore + 1);
  const offline = await db.get("SELECT * FROM launcher_jobs WHERE status = 'offline'"); assert.deepEqual([offline.detail, offline.finished_at, offline.owner_id, offline.launcher_id], ['電腦不在線', clock, amy.id, pc.id]); assert.deepEqual(await statusOf(amy, offline.id), ['offline', '電腦不在線']);

  // ---------- 正常走一遍 ----------
  await poll(pc); kit.pushed(); const made = await launch(amy, bot, target); assert.equal(made.status, 200); const job = made.body.job; assert.deepEqual(job, { id: job.id, aiId: bot.id, launcherId: pc.id, launcherName: 'Desk', status: 'pending', createdAt: new Date(clock).toISOString() }); assert.match(job.id, /^ljob_/);
  assert.deepEqual(kit.pushed('launch'), [{ ids: [`ln:${pc.id}`], type: 'launch', data: { jobId: job.id, aiId: bot.id, at: clock } }], '只推給那台電腦');
  const agent = (await row(job.id)).agent; assert.deepEqual((await poll(pc)).jobs, [{ id: job.id, action: 'launch', transport: 'mcp', aiId: bot.id, aiName: 'Bot', agent, folder: HOME, tool: 'codex', createdAt: clock, requiresLocalConsent: true }]); assert.deepEqual((await poll({ ...pc, headers: {} })).jobs, [], '舊版看不到'); await poll(pc);
  let mine = (await state(amy)).ais[bot.id]; assert.deepEqual([mine.registered, mine.pendingJob.id, mine.pendingJob.detail], [false, job.id, 'local_consent_required'], '電腦上按同意之前不算登記');
  // 順序不對：還沒領就同意、還沒登記就拿設定、還沒拿設定就報視窗
  assert.deepEqual(await all([() => accept(pc, job.id), () => setup(pc, job.id), () => session(pc, job.id, KEY('a')), () => step(pc, job.id, 'approval/accept', {}), () => accept(pc, 'x', 'g'.repeat(101)), () => setup(pc, job.id, 5), () => session(pc, job.id, 'short'), () => ack(pc, job.id, 'done'), () => ack(pc, 'ljob_none', 'done')]),
    ['409 REQUEST_EXPIRED', '410 SETUP_UNAVAILABLE', '409 SESSION_CHANGED', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '404 NOT_FOUND'], 'ack 先找有沒有這筆，其他先看內容');
  // 同時領：一個成功；再領一次不行；另一台自己的電腦也不行
  const spare = await pair(amy, { name: 'Spare', workspace: 'E:/spare' }); await poll(spare);
  assert.deepEqual((await Promise.all([claim(pc, job.id), claim(pc, job.id), claim(spare, job.id)])).map(said).toSorted(), ['409 REQUEST_EXPIRED', '409 REQUEST_EXPIRED', 'ok']); assert.equal(said(await claim(pc, job.id)), '409 REQUEST_EXPIRED'); assert.deepEqual((await poll(pc)).jobs, [], '領了就不再給');
  assert.deepEqual(await statusOf(amy, job.id), ['pending', 'awaiting_local_confirmation']); assert.equal(said(await launch(amy, bot, target)), '409 ALREADY_PENDING'); assert.equal(said(await accept(pc, job.id, 'gen_old')), '409 REQUEST_EXPIRED', '資料夾重新登記過'); assert.equal(said(await accept(spare, job.id, pc.generation)), '409 REQUEST_EXPIRED');
  assert.deepEqual((await Promise.all([accept(pc, job.id), accept(pc, job.id)])).map(said).toSorted(), ['409 REQUEST_EXPIRED', 'ok']); assert.deepEqual(await db.all('SELECT * FROM launcher_regs WHERE ai_id = ?', bot.id), [{ launcher_id: pc.id, ai_id: bot.id, agent, folder: HOME, tool: 'codex', updated_at: clock }]); assert.equal(said(await cancel(amy, bot, job.id)), '409 REQUEST_EXPIRED', '同意之後不能取消');
  // 開好了：再報一次也是 ok，但不會改結果
  assert.deepEqual((await ack(pc, job.id)).body, { ok: true, id: job.id, status: 'opened' }); assert.deepEqual((await ack(pc, job.id, 'refused', 'spawn_failed')).body, { ok: true, id: job.id, status: 'refused' }); assert.deepEqual(await statusOf(amy, job.id), ['opened', ''], '現況：回應說 refused，其實還是 opened');
  // 拿設定：一次；資料夾要一樣
  assert.equal(said(await setup(pc, job.id, 'D:/other')), '410 SETUP_UNAVAILABLE'); const both = await Promise.all([setup(pc, job.id, HOME, { currentToken: bot.token }), setup(pc, job.id, HOME, { currentToken: bot.token })]); assert.deepEqual(both.map(said).toSorted(), ['410 SETUP_UNAVAILABLE', 'ok']); assert.ok(both.find(each => each.status === 200).body.includes(bot.token), '手上的 Token 還能用就沿用');
  assert.deepEqual([(await binding(bot, { jobId: job.id, folder: HOME })).body, (await binding(bot, { jobId: job.id, folder: 'D:/other' })).body, (await binding(bot2, { jobId: job.id, folder: HOME })).body, (await binding(bens, { jobId: job.id, folder: HOME })).body], [{ bound: true }, { bound: false }, { bound: false }, { bound: false }]);
  // 視窗：第一把金鑰就定下來，只存雜湊；關了還可以再報
  assert.deepEqual((await session(pc, job.id, KEY('a'))).body, { stop: false }); assert.equal((await row(job.id)).stop_hash, sha(KEY('a'))); assert.equal(said(await session(pc, job.id, KEY('b'), true)), '409 SESSION_CHANGED'); mine = (await state(amy)).ais[bot.id]; assert.deepEqual([mine.registered, mine.running, mine.window.jobIds, mine.pendingJob, mine.runningSince], [true, true, [job.id], null, job.createdAt]);
  later(1); assert.deepEqual((await session(pc, job.id, KEY('a'), true)).body, { stop: false }); const closedAt = (await row(job.id)).window_closed_at; assert.equal(closedAt, clock); later(1); assert.deepEqual(await all([() => session(pc, job.id, KEY('a'), true), () => session(pc, job.id, KEY('a')), () => close(pc, job.id), () => close(pc, job.id)]), ['ok', 'ok', 'ok', 'ok']); assert.equal((await row(job.id)).window_closed_at, closedAt, '關的時間不會變');
  mine = (await state(amy)).ais[bot.id]; assert.deepEqual([mine.running, mine.window, mine.lastClosed], [false, null, { at: new Date(closedAt).toISOString(), createdAt: job.createdAt, short: true, byWeb: false }]);

  // ---------- 拒絕、取消、停用、移除 ----------
  let next = await launched(amy, bot, pc, {}); assert.equal(said(await ack(pc, next, 'refused', 'C:/secret path')), 'ok'); assert.deepEqual(await statusOf(amy, next), ['refused', 'launch_failed'], '不認得的原因不照抄'); assert.equal((await row(next)).finished_at, clock); assert.deepEqual(await all([() => claim(pc, next), () => accept(pc, next), () => setup(pc, next), () => close(pc, next), () => cancel(amy, bot, next)]), ['409 REQUEST_EXPIRED', '409 REQUEST_EXPIRED', '410 SETUP_UNAVAILABLE', '404 NOT_FOUND', '409 REQUEST_EXPIRED'], '結束的都不能再動');
  next = await launched(amy, bot, pc); await ack(pc, next, 'refused', 'consent_denied'); assert.deepEqual(await statusOf(amy, next), ['refused', 'consent_denied'], '拒絕後馬上可以再按');
  next = await launched(amy, bot, pc); assert.deepEqual(await all([() => cancel(ben, bot, next), () => cancel(amy, bot2, next), () => cancel(amy, bens, next), () => cancel(amy, bot, next), () => cancel(amy, bot, next)]), ['404 NOT_FOUND', '409 REQUEST_EXPIRED', '404 NOT_FOUND', 'ok', '409 REQUEST_EXPIRED']); assert.deepEqual([await statusOf(amy, next), said(await claim(pc, next)), said(await ack(pc, next)), (await row(next)).status], [['cancelled', ''], '409 REQUEST_EXPIRED', 'ok', 'cancelled']);
  next = await launched(amy, bot, pc); await claim(pc, next); assert.equal(said(await cancel(amy, bot, next)), 'ok', '電腦上還在問，可以取消'); assert.equal(said(await accept(pc, next)), '409 REQUEST_EXPIRED');
  // 同時按兩次：只有一筆；不同的 AI 可以同時
  assert.deepEqual((await Promise.all([launch(amy, bot, target), launch(amy, bot, target)])).map(said).toSorted(), ['409 ALREADY_PENDING', 'ok']); next = (await db.get("SELECT id FROM launcher_jobs WHERE status = 'pending'")).id; const second = await launched(amy, bot2, pc); assert.deepEqual((await poll(pc)).jobs.map(each => each.id), [next, second], '先按的在前面');
  // 移除 AI 的登記：等候中的一起拒絕，別隻的不動
  assert.deepEqual((await call(amy, `/api/my-ais/${bot.id}/launcher`, 'DELETE')).body, { removed: true }); assert.deepEqual([(await row(next)).status, (await row(second)).status, await count('launcher_regs', 'ai_id = ?', bot.id)], ['refused', 'pending', 0]); await cancel(amy, bot2, second);
  // AI 在電腦上按同意之前被停用
  next = await launched(amy, bot2, pc); await claim(pc, next); await ok(amy, `/api/my-ais/${bot2.id}/disable`, 'POST', {}); assert.equal(said(await accept(pc, next)), '409 REQUEST_EXPIRED'); await ok(amy, `/api/my-ais/${bot2.id}/enable`, 'POST', {}); await cancel(amy, bot2, next);
  // 主人在電腦上按同意之前，拿不到設定，也不能說開好了；拒絕可以
  await opened(amy, bot, pc, KEY('c')); next = await launched(amy, bot, pc); assert.deepEqual([said(await setup(pc, next)), said(await ack(pc, next)), (await row(next)).status], ['410 SETUP_UNAVAILABLE', '409 REQUEST_EXPIRED', 'pending']);
  await claim(pc, next); assert.deepEqual([said(await setup(pc, next)), said(await ack(pc, next)), said(await ack(pc, next, 'refused', 'consent_denied')), (await row(next)).status], ['410 SETUP_UNAVAILABLE', '409 REQUEST_EXPIRED', 'ok', 'refused']); await db.run('UPDATE launcher_jobs SET window_closed_at = ? WHERE window_closed_at IS NULL', clock);
  // 領走之後工具被關掉：拿不到，但這次沒有用掉，打開就能拿
  await opened(amy, bot, pc, KEY('c')); next = await launched(amy, bot, pc); await claim(pc, next); await accept(pc, next); await ok(boss, '/api/ai-tools', 'PUT', { off: ['codex'] }); const burnt = said(await setup(pc, next)); assert.match(burnt, /^4\d\d TOOL/); await ok(boss, '/api/ai-tools', 'PUT', { off: [] }); assert.equal((await row(next)).setup_claimed_at, null); assert.deepEqual([said(await setup(pc, next)), (await row(next)).setup_claimed_at], ['ok', clock]); await renew(bot); await db.run("UPDATE launcher_jobs SET window_closed_at = ? WHERE window_closed_at IS NULL", clock); await ack(pc, next, 'refused');

  // ---------- 過期 ----------
  // 沒人領：三十秒整還沒過期，再多一點就過期。電腦的輪詢給到六十秒，但三十秒後就領不到
  next = await launched(amy, bot, pc); later(30 * SECOND); assert.deepEqual(await statusOf(amy, next), ['pending', 'local_consent_required']); assert.equal(said(await claim(pc, next)), '409 REQUEST_EXPIRED'); later(29_999); assert.deepEqual((await poll(pc)).jobs.map(each => each.id), [next], '現況：領不到的也還給'); later(1); assert.deepEqual((await poll(pc)).jobs, []); assert.equal((await row(next)).status, 'pending', '主人打開頁面才寫成過期');
  assert.equal((await state(amy)).ais[bot.id].pendingJob, null); const expired = await row(next); assert.deepEqual([expired.status, expired.detail, expired.finished_at], ['timeout', '電腦沒回應', clock]); assert.deepEqual([said(await ack(pc, next)), await statusOf(amy, next)], ['ok', ['timeout', '電腦沒回應']], '太晚報的不算'); assert.equal(said(await launch(amy, bot, target)), 'ok', '過期後可以再按');
  next = (await db.get("SELECT id FROM launcher_jobs WHERE status = 'pending'")).id; later(30 * SECOND + 1); await poll(pc); assert.equal(said(await launch(amy, bot, target)), 'ok', '再按一次也會先清過期的'); assert.equal((await row(next)).status, 'timeout'); await db.run("UPDATE launcher_jobs SET status = 'cancelled' WHERE status = 'pending'");
  // 電腦上在問：兩分鐘
  next = await launched(amy, bot, pc); await claim(pc, next); later(120 * SECOND - 1); await poll(pc); assert.equal((await statusOf(amy, next))[0], 'pending'); assert.equal(said(await accept(pc, next)), 'ok'); later(30 * SECOND); assert.equal((await statusOf(amy, next))[0], 'pending', '同意後三十秒內要開好'); later(1); assert.equal((await statusOf(amy, next))[0], 'timeout');
  await poll(pc); next = await launched(amy, bot, pc); await claim(pc, next); later(120 * SECOND); assert.equal(said(await accept(pc, next)), '409 REQUEST_EXPIRED'); assert.equal((await statusOf(amy, next))[0], 'pending'); later(1); assert.equal((await state(amy)).logs[0].status, 'timeout'); assert.equal((await row(next)).status, 'timeout');
  // 在電腦上想了超過三十秒才同意：從開好那一刻算三十秒，網頁查了也不會過期
  await poll(pc); next = await launched(amy, bot, pc); await claim(pc, next); later(40 * SECOND); assert.deepEqual(await all([() => accept(pc, next), () => ack(pc, next)]), ['ok', 'ok']); assert.equal((await row(next)).status, 'opened'); later(30 * SECOND); assert.equal((await statusOf(amy, next))[0], 'opened'); assert.equal((await state(amy)).ais[bot.id].pendingJob.id, next); assert.equal(said(await setup(pc, next)), 'ok'); await renew(bot);
  await poll(pc); next = await launched(amy, bot, pc); await claim(pc, next); await accept(pc, next); await ack(pc, next); later(30 * SECOND + 1); assert.deepEqual(await statusOf(amy, next), ['timeout', '電腦沒回應'], '開好了一直沒拿還是會過期');
  // 沒有人看的話，設定五分鐘內都拿得到；拿了就不會過期
  await poll(pc); next = await launched(amy, bot, pc); await claim(pc, next); await accept(pc, next); await ack(pc, next); later(5 * MINUTE - 1); assert.equal(said(await setup(pc, next)), 'ok'); later(DAY); assert.equal((await statusOf(amy, next))[0], 'opened');
  await poll(pc); next = await launched(amy, bot, pc); await claim(pc, next); await accept(pc, next); await ack(pc, next); later(5 * MINUTE); assert.equal(said(await setup(pc, next)), '410 SETUP_UNAVAILABLE'); await state(amy); await db.run('UPDATE launcher_jobs SET window_closed_at = ? WHERE window_closed_at IS NULL', clock);
  // 別人看頁面不會動到我的
  await poll(pc); next = await launched(amy, bot, pc); later(MINUTE); await state(ben); assert.equal((await row(next)).status, 'pending'); await state(amy); assert.equal((await row(next)).status, 'timeout');

  // ==================== 停止視窗 ====================
  await poll(pc); let open = await opened(amy, bot, pc, KEY('1')); assert.deepEqual(await all([() => stop(amy, { id: 'p_none' }, [open], 'now'), () => stop(ben, bot, [], 'x'), () => stop(amy, bot, [], 'now'), () => stop(amy, bot, Array(21).fill(open), 'now'), () => stop(amy, bot, [5], 'now'), () => stop(amy, bot, [open], 'kill'), () => stop(amy, bot, [open, 'ljob_none'], 'now'), () => stop(amy, bot2, [open], 'now'), () => stop(amy, bot, [open], 'wait'), () => stop(amy, bot, [open], 'cancel')]),
    ['404 NOT_FOUND', '403 FORBIDDEN', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '409 WINDOW_CHANGED', '409 WINDOW_CHANGED', '409 STOP_CHANGED', '409 STOP_CHANGED']);
  // 收尾：視窗連上來才開始算兩分鐘、請 AI 收尾；只請一次；AI 回了才關
  assert.deepEqual((await stop(amy, bot, [open, open], 'wrap')).body, { ok: true, action: 'wrap' }); assert.equal((await row(open)).wrap_until, null); later(SECOND); assert.deepEqual((await session(pc, open, KEY('1'))).body, { stop: false }); assert.equal((await row(open)).wrap_until, clock + 2 * MINUTE); await session(pc, open, KEY('1'));
  later(3 * MINUTE); await poll(pc); assert.deepEqual((await session(pc, open, KEY('1'))).body, { stop: false }, '時間到不會自己關'); assert.equal(said(await stop(amy, bot, [open], 'cancel')), '409 STOP_CHANGED'); assert.equal(said(await stop(amy, bot, [open], 'wait')), 'ok'); assert.equal((await row(open)).wrap_until, clock + 2 * MINUTE);
  await renew(bot); const items = (await ok(bot, '/api/dm?limit=50')).items.filter(each => each.text.startsWith('[停止視窗]')); assert.equal(items.length, 1);
  await db.run("INSERT INTO ai_state (participant_id, state, updated_at) VALUES (?, '{}', ?) ON CONFLICT (participant_id) DO UPDATE SET updated_at = excluded.updated_at", bot.id, new Date(clock).toISOString()); assert.equal(said(await call(bot, '/api/dm', 'POST', { text: '還沒好', requestId: 'w0' })), '403 DM_DISABLED', '專案沒開私訊，只有收尾那一則能送'); assert.deepEqual((await session(pc, open, KEY('1'))).body, { stop: false }); await ok(bot, '/api/dm', 'POST', { text: '[收尾完成] 好了', requestId: 'w1' });
  assert.deepEqual((await session(pc, open, KEY('1'))).body, { stop: true }); assert.deepEqual([(await row(open)).wrap_done_at, (await row(open)).wrap_saved, (await row(open)).stop_requested_at], [clock, 1, clock]); await session(pc, open, KEY('1'), true); mine = (await state(amy)).ais[bot.id]; assert.deepEqual([mine.stopped, mine.lastClosed.byWeb, mine.lastClosed.short], [{ at: new Date(clock).toISOString(), wrapped: true, saved: true }, true, false]); assert.equal(said(await stop(amy, bot, [open], 'now')), '409 WINDOW_CHANGED');
  // 立刻關；離線時排著、可以取消；舊版開的停不了
  open = await opened(amy, bot, pc, KEY('2')); assert.equal(said(await stop(amy, bot, [open], 'now')), 'ok'); assert.deepEqual((await session(pc, open, KEY('2'))).body, { stop: true }); await session(pc, open, KEY('2'), true); open = await opened(amy, bot, pc, KEY('3')); later(90 * SECOND); assert.deepEqual(await all([() => stop(amy, bot, [open], 'now'), () => stop(amy, bot, [open], 'cancel'), () => stop(amy, bot, [open], 'cancel')]), ['ok', 'ok', '409 STOP_CHANGED']); await poll(pc); assert.deepEqual((await session(pc, open, KEY('3'))).body, { stop: false }); await close(pc, open);
  open = await opened(amy, bot, pc); assert.equal(said(await stop(amy, bot, [open], 'now')), '409 OLD_LAUNCHER'); await close(pc, open);

  // ==================== 資料夾 ====================
  const register = (who, body) => call(who, '/api/launcher/folders', 'POST', body); assert.deepEqual(await all(['', ' ', 5, 'x'.repeat(501)].map(folder => () => register(pc, { folder }))), Array(4).fill('400 INVALID_REQUEST'));
  const SHOP = 'D:/shop', shop = (await register(pc, { folder: SHOP, folderControl: 1 })).body; assert.deepEqual(Object.keys(shop).toSorted(), ['folder', 'generation']); assert.deepEqual((await register(pc, { folder: SHOP, folderControl: 1 })).body, shop, '再登記一次不變'); assert.match((await register(pc, { folder: 'D:/old' })).body.generation, /^old_/);
  const drop = (body, who = amy, from = pc) => call(who, `/api/launchers/${from.id}/unregister-folder`, 'POST', body), receipt = (removal, who = amy) => call(who, `/api/launchers/${pc.id}/folder-removals/${removal}`), withdraw = (removal, who = amy) => call(who, `/api/launchers/${pc.id}/folder-removals/${removal}/withdraw`, 'POST');
  const oldGeneration = (await db.get("SELECT generation FROM launcher_folders WHERE folder = 'D:/old'")).generation;
  assert.deepEqual(await all([() => drop({}), () => drop(unregister(SHOP, 5)), () => drop({ ...unregister(SHOP, shop.generation), sessionIds: [5] }), () => drop(unregister(SHOP, 'old_x'), amy, revoked), () => drop(unregister(SHOP, 'old_x')), () => drop(unregister('D:/old', oldGeneration)), () => drop(unregister(SHOP, 'gen_other')), () => drop(unregister(SHOP, shop.generation, { confirmedAiIds: [bot.id] })), () => drop(unregister('D:/none', shop.generation))]),
    ['400 INVALID_REQUEST', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '404 NOT_FOUND', '409 UPGRADE_REQUIRED', '409 UPGRADE_REQUIRED', '409 FOLDER_CHANGED', '409 FOLDER_CHANGED', '409 FOLDER_CHANGED']);
  assert.deepEqual((await drop(unregister('D:/old', oldGeneration, { manuallyClosed: true }))).body, { untied: 0 }, '舊版的要主人說視窗都關了');
  // 沒有視窗：馬上完成；再按一次一樣；啟動器收到、回報一次就不再給
  assert.deepEqual((await drop(unregister(SHOP, shop.generation))).body, { untied: 0 }); assert.deepEqual((await drop(unregister(SHOP, shop.generation))).body, { untied: 0 }); const { removals } = await poll(pc); assert.deepEqual(removals.map(each => each.folder).toSorted(), ['D:/old', SHOP].toSorted()); const removal = removals.find(each => each.folder === SHOP); assert.deepEqual(removal, { id: removal.id, folder: SHOP, generation: shop.generation });
  const got = (who, removalId) => call(who, `/api/launcher/removals/${removalId}/ack`, 'POST'); assert.deepEqual(await all([() => got(benPc, removal.id), () => got(spare, removal.id), () => got(pc, removal.id), () => got(pc, removal.id), () => withdraw(removal.id)]), ['404 NOT_FOUND', '404 NOT_FOUND', 'ok', 'ok', '409 FOLDER_CHANGED'], '完成的不能撤回'); assert.equal((await poll(pc)).removals.length, 1); assert.deepEqual((await receipt(removal.id)).body, { untied: 0 });
  // 有視窗開著：要列出那幾個視窗才收，先請視窗停，關了才完成；期間不能啟動，可以撤回
  const again2 = (await register(pc, { folder: SHOP, folderControl: 1 })).body; assert.notEqual(again2.generation, shop.generation, '重新登記是新的'); open = await opened(amy, bot, pc, KEY('4'), { folder: SHOP }); const wanted = unregister(SHOP, again2.generation, { confirmedAiIds: [bot.id, bot.id] }); assert.equal(said(await drop(wanted)), '409 FOLDER_CHANGED');
  let stopping = (await drop({ ...wanted, sessionIds: [open] })).body; assert.deepEqual(stopping, { stopping: true, removalId: stopping.removalId }); assert.match(stopping.removalId, /^rem_/); assert.deepEqual((await session(pc, open, KEY('4'))).body, { stop: true }); assert.deepEqual((await receipt(stopping.removalId)).body, stopping); assert.deepEqual((await drop({ ...wanted, sessionIds: [open] })).body, stopping, '再按一次是同一筆');
  assert.deepEqual(await all([() => receipt(stopping.removalId, ben), () => withdraw(stopping.removalId, ben), () => got(pc, stopping.removalId), () => launch(amy, bot2, { ...target, folder: SHOP, tool: 'nope' })]), ['404 NOT_FOUND', '404 NOT_FOUND', '404 NOT_FOUND', '409 REMOVAL_PENDING']); assert.deepEqual((await withdraw(stopping.removalId)).body, { withdrawn: true }); assert.deepEqual([said(await receipt(stopping.removalId)), said(await withdraw(stopping.removalId)), (await session(pc, open, KEY('4'))).body], ['404 NOT_FOUND', '404 NOT_FOUND', { stop: false }], '撤回就不用停了');
  stopping = (await drop({ ...wanted, sessionIds: [open] })).body; await register(pc, { folder: SHOP, folderControl: 1 }); assert.equal(said(await receipt(stopping.removalId)), '404 NOT_FOUND', '電腦上重新登記也算撤回'); stopping = (await drop({ ...wanted, sessionIds: [open] })).body; await session(pc, open, KEY('4'), true); assert.equal(await count('launcher_folders', 'folder = ?', SHOP), 1); assert.ok((await poll(pc)).removals.some(each => each.id === stopping.removalId), '輪詢時完成'); assert.deepEqual([await count('launcher_folders', 'folder = ?', SHOP), await count('launcher_regs', 'folder = ?', SHOP)], [0, 0]); assert.deepEqual((await receipt(stopping.removalId)).body, { untied: 1 });
  // 等候中的啟動也擋著
  const third = (await register(pc, { folder: SHOP, folderControl: 1 })).body; next = await launched(amy, bot2, pc, { folder: SHOP }); assert.equal(said(await drop(unregister(SHOP, third.generation))), '409 FOLDER_CHANGED'); await cancel(amy, bot2, next);
  // 刪掉的 AI 畫面上看不到，不擋取消登記；它等候中的啟動也不再給電腦
  const doomed = await ai(amy, 'Doomed', [A]); await close(pc, await opened(amy, doomed, pc, null, { folder: SHOP })); next = await launched(amy, doomed, pc, { folder: SHOP }); await ok(amy, `/api/my-ais/${doomed.id}/delete`, 'POST', { confirmName: 'Doomed' }); assert.deepEqual((await poll(pc)).jobs, []); await db.run("UPDATE launcher_jobs SET status = 'cancelled' WHERE id = ?", next);
  assert.deepEqual((await state(amy)).launchers.find(each => each.id === pc.id).ais.filter(each => each.folder === SHOP), []); assert.deepEqual((await drop(unregister(SHOP, third.generation))).body, { untied: 0 }, '照畫面按就好'); assert.equal(await count('launcher_regs', 'ai_id = ?', doomed.id), 0);

  // ---------- 請電腦選資料夾 ----------
  const picker = `/api/launchers/${pc.id}/folder-request`, request = () => call(amy, picker, 'POST'), chosen = () => ok(amy, picker), take = (who, requestId) => call(who, `/api/launcher/folder-request/${requestId}/claim`, 'POST'), result = (who, requestId, body) => call(who, `/api/launcher/folder-request/${requestId}/result`, 'POST', body);
  assert.deepEqual(await chosen(), {}); assert.equal(said(await call(amy, `/api/launchers/${revoked.id}/folder-request`, 'POST')), '404 NOT_FOUND'); later(90 * SECOND); assert.equal(said(await request()), '409 LAUNCHER_OFFLINE'); await poll({ ...pc, headers: {} }); assert.equal(said(await request()), '409 LAUNCHER_UPDATE_REQUIRED'); await poll(pc);
  assert.deepEqual((await Promise.all([request(), request()])).map(said).toSorted(), ['409 ALREADY_PENDING', 'ok']); let pick = await chosen(); assert.deepEqual(pick, { id: pick.id, status: 'pending', createdAt: clock, expiresAt: clock + 2 * MINUTE }); assert.match(pick.id, /^lfr_/); assert.deepEqual((await poll(pc)).folderRequest, pick); assert.equal((await poll(spare)).folderRequest, null);
  assert.deepEqual(await all([() => result(pc, pick.id, { status: 'done', folder: HOME }), () => take(spare, pick.id), () => take(pc, 'lfr_x')]), ['409 REQUEST_EXPIRED', '409 REQUEST_EXPIRED', '409 REQUEST_EXPIRED'], '沒領不能回報'); assert.deepEqual((await Promise.all([take(pc, pick.id), take(pc, pick.id)])).map(said).toSorted(), ['409 REQUEST_EXPIRED', 'ok']); assert.equal((await poll(pc)).folderRequest, null); assert.equal(said(await request()), '409 ALREADY_PENDING');
  assert.deepEqual(await all([() => result(pc, pick.id, { status: 'x' }), () => result(pc, pick.id, { status: 'done' }), () => result(pc, pick.id, { status: 'done', folder: 'D:/none' }), () => result(pc, pick.id, { status: 'done', folder: HOME }), () => result(pc, pick.id, { status: 'x' })]), ['400 INVALID_REQUEST', '400 INVALID_REQUEST', '400 INVALID_REQUEST', 'ok', '409 REQUEST_EXPIRED'], '只收登記過的資料夾；回報一次'); assert.deepEqual(await chosen(), { ...pick, status: 'done', folder: HOME });
  for (const status of ['denied', 'unavailable', 'timeout']) { pick = (await request()).body; await take(pc, pick.id); assert.equal(said(await result(pc, pick.id, { status, folder: HOME })), 'ok'); assert.deepEqual(await chosen(), { ...pick, status }); }
  pick = (await request()).body; later(2 * MINUTE - 1); await poll(pc); assert.equal(said(await take(pc, pick.id)), 'ok'); later(1); assert.equal(said(await result(pc, pick.id, { status: 'done', folder: HOME })), '409 REQUEST_EXPIRED'); assert.equal((await chosen()).status, 'timeout'); assert.equal(JSON.parse(await setting(`launcher-folder-request:${pc.id}`)).status, 'claimed', '過期只是顯示，沒有寫回去'); assert.equal(said(await request()), 'ok', '過期後可以再請');

  // ==================== 輪詢、更新狀態、即時通道 ====================
  const polled = await poll(pc); assert.deepEqual(Object.keys(polled).toSorted(), ['folderRequest', 'jobs', 'launcherId', 'live', 'removals']); assert.equal(polled.live, true);
  const shown = async () => { const { launcherVersion, capabilities, upgradeFailure } = (await state(amy)).launchers.find(each => each.id === pc.id); return [launcherVersion, capabilities, upgradeFailure]; }, version = value => poll({ ...pc, headers: { 'x-aigile-launcher-caps': 'other, script', 'x-aigile-launcher-version': value } });
  assert.deepEqual(await shown(), [null, ['local-consent-v1'], null]); await version('1.4.6'); await version('v2'); await version('01.2.3'); assert.deepEqual(await shown(), ['1.4.6', ['script'], null], '只留認得的能力、對的版本');
  const upgrade = body => call(pc, '/api/launcher/upgrade-status', 'POST', body), failure = { current: '1.4.3', required: '1.4.4', error: 'npm_failed' }; for (const bad of [{}, { ...failure, current: '1.4' }, { ...failure, required: '1.4.4;x' }, { ...failure, error: 'other' }, { ...failure, current: `1.1.${'1'.repeat(40)}` }]) assert.equal(said(await upgrade(bad)), '400 INVALID_REQUEST'); assert.deepEqual((await upgrade({ ...failure, extra: 'x' })).body, { ok: true }); assert.deepEqual((await shown())[2], { ...failure, at: clock }); await upgrade({ ...failure, error: 'ok' }); assert.equal((await shown())[2], null);
  // 腳本工作：說支援 script 才給，而且只給指定的那台、還沒過期的
  await db.run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', `flowExt:${A}`, '{"on":true}'); for (const [run, to, ends] of [['run_a', pc.id, 1000], ['run_b', benPc.id, 1000], ['run_c', pc.id, 0]]) await db.run("INSERT INTO flow_runs (id, project, card_seq, step_id, kind, ev, ref, dedupe, state, next_at, launcher_id, created_at, updated_at) VALUES (?, ?, 1, 's', 'script', 'run', 'scr_x', ?, 'queued', ?, ?, 1, 1)", run, A, run, clock + ends, to);
  assert.deepEqual((await version('1.4.6')).runs, [{ id: 'run_a', action: 'script', scriptId: 'scr_x', project: A }]); assert.equal((await poll(pc)).runs, undefined); await db.run('DELETE FROM flow_runs');
  // 一次最多十筆
  for (let i = 0; i < 12; i++) await db.run("INSERT INTO launcher_jobs (id, owner_id, ai_id, launcher_id, agent, folder, tool, status, detail, created_at, updated_at) VALUES (?, ?, ?, ?, 'x', ?, 'codex', 'pending', '', ?, ?)", `ljob_many${i}`, amy.id, bot.id, pc.id, HOME, clock - i, clock); const many = (await poll(pc)).jobs; assert.deepEqual([many.length, many[0].id, many[0].requiresLocalConsent], [10, 'ljob_many11', false]); await db.run("DELETE FROM launcher_jobs WHERE id LIKE 'ljob_many%'");
  const other2 = live => createApp({ db, live, storage: dbStorage(db), docStorage: kit.docs, docText: '', config: { openJoin: '1' } }), listen = (app, token = pc.token) => app(new Request('http://localhost/api/launcher/events', { headers: { authorization: `Bearer ${token}` } }), 'http://localhost'), code = async response => `${response.status} ${(await response.json()).error.code}`;
  const hub = createLiveHub({ maxConnections: 1 }), app = other2(hub), stream = await listen(app); assert.deepEqual([stream.status, stream.headers.get('content-type'), hub.connectedIds()], [200, 'text/event-stream; charset=utf-8', [`ln:${pc.id}`]]); const reader = stream.body.getReader(), read = async () => new TextDecoder().decode((await reader.read()).value); assert.match(await read(), /event: hello/); hub.toPeople([`ln:${pc.id}`], 'launch', { jobId: 'j' }); assert.match(await read(), /event: launch\ndata: {"jobId":"j"}/); assert.equal(await code(await listen(app)), '503 LIVE_FULL'); await reader.cancel(); hub.closeAll(); assert.equal(await code(await listen(other2(null))), '404 LIVE_DISABLED'); assert.equal(await code(await listen(other2(null), revoked.token)), '401 LAUNCHER_DISABLED');

  // ==================== 條件一次只差一個 ====================
  const LAB = 'D:/lab', labMachine = KEY('d'), lab = await pair(amy, { name: 'Lab', machine: labMachine }); await poll(lab);
  const flip = async (table, column, value, where, ...args) => { const old = (await db.get(`SELECT ${column} AS v FROM ${table} WHERE ${where}`, ...args)).v; await db.run(`UPDATE ${table} SET ${column} = ? WHERE ${where}`, value, ...args); return () => db.run(`UPDATE ${table} SET ${column} = ? WHERE ${where}`, old, ...args); };
  const inLab = { folder: LAB }, reopen = async () => (await register(lab, { folder: LAB, folderControl: 1 })).body.generation, removalsOf = where => count('launcher_folder_removals', `launcher_id = ? AND folder = ? AND ${where}`, lab.id, LAB), dropLab = (generation, confirmedAiIds, sessionIds = [], more = {}) => drop({ folder: LAB, generation, confirmedAiIds, sessionIds, ...more }, amy, lab);
  // 停止：請求過的、開始收尾的、排著的，各自只能做該做的
  let win = await opened(amy, bot, lab, KEY('6')); assert.equal(said(await session(spare, win, KEY('6'))), '409 SESSION_CHANGED', '別台電腦有金鑰也不行');
  await renew(bot); await renew(bot2); const wrapUp = (who, requestId) => call(who, '/api/dm', 'POST', { text: '[收尾完成] 好了', requestId }); assert.equal(said(await wrapUp(bot, 'x1')), '403 DM_DISABLED', '沒有在收尾的不收');
  await stop(amy, bot, [win], 'wrap'); assert.equal(said(await stop(amy, bot, [win], 'cancel')), '409 STOP_CHANGED', '電腦在線，馬上就會送到，不能取消'); await session(lab, win, KEY('6')); assert.equal(said(await wrapUp(bot2, 'x2')), '403 DM_DISABLED', '別隻 AI 回的不算'); assert.equal((await row(win)).wrap_done_at, null);
  later(90 * SECOND); assert.equal(said(await stop(amy, bot, [win], 'cancel')), '409 STOP_CHANGED', '離線了，但已經開始收尾'); assert.equal(said(await stop(amy, bot, [win], 'now')), 'ok'); assert.equal(said(await stop(amy, bot, [win], 'wait')), '409 STOP_CHANGED', '已經要關了，不能再等');
  // 主人換了：舊主人名下的紀錄，新主人不能停
  let undo = await flip('launcher_jobs', 'owner_id', ben.id, 'id = ?', win); assert.equal(said(await stop(amy, bot, [win], 'now')), '409 WINDOW_CHANGED'); const bensLab = await flip('launchers', 'owner_id', ben.id, 'id = ?', lab.id); assert.equal(said(await stop(amy, bot, [win], 'now')), '409 WINDOW_CHANGED', '電腦也是他的'); await bensLab(); await undo(); await poll(lab); await session(lab, win, KEY('6'), true);
  next = await launched(amy, bot, lab); undo = await flip('launcher_jobs', 'owner_id', ben.id, 'id = ?', next); assert.equal(said(await cancel(amy, bot, next)), '409 REQUEST_EXPIRED'); await undo(); await claim(lab, next); await accept(lab, next); undo = await flip('launcher_jobs', 'owner_id', ben.id, 'id = ?', next); const bensAi = await flip('participants', 'owner_id', ben.id, 'id = ?', bot.id); assert.equal(said(await setup(lab, next)), '410 SETUP_UNAVAILABLE'); await undo(); await bensAi();
  // AI 停用時拿不到設定，但這次沒有用掉
  undo = await flip('participants', 'status', 'disabled', 'id = ?', bot.id); assert.equal(said(await setup(lab, next)), '410 SETUP_UNAVAILABLE'); assert.equal((await row(next)).setup_claimed_at, null); await undo(); assert.equal(said(await setup(lab, next)), 'ok'); await renew(bot);
  undo = await flip('launchers', 'revoked_at', 1, 'id = ?', lab.id); assert.deepEqual((await binding(bot, { jobId: next, folder: HOME })).body, { bound: false }); await undo(); assert.deepEqual((await binding(bot, { jobId: next, folder: HOME })).body, { bound: true });
  // 沒報過金鑰就關掉的視窗，之後不能再報
  await ack(lab, next); await close(lab, next); assert.equal(said(await session(lab, next, KEY('7'))), '409 SESSION_CHANGED');
  // 沒選電腦：上次登記的那台要是自己的；內容是 null 也當成沒選。雲端 AI 不能啟動
  undo = await flip('launchers', 'owner_id', ben.id, 'id = ?', lab.id); assert.equal(said(await launch(amy, bot, {})), '409 WORKSPACE_CHANGED'); await undo(); const byDefault = await launch(amy, bot, null); assert.equal(byDefault.body.job.launcherId, lab.id); await cancel(amy, bot, byDefault.body.job.id);
  await db.run("INSERT INTO cloud_agents (ai_id, connection_id, model) VALUES (?, 'x', 'x')", bot.id); await refresh(); assert.equal(said(await launch(amy, bot, {})), '404 NOT_FOUND'); await db.run('DELETE FROM cloud_agents WHERE ai_id = ?', bot.id); await refresh();
  // 過期只寫自己的
  next = await launched(amy, bot, lab); later(31 * SECOND); await call(ben, `/api/launcher/jobs/${next}`); assert.equal((await row(next)).status, 'pending'); await state(amy); await poll(lab);
  // ---------- 取消登記 ----------
  let generation = await reopen(); win = await opened(amy, bot, lab, KEY('8'), inLab); const isUntouched = async () => { assert.equal((await row(win)).stop_requested_at, null); assert.equal(await removalsOf('completed_at IS NULL'), 0); };
  assert.deepEqual(await all([() => dropLab(generation, [bot2.id], [win]), () => dropLab('gen_other', [bot.id], [win])]), ['409 FOLDER_CHANGED', '409 FOLDER_CHANGED'], '人數一樣但不是同一隻、登記編號不對'); await isUntouched();
  // 視窗是別隻 AI 的（它後來登記到別的資料夾），沒有確認到它
  const elsewhere = await opened(amy, bot, lab, KEY('9')); await close(lab, elsewhere); const quiet = await opened(amy, bot2, lab, null, inLab); await close(lab, quiet); assert.equal(said(await dropLab(generation, [bot2.id], [win])), '409 FOLDER_CHANGED'); await isUntouched();
  await session(lab, win, KEY('8'), true); win = await opened(amy, bot2, lab, null, inLab); assert.equal(said(await dropLab(generation, [bot2.id], [win])), '409 FOLDER_CHANGED', '舊版開的視窗停不了'); await isUntouched(); await close(lab, win); assert.equal(said(await dropLab(generation, [bot.id])), '409 FOLDER_CHANGED', '沒有視窗時，人數一樣但不是同一隻也不行'); await isUntouched();
  // 撤回：主人另外按的停止照舊；關掉的視窗紀錄不改；從別台電腦的網址找不到
  win = await opened(amy, bot2, lab, KEY('a'), inLab); let leaving = (await dropLab(generation, [bot2.id], [win])).body.removalId; const labRemoval = (from, id) => `/api/launchers/${from.id}/folder-removals/${id}`; assert.equal(said(await call(amy, labRemoval(spare, leaving))), '404 NOT_FOUND');
  assert.equal(said(await stop(amy, bot2, [win], 'now')), 'ok'); assert.equal(said(await call(amy, `${labRemoval(lab, leaving)}/withdraw`, 'POST')), 'ok'); assert.deepEqual((await session(lab, win, KEY('a'))).body, { stop: true }); await session(lab, win, KEY('a'), true);
  win = await opened(amy, bot2, lab, KEY('b'), inLab); leaving = (await dropLab(generation, [bot2.id], [win])).body.removalId; await session(lab, win, KEY('b'), true); assert.equal(said(await call(amy, `${labRemoval(lab, leaving)}/withdraw`, 'POST')), 'ok'); assert.notEqual((await row(win)).stop_requested_at, null);
  win = await opened(amy, bot2, lab, KEY('c'), inLab); await db.run('UPDATE launcher_jobs SET stop_requested_at = ? WHERE id = ?', clock, win); await reopen(); assert.deepEqual((await session(lab, win, KEY('c'))).body, { stop: true }, '沒有在取消登記，重新登記不影響停止'); await db.run('UPDATE launcher_jobs SET stop_requested_at = NULL WHERE id = ?', win);
  // 等視窗關的期間情況變了：多了一隻 AI、登記編號換了，都不能完成
  leaving = (await dropLab(generation, [bot2.id], [win])).body.removalId; await session(lab, win, KEY('c'), true);
  await db.run("INSERT INTO launcher_regs (launcher_id, ai_id, agent, folder, tool, updated_at) VALUES (?, 'p_new', 'x', ?, 'codex', 1)", lab.id, LAB); await poll(lab); assert.equal(await removalsOf('completed_at IS NULL'), 1); await db.run("DELETE FROM launcher_regs WHERE ai_id = 'p_new'");
  undo = await flip('launcher_folders', 'generation', 'gen_changed', 'launcher_id = ? AND folder = ?', lab.id, LAB); await poll(lab); assert.equal(await removalsOf('completed_at IS NULL'), 1); await undo();
  // 取消中，電腦上按同意也不算（正常走不到：取消中不能啟動）
  next = await launched(amy, bot, lab); await claim(lab, next); undo = await flip('launcher_jobs', 'folder', LAB, 'id = ?', next); assert.equal(said(await accept(lab, next, generation)), '409 REQUEST_EXPIRED'); await undo(); await cancel(amy, bot, next);
  assert.deepEqual((await poll(lab)).removals.map(each => each.id), [leaving]); assert.deepEqual((await poll(benPc)).removals, [], '只給那台電腦');
  // 舊版登記的：主人說都關了，但有一個不在他看到的清單裡就不收；清單裡的當作關了
  generation = (await register(lab, { folder: LAB })).body.generation; win = await opened(amy, bot2, lab, null, inLab); const closedByHand = { manuallyClosed: true }; assert.equal(said(await dropLab(generation, [bot2.id], [], closedByHand)), '409 FOLDER_CHANGED'); assert.equal((await row(win)).window_closed_at, null);
  assert.deepEqual((await dropLab(generation, [bot2.id], [win], closedByHand)).body, { untied: 1 }); assert.equal((await row(win)).window_closed_at, clock);
  // ---------- 重新配對 ----------
  generation = await reopen(); win = await opened(amy, bot2, lab, KEY('e'), inLab); await dropLab(generation, [bot2.id], [win]); await pair(amy, { deviceToken: lab.token, workspace: LAB }); assert.equal(await removalsOf('completed_at IS NULL'), 0, '重新配對也算撤回'); assert.equal((await row(win)).window_closed_at, null, '帶著金鑰來的，視窗還管得到');
  later(90 * SECOND); assert.notEqual((await pair(ben, { machine: labMachine })).id, lab.id, '離線了也不能沿用別人的'); const back = await newOtp(amy), returned = await usePair({ otp: back, machine: labMachine }); assert.equal(returned.body.launcherId, lab.id); assert.equal((await row(win)).window_closed_at, clock, '換了金鑰，舊的視窗當作關了');
  assert.equal((await otpStatus(amy, back)).body.launcherId, lab.id); await ok(amy, `/api/launchers/${lab.id}/disable`, 'POST'); assert.deepEqual((await otpStatus(amy, back)).body, { used: true, launcherId: null, name: '', platform: '', folder: '' }); await poll(pc); await poll(spare);

  // ==================== 改名、停用電腦 ====================
  const rename = (name, to = pc) => call(amy, `/api/launchers/${to.id}`, 'PATCH', { name }); assert.deepEqual(await all(['', ' ', 5, 'x'.repeat(81)].map(name => () => rename(name))), Array(4).fill('400 INVALID_REQUEST')); assert.deepEqual((await rename(` ${'x'.repeat(80)} `)).body, { id: pc.id, name: 'x'.repeat(80) }); assert.deepEqual([said(await rename('x', revoked)), said(await rename('', revoked))], ['404 NOT_FOUND', '400 INVALID_REQUEST']);
  open = await opened(amy, bot, pc, KEY('5')); next = await launched(amy, bot2, pc); assert.deepEqual((await call(amy, `/api/launchers/${pc.id}/disable`, 'POST')).body, { disabled: true, id: pc.id }); assert.deepEqual([(await row(next)).status, (await row(next)).detail, (await row(open)).status, (await row(open)).window_closed_at, await count('launcher_regs', 'launcher_id = ?', pc.id), await count('launcher_folders', 'launcher_id = ? AND folder = ?', pc.id, HOME), said(await call(pc, '/api/launcher/poll'))], ['refused', '電腦已停用', 'opened', null, 0, 1, '401 LAUNCHER_DISABLED'], '登記刪掉、等候中的拒絕；資料夾和開著的視窗紀錄留著');
  const after = await state(amy); assert.deepEqual([after.launchers.some(each => each.id === pc.id), after.ais[bot.id].computerRemoved, after.ais[bot.id].registered, after.logs[0].launcherName], [false, true, false, 'x'.repeat(80)]); assert.equal(said(await stop(amy, bot, [open], 'now')), '409 WINDOW_CHANGED'); await renew(bot); assert.deepEqual((await binding(bot, { jobId: open, folder: HOME })).body, { bound: false });
  const revokedAt = (await launcherRow(pc)).revoked_at; later(5); assert.equal(said(await call(amy, `/api/launchers/${pc.id}/disable`, 'POST')), 'ok'); assert.ok(revokedAt < clock); assert.equal((await launcherRow(pc)).revoked_at, clock, '再停用一次會改時間'); assert.notEqual((await pair(amy, { deviceToken: pc.token })).id, pc.id, '停用的不沿用');
  // 紀錄最多二十筆，新的在前；資料不會自動刪，排程也不清
  assert.equal(after.logs.length, 20); assert.deepEqual(after.logs.map(each => each.createdAt), after.logs.map(each => each.createdAt).toSorted().toReversed()); const kept = await count('launcher_jobs'); later(100 * DAY); await kit.runScheduled(); assert.equal(await count('launcher_jobs'), kept);

  // ==================== 不外流 ====================
  const secrets = [pc, spare, benPc, revoked, carlPc].map(each => each.token), hashes = (await db.all('SELECT token_hash FROM launchers')).map(each => each.token_hash), text = JSON.stringify(await snapshot()); for (const secret of [...secrets, issued.otp, good, ...['1', '2', '3', '4', '5', 'c'].map(KEY)]) assert.ok(!text.includes(secret), '資料庫沒有原文');
  await db.run('UPDATE participants SET token_expires_at = ? WHERE id IN (?, ?, ?)', clock + DAY, amy.id, ben.id, boss.id); await refresh(); const own = JSON.stringify(await state(amy)), theirs = JSON.stringify([await state(ben), (await call(boss, '/api/launcher')).body]); for (const secret of [...secrets, ...hashes, sha(KEY('5'))]) assert.ok(!own.includes(secret) && !theirs.includes(secret)); for (const hidden of [pc.id, spare.id, bot.id, 'E:/spare']) assert.ok(!theirs.includes(hidden), '別人的頁面看不到我的電腦');
  // 內容要是 JSON 物件
  console.error = () => {}; const empty = await kit.app(new Request('http://localhost/api/launcher/pair', { method: 'POST', body: 'null' }), 'http://localhost'); console.error = printError; assert.deepEqual([empty.status, (await empty.json()).error.code], [400, 'INVALID_REQUEST']);
  console.log('launcher-contract-test：全部通過');
} finally { console.error = printError; await kit.close(); }
