// Statements per operation, D1 rows read and written, query plans, and latency. Local databases, so compare rows, not absolute numbers.
import fs from 'node:fs';
import path from 'node:path';
import { HERE, PLATFORMS, openPlatform } from '../lib/lab.mjs';
import { forPlatform } from '../tests/alternatives.mjs';
import { PROJECTS, fixtureRows, iso, load } from '../tests/fixtures.mjs';

const rows = fixtureRows({ audit: 20_000, cards: 3_000 }), ROUNDS = Number(process.env.EVAL_ROUNDS || 400), WARMUP = 100;
let serial = 0;
const operations = q => ({
  'audit page': () => q.auditRows({ workspace: 'default', allowed: PROJECTS, action: 'project.create', from: iso(40 * 86_400_000), limit: 51 }),
  'card timing (3 queries)': async () => { const ids = (await q.timingCohort('proj-1', iso(20 * 86_400_000), { flow: 'flow-a' })).map(c => c.seq); await Promise.all([q.timingLogs(ids), q.timingSteps(ids)]); },
  'template insert': () => { const id = 'b' + ++serial; return q.templateInsert('bench', { id, name: id, visibility: 'open', statuses_json: '[]' }); },
  'message + 2 deliveries': () => { const id = 'b' + ++serial, d = n => ({ id: id + n, project: 'proj-0', conn_id: 'c', conn_name: 'c', kind: 'event', event: 'e', input: {}, max_tries: 1, created_at: 1 }); return q.messageWithDeliveries({ id, author_id: 'h1', text: 'x', project: 'proj-0', request_id: id, created_at: iso(0) }, [d('a'), d('b')]); },
  'claim delivery': () => q.deliveryClaim('none', 1, 1),
  'note RETURNING': () => q.addCardNote(1, iso(0), 'bench', 'x'),
});
/** Records every statement that reaches the driver, below all libraries. */
function spy(native) {
  const log = []; let on = false;
  if (native.sqlite) { const db = native.sqlite, prepare = db.prepare.bind(db); db.prepare = sql => { if (on) log.push({ sql }); return prepare(sql); }; }
  if (native.pool) { const wrap = c => { if (c.__spied) return; c.__spied = true; const query = c.query.bind(c); c.query = (...a) => { const sql = a[0]?.text ?? a[0]; if (on && typeof sql === 'string' && !/^(begin|commit)/i.test(sql)) log.push({ sql }); return query(...a); }; }; native.pool.on('connect', wrap); for (const c of native.pool._clients) wrap(c); }
  if (native.d1) {
    const real = native.d1, statement = (sql, args, s) => ({ sql, args, real: s, bind: (...a) => statement(sql, a, s.bind(...a)),
      async all() { const r = await s.all(); if (on) log.push({ sql, read: r.meta.rows_read, written: r.meta.rows_written }); return r; }, async run() { return this.all(); }, async first() { return (await this.all()).results[0] ?? null; },
      async raw() { if (on) { const r = await s.all(); log.push({ sql, read: r.meta.rows_read, written: r.meta.rows_written }); } return s.raw(); } }); // raw() gives no meta, so ask twice while measuring
    native.d1 = { prepare: sql => statement(sql, [], real.prepare(sql)), async batch(list) { const r = await real.batch(list.map(s => s.real)); if (on) r.forEach((x, i) => log.push({ sql: list[i].sql, read: x.meta.rows_read, written: x.meta.rows_written })); return r; } };
  }
  return { async record(work) { log.length = 0; on = true; try { await work(); } finally { on = false; } return [...log]; } };
}
const quantile = (list, p) => [...list].sort((a, b) => a - b)[Math.floor(list.length * p)];
const out = [];
for (const platform of PLATFORMS) {
  const plans = {};
  const site = await openPlatform(platform); await load(site.db, rows);
  if (site.dialect === 'pg') await site.native.pool.query('ANALYZE');
  const plain = { ...site.native }, watched = { ...site.native }, watch = spy(watched);
  const open = Object.fromEntries(forPlatform(platform).map(([key, a]) => [key, { plain: operations(a.open(plain).queries), watched: operations(a.open(watched).queries) }]));
  for (const name of Object.keys(operations({}))) {
    const times = Object.fromEntries(Object.keys(open).map(k => [k, []]));
    const rounds = platform === 'd1' ? Math.ceil(ROUNDS / 2) : ROUNDS, order = Object.keys(open);
    for (let i = 0; i < rounds + WARMUP; i++) for (let j = 0; j < order.length; j++) { // interleaved and rotated, so drift hits everyone the same
      const key = order[(i + j) % order.length], t = performance.now(); await open[key].plain[name](); if (i >= WARMUP) times[key].push(performance.now() - t);
    }
    for (const key of order) {
      const log = await watch.record(open[key].watched[name]);
      const row = { platform, operation: name, alternative: key, statements: log.length, p50: +quantile(times[key], 0.5).toFixed(3), p95: +quantile(times[key], 0.95).toFixed(3) };
      if (platform === 'd1') Object.assign(row, { rowsRead: log.reduce((n, x) => n + x.read, 0), rowsWritten: log.reduce((n, x) => n + x.written, 0) });
      if (platform === 'sqlite') row.plan = log.filter(x => /^\s*(select|update|delete)/i.test(x.sql)).map(x => plain.sqlite.prepare('EXPLAIN QUERY PLAN ' + x.sql).all(...Array((x.sql.match(/\?/g) || []).length).fill(1)).map(p => p.detail.replace(/\b(c|f|l|cards|card_flows|card_log)\b/g, m => ({ c: 'cards', f: 'card_flows', l: 'card_log' })[m] || m)).join('; ')).join(' || ');
      out.push(row);
    }
    console.log(platform, name); for (const r of out.filter(r => r.platform === platform && r.operation === name)) console.log('   ', r.alternative.padEnd(3), `p50 ${r.p50} ms  p95 ${r.p95} ms  statements ${r.statements}${r.rowsRead === undefined ? '' : `  read ${r.rowsRead} written ${r.rowsWritten}`}`);
  }
  await site.close();
}
for (const name of new Set(out.map(r => r.operation))) { const p = out.filter(r => r.platform === 'sqlite' && r.operation === name), base = p.find(r => r.alternative === 'D')?.plan; for (const r of p) if (r.plan !== base) console.log('different query plan:', name, r.alternative, '\n  D:', base, '\n  ' + r.alternative + ':', r.plan); }
fs.writeFileSync(path.join(HERE, 'results/performance.json'), JSON.stringify(out, null, 1) + '\n');
