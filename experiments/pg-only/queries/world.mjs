// Three copies of the same data: production modules on the production adapter (SQLite text, translated), option A and option B on lib/pg-db.mjs.
import fs from 'node:fs'; import path from 'node:path'; import { Hono } from 'hono';
import { ROOT, emptySchema } from '../lib/lab.mjs'; import { pgDb } from '../lib/pg-db.mjs';
import { pgAdapter } from '../../../src/db-pg-core.js'; import { NATIVE } from '../lib/lab.mjs'; import { ApiError } from '../../../src/api.ts';
import * as prodAudit from '../../../src/audit-log.ts'; import * as prodTemplates from '../../../src/project-templates.ts'; import * as prodRecovery from '../../../src/recovery.ts';
import * as aAudit from './a/audit-log.ts'; import * as aTemplates from './a/project-templates.ts'; import * as aRecovery from './a/recovery.ts'; import { loginAttempts as aLogin } from './a/login-attempts.ts';
// EVAL_B=rc: option B on Drizzle 1.0.0-rc.6 (rc/queries is a copy, one type name differs)
const B = process.env.EVAL_B === 'rc' ? '../rc/queries/' : './b/', [bAudit, bTemplates, bRecovery, { loginAttempts: bLogin }, { ormOver }] = await Promise.all(['audit-log', 'project-templates', 'recovery', 'login-attempts', 'orm'].map(n => import(`${B}${n}.ts`)));

export const LOCK_MS = 15 * 60_000, PAIR_TTL_MS = 5 * 60_000;
/** The production functions, taken from the text of src/login.js (they live inside a large closure). Fails when that text changes. */
function productionLogin(db) {
  const s = fs.readFileSync(path.join(ROOT, 'src/login.js'), 'utf8'), cut = (a, b) => { const i = s.indexOf(a), j = s.indexOf(b, i); if (i < 0 || j < 0) throw new Error('login.js changed: ' + a); return s.slice(i, j); };
  const text = cut('  const clearFails = ', '  // 改密碼、救援登入後') + cut("  const PAIR_FAIL_KEY = '#pair'", '  let dummyHash');
  const make = new Function('db', 'LOCK_MS', 'LOCK_FAILS', 'PAIR_TTL_MS', 'locked', 'Date', 'Math', `${text}\nreturn { clearFails, reserveAttempt, reservePairAttempt, voidPairCodes, releasePairAttempt };`);
  let now = 0, random = 1; const p = make(db, LOCK_MS, Infinity, PAIR_TTL_MS, until => Object.assign(new Error('locked'), { until }), { now: () => now }, { random: () => random }); // LOCK_FAILS = Infinity: the caller locks, as in the prototypes
  return {
    async reserve(u, at) { now = at; random = 1; try { return { count: await p.reserveAttempt(u) }; } catch (e) { if (!e.until) throw e; return { locked_until: e.until }; } },
    lock: (u, until) => db.run('UPDATE login_fails SET locked_until = ? WHERE username = ?', until, u), clear: u => p.clearFails(u), reservePair: at => { now = at; return p.reservePairAttempt(); }, releasePair: () => p.releasePairAttempt(), voidPairCodes: at => { now = at; return p.voidPairCodes(); },
  };
}
const same = login => ({ ...login, async reserve(u, at) { const r = await login.reserve(u, at); return r.locked_until > at ? { locked_until: r.locked_until } : { count: r.count }; } });

/** CONTROL=1: A and B are production too. Shows which differences come from PostgreSQL itself */
const CONTROL = !!process.env.CONTROL;
export async function openWorld(version, { max = 6 } = {}) {
  const worlds = {};
  for (const name of ['production', 'A', 'B']) {
    const key = CONTROL ? 'production' : name;
    const at = await emptySchema(version, { max }), count = { queries: 0 }, query = at.pool.query.bind(at.pool); // pool.query uses a client, so count there
    at.pool.on('connect', client => { const run = client.query.bind(client); client.query = (...a) => { count.queries++; return run(...a); }; });
    await query(fs.readFileSync(NATIVE, 'utf8'));
    const db = key === 'production' ? pgAdapter(at.pool) : pgDb(at.pool), orm = key === 'B' ? ormOver((text, values) => db.arrays(text, values)) : undefined;
    const clock = { now: Date.parse('2026-06-01T00:00:00Z'), id: 0 }, refuse = (status, code) => { throw new ApiError(status, code, code); };
    const people = new Map(), human = me => me.kind === 'human' || refuse(403, 'FORBIDDEN'), admin = me => !!me.is_admin || me.platform_role === 'admin';
    const first = async (sql, id) => (await query(sql, [id])).rows[0];
    const deps = { db, orm, readJson: async req => JSON.parse((await req.text()) || '{}'), randId: p => `${p}_${++clock.id}`, nowIso: () => new Date(clock.now).toISOString(), requireHuman: human, requireAdmin: async (_, me) => { if (!admin(me)) refuse(403, 'NOT_ADMIN'); }, requireReauth: async () => {}, isAdmin: async (_, me) => admin(me), canManage: admin, workspaceOf: me => me.workspace_id,
      assertWritable: async (me, project) => { if (me.readOnly?.includes(project)) refuse(403, 'READ_ONLY'); }, projectAccess: async (_, me, id) => { const p = await first('SELECT * FROM projects WHERE id = $1', id); return p && p.workspace_id === me.workspace_id ? p : refuse(404, 'NOT_FOUND'); }, canSeeMessage: async (me, m) => m.workspace_id === me.workspace_id, serializeMessage: async (_, { rowid, ...m }) => m, refresh() {}, notify: async () => {},
      adminRecoveryNotice: async (me, project) => [`UPDATE projects SET board_revision = board_revision + 1 WHERE id = ${key === 'production' ? '?' : '$1'}`, [project]], expireRecoveryFiles: async () => {} };
    const [audit, templates, recovery] = key === 'production' ? [prodAudit, prodTemplates, prodRecovery] : key === 'A' ? [aAudit, aTemplates, aRecovery] : [bAudit, bTemplates, bRecovery];
    const module = recovery.recovery(deps), app = new Hono();
    app.onError((e, c) => c.json({ error: { code: e.code ?? 'CRASH', message: e.message } }, e instanceof ApiError ? e.status : 500));
    app.use('*', async (c, next) => { c.set('me', people.get(c.req.header('x-me'))); c.set('ctx', { mark() {} }); await next(); });
    app.route('/', audit.auditLog(deps)); app.route('/', templates.projectTemplates(deps)); app.route('/', module.routes);
    worlds[name] = { key: name, sql: key === 'production' ? '?' : '$1', at, db, orm, clock, people, count, recovery: module, login: key === 'production' ? productionLogin(db) : same(key === 'A' ? aLogin(db, { lockMs: LOCK_MS, pairTtlMs: PAIR_TTL_MS }) : bLogin({ db, orm }, { lockMs: LOCK_MS, pairTtlMs: PAIR_TTL_MS })),
      async call(me, method, url, body) { const r = await app.request(url, { method, headers: { 'x-me': me }, ...(body && { body: JSON.stringify(body) }) }); return { status: r.status, body: await r.json() }; } };
  }
  return { worlds: Object.values(worlds), close: () => Promise.all(Object.values(worlds).map(w => w.at.close())) };
}
/** People, projects, messages, evidence and files: the same rows in every world */
export async function seed(worlds, { messages = 300, audit = 400, random }) {
  const iso = n => new Date(Date.parse('2026-05-01T00:00:00Z') + n * 60_000).toISOString(), pick = list => list[Math.floor(random() * list.length)];
  const rows = { m: [], a: [] };
  for (let i = 0; i < messages; i++) rows.m.push([`m${i}`, pick(['h1', 'h2', 'h3']), `text ${i}`, random() < .2 && i ? `m${Math.floor(random() * i)}` : null, pick(['p1', 'p2', 'q1']), random() < .15 ? `f${i}` : null, iso(i)]);
  for (let i = 0; i < audit; i++) rows.a.push([pick(['default', 'default', 'w2']), pick(['p1', 'p2', 'q1', null]), pick(['h1', 'h2', null]), pick(['message.delete', 'message.clear', 'project.delete', 'x']), `t${i}`, JSON.stringify({ i }), iso(Math.floor(random() * 5000))]);
  for (const w of worlds) {
    const q = (sql, args) => w.at.pool.query(sql, args), list = (all, i) => all.map(r => r[i]);
    await q("INSERT INTO workspaces (id) VALUES ('w2')");
    await q("INSERT INTO projects (id, name, created_at, workspace_id) VALUES ('p1','One','2026-01-01','default'), ('p2','Two','2026-01-01','default'), ('q1','Other','2026-01-01','w2')");
    await q(`INSERT INTO participants (id, kind, name, code, token, is_admin, workspace_id, created_at, updated_at) VALUES ('h1','human','Amy','c1','t1',1,'default','2026-01-01',''), ('h2','human','Bob','c2','t2',0,'default','2026-01-02',''), ('h3','human','Cy','c3','t3',0,'w2','2026-01-03',''), ('a1','ai','Bot','c4','t4',0,'default','2026-01-04','')`);
    await q("INSERT INTO workspace_members (workspace_id, participant_id, role) VALUES ('w2','h3','admin')");
    await q(`INSERT INTO messages (id, author_id, text, reply_to, project, workspace_id, file_id, created_at) SELECT a,b,c,d,e,CASE WHEN e = 'q1' THEN 'w2' ELSE 'default' END,f,g FROM unnest($1::text[],$2::text[],$3::text[],$4::text[],$5::text[],$6::text[],$7::text[]) x(a,b,c,d,e,f,g)`, [0, 1, 2, 3, 4, 5, 6].map(i => list(rows.m, i)));
    await q(`INSERT INTO files (id, uploader_id, workspace_id, name, ext, mime, size, sha256, declared, message_id, created_at, expires_at) SELECT file_id, author_id, workspace_id, 'n','txt','text/plain',1,'s',1,id,created_at,99999999999999 FROM messages WHERE file_id IS NOT NULL`);
    await q("INSERT INTO notifications (id, recipient_id, message_id, reasons, created_at) SELECT 'n' || id, 'h2', id, '[]', created_at FROM messages WHERE seq % 3 = 0");
    await q("INSERT INTO approvals (message_id, reply_id, action, participant_id, at) SELECT id, 'r', 'go', 'h1', '' FROM messages WHERE seq % 17 = 0"); await q("INSERT INTO decision_resolutions (message_id, resolved_by, resolved_at) SELECT id, 'h1', '' FROM messages WHERE seq % 19 = 0");
    await q('INSERT INTO audit_log (workspace_id, project, actor_id, action, target_id, detail, at) SELECT * FROM unnest($1::text[],$2::text[],$3::text[],$4::text[],$5::text[],$6::text[],$7::text[])', [0, 1, 2, 3, 4, 5, 6].map(i => list(rows.a, i)));
    await q("INSERT INTO pair_codes (code, participant_id, created_at, expires_at) VALUES ('1','h1',0,99999999999999), ('2','h1',0,1)"); await q('ANALYZE');
    for (const p of (await q('SELECT * FROM participants')).rows) w.people.set(p.id, p); w.people.set('ro', { ...w.people.get('h2'), readOnly: ['p1'] }); w.people.set('w2admin', { ...w.people.get('h3'), is_admin: 1 }); w.people.set('ex', { ...w.people.get('h2'), is_admin: 1 }); // ex: the application still thinks so, the database does not
    w.count.queries = 0;
  }
}
