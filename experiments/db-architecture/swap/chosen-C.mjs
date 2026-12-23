import { createQueries } from '../a-drizzle/queries.ts';
import { wire } from '../c-drizzle-one-schema/wiring.ts';
export const create = exec => createQueries(wire(exec));
