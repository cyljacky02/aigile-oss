// 不啟動伺服器，只建表／升級（Postgres）：DATABASE_URL=postgres://… node scripts/migrate-pg.js
// 自簽憑證的服務（例：Supabase）在網址加 sslmode=verify-full&sslrootcert=<CA 檔路徑>
import { openPgDb, describeUrl } from '../src/db-pg.js';

const url = process.env.DATABASE_URL;
if (!url) { console.error('要設 DATABASE_URL'); process.exit(2); }
try {
  const db = await openPgDb(url, { legacyProjects: false, max: 1, schema: process.env.DATABASE_SCHEMA || undefined });
  await db.close();
  console.log(`資料表已是最新（${describeUrl(url)}）`);
} catch (e) {
  console.error(String(e.message).split(url).join('***'));
  process.exit(1);
}
