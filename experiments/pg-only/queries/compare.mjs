// Experiment 2, same behavior: the same random requests against production, A and B; every response and nine whole tables must be equal.
//   node queries/compare.mjs [requests per version] [seed]
import assert from 'node:assert/strict'; import { VERSIONS, check, results, save } from '../lib/lab.mjs'; import { openWorld, seed } from './world.mjs';
const N = Number(process.argv[2]) || 1500, SEED = Number(process.argv[3]) || 20261223, stats = {};
const rng = s => () => { s |= 0; s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
for (const version of VERSIONS) {
  const random = rng(SEED), pick = list => list[Math.floor(random() * list.length)], maybe = (p, v) => (random() < p ? v() : undefined);
  const { worlds, close } = await openWorld(version); const statuses = {}, queries = {};
  try {
    await seed(worlds, { random });
    const statusesOk = [['待處理', 'gray'], ['進行中', 'blue'], ['已完成', 'green']].map(([category, color]) => ({ name: category, category, color })), known = [], clears = []; let now = worlds[0].clock.now;
    const query = o => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined)).toString(), day = () => new Date(Date.parse('2026-05-01') + Math.floor(random() * 5000) * 60_000).toISOString();
    const spec = () => ({ name: pick(['A', 'B', 'ä', 'b', '範本']), visibility: pick(['open', 'review', 'private']), statuses: statusesOk });
    const make = {
      audit: () => ['GET', `/api/audit-log?${query({ project: maybe(.3, () => pick(['p1', 'p2', 'q1'])), action: maybe(.4, () => pick(['message.delete', 'x', "o'x"])), actorId: maybe(.3, () => pick(['h1', 'h2'])), from: maybe(.3, day), until: maybe(.3, day), before: maybe(.4, () => Math.floor(random() * 500)), limit: maybe(.6, () => Math.floor(random() * 110)) })}`],
      templateList: () => ['GET', '/api/workspace/project-templates'], templateAdd: () => ['POST', '/api/workspace/project-templates', spec()],
      templateGet: () => ['GET', `/api/workspace/project-templates/${known.length ? pick(known).id : 'none'}`],
      templatePut: () => { const t = known.length ? pick(known) : { id: 'none', ...spec() }, next = spec(); return ['PUT', `/api/workspace/project-templates/${t.id}`, { ...next, expected: random() < .8 ? { name: t.name, visibility: t.visibility, statuses: t.statuses } : spec() }, r => { if (r.status === 200) Object.assign(t, next); }]; },
      templateDelete: () => { const t = known.length ? pick(known) : { id: 'none', ...spec() }; return ['DELETE', `/api/workspace/project-templates/${t.id}`, { expected: { name: t.name, visibility: t.visibility, statuses: t.statuses } }]; },
      policyGet: () => ['GET', '/api/workspace/delete-policy'], policyPut: () => ['PUT', '/api/workspace/delete-policy', { recoveryDays: pick([0, 0, 7, 30, null, undefined, 999]), deleteOwnMessages: pick(['members', 'admins', undefined]) }],
      remove: () => ['DELETE', `/api/messages/${anyMessage()}`], restore: () => ['POST', `/api/messages/${anyMessage()}/restore`, {}],
      preview: () => ['GET', `/api/projects/${pick(['p1', 'p2', 'q1'])}/messages/clear-preview`], clear: () => { const [id, confirmName] = pick([['p1', 'One'], ['p2', 'Two'], ['q1', 'Other'], ['p1', 'no']]); return ['POST', `/api/projects/${id}/messages/clear`, { confirmName }, r => r.body.clearId && clears.push(r.body.clearId)]; },
      clears: () => ['GET', `/api/message-clears${random() < .4 ? '?project=' + pick(['p1', 'p2']) : ''}`], unclear: () => ['POST', `/api/message-clears/${clears.length ? pick(clears) : 'none'}/restore`, {}],
    };
    const loginSteps = { reserve: () => { const u = pick(['u1', 'u2', '不存在']); return l => l.reserve(u, now); }, lock: () => { const u = pick(['u1', 'u2']); const until = now + 900_000; return l => l.lock(u, until).then(() => 1); }, clear: () => l => l.clear('u1').then(() => 1), reservePair: () => l => l.reservePair(now), releasePair: () => l => l.releasePair().then(() => 1), voidPairCodes: () => l => l.voidPairCodes(now) };
    const kinds = Object.keys(make).flatMap(k => (k === 'clear' ? [k] : [k, k, k])); let posted = 0; const recent = [], anyMessage = () => (recent.length && random() < .8 ? pick(recent.slice(-25)) : `m${Math.floor(random() * 320)}`), logins = Object.keys(loginSteps);
    await check(version, `${N} random requests: production = A = B`, async () => {
      for (let i = 0; i < N; i++) {
        now += Math.floor(random() * 3_600_000 * (random() < .02 ? 24 * 20 : .3)); for (const w of worlds) w.clock.now = now;
        const roll = random(); let kind, work, after;
        if (roll < .2) { kind = 'login ' + pick(logins); const step = loginSteps[kind.slice(6)](); work = w => step(w.login); }
        else if (roll < .35) { kind = 'new message'; const row = [`m${Math.floor(random() * 320)}x${++posted}`, pick(['h1', 'h2', 'h3']), pick(['p1', 'p2', 'q1']), maybe(.2, () => `f${posted}`)]; recent.push(row[0]); work = async w => { await w.at.pool.query("INSERT INTO messages (id, author_id, text, project, workspace_id, file_id, created_at) SELECT $1, $2, 'new', $3::text, CASE WHEN $3 = 'q1' THEN 'w2' ELSE 'default' END, $4, ''", row); return 1; }; }
        else if (roll < .38) { kind = 'expire'; work = w => w.recovery.expireMessages(true, (_, run) => run()); }
        else { kind = pick(kinds); const me = pick(['h1', 'h1', 'h1', 'h1', 'h1', 'w2admin', 'w2admin', 'ex', 'h2', 'ro', 'a1']), [method, url, body, done] = make[kind](); after = done; work = w => w.call(me, method, url, body); }
        const out = []; for (const w of worlds) { const before = w.count.queries; out.push(await work(w)); const s = ((queries[kind] ??= {})[w.key] ??= [0, 0]); s[0] += w.count.queries - before; s[1]++; }
        // The production INSERT … SELECT for message.purge has no ORDER BY, so PostgreSQL may number those rows differently every time (CONTROL=1
        // shows it with production three times). Give rows of one purge the same order everywhere; missing, extra or different rows still fail.
        if (/clear|remove|expire/.test(kind)) for (const w of worlds) await w.at.pool.query(`WITH g AS (SELECT seq, target_id, at, project, ROW_NUMBER() OVER (PARTITION BY at, project ORDER BY seq) n, ROW_NUMBER() OVER (PARTITION BY at, project ORDER BY target_id) k FROM audit_log WHERE action = 'message.purge' AND at = $1)
          UPDATE audit_log a SET target_id = x.target_id FROM g JOIN g x ON x.k = g.n AND x.at = g.at AND x.project IS NOT DISTINCT FROM g.project WHERE a.seq = g.seq AND a.target_id <> x.target_id`, [new Date(now).toISOString()]);
        for (const k of [1, 2]) try { assert.deepEqual(out[k], out[0]); } catch (e) { if (process.env.DEBUG) console.log(JSON.stringify(out[0]).slice(0, 1500), '\n', JSON.stringify(out[k]).slice(0, 1500)); throw new Error(`request ${i} ${kind} differs in ${worlds[k].key}`); }
        if (out[0]?.status) { const s = statuses[kind] ??= {}; s[out[0].status] = (s[out[0].status] ?? 0) + 1; if (kind === 'templateAdd' && out[0].status === 201) known.push({ ...out[0].body }); } after?.(out[0]);
        if (out[0]?.status === 500) throw new Error(`${kind} crashed: ${JSON.stringify(out[0].body)}`);
      }
      return Object.entries(statuses).map(([k, s]) => `${k} ${Object.entries(s).map(([c, n]) => `${c}×${n}`).join(' ')}`).join(', ');
    });
    await check(version, 'nine whole tables are equal afterwards', async () => { let n = 0; for (const [t, by] of [['audit_log', 'seq'], ['messages', 'seq'], ['files', 'id'], ['notifications', 'id'], ['project_templates', 'id'], ['workspaces', 'id'], ['projects', 'id'], ['login_fails', 'username'], ['pair_codes', 'code']]) { const all = await Promise.all(worlds.map(async w => (await w.at.pool.query(`SELECT * FROM ${t} ORDER BY ${by}`)).rows.map(({ rowid, ...r }) => r))); for (const k of [1, 2]) assert.deepEqual(all[k], all[0], `${t} in ${worlds[k].key}`); n += all[0].length; } return `${n} rows`; });
    // atomicity: the last statement fails, so the first must not stay
    for (const w of worlds.slice(1)) await check(version, `${w.key}: a failing last statement rolls back the whole operation`, async () => { const count = async () => (await w.at.pool.query("SELECT (SELECT revision FROM workspaces WHERE id = 'default') r, (SELECT COUNT(*) FROM audit_log) a")).rows[0], before = await count(); await assert.rejects(w.recovery.together('default', [[`INSERT INTO audit_log (workspace_id, action, at) VALUES ('default', 'x', '')`, []], [`INSERT INTO app_settings (key, value) VALUES ('x', NULL)`, []]]), e => e.code === 'RECOVERY_CHANGED'); assert.deepEqual(await count(), before); });
    stats[version] = { queriesPerRequest: Object.fromEntries(Object.entries(queries).map(([k, by]) => [k, Object.fromEntries(Object.entries(by).map(([w, [n, c]]) => [w, +(n / c).toFixed(2)]))])) };
  } finally { await close(); }
}
const q = stats[VERSIONS[0]]?.queriesPerRequest; if (q) console.table(q); if (!process.env.CONTROL) save(process.env.EVAL_B === 'rc' ? 'queries-compare-rc.json' : 'queries-compare.json', { requests: N, seed: SEED, results, stats });
