import '../scripts/test-home.mjs';
import net from 'node:net'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { createApp } from '../src/core.js'; import { dbStorage } from '../src/storage-db.js';
import { openPgDb, testSchemaFor, stats } from '../src/db-pg.js';
import { adminSession } from '../scripts/test-admin.js'; import { appCaller } from '../scripts/test-call.js';
const DELAY = Number(process.env.DELAY || 0), SERVERS = Number(process.env.SERVERS || 1), SEC = Number(process.env.SEC || 6), CONC = 20;
let url = process.env.AIGILE_TEST_PG_URL; const real = new URL(url);
if (DELAY) { // each direction waits DELAY/2
  const pipe = (a, b) => { a.on('data', d => setTimeout(() => b.writable && b.write(d), DELAY / 2)); a.on('close', () => b.destroy()); a.on('error', () => {}); };
  const s = net.createServer(c => { const u = net.connect(real.port, real.hostname); c.setNoDelay(); u.setNoDelay(); pipe(c, u); pipe(u, c); });
  await new Promise(r => s.listen(0, '127.0.0.1', r)); s.unref(); const v = new URL(url); v.port = s.address().port; url = v.href;
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-')), schema = testSchemaFor(dir);
const live = () => ({ toPeople() {}, connectedIds: () => new Set(), dropPerson() {}, size: () => 0 });
const apps = [], dbs = [];
for (let i = 0; i < SERVERS; i++) { const db = await openPgDb(url, { schema, max: 25 }); dbs.push(db); apps.push(appCaller(createApp({ db, live: live(), storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '10000000', joinLimitPerHour: '10000' } }))); }
const db = dbs[0], send = (i, ...a) => apps[i % SERVERS](...a);
const join = async n => { const r = await apps[0](null, '/api/join', 'POST', { name: n, role: '' }); if (r.status > 299) throw Error(JSON.stringify(r.body)); return { id: r.body.participant.participantId, token: r.body.token }; };
const admin = await join('Admin'); admin.token = (await adminSession(apps[0], admin.token, { username: 'boss' })).token;
const P = []; for (let i = 0; i < 8; i++) P.push((await apps[0](admin.token, '/api/projects', 'POST', { name: 'P' + i })).body.id);
const people = []; for (let i = 0; i < CONC; i++) { const p = await join('H' + i); await db.run('UPDATE participants SET projects = ? WHERE id = ?', P.join(','), p.id); people.push(p); }
await new Promise(r => setTimeout(r, 200));
async function load(name, fn) {
  const lat = [], bad = {}; stats.retry = stats.giveup = 0; const stop = performance.now() + SEC * 1000; const t0 = performance.now();
  await Promise.all(people.map(async (p, w) => { for (let k = 0; performance.now() < stop; k++) { const t = performance.now(); const r = await fn(p, w, k); if (r.status > 299) bad[r.status + ' ' + r.body?.error?.message?.slice(0, 60)] = (bad[r.status + ' ' + r.body?.error?.message?.slice(0, 60)] || 0) + 1; else lat.push(performance.now() - t); } }));
  lat.sort((a, b) => a - b); const s = (performance.now() - t0) / 1000;
  return { name, perSec: Math.round(lat.length / s * 10) / 10, p50: Math.round(lat[lat.length >> 1]), p99: Math.round(lat[Math.floor(lat.length * .99)]), retries: stats.retry, giveup: stats.giveup, ...(Object.keys(bad).length ? { bad } : {}) };
}
const out = { mode: process.env.LAB_MODE, servers: SERVERS, delay: DELAY, load: [] };
if (!process.env.ONLY_RACE) {
  out.load.push(await load('post', (p, w, k) => send(w, p.token, '/api/messages', 'POST', { requestId: `r-${w}-${k}`, text: `m ${w} ${k}`, project: P[w % 8] })));
  out.load.push(await load('card', (p, w, k) => send(w, p.token, '/api/cards', 'POST', { requestId: `c-${w}-${k}`, title: `c ${w} ${k}`, project: P[w % 8], type: '工作', ownerId: p.id })));
  out.load.push(await load('read', (p, w) => send(w, p.token, `/api/messages?limit=20&project=${encodeURIComponent(P[w % 8])}`)));
}
// lost updates: 8 parallel admin changes spread over the servers, 12 rounds
let accepted = 0, lost = 0, other = 0; const set = async k => JSON.parse((await db.get('SELECT value FROM app_settings WHERE key = ?', k))?.value || '{}');
for (let r = 0; r < 12; r++) {
  const role = r % 2 ? 'viewer' : 'admin';
  const a = await Promise.all(P.map((_, i) => send(i, admin.token, `/api/projects/${P[0]}/members/${people[i].id}`, 'PUT', { role })));
  const s = (await set(r % 2 ? 'read_only' : 'project_leaders'))[P[0]] || [];
  a.forEach((x, i) => { if (x.status < 300) { accepted++; if (!s.includes(people[i].id)) lost++; } else other++; });
  const b = await Promise.all(P.map((p, i) => send(i, admin.token, '/api/members/matrix', 'PUT', { changes: [{ id: people[i].id, projectRoles: { [p]: ['PG', 'QA', 'UX'][r % 3] } }] })));
  const q = await set('project_roles'); b.forEach((x, i) => { if (x.status < 300) { accepted++; if (q[people[i].id]?.[P[i]] !== ['PG', 'QA', 'UX'][r % 3]) lost++; } else other++; });
}
if (SERVERS > 1) { // revoke on server 0, write on server 1
  const lag = []; for (let r = 0; r < 3; r++) { const v = people[10 + r], i = 10 + r;
    const body = n => ({ requestId: `z-${i}-${n}`, text: 'x', project: P[1] });
    await apps[1](v.token, '/api/messages', 'POST', body('a'));
    const w = await apps[0](admin.token, `/api/projects/${P[1]}/members/${v.id}`, 'PUT', { role: 'viewer' }); if (w.status > 299) throw Error(JSON.stringify(w.body));
    const t = performance.now(); let n = 0, ok = 0; while (performance.now() - t < 15000) { const x = await apps[1](v.token, '/api/messages', 'POST', body(n++)); if (x.status > 299) break; ok++; await new Promise(r => setTimeout(r, 50)); }
    lag.push({ ms: Math.round(performance.now() - t), acceptedAfterRevoke: ok }); }
  out.revocation = lag; }
out.race = { accepted, lost, refused: other };
console.log('RESULT ' + JSON.stringify(out));
await db.run(`DROP SCHEMA "${schema}" CASCADE`); process.exit(0);
