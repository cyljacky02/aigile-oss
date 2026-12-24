// What both data layers get from the product: the guarded adapter. An entry of batch() may be a function that uses the connection of the
// transaction (poc/product/register.mjs adds this to src/db-pg.js, 3 lines). The restore lock and the workspace fence wrap batch(), so they cover it.
export interface Connection {
  query(
    config: unknown,
    values?: unknown[],
  ): Promise<{ rows: never[]; rowCount: number | null }>;
}
export interface Guarded {
  pool: Connection;
  batch(
    work: [(connection: Connection) => Promise<unknown>],
  ): Promise<unknown[]>;
}
