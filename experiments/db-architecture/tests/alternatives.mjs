// Opens one alternative on one platform. `guard` is that alternative's own restore lock.
import { sqliteExec, d1Exec, pgExec } from '../shared/exec.ts';
import { restoreGuard } from '../shared/restore-guard.ts';
import { createQueries as control } from '../d-control/queries.ts';
import { createQueries as kysely } from '../b-kysely/queries.ts';
import { createQueries as drizzleQueries } from '../a-drizzle/queries.ts';
import { openDrizzle, guardDrizzle } from '../a-drizzle/native.ts';
import { wire } from '../c-drizzle-one-schema/wiring.ts';

export const nativeExec = (native, options) => (native.sqlite ? sqliteExec(native.sqlite) : native.d1 ? d1Exec(native.d1) : pgExec(native.pool, options));
const shared = (create, options) => native => { const guard = restoreGuard(nativeExec(native, options)); return { queries: create(guard.exec), guard }; };
export const ALTERNATIVES = {
  D: { label: 'D existing SQL + generated types', open: shared(control) },
  B: { label: 'B Kysely, SQLite SQL + sql-pg.js', open: shared(x => kysely(x)) },
  B2: { label: 'B Kysely, native PostgreSQL SQL', pgOnly: true, open: shared(x => kysely(x, { nativePg: true }), { translate: false }) },
  C: { label: 'C Drizzle, one schema + sql-pg.js', open: shared(x => drizzleQueries(wire(x))) },
  A: { label: 'A Drizzle, official drivers, two schemas', open: native => { const guard = guardDrizzle(openDrizzle(native)); return { queries: drizzleQueries(guard.wiring), guard }; } },
};
export const forPlatform = platform => Object.entries(ALTERNATIVES).filter(([, a]) => !a.pgOnly || platform.startsWith('pg'));
