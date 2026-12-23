// Runs statements on each driver. The production adapters cannot return rows from a transaction,
// which is why INSERT … RETURNING goes around the restore lock today. This is the smallest version that can.
import { queryToPg } from "../../../src/sql-pg.js";
import type { Exec, Statement } from "./contract.ts";

type Result = { changes: number; rows: Record<string, unknown>[] };
export type Lock = "shared" | "exclusive" | undefined;
export interface NativeExec extends Exec {
  write(statements: Statement[], lock?: Lock): Promise<Result[]>;
}
const visible = <Row>(rows: Row[]) => { for (const row of rows) delete (row as { rowid?: number }).rowid; return rows; }; // hidden column, same as db-pg-core.js
const RETURNS = /\bRETURNING\b/i;

/* eslint-disable @typescript-eslint/no-explicit-any */
export function sqliteExec(db: any): NativeExec {
  return {
    dialect: "sqlite",
    async all<Row>([sql, args]: Statement) { return db.prepare(sql).all(...args) as Row[]; },
    async values([sql, args]) { const s = db.prepare(sql); s.setReturnArrays(true); return s.all(...args); },
    async write(statements) {
      db.exec("BEGIN");
      try {
        const out = statements.map(([sql, args]) => {
          if (!RETURNS.test(sql)) return { changes: Number(db.prepare(sql).run(...args).changes), rows: [] };
          const rows = db.prepare(sql).all(...args);
          return { changes: rows.length, rows };
        });
        db.exec("COMMIT");
        return out;
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    },
  };
}
export function d1Exec(d1: any): NativeExec {
  const prepare = ([sql, args]: Statement) => d1.prepare(sql).bind(...args);
  return {
    dialect: "sqlite",
    async all<Row>(s: Statement) { return (await prepare(s).all()).results as Row[]; },
    async values(s) { return prepare(s).raw(); },
    async write(statements) {
      return (await d1.batch(statements.map(prepare))).map((r: any, i: number) => ({ changes: RETURNS.test(statements[i][0]) ? r.results.length : r.meta.changes, rows: r.results }));
    },
  };
}
/** translate: false for libraries that already write PostgreSQL */
export function pgExec(pool: any, { translate = true } = {}): NativeExec {
  const query = ([sql, args]: Statement) => {
    if (!translate) return { text: sql, values: args };
    const t = queryToPg(sql);
    return { text: t.text, values: args.map((v, i) => (t.arrays.includes(i) ? JSON.parse(v as string) : v)) };
  };
  return {
    dialect: "pg",
    async all<Row>(s: Statement) { return visible((await pool.query(query(s))).rows as Row[]); },
    async values(s) { return (await pool.query({ ...query(s), rowMode: "array" })).rows; },
    async write(statements, lock) {
      const client = await pool.connect();
      try {
        await client.query(lock ? "BEGIN ISOLATION LEVEL READ COMMITTED" : "BEGIN");
        if (lock) await client.query(`SELECT pg_advisory_xact_lock${lock === "shared" ? "_shared" : ""}(764138, hashtext(current_schema()))`);
        const out: Result[] = [];
        for (const s of statements) { const r = await client.query(query(s)); out.push({ changes: r.rowCount ?? 0, rows: r.rows }); }
        await client.query("COMMIT");
        return out;
      } catch (error) { await client.query("ROLLBACK").catch(() => {}); throw error; } finally { client.release(); }
    },
  };
}
