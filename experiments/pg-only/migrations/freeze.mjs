// Writes native/migrations/NNN_*.sql once: what src/sql-pg.js makes of the 51 existing files. After that the translator is not needed to upgrade old PostgreSQL sites.
import fs from 'node:fs'; import path from 'node:path'; import { listMigrations } from '../../../src/migrations.js'; import { pgMigrationSql } from '../../../src/db-pg.js'; import { HERE, ROOT, code } from '../lib/lab.mjs';
const out = path.join(HERE, 'native/migrations'); fs.rmSync(out, { recursive: true, force: true }); fs.mkdirSync(out, { recursive: true }); let lines = 0;
for (const f of listMigrations(path.join(ROOT, 'migrations'))) { const text = pgMigrationSql(f).trim() + '\n'; lines += code(text); fs.writeFileSync(path.join(out, f.name), text); }
console.log(`${fs.readdirSync(out).length} files, ${lines} lines of code`);
