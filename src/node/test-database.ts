// 只給測試用：每個資料夾一個自己的資料庫，從做好結構的範本複製，不用每支測試都重建幾百個物件。
// 各用各的資料庫，所以鎖、統計和系統表也不會互相影響。用完整個刪掉
import { createHash } from "node:crypto";
import fs from "node:fs";
import { connectPg, openPgDb, testDatabasePrefix, testUrl } from "./db-pg.ts";

const LOCK = 764_141;
const ROOT = new URL("../../", import.meta.url);
type Client = Awaited<ReturnType<typeof connectPg>>;
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;
const MISSING = "3D000";
const EXISTS = ["42P04", "23505"]; // 剛好同時建

/** 結構或升級檔改了就是新的範本 */
function templateName() {
  const hash = createHash("sha256").update(
    fs.readFileSync(new URL("src/schema.sql", ROOT)),
  );
  const dir = new URL("migrations/", ROOT);
  for (const name of fs.readdirSync(dir).sort())
    hash.update(name).update(fs.readFileSync(new URL(name, dir)));
  return `aigile_template_${hash.digest("hex").slice(0, 16)}`;
}
/** 做好才改成正式的名字：做到一半停掉的不會被拿去用 */
async function makeTemplate(admin: Client, base: string, name: string) {
  await admin.query("SELECT pg_advisory_lock($1)", [LOCK]);
  try {
    const { rowCount } = await admin.query(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [name],
    );
    if (rowCount) return;
    const draft = `${name}_draft`;
    await admin.query(`DROP DATABASE IF EXISTS ${draft} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${draft} TEMPLATE template0`);
    const db = await openPgDb(testUrl(base, draft), {
      legacyProjects: false,
      max: 1,
    });
    await db.close();
    await admin.query(`ALTER DATABASE ${draft} RENAME TO ${name}`);
  } finally {
    await admin.query("SELECT pg_advisory_unlock($1)", [LOCK]);
  }
}
async function withAdmin<Result>(
  base: string,
  work: (admin: Client) => Promise<Result>,
) {
  const admin = await connectPg(base);
  try {
    return await work(admin);
  } finally {
    await admin.end();
  }
}

/** 已經有就沿用（伺服器重開）。empty：不要結構，給升級測試自己建 */
export const createTestDatabase = (
  base: string,
  name: string,
  { empty = false } = {},
) =>
  withAdmin(base, async (admin) => {
    const { rowCount } = await admin.query(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [name],
    );
    if (rowCount) return;
    const template = empty ? "template0" : templateName();
    const copy = () =>
      admin.query(
        `CREATE DATABASE ${name} TEMPLATE ${template} STRATEGY file_copy`,
      );
    try {
      await copy().catch(async (error: unknown) => {
        if (codeOf(error) !== MISSING) throw error;
        await makeTemplate(admin, base, template);
        await copy();
      });
    } catch (error) {
      if (!EXISTS.includes(codeOf(error) ?? "")) throw error;
    }
  });

export const dropTestDatabase = (base: string, name: string) =>
  withAdmin(base, (admin) =>
    admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`),
  );
/** 這一輪測試建的全部 */
export const dropTestDatabases = (base: string, runId: string) =>
  withAdmin(base, async (admin) => {
    const { rows } = await admin.query(
      "SELECT datname FROM pg_database WHERE starts_with(datname, $1)",
      [testDatabasePrefix(runId)],
    );
    for (const { datname } of rows)
      await admin.query(`DROP DATABASE IF EXISTS ${datname} WITH (FORCE)`);
  });
