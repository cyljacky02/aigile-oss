import type { Tables } from "../../../src/db-tables.ts";
type Row<T extends keyof Tables, C extends keyof Tables[T] = keyof Tables[T]> = Pick<Tables[T], C>;
declare const db: { get<R>(sql: string, ...a: unknown[]): Promise<R | null>; all<R>(sql: string, ...a: unknown[]): Promise<R[]>; run(sql: string, ...a: unknown[]): Promise<number> };
export const m1 = () => db.all<Row<"batches">>("SELECT * FROM batches WHERE status != 'canceled'");
export const m2 = () => db.run("UPDATE batches SET status = ?", "close");
export const m3 = async () => JSON.parse((await db.all<Row<"batches">>("SELECT * FROM batches"))[0].content).card;
export const m4 = () => db.run("UPDATE batches SET content = ?", JSON.stringify({ cards: ["K-1"] }));
export const m5 = () => db.all<Row<"projects">>("SELECT * FROM projects WHERE archived = ?", 0);
export const m6 = async (state: "opened") => (await db.all<Row<"batches">>("SELECT * FROM batches"))[0].status === state;
