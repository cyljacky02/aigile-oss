import { emptyD1, applyD1Steps } from '../lib/lab.mjs';
import fs from 'node:fs';
export async function openD1(root) { const { wrapD1 } = await import(root + '/src/db-d1.js'), { listMigrations } = await import(root + '/src/migrations.js');
  const { d1, close } = await emptyD1(); await applyD1Steps(d1, { fresh: true, applied: [], files: listMigrations(root + '/migrations'), schema: fs.readFileSync(root + '/src/schema.sql', 'utf8') });
  const db = wrapD1(d1); await db.run("INSERT OR IGNORE INTO projects (id, name, archived, created_at) VALUES ('預設專案', '預設專案', 0, '2026-01-01T00:00:00.000Z'), ('第二專案', '第二專案', 0, '2026-01-01T00:00:01.000Z')"); return { ...db, close }; }
