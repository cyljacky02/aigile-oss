// A misspelled column in an object that is not written directly inside .set() or .values(): neither TypeScript nor Drizzle says anything (drizzle-orm#6833).
import path from 'node:path'; import fs from 'node:fs'; import { execFileSync } from 'node:child_process'; import { HERE, nativeDb, check, results, save } from '../lib/lab.mjs'; import { FLAVOURS, load, schemaFile, home } from '../lib/kit.mjs';
const db = await nativeDb('pg17'); await db.pool.query("INSERT INTO messages (id, author_id, text, created_at, deleted_at, purge_at) VALUES ('m', 'a', 'x', '', 'then', 'then')");
for (const flavour of FLAVOURS) {
  const { drizzle } = await load(flavour, 'drizzle-orm/node-postgres'), { eq } = await load(flavour, 'drizzle-orm'), { messages } = await import(schemaFile(flavour)), orm = drizzle({ client: db.pool });
  const file = path.join(home(flavour), flavour === 'rc' ? 'queries' : 'queries/b', 'silent-example.ts'); fs.writeFileSync(file, `import { messages } from "${flavour === 'rc' ? '..' : '../../drizzle'}/schema.ts";\nimport type { Orm } from "./orm.ts";\nconst RESTORED = { deleted_at: null, purge_ax: null };\nexport const restore = (orm: Orm) => orm.update(messages).set(RESTORED);\n`);
  await check(`B ${flavour}`, 'misspelled column in a constant: TypeScript reports it', () => { try { execFileSync(path.join(HERE, 'node_modules/.bin/tsc'), ['-p', flavour === 'rc' ? 'tsconfig.rc.json' : '.'], { cwd: HERE, encoding: 'utf8' }); } catch { return; } throw new Error('compiles'); }); fs.rmSync(file);
  await check(`B ${flavour}`, 'the same at run time: the query fails', async () => { const RESTORED = { deleted_at: null, purge_ax: null }, q = orm.update(messages).set(RESTORED).where(eq(messages.id, 'm')); await q; throw new Error(`no error; Drizzle ran: ${q.toSQL().sql}`); });
}
await check('A', 'the same at run time: the query fails', async () => { try { await db.pool.query("UPDATE messages SET deleted_at = NULL, purge_ax = NULL WHERE id = 'm'"); } catch (e) { return e.message; } throw new Error('no error'); });
await db.close(); save('silent.json', results);
