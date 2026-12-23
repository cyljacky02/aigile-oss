// CPU spent producing SQL, without a database: the part that Workers bills as CPU time.
import { ALTERNATIVES } from '../tests/alternatives.mjs';
import { createQueries as control } from '../d-control/queries.ts';
import { createQueries as kysely } from '../b-kysely/queries.ts';
import { createQueries as drizzleQueries } from '../a-drizzle/queries.ts';
import { wire } from '../c-drizzle-one-schema/wiring.ts';
import { PROJECTS, iso } from '../tests/fixtures.mjs';
void ALTERNATIVES;
const exec = { dialect: 'sqlite', all: async () => [], values: async () => [], write: async s => s.map(() => ({ changes: 0, rows: [{ id: 1 }] })) };
const all = { D: control(exec), B: kysely(exec), 'A/C': drizzleQueries(wire(exec)) };
for (const [op, run] of Object.entries({ 'audit page': q => q.auditRows({ workspace: 'default', allowed: PROJECTS, action: 'x', from: iso(1), limit: 51 }), 'record delivery': q => q.deliveryRecord({ id: '1', project: 'p', conn_id: null, conn_name: null, kind: 'k', event: 'e', tries: 1, created_at: 1 }, { ok: true }, 'ok') })) {
  const best = {}; for (let round = 0; round < 8; round++) for (const [k, q] of Object.entries(all)) { const n = 5000, t = performance.now(); for (let i = 0; i < n; i++) await run(q); const us = (performance.now() - t) / n * 1000; best[k] = Math.min(best[k] ?? Infinity, us); }
  console.log(op, Object.entries(best).map(([k, v]) => `${k} ${v.toFixed(1)} µs`).join('  '));
}
