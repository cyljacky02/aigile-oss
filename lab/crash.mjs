// kill the server after its n-th write; is the database back to exactly the state before the request?
import '../scripts/test-home.mjs';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { createHash } from 'node:crypto';
import { createApp } from '../src/core.js'; import { dbStorage } from '../src/storage-db.js'; import { openPgDb, testSchemaFor } from '../src/db-pg.js';
import { adminSession } from '../scripts/test-admin.js'; import { appCaller } from '../scripts/test-call.js';
console.error = () => {};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crash-')), schema = testSchemaFor(dir), db = await openPgDb(process.env.AIGILE_TEST_PG_URL, { schema });
let left = Infinity, writes = 0; const dead = () => Object.assign(new Error('server stopped'), { crash: true });
const isW = s => /\b(INSERT|UPDATE|DELETE)\b/i.test(s);
const use = n => { if (globalThis.LAB_DEAD) throw dead(); if (left < 1) { globalThis.LAB_DEAD = true; throw dead(); } left -= 1; writes += 1; };
const mortal = { ...db };
for (const k of ['get', 'all', 'run']) mortal[k] = async (s, ...a) => { if (globalThis.LAB_DEAD) throw dead(); if (isW(s)) use(); return db[k](s, ...a); };
mortal.batch = async (...a) => { use(); return db.batch(...a); };
const make = () => appCaller(createApp({ db: mortal, live: { toPeople() {}, connectedIds: () => new Set(), dropPerson() {}, size: () => 0 }, storage: dbStorage(mortal), docText: '', config: { openJoin: '1', rateLimitPerMin: '1000000' } }));
let app = make();
const ok = async (t, u, m, b) => { const r = await app(t, u, m, b); if (r.status > 299) throw Error(u + JSON.stringify(r.body)); return r.body; };
const join = async n => { const b = await ok(null, '/api/join', 'POST', { name: n, role: '' }); return { id: b.participant.participantId, token: b.token }; };
const admin = await join('Admin'); admin.token = (await adminSession(app, admin.token, { username: 'boss' })).token;
const A = (await ok(admin.token, '/api/projects', 'POST', { name: 'A' })).id, B = (await ok(admin.token, '/api/projects', 'POST', { name: 'B' })).id;
const bob = await join('Bob'); await db.run('UPDATE participants SET projects = ? WHERE id = ?', `${A},${B}`, bob.id);
const tables = (await db.all("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = current_schema() AND table_type='BASE TABLE'")).map(r => r.t).filter(t => t !== 'participants' && t !== 'devices');
const snap = async () => { const h = {}; for (const t of tables) h[t] = createHash('md5').update(JSON.stringify((await db.all(`SELECT * FROM "${t}"`)).map(r => JSON.stringify(r)).sort())).digest('hex'); h.participants = createHash('md5').update(JSON.stringify(await db.all('SELECT id, name, status, projects, role, is_admin FROM participants ORDER BY id'))).digest('hex'); return h; };
let n = 0; const id = () => 'q' + ++n;
const card = async () => (await ok(admin.token, '/api/cards', 'POST', { requestId: id(), title: 'T' + n, project: A, type: '工作', ownerId: admin.id })).cardId;
const acts = {
  'post a message': async () => { const r = id(); return () => app(admin.token, '/api/messages', 'POST', { requestId: r, text: 'hi @Bob', project: A }); },
  'create a card': async () => { const r = id(); return () => app(admin.token, '/api/cards', 'POST', { requestId: r, title: 'N' + r, project: A, type: '工作', ownerId: bob.id }); },
  'move a card to another project': async () => { const c = await card(), v = (await ok(admin.token, '/api/cards/' + c)).version; return () => app(admin.token, '/api/cards/' + c, 'PATCH', { version: v, project: B }); },
  'hand over a card': async () => { const c = await card(), v = (await ok(admin.token, '/api/cards/' + c)).version; return () => app(admin.token, `/api/cards/${c}/handoff`, 'POST', { version: v, toId: bob.id, ownerId: bob.id, done: 'd', next: 'n', risks: 'r', note: 'n', requestId: id() }); },
  'create a project': async () => { const m = 'P' + id(); return () => app(admin.token, '/api/projects', 'POST', { name: m }); },
  'make someone project admin': async () => () => app(admin.token, `/api/projects/${A}/members/${bob.id}`, 'PUT', { role: n % 2 ? 'admin' : 'viewer' }),
  'sign up': async () => { const m = 'S' + id(); return () => app(null, '/api/join', 'POST', { name: m, role: '' }); },
};
const wait = () => new Promise(r => setTimeout(r, 60));
for (const [name, prep] of Object.entries(acts)) {
  try {
    let go = await prep(); writes = 0; const first = await go(); await wait(); const total = writes;
    if (first.status > 299) { console.log(`${name}: SKIPPED ${first.status} ${JSON.stringify(first.body).slice(0, 140)}`); continue; }
    let partial = 0, unchanged = 0, complete = 0; const where = new Set();
    for (let k = 0; k < total; k++) { go = await prep(); await wait(); const before = await snap(); left = k; const r = await go(); await wait(); const died = globalThis.LAB_DEAD; left = Infinity; globalThis.LAB_DEAD = false;
      const after = await snap(), diff = tables.concat('participants').filter(t => before[t] !== after[t]);
      if (!diff.length) unchanged++; else if (r.status < 300) complete++; else { partial++; diff.forEach(d => where.add(d)); } app = make(); }
    console.log(`${name}: ${total} write steps, clean ${unchanged}, HALF-SAVED ${partial}, finished before the crash ${complete}${where.size ? '  -> ' + [...where].slice(0, 6) : ''}`);
  } catch (e) { left = Infinity; globalThis.LAB_DEAD = false; console.log(name + ': SKIPPED ' + e.message.slice(0, 200)); }
}
await db.run(`DROP SCHEMA "${schema}" CASCADE`); process.exit(0);
