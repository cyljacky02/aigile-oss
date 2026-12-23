import { pgTable, customType, integer } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
const text = customType<{ data: string }>({ dataType: () => 'text COLLATE "C"' });
export const t = pgTable("t", { id: integer().primaryKey(), a: text().default('').notNull(), b: text().default('{}'), c: text().default('pending'), d: text().default(sql`''`), e: text().default(sql`'x'`) , f: integer().references(():any=>t.id)});
