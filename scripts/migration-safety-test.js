// 升級檔不能弄丟或弄亂資料。2.1.0 之後的每個升級檔，都在「2.1.0 全新安裝」和「從 1.0 一路升上來」兩種站上跑：
// 每張表先放四列資料（填滿的、只填必填的），升級後比對，再確認結構（欄位、索引、外鍵、觸發器、view、表的寫法）跟全新安裝一樣。
// 會抓到：DROP TABLE 連帶刪掉或清空關聯資料、SELECT * 搬資料時欄位錯位、流水號倒退、重建後少了觸發器或 COLLATE、
// 加 NOT NULL 或唯一索引時既有資料過不了。抓不到：只影響特定內容的刪改（WHERE 條件剛好沒有測試資料），那要另外寫測試。
// SQLite 用正式的升級程式；D1 用 scripts/migrate.js 產生的 SQL，但在 node:sqlite 上跑（本機 workerd 的 D1 見 worker-smoke）；
// 設了 AIGILE_TEST_PG_URL 再加跑 Postgres。
// 用法：node scripts/migration-safety-test.js
import './test-home.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { listMigrations, migrateNode } from '../src/migrations.js';
import { d1Steps } from './migrate.js';
import { damage, describe, RELEASED, seed, snapshot } from './migration-safety.mjs';

// 本來就要刪改既有資料的升級檔：把這支測試回報的每一行照抄進來，並寫原因。多一行、少一行都會失敗
const INTENDED = {
  // '052_example.sql': ['cards.title：值變了'], // 原因
};

const file = name => fs.readFileSync(new URL(name, import.meta.url), 'utf8');
const V1 = file('./fixtures/schema-v1.0.0.sql'), V2 = file('./fixtures/schema-v2.1.0.sql'), NOW = file('../src/schema.sql');
const DIR = fileURLToPath(new URL('../migrations/', import.meta.url));
const names = listMigrations(DIR).map(({ name }) => name);
const released = names.filter(name => name <= RELEASED), newer = names.filter(name => name > RELEASED);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-migsafe-'));
let copies = 0;
/** 只有這些升級檔的資料夾；extra 是測試自己寫的（檔名可以帶 pg/） */
function folder(names, extra = {}) {
  const dir = path.join(tmp, String(++copies));
  fs.mkdirSync(path.join(dir, 'pg'), { recursive: true });
  for (const name of names) for (const each of [name, `pg/${name}`]) if (fs.existsSync(path.join(DIR, each))) fs.copyFileSync(path.join(DIR, each), path.join(dir, each));
  for (const [name, sql] of Object.entries(extra)) fs.writeFileSync(path.join(dir, name), sql);
  return dir;
}

// 表的寫法拆成一欄一欄，不管順序（升級來的站順序不同），才看得到 COLLATE、CHECK、AUTOINCREMENT 不見
const parts = sql => words(sql.slice(sql.indexOf('(') + 1, sql.lastIndexOf(')')).replace(/--[^\n]*/g, '')).split(/,(?![^(]*\))/).map(part => part.trim());
const words = sql => String(sql ?? '').replace(/--[^\n]*/g, '').replace(/["\s]+/g, ' ').trim();
function sqliteStructure(db) {
  const found = [];
  for (const { type, name, sql } of db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all()) {
    found.push(`${type} ${name}${type === 'table' ? '' : ` ${words(sql)}`}`);
    if (type !== 'table') continue;
    for (const part of parts(sql)) found.push(`table ${name}: ${part}`);
    for (const column of db.prepare('SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?)').all(name)) found.push(`column ${name}.${Object.values(column).join('|')}`);
    for (const key of db.prepare('SELECT "from", "table", "to", on_delete FROM pragma_foreign_key_list(?)').all(name)) found.push(`foreign key ${name}.${Object.values(key).join('|')}`);
    for (const index of db.prepare("SELECT name FROM pragma_index_list(?) WHERE origin = 'u'").all(name)) found.push(`unique ${name} ${db.prepare('SELECT name FROM pragma_index_info(?)').all(index.name).map(column => column.name).join()}`);
  }
  return found.sort();
}

const sqliteSite = migrate => ({
  async open() {
    const db = new DatabaseSync(':memory:');
    return {
      twin: db,
      all: async sql => db.prepare(sql).all(),
      migrate: async (dir, schema) => migrate(db, dir, schema),
      structure: async () => sqliteStructure(db),
      async sequences(raise = true) {
        if (raise) db.exec('UPDATE sqlite_sequence SET seq = seq + 1000');
        return Object.fromEntries(db.prepare('SELECT name, seq FROM sqlite_sequence').all().map(row => [row.name, row.seq]));
      },
      orphans: async () => db.prepare('PRAGMA foreign_key_check').all(),
      close: async () => db.close(),
    };
  },
});
const platforms = {
  SQLite: sqliteSite((db, dir, schema) => migrateNode(db, { schema, dir })),
  'D1（SQL 相同，在 node:sqlite 上跑）': sqliteSite((db, dir, schema) => {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name);
    const applied = tables.includes('schema_migrations') ? db.prepare('SELECT name FROM schema_migrations').all().map(row => row.name) : [];
    for (const { sql } of d1Steps({ fresh: !tables.includes('participants'), applied, files: listMigrations(dir), schema }).steps) {
      db.exec('BEGIN');
      try { db.exec(sql); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
  }),
};
if (process.env.AIGILE_TEST_PG_URL) {
  const { assertTestPgUrl, migratePg, testSchemaFor } = await import('../src/db-pg.js');
  const { pgAdapter, typesFor } = await import('../src/db-pg-core.js');
  const { default: pg } = await import('pg');
  platforms.PostgreSQL = {
    async open() {
      const schemaName = testSchemaFor(path.join(tmp, `pg-${++copies}`));
      const pool = new pg.Pool({ connectionString: assertTestPgUrl(process.env.AIGILE_TEST_PG_URL), max: 1, types: typesFor(pg), options: `-c search_path=${schemaName}` });
      await pool.query(`CREATE SCHEMA ${schemaName}`);
      const twin = new DatabaseSync(':memory:'); // 只用來讀欄位和外鍵
      const query = async sql => (await pool.query(sql)).rows;
      return {
        twin,
        all: async sql => (/^SELECT/.test(sql) ? pgAdapter(pool).all(sql) : query(sql.replace(/X'(\w+)'/g, "'\\x$1'"))),
        async migrate(dir, schema) {
          await migratePg(pool, { schema, dir });
          migrateNode(twin, { schema, dir });
        },
        async structure() {
          const here = 'current_schema()', oid = `${here}::regnamespace`;
          return [
            ...(await query(`SELECT table_name, column_name, data_type, is_nullable, column_default, is_identity, collation_name FROM information_schema.columns WHERE table_schema = ${here}`)).map(row => `column ${Object.values(row).join('|').replace(/::\w+/g, '')}`),
            ...(await query(`SELECT conrelid::regclass::text AS t, pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE connamespace = ${oid} AND contype <> 'n'`)).map(row => `constraint ${row.t} ${row.d}`),
            ...(await query(`SELECT indexdef FROM pg_indexes WHERE schemaname = ${here} AND indexname LIKE 'idx_%'`)).map(row => row.indexdef),
            ...(await query(`SELECT pg_get_triggerdef(oid) AS d FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN (SELECT oid FROM pg_class WHERE relnamespace = ${oid})`)).map(row => row.d),
            ...(await query(`SELECT viewname, definition FROM pg_views WHERE schemaname = ${here}`)).map(row => `view ${row.viewname} ${words(row.definition)}`),
          ].map(line => line.replaceAll(`${schemaName}.`, '')).sort();
        },
        orphans: async () => [], // Postgres 的外鍵隨時都有效
        async close() { twin.close(); await pool.query(`DROP SCHEMA ${schemaName} CASCADE`); await pool.end(); },
      };
    },
  };
}
const sites = {
  '2.1.0 全新安裝': async site => { await site.migrate(folder(released), V2); },
  '從 1.0 升級': async site => {
    await site.migrate(folder(released.slice(0, 1)), V1); // 1.0 附的升級只有 001
    await site.migrate(folder(released), V2);
  },
};

/** 放資料 → 套用一個升級檔 → 回報少了或變了什麼 */
async function apply(site, seeded, dir, schema) {
  for (const sql of seed(describe(site.twin), seeded)) await site.all(sql);
  const highest = await site.sequences?.(); // 模擬最後幾筆已經刪掉：流水號比現有的資料大
  const before = await snapshot(describe(site.twin), site.all);
  await site.migrate(dir, schema);
  const problems = damage(before, await snapshot(describe(site.twin), site.all));
  for (const [table, seq] of Object.entries(await site.sequences?.(false) ?? {})) if (seq < highest[table]) problems.push(`${table}：流水號倒退，會重複使用已刪掉的編號`);
  return problems;
}

try {
  for (const [platform, { open }] of Object.entries(platforms)) {
    const fresh = await open();
    await fresh.migrate(DIR, NOW);
    const wanted = await fresh.structure();
    await fresh.close();

    for (const [kind, prepare] of Object.entries(sites)) {
      const at = `${platform}，${kind}`;
      const run = async work => { const site = await open(); try { await prepare(site); return await work(site); } finally { await site.close(); } };
      const single = extra => run(site => apply(site, new Map(), folder(released, extra), V2));

      // 正式的升級檔
      await run(async site => {
        const seeded = new Map();
        for (const [index, name] of newer.entries()) {
          // 中間的步驟不補 schema.sql：它是最新的結構，會用到還沒加的欄位
          assert.deepEqual(await apply(site, seeded, folder([...released, ...newer.slice(0, index + 1)]), ''), INTENDED[name] ?? [], `${at}：migrations/${name} 動到了既有資料。確定要這樣就寫進 INTENDED，不然照 CONTRIBUTING.md「資料表變更」改`);
        }
        await site.migrate(DIR, NOW);
        assert.deepEqual(await site.orphans(), [], `${at}：外鍵指到不存在的資料`);
        const found = await site.structure();
        const different = [...wanted.filter(line => !found.includes(line)).map(line => `少了 ${line}`), ...found.filter(line => !wanted.includes(line)).map(line => `多了 ${line}`)];
        assert.deepEqual(different, [], `${at}：升級後的結構跟全新安裝不同`);
      });

      // 這支測試自己要抓得到：沒照步驟重建
      for (const table of ['messages', 'cards']) {
        const example = file(`./fixtures/rebuild-${table}.sql`), name = `052_rebuild_${table}.sql`;
        const alter = `ALTER TABLE ${table} ALTER COLUMN ${table === 'cards' ? 'title' : 'text'} SET DEFAULT '';`;
        assert.deepEqual(await single({ [name]: example, [`pg/${name}`]: alter }), [], `${at}：照範例重建 ${table}`);
        const careless = example.replace(/^(CREATE TABLE keep|DELETE|INSERT INTO (?!\w+_new)|DROP TABLE keep|UPDATE)[^;]*;$/gm, '');
        if (platform === 'PostgreSQL') {
          await assert.rejects(single({ [name]: careless }), /升級失敗/, `${at}：Postgres 會擋下直接重建`);
          continue;
        }
        if (table === 'messages') assert.deepEqual(await single({ [name]: careless }), ['human_intro_notices：4 列變成 0 列', 'messages：流水號倒退，會重複使用已刪掉的編號'], `${at}：沒先移開關聯資料`);
        else await assert.rejects(single({ [name]: careless }), /FOREIGN KEY/, `${at}：沒先移開關聯資料`);
        const star = example.replace(new RegExp(`INSERT INTO ${table}_new \\([^)]*\\) SELECT[^;]*;`), `INSERT INTO ${table}_new SELECT * FROM ${table};`);
        assert.notEqual(star, example);
        const mixed = await single({ [name]: star }).catch(error => [error.message]); // cards 剛好會撞到 NOT NULL 而停下，messages 不會
        if (kind === '從 1.0 升級') assert.notDeepEqual(mixed, [], `${at}：SELECT * 會讓 ${table} 的欄位錯位`);
        else assert.deepEqual(mixed, [], '全新安裝的欄位順序相同，看不出問題，所以兩種站都要測');
        if (kind === '從 1.0 升級' && table === 'messages') assert.ok(mixed.includes('messages.workspace_id：值變了'), mixed.join('\n'));
      }
    }
  }
  console.log(`migration-safety-test：全部通過（${Object.keys(platforms).join('、')}；2.1.0 之後的升級檔 ${newer.length} 個）`);
} catch (error) {
  console.error('migration-safety-test 失敗：', error.stack);
  process.exitCode = 1;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
