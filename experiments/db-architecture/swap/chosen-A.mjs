// Reads use Drizzle's drivers; writes are compiled and handed to db.batch, because the restore lock lives there while other modules still use SQL.
import { createQueries } from '../a-drizzle/queries.ts';
import { openDrizzle } from '../a-drizzle/native.ts';
export const create = (exec, db) => { const drizzle = openDrizzle(db.native); return createQueries({ ...drizzle, write: build => exec.write(build(drizzle.orm).map(drizzle.statement)) }); };
