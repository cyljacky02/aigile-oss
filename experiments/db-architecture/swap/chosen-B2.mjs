import { createQueries } from '../b-kysely/queries.ts';
export const create = exec => createQueries(exec, { nativePg: true });
