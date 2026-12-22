// 驗收測試：技能裝到一半程序被砍，再同步一次一定修得好，而且 AI 看不到只裝一半的技能
// 修正前：資料夾留著一半的檔案、沒有標記檔，之後每次都當成別人裝的，不覆蓋
// 測：真的跑 aigile-setup.mjs，在每一個寫檔／改名／刪除的動作強制結束，再正常跑一次
// 用法：node scripts/skill-install-interrupt-test.js
import './test-home.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SETUP = fileURLToPath(new URL('../public/aigile-setup.mjs', import.meta.url));
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-interrupt-'));
const pack = v => ({ 'SKILL.md': `---\nname: demo\ndescription: d\n---\n第 ${v} 版\n`, 'ref/a.md': `a${v}`.repeat(50), 'ref/b.md': `b${v}`.repeat(50) });
const filesOf = o => Object.entries(o).map(([p, text]) => ({ path: p, text }));
let version = 1, reports = [];
const server = http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const files = filesOf(pack(version)), sum = sha(JSON.stringify(files.map(x => [x.path, x.text]).sort((a, b) => (a[0] < b[0] ? -1 : 1))));
  if (req.method === 'POST') reports.push([req.url, JSON.parse(Buffer.concat(chunks))]);
  const body = req.url === '/api/me' ? { memberType: 'ai', name: 'PG', participantId: 'p1' }
    : req.url === '/api/me/watcher-env' ? { agent: 'PG_X' }
    : req.url === '/api/me/skills' ? { projects: ['P'], items: [{ skillId: 's' + version, project: 'P', name: 'demo', version, sha256: sum, kind: 'skill', roles: [], own: false, install: true }] }
    : req.url.endsWith('/files') ? { files } : { ok: true };
  res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;
// 第 KILL_AT 個動作強制結束；寫檔的先寫一半
const hook = path.join(root, 'hook.cjs');
fs.writeFileSync(hook, `const fs = require('fs'); let n = 0; const at = Number(process.env.KILL_AT || 0);
for (const k of ['writeFileSync', 'renameSync', 'rmSync', 'mkdirSync', 'unlinkSync']) { const f = fs[k]; fs[k] = function (p, ...a) {
  if (!/\\.(aigile|claude)/.test(String(p))) return f.call(this, p, ...a);
  if (++n === at) { if (k === 'writeFileSync') f.call(this, p, String(a[0]).slice(0, String(a[0]).length >> 1)); if (k === 'rmSync' && fs.existsSync(p + '/.aigile-skill.json')) fs.unlinkSync(p + '/.aigile-skill.json'); process.kill(process.pid, 'SIGKILL'); }
  return f.call(this, p, ...a); }; }
process.on('exit', () => { if (process.env.COUNT_FILE) fs.appendFileSync(process.env.COUNT_FILE, String(n)); });
require('module').syncBuiltinESMExports();`);
const run = (wd, env = {}) => new Promise(ok => execFile(process.execPath, ['--require', hook, SETUP, '--agent', 'PG_X', '--base', BASE, '--tool', 'claude', '--skills-only'], { cwd: wd, env: { ...process.env, AIGILE_TOKEN: '', CLAUDECODE: '', CODEX_HOME: '', AIGILE_SETUP_UPDATED: '1', ...env } }, (e, out, err) => ok({ code: e ? e.code ?? e.signal : 0, out: out + err })));
let seq = 0;
const work = () => { const wd = path.join(root, 'w' + ++seq); fs.mkdirSync(path.join(wd, '.aigile/PG_X'), { recursive: true }); fs.writeFileSync(path.join(wd, '.aigile/PG_X/.token'), 'tok'); return wd; };
const demo = wd => path.join(wd, '.claude/skills/demo');
const has = (wd, v) => Object.entries(pack(v)).every(([p, text]) => { try { return fs.readFileSync(path.join(demo(wd), p), 'utf8') === text; } catch { return false; } });
const failures = [];
const check = async (name, fn) => { try { await fn(); console.log('✓', name); } catch (e) { failures.push(name); console.log('✗', name, '\n ', e.message.split('\n').slice(0, 8).join(' ')); } };

try {
  version = 1;
  const seeded = work(); assert.equal((await run(seeded)).code, 0); assert.ok(has(seeded, 1));
  for (const kind of ['首次安裝', '升級']) await check(`${kind}：任何一點中斷，AI 都看不到半套，再跑一次就好`, async () => {
    version = kind === '升級' ? 2 : 1;
    const start = () => { const wd = work(); if (kind === '升級') fs.cpSync(seeded, wd, { recursive: true, force: true }); return wd; };
    const count = path.join(root, 'count' + seq); assert.equal((await run(start(), { COUNT_FILE: count })).code, 0);
    const steps = Number(fs.readFileSync(count, 'utf8')); assert.ok(steps > 5, `動作數 ${steps}`);
    const half = [], stuck = [];
    for (let i = 1; i <= steps; i++) {
      const wd = start(); assert.notEqual((await run(wd, { KILL_AT: String(i) })).code, 0, `第 ${i} 個動作應該被砍`);
      if (fs.existsSync(demo(wd)) && !has(wd, 1) && !has(wd, 2)) half.push(i);
      await run(wd); if (!has(wd, version)) stuck.push(i);
    }
    assert.deepEqual({ half, stuck }, { half: [], stuck: [] }, `共 ${steps} 個中斷點，半套 ${half.length}、修不好 ${stuck.length}`);
  });

  await check('舊版工具留下的半套（沒有標記檔）會修好', async () => {
    version = 1; const wd = work(), p = pack(1);
    fs.mkdirSync(path.join(demo(wd), 'ref'), { recursive: true }); fs.writeFileSync(path.join(demo(wd), 'SKILL.md'), p['SKILL.md']); fs.writeFileSync(path.join(demo(wd), 'ref/a.md'), p['ref/a.md'].slice(0, 9));
    await run(wd); assert.ok(has(wd, 1));
  });
  await check('舊版工具升級到一半（寫了幾個新檔、標記檔寫到一半）會修好', async () => {
    version = 2; const wd = work(), p = pack(2); fs.cpSync(seeded, wd, { recursive: true, force: true });
    fs.rmSync(demo(wd), { recursive: true }); fs.mkdirSync(demo(wd));
    fs.writeFileSync(path.join(demo(wd), 'SKILL.md'), p['SKILL.md']); fs.writeFileSync(path.join(demo(wd), '.aigile-skill.json'), '{"agent":"PG'); fs.writeFileSync(path.join(demo(wd), '.DS_Store'), 'x');
    const o = await run(wd); assert.ok(has(wd, 2), o.out);
  });
  await check('裝過之後，人把資料夾換成自己的：出新版也不動', async () => {
    version = 2; const wd = work(); fs.cpSync(seeded, wd, { recursive: true, force: true });
    fs.rmSync(demo(wd), { recursive: true }); fs.mkdirSync(demo(wd)); fs.writeFileSync(path.join(demo(wd), 'SKILL.md'), '我自己寫的');
    const o = await run(wd); assert.deepEqual(fs.readdirSync(demo(wd)), ['SKILL.md']); assert.equal(fs.readFileSync(path.join(demo(wd), 'SKILL.md'), 'utf8'), '我自己寫的'); assert.match(o.out, /沒有覆蓋/); assert.match(o.out, /改名/);
  });
  await check('技能路徑是失效的連結：換成新裝的', async () => {
    version = 1; const wd = work(); fs.mkdirSync(path.dirname(demo(wd)), { recursive: true });
    fs.symlinkSync(path.join(wd, 'gone'), demo(wd), 'junction');
    const o = await run(wd); assert.ok(has(wd, 1), o.out);
  });
  await check('安裝紀錄和實際版本不同：以實際的為準', async () => {
    version = 2; const wd = work(); fs.cpSync(seeded, wd, { recursive: true, force: true });
    const man = path.join(wd, '.aigile/PG_X/skills.json'), old = fs.readFileSync(man); await run(wd); assert.ok(has(wd, 2));
    fs.writeFileSync(man, old); version = 1; await run(wd); assert.ok(has(wd, 1));
  });
  await check('正常裝完不留暫存', async () => { version = 1; const wd = work(); await run(wd); assert.deepEqual([fs.existsSync(path.join(wd, '.aigile/PG_X/staging')), fs.readdirSync(path.join(wd, '.claude/skills'))], [false, ['demo']]); });
  await check('人自己放的同名資料夾不動', async () => {
    version = 1; const wd = work(); fs.mkdirSync(demo(wd), { recursive: true }); fs.writeFileSync(path.join(demo(wd), 'SKILL.md'), '我自己寫的');
    const o = await run(wd); assert.equal(fs.readFileSync(path.join(demo(wd), 'SKILL.md'), 'utf8'), '我自己寫的'); assert.match(o.out, /沒有覆蓋/);
  });
  // 改名出錯：RULE 是 (來源, 目的, 第幾次) => 錯誤碼
  const faulty = (wd, rule) => { const f = path.join(root, `rule${++seq}.cjs`); fs.writeFileSync(f, `const fs = require('fs'), real = fs.renameSync; let n = 0; fs.renameSync = (a, b) => { const code = (${rule})(String(a).replace(/\\\\/g, '/'), String(b).replace(/\\\\/g, '/'), () => ++n); if (code) throw Object.assign(new Error(code), { code }); return real(a, b); }; require('module').syncBuiltinESMExports();`); return run(wd, { NODE_OPTIONS: `--require ${JSON.stringify(f)}` }); };
  const upgrade = () => { version = 2; reports = []; const wd = work(); fs.cpSync(seeded, wd, { recursive: true, force: true }); return wd; };
  await check('檔案被別的程式開著、一直換不了：舊版完整留著，回報失敗，放開後就好', async () => {
    const wd = upgrade(), o = await faulty(wd, "a => a.endsWith('/skills/demo') && 'EPERM'");
    assert.equal(o.code, 1, o.out); assert.ok(has(wd, 1), '舊版要完整'); assert.ok(reports.some(([u, b]) => u.endsWith('sync-status') && b.state === 'failed'), '要回報失敗');
    await run(wd); assert.ok(has(wd, 2));
  });
  await check('只是暫時開著：等一下就換好', async () => { const wd = upgrade(), o = await faulty(wd, "(a, b, n) => a.endsWith('/skills/demo') && n() <= 2 && 'EPERM'"); assert.equal(o.code, 0, o.out); assert.ok(has(wd, 2)); });
  await check('舊的搬走了、新的放不進去：把舊的放回來', async () => { const wd = upgrade(), o = await faulty(wd, "(a, b) => b.endsWith('/skills/demo') && !a.endsWith('.old') && 'EIO'"); assert.equal(o.code, 1, o.out); assert.ok(has(wd, 1)); });
  await check('技能資料夾和 .aigile 之間不能改名（分開的掛載）：照樣裝得好', async () => { const wd = upgrade(), o = await faulty(wd, "(a, b) => a.includes('.aigile/PG_X') !== b.includes('.aigile/PG_X') && 'EXDEV'"); assert.equal(o.code, 0, o.out); assert.ok(has(wd, 2)); assert.deepEqual(fs.readdirSync(path.join(wd, '.claude/skills')), ['demo']); });
  await check('另一個同步剛好先裝好同一版：算成功', async () => {
    const wd = upgrade(), other = work(); await run(other);
    const o = await faulty(wd, `(a, b) => { if (!b.endsWith('/skills/demo') || a.endsWith('.old')) return; fs.cpSync(${JSON.stringify(demo(other))}, b, { recursive: true }); return 'ENOTEMPTY'; }`);
    assert.equal(o.code, 0, o.out); assert.ok(has(wd, 2));
  });
  await check('別的同步正在用的暫存不清，放很久的才清', async () => {
    version = 1; const wd = work(), st = path.join(wd, '.aigile/PG_X/staging'); for (const n of ['busy', 'stale']) fs.mkdirSync(path.join(st, n), { recursive: true });
    fs.utimesSync(path.join(st, 'stale'), new Date(Date.now() - 7200_000), new Date(Date.now() - 7200_000)); await run(wd); assert.deepEqual(fs.readdirSync(st), ['busy']);
  });
} finally {
  server.close(); server.closeAllConnections?.();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
if (failures.length) { console.error(`skill-install-interrupt-test：${failures.length} 項失敗`); process.exit(1); }
console.log('skill-install-interrupt-test：全部通過');
