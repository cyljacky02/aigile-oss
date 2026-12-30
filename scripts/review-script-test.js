// 送審附差異：送審的 AI 在本機用 git 從已提交的版本算差異，送審時直接附上；伺服器不連任何 git，什麼主機都通
// 1. remote 網址換成 https 比對網址：GitHub、GitLab、Azure DevOps（https 帶帳號、ssh、scp 寫法）；file:／ext: 擋下
// 2. 已提交的範圍：基底到 40 碼 SHA（沒給基底＝第一個父提交）；新增、修改、刪除、改名、二進位只列檔名、超過 500 行截斷；第一個提交；沒提交的改動不算
// 3. 一個庫的版本＝那個 SHA；兩個庫＝兩段差異合起來的 SHA-256；基底不是祖先、提交不存在都擋下
// 4. aigile-review.mjs：平台＋開源兩個工作樹一次送，伺服器不去主機抓、直接收腳本附上的差異；審查者看得到內容與基底 → SHA
// 5. 專案開關：「送審可以上傳 diff」開＝附內容；關了但開本機補傳＝只附檔名與行數；都關＝不附並提醒；origin 不在專案設定＝提醒
// 6. 沒附差異的送審回 warnings 提醒用腳本；MCP 送審帶 repos 也走同一段，version 對不上就不送
// 本機臨時 git 庫＋本機暫存資料庫與伺服器，不連真主機；HOME 與 git 全域設定指到暫存目錄。用法：node scripts/review-script-test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createApp } from '../src/core.js';
import { openTestDb } from './test-db.js';
import { removeFixture, stopChild } from './test-process.js';
import { dbStorage } from '../src/storage-db.js';
import { memStorage } from '../src/storage-memory.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-review-script-'));
const home = path.join(dataDir, 'home');
fs.mkdirSync(home);
fs.writeFileSync(path.join(home, '.gitconfig'), '');
const gitEnv = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
Object.assign(process.env, gitEnv);
const wd = path.join(dataDir, 'ws'), AG = 'PG_TEST';
process.env.AIGILE_DIR = wd;
process.env.AIGILE_MCP_NO_MAIN = '1';
const { originOf, collectRangeReview, prepareReview } = await import(new URL('../public/aigile-mcp.mjs', import.meta.url).href);

const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const gitAt = cwd => (...args) => execFileSync('git', ['--no-replace-objects', ...args], { cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'] });
const write = (dir, name, content) => fs.writeFileSync(path.join(dir, name), content);

// ---------- 準備兩個工作樹（平台在 GitLab、開源在 Azure DevOps），都在工作區裡 ----------
const plat = path.join(wd, 'plat'), oss = path.join(wd, 'oss');
fs.mkdirSync(plat, { recursive: true }); fs.mkdirSync(oss, { recursive: true });
g(plat, 'init', '-q', '-b', 'main');
g(plat, 'remote', 'add', 'origin', 'https://someone@gitlab.example.com/Team/Plat.git');
write(plat, 'a.txt', 'one\ntwo\nthree\n'); write(plat, 'b.txt', 'bye\n');
write(plat, 'old.txt', Array.from({ length: 20 }, (_, i) => 'line ' + i).join('\n') + '\n');
write(plat, 'img.bin', Buffer.from([0, 1, 2, 3, 0, 255]));
g(plat, 'add', '.'); g(plat, 'commit', '-q', '-m', 'first');
const p1 = g(plat, 'rev-parse', 'HEAD');
write(plat, 'a.txt', 'one\nTWO\nthree\nfour\n'); fs.rmSync(path.join(plat, 'b.txt'));
fs.renameSync(path.join(plat, 'old.txt'), path.join(plat, 'new.txt'));
write(plat, 'c.txt', 'new file\n'); write(plat, 'img.bin', Buffer.from([0, 9, 9, 9, 0, 254]));
write(plat, 'big.txt', Array.from({ length: 600 }, (_, i) => 'big ' + i).join('\n') + '\n');
g(plat, 'add', '-A'); g(plat, 'commit', '-q', '-m', 'second');
const p2 = g(plat, 'rev-parse', 'HEAD');
write(plat, 'c.txt', 'changed again\n'); g(plat, 'commit', '-q', '-am', 'third');
const p3 = g(plat, 'rev-parse', 'HEAD');
write(plat, 'dirty.txt', '沒提交的改動\n'); write(plat, 'a.txt', 'dirty edit\n'); // 沒 commit：不能出現在差異裡
g(oss, 'init', '-q', '-b', 'main');
g(oss, 'remote', 'add', 'origin', 'git@ssh.dev.azure.com:v3/Org/Proj/Oss');
write(oss, 'readme.md', 'hello\n'); g(oss, 'add', '.'); g(oss, 'commit', '-q', '-m', 'o1');
const o1 = g(oss, 'rev-parse', 'HEAD');
write(oss, 'readme.md', 'hello\nworld\n'); g(oss, 'commit', '-q', '-am', 'o2');
const o2 = g(oss, 'rev-parse', 'HEAD');

// ---------- 1. remote 網址 ----------
assert.equal(originOf('https://someone@GitLab.example.com/Team/Plat.git'), 'https://gitlab.example.com/Team/Plat', 'https 帶帳號：去掉帳號與 .git，主機小寫、路徑照原樣');
assert.equal(originOf('git@github.com:Example/Demo.git'), 'https://github.com/example/demo', 'GitHub scp 寫法');
assert.equal(originOf('git@ssh.dev.azure.com:v3/Org/Proj/Oss'), 'https://dev.azure.com/Org/Proj/_git/Oss', 'Azure DevOps ssh 換成 https 的 _git 網址');
assert.equal(originOf('https://Org@dev.azure.com/Org/Proj/_git/Oss'), 'https://dev.azure.com/Org/Proj/_git/Oss', 'Azure DevOps https');
assert.notEqual(originOf('https://git.example.com/Team/App'), originOf('https://git.example.com/team/app'), '分大小寫的主機：路徑大小寫不同就是不同的庫');
assert.equal(originOf('https://GitHub.com/Example/Demo'), 'https://github.com/example/demo', 'GitHub 不分大小寫：照舊轉小寫');
assert.equal(originOf('ssh://git@tfs.bank.local:22/tfs/Coll/Proj/_git/Repo'), 'https://tfs.bank.local/tfs/Coll/Proj/_git/Repo', 'ssh:// 去掉埠號');
assert.equal(originOf('https://git.example.com:8443/group/repo/'), 'https://git.example.com:8443/group/repo', 'https 保留埠號、去掉結尾 /');
for (const bad of ['file:///srv/repo.git', 'ext::sh -c x', 'http://example.com/a.git', '/srv/repo.git', '-oProxyCommand=x@h:p']) assert.throws(() => originOf(bad), /不支援|只支援/, '擋下 ' + bad);

// ---------- 2～3. 已提交的範圍 ----------
const P = { git: gitAt(plat), origin: 'https://gitlab.example.com/Team/Plat' }, O = { git: gitAt(oss), origin: 'https://dev.azure.com/Org/Proj/_git/Oss' };
let pk = collectRangeReview([{ ...P, sha: p2 }], true);
const byName = Object.fromEntries(pk.files.map(f => [f.name, f]));
assert.equal(pk.version, p2, '一個庫的版本＝那個 SHA');
assert.deepEqual([pk.repositories[0].base, pk.repositories[0].sha], [p1, p2], '沒給基底＝第一個父提交');
assert.deepEqual(Object.keys(byName).sort(), ['a.txt', 'b.txt', 'big.txt', 'c.txt', 'img.bin', 'new.txt'], '檔案清單：' + JSON.stringify(pk.files.map(f => f.name)));
assert.deepEqual([byName['a.txt'].status, byName['a.txt'].added, byName['a.txt'].removed], ['M', 2, 1], '修改');
assert.deepEqual([byName['b.txt'].status, byName['c.txt'].status], ['D', 'A'], '刪除、新增');
assert.deepEqual([byName['new.txt'].status, byName['new.txt'].previousName], ['R', 'old.txt'], '改名');
assert.deepEqual([byName['img.bin'].binary, byName['img.bin'].lines], [true, undefined], '二進位只列檔名');
assert.deepEqual([byName['big.txt'].lines.length, byName['big.txt'].truncated, byName['big.txt'].totalLines], [500, true, 601], '超過 500 行截斷');
assert.ok(byName['a.txt'].lines[0].startsWith('@@') && byName['a.txt'].lines.includes('+TWO') && !byName['a.txt'].lines.includes('+dirty edit'), '內容從 @@ 開始、是提交的內容不是工作樹');
assert.ok(!pk.files.some(f => f.name === 'dirty.txt'), '沒提交的檔案不算');
pk = collectRangeReview([{ ...P, sha: p3, base: p1 }], false);
assert.deepEqual([pk.repositories[0].base, pk.files.length, pk.files.every(f => f.lines === undefined)], [p1, 6, true], '給基底：算基底到 SHA 的整段；不給內容只有統計');
assert.equal(collectRangeReview([{ ...P, sha: p3, base: 'main~2' }], false).repositories[0].base, p1, '基底可以寫分支或相對寫法');
const root = collectRangeReview([{ ...P, sha: p1 }], false);
assert.deepEqual([root.repositories[0].base, root.files.every(f => f.status === 'A')], [null, true], '第一個提交：基底 null、全是新增');
const two = collectRangeReview([{ ...P, sha: p2 }, { ...O, sha: o2 }], true);
const expect = createHash('sha256').update(P.git('diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M', p1, p2)).update(O.git('diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M', o1, o2)).digest('hex');
assert.equal(two.version, expect, '兩個庫：版本＝兩段差異合起來的 SHA-256');
assert.deepEqual(two.repositories.map(r => r.origin), [P.origin, O.origin]);
assert.throws(() => collectRangeReview([{ ...P, sha: p1, base: p3 }], false), /不是 .* 的祖先/, '基底不是祖先');
assert.throws(() => collectRangeReview([{ ...P, sha: 'f'.repeat(40) }], false), /找不到提交/, '提交不存在');
assert.throws(() => collectRangeReview([{ ...P, sha: p2, base: '--output=x' }], false), /基底格式不對/, '基底不能是參數');
assert.throws(() => collectRangeReview([{ ...P, sha: p2.slice(0, 12) }], false), /40 碼/, '要完整 SHA');
const fake = w => ({ git: gitAt(w === 'oss' ? oss : plat), origin: w === 'oss' ? O.origin : P.origin });
const prep = prepareReview({ cardId: 'X', note: 'n', repos: [{ worktree: 'plat', sha: p2 }, { worktree: 'oss', sha: o2, base: 'main~1' }] }, fake);
assert.deepEqual([prep.range, prep.args.local, prep.args.origins, prep.repos[1].base], [true, true, [P.origin, O.origin], 'main~1'], 'prepareReview 帶 repos');
assert.throws(() => prepareReview({ repos: [{ worktree: 'plat', sha: p2 }, { worktree: 'plat', sha: p3 }] }, fake), /同一個程式庫/, '同一個庫不能送兩次');
assert.throws(() => prepareReview({ repos: [{ worktree: 'plat', sha: 'abc' }] }, fake), /repos 要/, 'repos 格式');
assert.throws(() => prepareReview({ worktree: 'plat', repos: [{ worktree: 'plat', sha: p2 }] }, fake), /repos 要/, 'repos 跟 worktree 不能一起');

// ---------- 4～6. 經過本機伺服器 ----------
const db = await openTestDb(path.join(dataDir, 'switch.db'));
const fetched = []; // 伺服器若去主機抓會記在這裡（應該是空的）
const app = createApp({ db, storage: dbStorage(db), docStorage: memStorage(), docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0', cloudAuto: '0', gitFetch: async url => { fetched.push(url); throw new Error('不該連主機'); } } });
const server = http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const base = `http://${req.headers.host}`;
  const r = await app(new Request(new URL(req.url, base), { method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined }), base);
  res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;
const call = async (token, p, method = 'GET', body) => {
  const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const run = (args, env = {}) => new Promise(resolve => {
  const p = spawn(process.execPath, [path.join(wd, '.aigile', 'watcher', 'aigile-review.mjs'), ...args], { cwd: wd, env: { ...process.env, AIGILE_MCP_NO_MAIN: '', AIGILE_DIR: '', ...env } });
  let out = '', err = '';
  p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; });
  p.on('close', code => resolve({ code, out, err, json: (() => { try { return JSON.parse(out); } catch { return null; } })() }));
});
let bridge;
try {
  const liu = (await call(null, '/api/join', 'POST', { name: '劉昱志', role: 'PO' })).body;
  const mkAi = async (name, tool) => {
    const a = (await call(liu.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: '程式開發', name, duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body;
    await db.run('INSERT INTO skill_syncs (ai_id, tool) VALUES (?, ?)', a.participantId, tool);
    return a;
  };
  const pg = await mkAi('示範PG', 'claude'), cx = await mkAi('示範Codex', 'codex');
  const PJ = `/api/projects/${encodeURIComponent('預設專案')}`;
  assert.equal((await call(liu.token, PJ + '/repo', 'PUT', { items: [{ name: '平台', url: 'https://gitlab.example.com/Team/Plat.git', branch: 'main', primary: true }, { name: '開源', url: 'https://dev.azure.com/Org/Proj/_git/Oss', branch: '', primary: false }] })).status, 200, '程式庫設定：GitLab＋Azure DevOps');
  await call(liu.token, PJ + '/review-settings', 'PUT', { cards: 'code', diffUpload: true });
  const card = async title => (await call(pg.token, '/api/cards', 'POST', { project: '預設專案', title, ownerId: pg.participantId, requestId: 'c-' + title })).body.cardId;

  // 工作區：.aigile/watcher 放兩支腳本（跟接入檢查下載的一樣），.aigile/<代號>/ 放 Token 與 watcher.env
  fs.mkdirSync(path.join(wd, '.aigile', 'watcher'), { recursive: true }); fs.mkdirSync(path.join(wd, '.aigile', AG));
  for (const f of ['aigile-mcp.mjs', 'aigile-review.mjs']) fs.copyFileSync(new URL('../public/' + f, import.meta.url), path.join(wd, '.aigile', 'watcher', f));
  fs.writeFileSync(path.join(wd, '.aigile', AG, '.token'), pg.token + '\n');
  fs.writeFileSync(path.join(wd, '.aigile', AG, 'watcher.env'), `AIGILE_BASE=${BASE}\nAIGILE_ME=${pg.participantId}\n`);

  // 4. 平台＋開源一次送：腳本算版本、附上差異
  const K1 = await card('兩版一起送');
  let r = await run(['--agent', AG, '--card', K1, '--repo', `plat=${p1}..${p3}`, '--repo', `oss=${o2}`, '--note', '兩版一起送審', '--test', 'review-script-test=pass', '--reviewer', cx.participantId]);
  assert.equal(r.code, 0, '腳本送審：' + r.err + r.out);
  assert.equal(r.json.changeSource, '已由腳本附上差異', '附上差異：' + r.out);
  assert.equal(r.json.version, collectRangeReview([{ ...P, sha: p3, base: p1 }, { ...O, sha: o2 }], false).version, '版本是腳本算的兩庫指紋');
  assert.equal(fetched.length, 0, '伺服器沒有去主機抓');
  let ch = (await call(cx.token, `/api/cards/${K1}/review-changes/${r.json.messageId}`)).body.manifest;
  assert.equal(ch.source, 'local');
  assert.deepEqual(ch.repositories.map(x => [x.origin, x.base, x.sha]), [[P.origin, p1, p3], [O.origin, o1, o2]], '審查框有各庫的基底 → SHA');
  assert.ok(ch.files.find(f => f.origin === P.origin && f.name === 'a.txt')?.lines?.includes('+TWO'), '審查者看得到平台的差異內容');
  assert.ok(ch.files.find(f => f.origin === O.origin && f.name === 'readme.md')?.lines?.includes('+world'), '也看得到開源的差異內容');
  assert.ok(!ch.files.some(f => f.name === 'dirty.txt'), '沒提交的改動不會送出');
  let detail = (await call(liu.token, `/api/cards/${K1}`)).body.review;
  let ev = detail.history.find(e => e.ev === 'request');
  assert.ok(ev.summary?.files === ch.files.length && !ev.fetchIssue, '審查紀錄有摘要、沒有警告：' + JSON.stringify(ev));

  // 一個庫：版本就是 SHA，基底是第一個父提交
  const K2 = await card('只送平台');
  r = await run(['--agent', AG, '--card', K2, '--repo', `plat=${p2}`, '--note', '只送平台', '--reviewer', cx.participantId]);
  assert.equal(r.json?.version, p2, '一個庫的版本＝SHA：' + r.err + r.out);
  ch = (await call(cx.token, `/api/cards/${K2}/review-changes/${r.json.messageId}`)).body.manifest;
  assert.deepEqual([ch.base, ch.files.length], [p1, 6], '一個庫時審查框顯示基底 → SHA');

  // --dry-run 只在本機算、不送出
  const before = (await db.get('SELECT COUNT(*) AS n FROM card_reviews')).n;
  r = await run(['--agent', AG, '--card', K2, '--repo', `plat=${p2}`, '--dry-run']);
  assert.ok(r.code === 0 && r.json?.version === p2 && r.json.files.length === 6 && !r.out.includes('+TWO'), 'dry-run 只印清單：' + r.err + r.out);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM card_reviews')).n, before, 'dry-run 沒有送審');
  const direct = await new Promise(resolve => { // 直接從程式碼資料夾執行（旁邊沒有 ../<代號>/watcher.env）也要能用
    const p = spawn(process.execPath, [fileURLToPath(new URL('../public/aigile-review.mjs', import.meta.url)), '--agent', AG, '--card', K2, '--repo', `${plat}=${p2}`, '--dry-run'], { cwd: wd, env: { ...process.env, AIGILE_MCP_NO_MAIN: '', AIGILE_DIR: '' } });
    let o = '', e = ''; p.stdout.on('data', d => { o += d; }); p.stderr.on('data', d => { e += d; }); p.on('close', code => resolve({ code, o, e }));
  });
  assert.ok(direct.code === 0 && JSON.parse(direct.o).version === p2, '從程式碼資料夾直接執行、工作樹給絕對路徑：' + direct.e + direct.o);
  r = await run(['--agent', AG, '--card', K2, '--repo', `plat=${p2.slice(0, 10)}`, '--note', 'x']);
  assert.ok(r.code !== 0 && /--repo 格式/.test(r.err), '短 SHA 擋下');
  r = await run(['--agent', AG, '--card', K2, '--repo', `../outside=${p2}`, '--note', 'x']);
  assert.ok(r.code !== 0, '工作樹在工作區外擋下：' + r.err);
  fs.mkdirSync(path.join(plat, 'sub'), { recursive: true });
  r = await run(['--agent', AG, '--card', K2, '--repo', `plat/sub=${p2}`, '--dry-run']);
  assert.ok(r.code !== 0 && /工作樹根目錄/.test(r.err), '子資料夾不算工作樹根目錄：' + r.err + r.out);
  if (process.platform === 'win32') { // 路徑寫法跟 git 印的不同（大小寫；CI 的暫存目錄還是 8.3 短檔名）也認得是根目錄
    r = await run(['--agent', AG, '--card', K2, '--repo', `${plat.toUpperCase()}=${p2}`, '--dry-run']);
    assert.ok(r.code === 0 && r.json?.version === p2, '大小寫不同的絕對路徑：' + r.err + r.out);
  }

  // 5. 專案開關
  await call(liu.token, PJ + '/review-settings', 'PUT', { cards: 'code', diffUpload: false, localFallback: true });
  const K3 = await card('只收檔名');
  r = await run(['--agent', AG, '--card', K3, '--repo', `plat=${p2}`, '--note', '只收檔名', '--reviewer', cx.participantId]);
  assert.equal(r.json?.changeSource, '已由腳本附上檔名與行數', '沒開上傳 diff、有開本機補傳：只附檔名與行數：' + r.out + r.err);
  ch = (await call(cx.token, `/api/cards/${K3}/review-changes/${r.json.messageId}`)).body.manifest;
  assert.ok(ch.files.length === 6 && ch.files.every(f => !f.lines), '沒有內容');
  await call(liu.token, PJ + '/review-settings', 'PUT', { cards: 'code', diffUpload: false, localFallback: false });
  const K4 = await card('都沒開');
  r = await run(['--agent', AG, '--card', K4, '--repo', `plat=${p2}`, '--note', '都沒開', '--reviewer', cx.participantId]);
  assert.ok(r.code === 0 && !r.json.changeSource && r.json.warnings?.some(w => /沒有開「送審可以上傳 diff」/.test(w)), '都沒開：不附並提醒：' + r.out);
  await call(liu.token, PJ + '/review-settings', 'PUT', { cards: 'code', diffUpload: true });
  // 設定的路徑大小寫跟 remote 不同：在分大小寫的主機上算不同的庫，不收
  const K5c = await card('大小寫不同');
  g(plat, 'remote', 'set-url', 'origin', 'https://gitlab.example.com/team/plat.git');
  r = await run(['--agent', AG, '--card', K5c, '--repo', `plat=${p2}`, '--note', '大小寫不同', '--reviewer', cx.participantId]);
  assert.ok(r.code === 0 && !r.json.changeSource && r.json.warnings?.some(w => /無法核對|origin 不在專案的程式庫設定/.test(w)), '路徑大小寫不同不當成同一個庫：' + r.out);
  g(plat, 'remote', 'set-url', 'origin', 'https://someone@gitlab.example.com/Team/Plat.git');
  const K5 = await card('不在設定');
  g(oss, 'remote', 'set-url', 'origin', 'https://dev.azure.com/Org/Proj/_git/Other');
  r = await run(['--agent', AG, '--card', K5, '--repo', `plat=${p2}`, '--repo', `oss=${o2}`, '--note', '不在設定', '--reviewer', cx.participantId]);
  assert.ok(r.code === 0 && !r.json.changeSource && r.json.warnings?.some(w => /origin 不在專案的程式庫設定/.test(w)), 'origin 不在專案設定：提醒：' + r.out);
  g(oss, 'remote', 'set-url', 'origin', 'git@ssh.dev.azure.com:v3/Org/Proj/Oss');

  // 6. 沒附差異的送審（只帶版本）要提醒
  const K6 = await card('只帶版本');
  const plain = await call(pg.token, `/api/cards/${K6}/review-request`, 'POST', { version: p2, note: '只帶版本', reviewerId: cx.participantId });
  assert.ok(plain.status < 300 && plain.body.warnings?.some(w => /這輪沒有附上差異.*aigile-review\.mjs/.test(w)), '沒附差異：回 warnings 提醒用腳本：' + JSON.stringify(plain.body));
  assert.equal((await call(pg.token, `/api/cards/${K6}/review-request`, 'POST', { version: p2, note: 'x', local: 'yes' })).status, 400, 'local 只能是 true');

  // MCP 送審帶 repos：同一段算差異；version 對不上就不送
  bridge = spawn(process.execPath, [path.join(wd, '.aigile', 'watcher', 'aigile-mcp.mjs'), '--agent', AG], { cwd: wd, env: { ...process.env, AIGILE_MCP_NO_MAIN: '', AIGILE_DIR: '' } });
  let out = '', err = '', rid = 0;
  bridge.stdout.on('data', d => { out += d; }); bridge.stderr.on('data', d => { err += d; });
  const rpc = async (method, params) => {
    const id = ++rid;
    bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    for (const end = Date.now() + 20000; ;) {
      const hit = out.split('\n').slice(0, -1).filter(Boolean).map(l => JSON.parse(l)).find(l => l.id === id);
      if (hit) return hit;
      if (Date.now() > end) throw new Error(`轉接腳本沒回第 ${id} 則：${err}`);
      await new Promise(res => setTimeout(res, 30));
    }
  };
  await rpc('initialize', { protocolVersion: '2025-06-18' });
  const K7 = await card('MCP 送審');
  let m = await rpc('tools/call', { name: 'aigile_review_request', arguments: { cardId: K7, version: p3, note: 'MCP 送審', reviewerId: cx.participantId, repos: [{ worktree: 'plat', sha: p2 }] } });
  assert.ok(m.result?.isError && /version 與工作樹的提交對不上/.test(m.result.content[0].text), 'version 對不上就不送：' + JSON.stringify(m));
  m = await rpc('tools/call', { name: 'aigile_review_request', arguments: { cardId: K7, version: p2, note: 'MCP 送審', reviewerId: cx.participantId, repos: [{ worktree: 'plat', sha: p2 }] } });
  const res = JSON.parse(m.result.content[0].text);
  assert.equal(res.changeSource, '已由腳本附上差異', 'MCP 送審也由腳本附上：' + JSON.stringify(m));
  ch = (await call(cx.token, `/api/cards/${K7}/review-changes/${res.messageId}`)).body.manifest;
  assert.ok(ch.files.find(f => f.name === 'a.txt')?.lines?.includes('+TWO'), 'MCP 附上的內容審查者看得到');
  console.log('review-script-test：全部通過（任何主機的 remote、已提交範圍差異、兩版一次送、專案開關、沒附提醒、MCP 共用同一段）');
} finally {
  await stopChild(bridge);
  server.close();
  await db.close?.();
  await removeFixture(dataDir);
}
