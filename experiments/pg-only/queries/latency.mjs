// Experiment 2, speed: the same operation in rotating order (production, A, B) through the same HTTP handlers. 100,000 audit rows, 30,000 messages.
//   node queries/latency.mjs [rounds]
import { performance } from 'node:perf_hooks'; import { VERSIONS, save } from '../lib/lab.mjs'; import { openWorld, seed } from './world.mjs';
const ROUNDS = Number(process.argv[2]) || 600, out = {};
const rng = s => () => { s |= 0; s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const at = (list, p) => +list.sort((a, b) => a - b)[Math.floor(list.length * p)].toFixed(3);
for (const version of VERSIONS) {
  const random = rng(5), { worlds, close } = await openWorld(version);
  try {
    await seed(worlds, { random, messages: 30_000, audit: 100_000 });
    for (const w of worlds) { w.clock.now = Date.parse('2026-06-10'); for (let i = 0; i < 20; i++) await w.call('h1', 'POST', '/api/workspace/project-templates', { name: 'T' + i, visibility: 'open', statuses: [['待處理', 'gray'], ['進行中', 'blue'], ['已完成', 'green']].map(([category, color]) => ({ name: category, category, color })) }); }
    const day = () => new Date(Date.parse('2026-05-01') + Math.floor(random() * 5000) * 60_000).toISOString();
    const operations = {
      'a. audit log, random filters': () => { const q = new URLSearchParams({ limit: 50, ...(random() < .4 && { project: 'p1' }), ...(random() < .4 && { action: 'message.clear' }), ...(random() < .3 && { actorId: 'h1' }), ...(random() < .3 && { from: day() }), ...(random() < .5 && { before: Math.floor(random() * 1e5) }) }); return w => w.call('h1', 'GET', '/api/audit-log?' + q); },
      'b. clear preview (4 NOT EXISTS)': () => w => w.call('h1', 'GET', '/api/projects/p1/messages/clear-preview'),
      'b. template list': () => w => w.call('h1', 'GET', '/api/workspace/project-templates'),
      'c. delete one message (atomic, 4 writes)': i => w => w.call('h1', 'DELETE', `/api/messages/m${i * 20 + 1}`),
      'd. login counter (RETURNING)': i => w => w.login.reserve('u' + (i % 50), 1e12 + i),
    };
    for (const [name, make] of Object.entries(operations)) {
      const times = Object.fromEntries(worlds.map(w => [w.key, []]));
      for (let i = 0; i < ROUNDS + 50; i++) { const run = make(i); for (let k = 0; k < 3; k++) { const w = worlds[(i + k) % 3], t = performance.now(); await run(w); if (i >= 50) times[w.key].push(performance.now() - t); } }
      (out[version] ??= {})[name] = Object.fromEntries(Object.entries(times).map(([k, l]) => [k, { median: at(l, .5), p95: at(l, .95) }]));
    }
    console.log(version); console.table(Object.fromEntries(Object.entries(out[version]).map(([k, v]) => [k, Object.fromEntries(Object.entries(v).flatMap(([w, t]) => [[w + ' median', t.median], [w + ' p95', t.p95]]))])));
    // Does one fixed statement with "$n IS NULL OR …" cost anything against a WHERE put together from parts?
    const plan = async (w, sql, args) => (await w.at.pool.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + sql, args)).rows[0]['QUERY PLAN'][0], sum = p => { const n = p.Plan.Plans[0]; return { node: n['Node Type'], index: n['Index Name'], cond: n['Index Cond'], buffers: p.Plan['Shared Hit Blocks'], ms: p['Execution Time'] }; };
    const w = worlds[1], fixed = `SELECT seq FROM audit_log WHERE workspace_id = $1 AND (project IS NULL OR project = ANY($2)) AND ($3::text IS NULL OR project = $3) AND ($4::text IS NULL OR action = $4) AND ($5::text IS NULL OR actor_id = $5) AND ($6::text IS NULL OR at >= $6) AND ($7::text IS NULL OR at < $7) AND ($8::bigint IS NULL OR seq < $8) ORDER BY seq DESC LIMIT $9`;
    out[version].plans = { fixed: sum(await plan(w, fixed, ['default', ['p1', 'p2'], null, 'x', null, null, null, 50_000, 51])), parts: sum(await plan(w, "SELECT seq FROM audit_log WHERE workspace_id = $1 AND (project IS NULL OR project = ANY($2)) AND action = $3 AND seq < $4 ORDER BY seq DESC LIMIT $5", ['default', ['p1', 'p2'], 'x', 50_000, 51])) }; console.log(JSON.stringify(out[version].plans));
  } finally { await close(); }
}
save('queries-latency.json', { rounds: ROUNDS, note: 'milliseconds, one request at a time, PostgreSQL in Docker on the same Mac, other agents used the same servers', ...out });
