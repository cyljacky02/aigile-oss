// Fault probes against the CURRENT, unmodified sync code, with a controllable clock.
import '../test-home.mjs';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import http from 'node:http';
import { spawn, execFile } from 'node:child_process'; import { fileURLToPath } from 'node:url';
import { createApp } from '../../src/core.js'; import { openNodeDb } from '../../src/db-node.js'; import { dbStorage } from '../../src/storage-db.js'; import { scriptHashes } from '../script-hashes.mjs';
const Real = Date; let clock = null; // null = real; fn => ms
globalThis.Date = class extends Real { constructor(...a) { if (a.length) super(...a); else super(clock ? clock() : Real.now()); } static now() { return clock ? clock() : Real.now(); } };
const freeze = t => { clock = () => t; }, live = () => { clock = null; };
const pub = f => fileURLToPath(new URL('../../public/' + f, import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-faults-')); const db = openNodeDb(path.join(dir, 's.db'));
const app = createApp({ db, storage: dbStorage(db), docText: '', scriptHashes: scriptHashes(), config: { openJoin: '1', rateLimitPerMin: '1000000' } });
const errs = []; const ce = console.error; console.error = (...a) => errs.push(a.map(String).join(' '));
const call = async (t, p, method = 'GET', body, h = {}) => { const r = await app(new Request('http://localhost' + encodeURI(p), { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}`, ...h }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost'); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const skill = (n, v = '1', extra = 0) => [{ path: 'SKILL.md', text: `---\nname: ${n}\ndescription: d${v}\n---\nrule ${v}\n` }, ...Array.from({ length: extra }, (_, i) => ({ path: `ref/${i}.md`, text: 'x'.repeat(2000) }))];
const me = (await call('', '/api/join', 'POST', { name: 'Owner', role: 'PO' })).body, PJ = '預設專案';
const P2 = '第二專案';
const mk = async (n, watcher = true) => { const a = (await call(me.token, '/api/my-ais', 'POST', { projects: [PJ, P2], roleKey: 'PG', role: 'PG', name: n, duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body; if (!a.participantId) throw Error(JSON.stringify([a, P2])); const r = await db.get('SELECT code FROM participants WHERE id=?', a.participantId); if (watcher) await call(a.token, '/api/me', 'GET', null, { 'x-aigile-source': 'watcher' }); return { id: a.participantId, tok: a.token, ag: 'PG_' + r.code }; };
const pubs = async (pj, f) => (await call(me.token, `/api/projects/${pj}/skills`, 'POST', { files: f })).status;
const sync = (ai, project) => call(me.token, '/api/skill-sync', 'POST', { aiIds: [ai.id], ...(project ? { project } : {}) });
const st = async ai => (await call(me.token, '/api/skill-sync?ids=' + ai.id)).body.items[0];
const report = (ai, state, project) => state === 'running' ? call(ai.tok, '/api/me/skills/sync-status', 'POST', { state, ...(project ? { project } : {}) }) : call(ai.tok, '/api/me/skills/installed', 'POST', { skillIds: [], ...(project ? { project } : {}) });
const dms = async ai => (await db.get("SELECT COUNT(*) n FROM dms WHERE ai_id=? AND request_id LIKE 'skillsync_%'", ai.id)).n;
const R = {}; await pubs(PJ, skill('alpha')); await pubs(P2, skill('beta'));
const T = Real.now() + 5000;
{ const ai = await mk('A'); freeze(T); const r = await Promise.all([sync(ai, PJ), sync(ai, PJ)]); live(); R['1 double-click, same ms -> statuses'] = r.map(x => x.status); }
{ const ai = await mk('B'); const r = await Promise.all([sync(ai, PJ), sync(ai, PJ)]); R['1b double-click, live clock -> statuses, wakes'] = [r.map(x => x.status), await dms(ai)]; }
{ const ai = await mk('C'); freeze(T); await sync(ai); await report(ai, 'running'); const s = (await st(ai)).sync.state, other = await sync(ai, PJ); live(); R['2 claim+start same ms: state, other-scope status (want running,409)'] = [s, other.status]; }
{ const ai = await mk('C2'); await db.run('UPDATE participants SET standby_at = 0 WHERE id = ?', ai.id); await call(me.token, '/api/me'); const out = {}; for (const gap of [0, 1]) { const p = await mk('C2' + gap, false); let t = T; clock = () => t; await sync(p); t += gap; await report(p, 'running'); const s = (await st(p)).sync.state, o = await sync(p, PJ); live(); out[`start ${gap}ms after claim`] = [s, o.status]; } R['2b test line 174: AI without watcher (want running,409)'] = out; }
{ const ai = await mk('C3'); let t = T; clock = () => t; await sync(ai, PJ); t++; await report(ai,'running',PJ); t++; await report(ai,'done',PJ); await sync(ai); t++; await report(ai,'running'); const s=(await st(ai)).sync.state, o=await sync(ai,PJ); live(); R['2c prev finish + new claim same ms, start later (want running,409)'] = [s,o.status]; }
{ const ai = await mk('D'); let t = T; clock = () => t; await sync(ai); t = T - 3600_000; await report(ai, 'running'); await report(ai, 'done'); const s = (await st(ai)).sync.state; live(); R['3 clock steps back 1h during sync, AI finished (want done)'] = s; }
{ const ai = await mk('E'); await sync(ai, PJ); await new Promise(r => setTimeout(r, 5)); await sync(ai, PJ); await new Promise(r => setTimeout(r, 5)); await report(ai, 'done', PJ); R['4 run1 late report after run2 requested (want not done)'] = (await st(ai)).sync.state; }
{ const ai = await mk('F'); await pubs(PJ, skill('consent', 'APPROVED')); await sync(ai); await pubs(PJ, skill('consent', 'PUBLISHED-LATER')); const it = (await call(ai.tok, '/api/me/skills')).body.items.find(x => x.name === 'consent'); const f = (await call(ai.tok, `/api/me/skills/${it.skillId}/files`)).body.files[0].text; R['5 owner syncs v1, v2 published before AI runs: AI installs'] = [it.version, /LATER/.test(f)]; }
{ const ai = await mk('G'); await sync(ai, PJ); const o = await sync(ai, P2); R['6 owner syncs project A then project B right after'] = o.status; }
{ const ai = await mk('H'), run = db.run, batch = db.batch; db.batch = async s => { if (s.some(x => /INSERT INTO dms/.test(x[0]))) throw Error('crash'); return batch(s); }; const r = await sync(ai); db.batch = batch; R['7 process dies between claim and wake: http, state, wakes sent'] = [r.status, (await st(ai)).sync.state, await dms(ai)]; }
// client crash probe: real aigile-setup.mjs killed mid-install
await pubs(PJ, skill('bigone', '1', 0).concat(Array.from({ length: 60 }, (_, i) => ({ path: `ref/${i}.md`, text: 'x'.repeat(3000) }))));
const server = http.createServer(async (q, s) => { if (q.url === '/aigile-setup.mjs') { s.end(fs.readFileSync(pub('aigile-setup.mjs'))); return; } const c = []; for await (const x of q) c.push(x); const b = `http://${q.headers.host}`; const r = await app(new Request(new URL(q.url, b), { method: q.method, headers: q.headers, body: c.length ? Buffer.concat(c) : undefined }), b); s.writeHead(r.status, Object.fromEntries(r.headers)); s.end(Buffer.from(await r.arrayBuffer())); });
await new Promise(r => server.listen(0, '127.0.0.1', r)); const BASE = `http://127.0.0.1:${server.address().port}`;
const env = { ...process.env, AIGILE_TOKEN: '', CLAUDECODE: '', CODEX_HOME: '' };
const setup = (cwd, ai, extra = []) => new Promise(ok => execFile(process.execPath, [...extra, pub('aigile-setup.mjs'), '--agent', ai.ag, '--base', BASE, '--tool', 'claude', '--skills-only'], { cwd, env }, (e, out) => ok({ code: e ? e.code ?? e.signal : 0, out })));
{ const ai = await mk('I'), wd = path.join(dir, 'w'); fs.mkdirSync(path.join(wd, '.aigile', ai.ag), { recursive: true }); fs.writeFileSync(path.join(wd, '.aigile', ai.ag, '.token'), ai.tok);
  // preload kills the process at the Nth write into bigone: deterministic stand-in for power loss / WAKE_TIMEOUT kill
  const pre = path.join(dir, 'kill.cjs'); fs.writeFileSync(pre, "const fs=require('fs'),w=fs.writeFileSync;let n=0;fs.writeFileSync=function(p,...a){const r=w.call(this,p,...a);if(String(p).includes('bigone')&&++n===20)process.kill(process.pid,'SIGKILL');return r};require('module').syncBuiltinESMExports()");
  const a = await setup(wd, ai, ['--require', pre]); const times = []; let b; for (let i = 0; i < 3; i++) { const t = performance.now(); b = await setup(wd, ai); times.push(Math.round(performance.now() - t)); }
  const v = await st(ai); R['8 client killed mid-install, then 3 clean re-syncs'] = { firstExit: a.code, lastExit: b.code, says: b.out.split('\n').find(l => /沒裝/.test(l)), filesOnDisk: fs.readdirSync(path.join(wd, '.claude/skills/bigone/ref')).length + '/60', platformRunState: v.sync.state, skillState: v.skills.find(s => s.name === 'bigone').state }; R['9 full deterministic setup run, ms'] = times; }
{ const ai = await mk('J'); await sync(ai); const d = await db.get("SELECT text FROM dms WHERE ai_id=? ORDER BY seq DESC LIMIT 1", ai.id); R['10 wake DM chars'] = d?.text.length; }
R['server errors'] = [...new Set(errs.map(e => e.slice(0, 160)))].slice(0, 5);
console.log(JSON.stringify(R, null, 1)); server.close(); server.closeAllConnections?.(); await db.close(); fs.rmSync(dir, { recursive: true, force: true });
