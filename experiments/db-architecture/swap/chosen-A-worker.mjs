// Alternative A inside the Worker: node:sqlite does not exist there, so only the D1 and PostgreSQL files are bundled.
import { createQueries } from '../a-drizzle/queries.ts';
import { openD1 } from '../a-drizzle/native-d1.ts';
import { openPg } from '../a-drizzle/native-pg.ts';
export const create = (exec, db) => { const drizzle = db.native.d1 ? openD1(db.native.d1) : openPg(db.native.pool); return createQueries({ ...drizzle, write: build => exec.write(build(drizzle.orm).map(drizzle.statement)) }); };
