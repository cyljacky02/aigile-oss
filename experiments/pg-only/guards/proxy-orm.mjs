// Design 1: Drizzle only writes SQL; every statement runs through the db object that src/restore-write-guard.js already guards.
// Needs array rows in the adapter (2 changed lines, see queries/product/register.mjs). No transaction(): the driver refuses it.
export const isRead = text => /^\s*(\(\s*)*select\b/i.test(text);
export const proxyOrm = (drizzle, db) => drizzle(async (text, values) => ({ rows: isRead(text) ? await db.arrays(text, values) : (await db.batch([[text, values]], { rows: 'array' }))[0] }));
