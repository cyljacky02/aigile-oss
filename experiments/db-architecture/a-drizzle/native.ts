// Alternative A: the official Drizzle drivers and one schema per database family. No SQL translation.
// Drizzle has three different ways to run several writes together, and three result shapes: one file for each driver.
import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "drizzle-orm";
import { openNodeSqlite } from "./native-node.ts";
import { openD1 } from "./native-d1.ts";
import { openPg } from "./native-pg.ts";
import type { Wiring } from "./queries.ts";

type Write = Wiring["write"];
/* eslint-disable @typescript-eslint/no-explicit-any */
export const openDrizzle = (native: { sqlite?: any; d1?: any; pool?: any }) => (native.pool ? openPg(native.pool) : native.d1 ? openD1(native.d1) : openNodeSqlite(native.sqlite));

/** The restore lock again, because Drizzle's drivers do not go through src/restore-write-guard.js */
export function guardDrizzle(db: ReturnType<typeof openDrizzle>) {
  const scope = new AsyncLocalStorage<{ generation: string }>();
  const { app_settings } = db.tables;
  const setting = async (key: string) => (await db.orm.select({ value: app_settings.value }).from(app_settings).where(sql`${app_settings.key} = ${key}`))[0]?.value;
  const generation = async () => (await setting("restore_generation")) ?? "";
  const write: Write = async (build) => {
    const active = scope.getStore();
    if (!active) return db.write(build);
    const assertion = sql`INSERT INTO app_settings (key, value) SELECT 'restore_transaction_guard', NULL
      WHERE EXISTS (SELECT 1 FROM app_settings WHERE key = 'restore_state')
        OR COALESCE((SELECT value FROM app_settings WHERE key = 'restore_generation'), '') <> ${active.generation}`;
    try {
      return (await db.write((tx) => [assertion, ...build(tx)], true)).slice(1);
    } catch (error) {
      if (await setting("restore_state")) throw Object.assign(new Error("restore in progress"), { code: "RESTORE_IN_PROGRESS" });
      if ((await generation()) !== active.generation) throw Object.assign(new Error("restored"), { code: "RESTORE_CHANGED" });
      throw error;
    }
  };
  return { wiring: { ...db, write } satisfies Wiring, snapshot: generation, run: <T>(value: string, work: () => Promise<T>) => scope.run({ generation: value }, work) };
}
