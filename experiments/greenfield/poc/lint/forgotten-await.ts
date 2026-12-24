import type { Db as D } from "../drizzle/db.ts"; import type { Db as N } from "../native/db.ts"; import { docs } from "../../schema.ts"; import { eq } from "drizzle-orm";
export async function a(db: D) { db.update(docs).set({ kb_org: null }).where(eq(docs.id, "x")); }
export async function b(db: N) { db.run("UPDATE docs SET kb_org = NULL WHERE id = $1", "x"); }
export async function c(db: D) { await db.transaction(async (tx) => { tx.delete(docs).where(eq(docs.id, "x")); }); }
