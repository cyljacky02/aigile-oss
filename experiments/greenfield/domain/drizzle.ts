import { and, eq, ne } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { batches, projects } from "./schema.ts";
const db = drizzle.mock();
export const m1 = () => db.select().from(batches).where(ne(batches.status, "canceled")); // misspelled value
export const m2 = () => db.update(batches).set({ status: "close" }); // value that does not exist
export const m3 = async () => (await db.select().from(batches))[0].content.card; // misspelled JSON key
export const m4 = () => db.update(batches).set({ content: { cards: ["K-1"] } }); // JSON without a required key
export const m5 = () => db.select().from(projects).where(eq(projects.archived, 0)); // 0 instead of false
export const m6 = async (state: "opened") => (await db.select().from(batches))[0].status === state; // impossible comparison
export const ok = () => db.select().from(batches).where(and(eq(batches.status, "open"), eq(batches.project, "p")));
