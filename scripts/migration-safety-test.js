// 升級檔不能弄丟或弄亂資料。2.1.1 之後的每個升級檔，都在「2.1.1 全新安裝」和「一路升級來的 2.1.1」（欄位順序不同）兩種站上跑：
// 每張表先放四列資料（填滿的、只填必填的），升級後比對，再確認結構（欄位、索引、外鍵、觸發器、函式、view）跟全新安裝一樣。
// 會抓到：DROP TABLE、DELETE、UPDATE 動到既有資料、SELECT * 搬資料時欄位錯位、流水號倒退、重建後少了外鍵或觸發器、
// 加 NOT NULL 或唯一索引時既有資料過不了。抓不到：只影響特定內容的刪改（WHERE 條件剛好沒有測試資料），那要另外寫測試。
// 用法：node scripts/migration-safety-test.js
import './test-home.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { BASELINE, listMigrations, migratePg } from '../src/node/migrations.ts';
import { damage, describePg, seed, snapshot } from './migration-safety.mjs';
import { catalog } from './pg-catalog.mjs';
import { emptySchema } from './test-db.js';

// 本來就要刪改既有資料的升級檔：把這支測試回報的每一行照抄進來，並寫原因。多一行、少一行都會失敗
const INTENDED = {
  // '999_example.sql': ['cards.title：值變了'], // 原因
};

const file = name => fs.readFileSync(new URL(name, import.meta.url), 'utf8');
const V211 = file('./fixtures/postgres-v2.1.1.sql'), NOW = file('../src/schema.sql');
const DIR = fileURLToPath(new URL('../migrations/', import.meta.url));
const newer = listMigrations(DIR).map(({ name }) => name);
// 一路升級來的站：後來加的欄位排在最後，順序跟 schema.sql 不同，這裡對調幾欄來代表；board_moved_at 漏了 "C" 排序（053 修正）
const swap = (sql, table, a, b) => sql.replace(new RegExp(`(CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?)(  ${a} [^\\n]*\\n)(  ${b} [^\\n]*\\n)`), '$1$3$2');
const GROWN = swap(swap(V211, 'cards', 'title', 'reason'), 'messages', 'author_id', 'text').replace('board_moved_at TEXT COLLATE "C"', 'board_moved_at TEXT');
assert.notEqual(GROWN, swap(V211, 'cards', 'title', 'reason'));
assert.notEqual(GROWN, swap(V211, 'messages', 'author_id', 'text'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-migsafe-'));
let copies = 0;
/** 只有這些升級檔的資料夾；extra 是測試自己寫的 */
function folder(names, extra = {}) {
  const dir = path.join(tmp, String(++copies));
  fs.mkdirSync(dir);
  for (const name of names) fs.copyFileSync(path.join(DIR, name), path.join(dir, name));
  for (const [name, sql] of Object.entries(extra)) fs.writeFileSync(path.join(dir, name), sql);
  return dir;
}

const kinds = {
  '2.1.1 全新安裝': pool => migratePg(pool, { schema: V211, dir: folder([]) }),
  '一路升級來的 2.1.1': pool => migratePg(pool, { schema: GROWN, dir: folder([]) }),
};
async function withSite(prepare, work) {
  const site = await emptySchema(path.join(tmp, `site-${++copies}`));
  try { await prepare(site.pool); return await work(site); } finally { await site.pool.end(); }
}

/** 每個自動編號（包括 rowid）用到幾號。raise：先加 1000，模擬最後幾筆已經刪掉、編號比現有的資料大 */
async function sequences({ rows }, raise) {
  const found = await rows("SELECT table_name AS t, column_name AS c, pg_get_serial_sequence(quote_ident(table_name), column_name) AS s FROM information_schema.columns WHERE table_schema = current_schema() AND is_identity = 'YES' AND table_name <> 'schema_migrations'");
  const result = {};
  for (const { t, c, s } of found) {
    if (raise) await rows(`SELECT setval('${s}', (SELECT last_value + 1000 FROM ${s}))`);
    result[`${t}.${c}`] = (await rows(`SELECT last_value AS n FROM ${s}`))[0].n;
  }
  return result;
}

/** 放資料 → 套用升級檔 → 回報少了或變了什麼 */
async function apply(site, seeded, dir, schema) {
  const { pool, rows } = site;
  for (const sql of seed(await describePg(rows), seeded)) await rows(sql);
  const highest = await sequences(site, true);
  const before = await snapshot(await describePg(rows), rows);
  await migratePg(pool, { schema, dir });
  const problems = damage(before, await snapshot(await describePg(rows), rows));
  for (const [column, number] of Object.entries(await sequences(site, false))) if (number < highest[column]) problems.push(`${column}：流水號倒退，會重複使用已刪掉的編號`);
  return problems;
}
const different = (found, wanted) => Object.keys(wanted).flatMap(kind => [
  ...wanted[kind].filter(line => !found[kind].includes(line)).map(line => `少了 ${kind} ${line}`),
  ...found[kind].filter(line => !wanted[kind].includes(line)).map(line => `多了 ${kind} ${line}`)]);

try {
  const wanted = await withSite(pool => migratePg(pool, { schema: NOW, dir: DIR }), ({ pool, schema }) => catalog(pool, schema));

  for (const [kind, prepare] of Object.entries(kinds)) {
    // 正式的升級檔
    await withSite(prepare, async site => {
      const seeded = new Map();
      const hint = '動到了既有資料。確定要這樣就寫進 INTENDED，不然照 CONTRIBUTING.md「資料表變更」改';
      for (const [index, name] of newer.entries()) {
        // 中間的步驟不補 schema.sql：它是最新的結構，會用到還沒加的欄位
        assert.deepEqual(await apply(site, seeded, folder(newer.slice(0, index + 1)), ''), INTENDED[name] ?? [], `${kind}：migrations/${name} ${hint}`);
      }
      assert.deepEqual(await apply(site, seeded, DIR, NOW), [], `${kind}：schema.sql ${hint}`);
      assert.ok(seeded.size > 60 && [...seeded.values()].every(rows => rows.length === 4), '每張表都放了資料');
      assert.deepEqual(different(await catalog(site.pool, site.schema), wanted), [], `${kind}：升級後的結構跟全新安裝不同`);
    });

    // 這支測試自己要抓得到
    const run = sql => withSite(prepare, async site => ({ problems: await apply(site, new Map(), folder(newer, { '999_example.sql': sql }), V211), structure: different(await catalog(site.pool, site.schema), wanted) }));
    assert.deepEqual((await run("ALTER TABLE messages ALTER COLUMN text SET DEFAULT ''; ALTER TABLE cards ADD COLUMN example TEXT;")).problems, [], `${kind}：改預設值、加欄位不動資料`);
    assert.deepEqual((await run("DELETE FROM human_intro_notices; UPDATE cards SET title = 'x'; ALTER TABLE docs DROP COLUMN mime; UPDATE messages SET seq = seq + 1 WHERE id IN (SELECT id FROM messages ORDER BY seq DESC LIMIT 1);")).problems.sort(),
      ['cards.title：值變了', 'docs.mime：欄位不見了', 'human_intro_notices：4 列變成 0 列', 'messages.seq：值變了'], `${kind}：刪改`);
    await withSite(prepare, async site => {
      for (const sql of ['ALTER TABLE cards ALTER COLUMN owner_id SET NOT NULL', 'CREATE UNIQUE INDEX example ON cards (title)', 'DROP TABLE messages', 'DROP TABLE cards']) {
        await assert.rejects(apply(site, new Map(), folder(newer, { '999_example.sql': sql }), V211), /升級失敗：migrations\/999_example\.sql/, `${kind}：${sql}`);
        await site.pool.query(`TRUNCATE ${[...(await describePg(site.rows)).keys()].join(', ')}`);
      }
    });
    // 整張重建：外鍵和流水號會不見；用 SELECT * 搬的話，升級來的站欄位順序不同，會錯位
    for (const table of ['messages', 'cards']) {
      const create = new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n\\);`).exec(V211)[0].replace(table, `${table}_new`);
      const rebuild = (into, from) => `${create} INSERT INTO ${table}_new ${into} OVERRIDING SYSTEM VALUE SELECT ${from} FROM ${table}; DROP TABLE ${table} CASCADE; ALTER TABLE ${table}_new RENAME TO ${table};`;
      const columns = [...create.replace(/--.*/g, '').matchAll(/(\w+) (?:TEXT|BIGINT)/g)].map(([, name]) => name).join(', ');
      const listed = await run(rebuild(`(${columns})`, columns));
      assert.ok(listed.problems.length && listed.problems.every(line => /流水號倒退/.test(line)) && listed.problems.some(line => line.startsWith(`${table}.seq`)), `${kind}：重建 ${table} 的流水號\n${listed.problems.join('\n')}`);
      assert.ok(listed.structure.some(line => /^少了 constraints .*FOREIGN KEY/.test(line)), `${kind}：重建 ${table} 少了外鍵\n${listed.structure.join('\n')}`);
      const star = await run(rebuild('', '*')).then(result => result.problems, error => [error.message]); // 欄位型別對不上會直接停下
      const mixed = star.filter(line => !/流水號倒退/.test(line));
      if (kind === '一路升級來的 2.1.1') assert.notDeepEqual(mixed, [], `${kind}：SELECT * 會讓 ${table} 的欄位錯位`);
      else assert.deepEqual(mixed, [], '全新安裝的欄位順序相同，看不出問題，所以兩種站都要測');
    }
  }
  console.log(`migration-safety-test：全部通過（2.1.1 之後的升級檔 ${newer.length} 個）`);
} catch (error) {
  console.error('migration-safety-test 失敗：', error.stack);
  process.exitCode = 1;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
