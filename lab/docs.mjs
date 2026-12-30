import '../scripts/test-home.mjs'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto';
import { dbStorage } from '../src/storage-db.js'; import { dirStorage } from '../src/storage-dir.js'; import { openPgDb, testSchemaFor } from '../src/db-pg.js';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-')), schema = testSchemaFor(dir), db = await openPgDb(process.env.AIGILE_TEST_PG_URL, { schema });
const S = { disk: dirStorage(dir + '/d'), postgres: dbStorage(db) }, med = a => a.sort((x, y) => x - y)[a.length >> 1].toFixed(1);
for (const mb of [0.1, 1, 20]) for (const [n, s] of Object.entries(S)) { const put = [], get = []; for (let i = 0; i < 9; i++) { const b = new Uint8Array(crypto.randomBytes(mb * 1048576)); let t = performance.now(); await s.put(`docs/x${mb}_${i}`.replace('.', '_'), b); put.push(performance.now() - t); t = performance.now(); const g = await s.get(`docs/x${mb}_${i}`.replace('.', '_')); get.push(performance.now() - t); if (Buffer.compare(g, b)) throw Error('mismatch'); } console.log(`${mb} MB ${n.padEnd(9)} write ${med(put)} ms  read ${med(get)} ms`); }
console.log('schema', schema, 'files MB', (await db.get('SELECT sum(length(data))/1048576 AS m FROM file_chunks')).m);
fs.writeFileSync('lab/schema.txt', schema); process.exit(0);
