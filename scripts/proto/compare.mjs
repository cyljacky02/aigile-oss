// Head to head on the same real server code: current sync vs desired-state delivery.
// node scripts/proto/compare.mjs            SQLite
// AIGILE_TEST_PG_URL=... node scripts/proto/compare.mjs   PostgreSQL
import '../test-home.mjs';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import http from 'node:http';
import { execFile } from 'node:child_process'; import { fileURLToPath } from 'node:url';
import { createApp } from '../../src/core.js'; import { openNodeDb } from '../../src/db-node.js'; import { dbStorage } from '../../src/storage-db.js'; import { scriptHashes } from '../script-hashes.mjs';
const N = Number(process.env.N || 300), Real = Date; let clock = null;
globalThis.Date = class extends Real { constructor(...a) { if (a.length) super(...a); else super(clock ? clock() : Real.now()); } static now() { return clock ? clock() : Real.now(); } };
let seed = Number(process.env.SEED || 7); const rnd = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 2147483648 * n); };
const pub = f => fileURLToPath(new URL('../../public/' + f, import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-cmp-'));
const PG = process.env.AIGILE_TEST_PG_URL;
const db = PG ? await (await import('../../src/db-pg.js')).openPgDb(PG, { schema: 'proto_' + process.pid }) : openNodeDb(path.join(dir, 's.db'));
const app = createApp({ db, storage: dbStorage(db), docText: '', scriptHashes: scriptHashes(), config: { openJoin: '1', rateLimitPerMin: '10000000' } });
const ce = console.error; console.error = () => {};
const call = async (t, p, method = 'GET', body, h = {}) => { const r = await app(new Request('http://localhost' + encodeURI(p), { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}`, ...h }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost'); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const skill = (n, v, extra = 0) => [{ path: 'SKILL.md', text: `---\nname: ${n}\ndescription: d${v}\n---\nrule ${v}\n` }, ...Array.from({ length: extra }, (_, i) => ({ path: `ref/${i}.md`, text: `${v}:${i}\n` + 'x'.repeat(500) }))];
const me = (await call('', '/api/join', 'POST', { name: 'Owner', role: 'PO' })).body, PJ = ['預設專案', '第二專案'];
const mk = async (n, watcher = true) => { const a = (await call(me.token, '/api/my-ais', 'POST', { projects: PJ, roleKey: 'PG', role: 'PG', name: n, duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body; const r = await db.get('SELECT code FROM participants WHERE id=?', a.participantId); if (watcher) await call(a.token, '/api/me', 'GET', null, { 'x-aigile-source': 'watcher' }); return { id: a.participantId, tok: a.token, ag: 'PG_' + r.code }; };
const publish = async (pj, f) => { const r = await call(me.token, `/api/projects/${pj}/skills`, 'POST', { files: f }); if (r.status !== 201) throw Error(JSON.stringify(r.body)); };
const names = ['one', 'two']; const ver = [1, 1]; for (const i of [0, 1]) await publish(PJ[i], skill(names[i], 1));
const sleepTurns = async n => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
const R = { db: PG ? 'postgres' : 'sqlite', schedules: N };

// ---- A. random races: 2-3 concurrent owner clicks (any scope), hostile clock, a publish at a random moment, then the AI runs until quiet
const hostile = () => { let t = Real.now() + rnd(1000); clock = () => { const k = rnd(20); if (k === 0) t -= rnd(5000); else if (k > 14) t += rnd(4); return t; }; };
const lost = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v));
{
  const cur = { http500: 0, rejected409: 0, modelWakes: 0, unapprovedInstalled: 0, notDoneAfterSuccess: 0 }, neu = { http500: 0, rejected: 0, modelWakes: 0, unapprovedInstalled: 0, notSynced: 0, approvalLost: 0 };
  for (let n = 0; n < N; n++) {
    const clicks = Array.from({ length: 2 + rnd(2) }, () => [null, ...PJ][rnd(3)]), gaps = clicks.map(() => rnd(6)), mid = rnd(2) === 0, w = rnd(2);
    for (const design of ['cur', 'neu']) {
      const ai = await mk(`${design}${n}`), approved = new Set();
      const seenOf = async () => (await call(ai.tok, '/api/me/skills')).body.items;
      const before = await seenOf(); hostile();
      const res = await Promise.all(clicks.map(async (project, i) => { await sleepTurns(gaps[i]); return design === 'cur' ? call(me.token, '/api/skill-sync', 'POST', { aiIds: [ai.id], ...(project ? { project } : {}) }) : call(me.token, `/api/my-ais/${ai.id}/skills/approve`, 'POST', { ...(project ? { project } : {}) }); }));
      res.forEach((r, i) => { if (r.status < 300) for (const s of before) if (!clicks[i] || s.project === clicks[i]) approved.add(s.sha256); });
      if (mid) { clock = null; ver[w]++; await publish(PJ[w], skill(names[w], ver[w])); hostile(); }
      if (design === 'cur') {
        cur.http500 += res.filter(r => r.status === 500).length; cur.rejected409 += res.filter(r => r.status === 409).length;
        const jobs = await db.all("SELECT text FROM dms WHERE ai_id = ? AND request_id LIKE 'skillsync_%'", ai.id); cur.modelWakes += jobs.length;
        let got = [];
        for (const j of jobs) { const p = /--project "([^"]+)"/.exec(j.text)?.[1] || null; const o = p ? { project: p } : {}; await call(ai.tok, '/api/me/skills/sync-status', 'POST', { state: 'running', ...o }); const its = (await seenOf()).filter(s => !p || s.project === p); got.push(...its); await call(ai.tok, '/api/me/skills/installed', 'POST', { skillIds: its.map(s => s.skillId), ...o }); }
        if (got.some(s => !approved.has(s.sha256))) cur.unapprovedInstalled++;
        if (jobs.length && (await call(me.token, '/api/skill-sync?ids=' + ai.id)).body.items[0].sync.state !== 'done') cur.notDoneAfterSuccess++;
      } else {
        neu.http500 += res.filter(r => r.status >= 500).length; neu.rejected += res.filter(r => r.status === 409).length;
        const d = (await call(ai.tok, '/api/me/skills/desired')).body; await call(ai.tok, '/api/me/skills/observed', 'POST', { etag: d.etag, ok: true });
        neu.modelWakes += (await db.all('SELECT id FROM dms WHERE ai_id = ?', ai.id)).length;
        if (d.items.some(s => !approved.has(s.sha256))) neu.unapprovedInstalled++;
        if ([...approved].some(h => !d.items.some(s => s.sha256 === h))) neu.approvalLost++;
        if ((await call(me.token, `/api/my-ais/${ai.id}/skills/delivery`)).body.state !== 'synced') neu.notSynced++;
      }
      clock = null;
    }
  }
  R.A_races = { current: cur, desiredState: neu };
}
// ---- B. the page's digests: a version published after the page was drawn is refused
{ const ai = await mk('seen'); const seen = (await call(ai.tok, '/api/me/skills')).body.items.map(s => s.sha256); await publish(PJ[0], skill('one', ++ver[0])); R.B_staleReview = (await call(me.token, `/api/my-ais/${ai.id}/skills/approve`, 'POST', { seen })).body.error?.code; }
{ const ai = await mk('upgrade'); const its = (await call(ai.tok, '/api/me/skills')).body.items; await call(ai.tok, '/api/me/skills/installed', 'POST', { skillIds: its.map(s => s.skillId) }); await call(me.token, `/api/my-ais/${ai.id}/skills/approve`, 'POST', { project: PJ[0] }); R.B2_firstScopedApprovalKeepsOtherProject = (await call(ai.tok, '/api/me/skills/desired')).body.items.map(s => s.project).sort(); }
// ---- C. leaving a project withdraws its skills without anybody clicking
{ const ai = await mk('leave'); await call(me.token, `/api/my-ais/${ai.id}/skills/approve`, 'POST', {}); const a = (await call(ai.tok, '/api/me/skills/desired')).body; await db.run('UPDATE participants SET projects = ? WHERE id = ?', PJ[0], ai.id); await new Promise(r => setTimeout(r, PG ? 11000 : 50)); const b = (await call(ai.tok, '/api/me/skills/desired')).body; R.C_leaveProject = { before: a.items.length, after: b.items.length, etagChanged: a.etag !== b.etag }; }

// ---- D. kill sweep: SIGKILL the real client at every filesystem mutation, then one clean pass
if (!PG) {
  const server = http.createServer(async (q, s) => { if (/^\/aigile-[a-z-]+\.mjs$/.test(q.url)) { s.end(fs.readFileSync(pub(q.url.slice(1)))); return; } const c = []; for await (const x of q) c.push(x); const b = `http://${q.headers.host}`; const r = await app(new Request(new URL(q.url, b), { method: q.method, headers: q.headers, body: c.length ? Buffer.concat(c) : undefined }), b); s.writeHead(r.status, Object.fromEntries(r.headers)); s.end(Buffer.from(await r.arrayBuffer())); });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); const BASE = `http://127.0.0.1:${server.address().port}`;
  const pre = path.join(dir, 'kill.cjs'); fs.writeFileSync(pre, `const fs=require('fs');let n=0;const at=Number(process.env.KILL_AT||0);for(const k of ['writeFileSync','renameSync','rmSync','mkdirSync','unlinkSync']){const f=fs[k];fs[k]=function(p,...a){if(!String(p).includes('.aigile')&&!String(p).includes('.claude'))return f.call(this,p,...a);n++;if(n===at&&k==='writeFileSync'&&typeof a[0]==='string'){f.call(this,p,a[0].slice(0,a[0].length>>1));process.kill(process.pid,'SIGKILL')}if(n===at)process.kill(process.pid,'SIGKILL');return f.call(this,p,...a)}}process.on('exit',()=>{if(process.env.COUNT)fs.appendFileSync(process.env.COUNT,n+'\\n')});require('module').syncBuiltinESMExports()`);
  const runner = path.join(dir, 'run.mjs'); fs.writeFileSync(runner, `import { reconcileSkills } from ${JSON.stringify(new URL('../../public/aigile-skill-reconcile.mjs', import.meta.url).href)}; const [d,b,t,e]=process.argv.slice(2); await reconcileSkills({agentDir:d,base:b,token:t,etag:e,tool:'claude'});`);
  const exec = (cwd, args, env) => new Promise(ok => execFile(process.execPath, ['--require', pre, ...args], { cwd, env: { ...process.env, AIGILE_TOKEN: '', CLAUDECODE: '', CODEX_HOME: '', ...env } }, (e, out, err) => ok({ code: e ? e.code ?? e.signal : 0, out, err })));
  await publish(PJ[0], skill('kill', 1, 6));
  const base1 = {}; for (const f of skill('kill', 1, 6)) base1[f.path] = f.text; const base2 = {}; for (const f of skill('kill', 2, 6)) base2[f.path] = f.text;
  const ai = await mk('kill'), etag = async () => (await call(ai.tok, '/api/me/skills/desired')).body.etag;
  const good = (wd, want) => Object.entries(want).every(([p, t]) => { try { return fs.readFileSync(path.join(wd, '.claude/skills/kill', p), 'utf8') === t; } catch { return false; } });
  const torn = wd => { const d = path.join(wd, '.claude/skills/kill'); return fs.existsSync(d) && !good(wd, base1) && !good(wd, base2); };
  const fresh = (label, i) => { const wd = path.join(dir, `${label}${i}`); fs.mkdirSync(path.join(wd, '.aigile', ai.ag), { recursive: true }); fs.writeFileSync(path.join(wd, '.aigile', ai.ag, '.token'), ai.tok); return wd; };
  const args = { current: () => [pub('aigile-setup.mjs'), '--agent', ai.ag, '--base', BASE, '--tool', 'claude', '--skills-only'], desiredState: (wd, e) => [runner, path.join(wd, '.aigile', ai.ag), BASE, ai.tok, e] };
  R.D_killSweep = {};
  const seeds = {};
  for (const d of ['current', 'desiredState']) { await call(me.token, `/api/my-ais/${ai.id}/skills/approve`, 'POST', {}); const wd = fresh('seed-' + d, 0); await exec(wd, args[d](wd, await etag()), {}); seeds[d] = wd; }
  for (const phase of ['install', 'upgrade']) {
    if (phase === 'upgrade') { await publish(PJ[0], skill('kill', 2, 6)); await call(me.token, `/api/my-ais/${ai.id}/skills/approve`, 'POST', {}); }
    const want = phase === 'install' ? base1 : base2, e = await etag();
    for (const d of ['current', 'desiredState']) {
      const cf = path.join(dir, `count-${d}-${phase}`), mkwd = i => { const wd = fresh(`${d}-${phase}-`, i); if (phase === 'upgrade') { fs.rmSync(wd, { recursive: true }); fs.cpSync(seeds[d], wd, { recursive: true }); } return wd; };
      let wd = mkwd(0); await exec(wd, args[d](wd, e), { COUNT: cf }); const steps = Number(fs.readFileSync(cf, 'utf8').trim().split('\n').at(-1)); let tornSeen = 0, stuck = 0;
      for (let i = 1; i <= steps; i++) { wd = mkwd(i); const k = await exec(wd, args[d](wd, e), { KILL_AT: String(i) }); if (k.code === 0) throw Error(`no kill at ${i}: ${k.code} ${k.err}`); if (torn(wd)) tornSeen++; await exec(wd, args[d](wd, e), {}); if (!good(wd, want)) { stuck++; if (d === 'desiredState') { const l = path.join(wd, '.aigile', ai.ag, 'skills.lock'); (R.stuckDetail ||= []).push({ phase, i, lock: fs.existsSync(l) ? fs.readFileSync(l, 'utf8') : null }); } } }
      (R.D_killSweep[d] ||= {})[phase] = { killPoints: steps, tornFolderVisibleToAI: tornSeen, permanentlyBroken: stuck };
    }
  }
  // folders already broken by the current client, repaired by the new one
  { await publish(PJ[0], skill('kill', 3, 6)); await call(me.token, `/api/my-ais/${ai.id}/skills/approve`, 'POST', {}); const base3 = Object.fromEntries(skill('kill', 3, 6).map(f => [f.path, f.text])); let broken = 0, repaired = 0;
    for (let i = 1; i <= 20; i++) { const wd = fresh('legacy-', i); const k = await exec(wd, args.current(), { KILL_AT: String(i) }); await exec(wd, args.current(), {}); if (k.code === 0 || good(wd, base3)) continue; broken++; await exec(wd, args.desiredState(wd, await etag()), {}); if (good(wd, base3)) repaired++; }
    R.E_repairsExistingDamage = { brokenByCurrent: broken, repaired }; }
  { const wd = fresh('human', 0), d = path.join(wd, '.claude/skills/kill'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'SKILL.md'), 'my own notes'); await exec(wd, args.desiredState(wd, await etag()), {}); R.F_humanFolder = { untouched: fs.readFileSync(path.join(d, 'SKILL.md'), 'utf8') === 'my own notes', state: (await call(me.token, `/api/my-ais/${ai.id}/skills/delivery`)).body.state }; }
  server.close(); server.closeAllConnections?.();
}
console.log(JSON.stringify(R, null, 1)); console.error = ce;
if (PG) await db.run(`DROP SCHEMA proto_${process.pid} CASCADE`).catch(() => {});
await db.close(); fs.rmSync(dir, { recursive: true, force: true });
