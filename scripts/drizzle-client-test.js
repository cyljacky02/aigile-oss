// Drizzle 的查詢（src/db/client.ts）跟其他 SQL 走同一條路：同一個交易、還原鎖、權限比對、卡片狀態檢查，錯誤代碼也拿得到。
// 用法：node scripts/drizzle-client-test.js
import './test-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { touchesAccess } from '../src/access/access-shadow.ts';
import { anyOf, databaseError, openOrm } from '../src/db/client.ts';
import * as schema from '../src/db/schema.ts';
import { requestTransactions } from '../src/request-transaction.ts';
import { bindRestoreWrites } from '../src/restore-write-guard.ts';
import { openTestDb } from './test-db.js';

const { app_settings: settings, avatars, cards, project_templates: templates } = schema;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-orm-')), file = path.join(dir, 'switch.db');
const [db, outside] = [await openTestDb(file), await openTestDb(file)];
const restore = bindRestoreWrites(db), orm = openOrm(restore.db), transactions = requestTransactions(db);
const value = async key => (await outside.get('SELECT value FROM app_settings WHERE key = ?', key))?.value ?? null;

try {
  assert.equal(orm.transaction, undefined, '不能自己開交易');

  // 請求出錯，Drizzle 寫的也一起回復；提交前別人看不到
  await assert.rejects(transactions.run(async () => {
    await orm.insert(settings).values({ key: 'a', value: '1' });
    assert.equal((await orm.select().from(settings).where(eq(settings.key, 'a')))[0].value, '1');
    assert.equal(await value('a'), null);
    throw new Error('bug');
  }), /bug/);
  assert.equal(await value('a'), null);

  // 接住一句失敗的之後可以繼續；錯誤代碼在裡面
  await transactions.run(async () => {
    await orm.insert(settings).values({ key: 'b', value: '1' });
    await assert.rejects(orm.insert(settings).values({ key: 'b', value: '2' }), error => databaseError(error).code === '23505');
    await orm.update(settings).set({ value: '3' }).where(eq(settings.key, 'b'));
  });
  assert.equal(await value('b'), '3');

  // 還原開始之後，舊請求的寫入擋下；讀取照常
  const generation = await restore.snapshot();
  await outside.run("INSERT INTO app_settings (key, value) VALUES ('restore_state', '{}')");
  await restore.run(generation, async () => {
    await assert.rejects(orm.insert(settings).values({ key: 'c', value: '1' }), error => databaseError(error).code === 'RESTORE_IN_PROGRESS');
    await assert.rejects(orm.delete(settings).where(eq(settings.key, 'b')).returning(), error => databaseError(error).code === 'RESTORE_IN_PROGRESS');
    assert.equal((await orm.select().from(settings).where(eq(settings.key, 'b'))).length, 1);
  });
  await outside.run("DELETE FROM app_settings WHERE key = 'restore_state'");
  assert.deepEqual([await value('b'), await value('c')], ['3', null]);

  // 型別：數字、JSON、圖片、改了幾列；內部流水號 rowid 不帶出來
  const statuses_json = [{ name: '待處理', category: '待處理', color: 'gray' }];
  await orm.insert(templates).values({ id: 't', workspace_id: 'w', name: 'n', visibility: 'open', statuses_json });
  assert.deepEqual(await orm.select().from(templates), [{ id: 't', workspace_id: 'w', name: 'n', visibility: 'open', statuses_json, retired_at: null }]);
  assert.equal((await orm.update(templates).set({ name: 'm' })).rowCount, 1);
  await orm.insert(avatars).values({ participant_id: 'p', mime: 'image/png', data: new Uint8Array([1, 2]), updated_at: 't' });
  assert.deepEqual([...(await orm.select().from(avatars))[0].data], [1, 2]);
  const [card] = await orm.insert(cards).values({ uid: 'u', title: 't', status: '待處理', created_by: 'p', created_at: 't', updated_at: 't', board_order: 1767225600000001 }).returning();
  assert.deepEqual([card.seq, card.board_order, card.version, 'rowid' in card], [1, 1767225600000001, 1, false]);
  assert.equal(await orm.$count(cards), 1);
  assert.equal((await orm.select({ n: sql`count(*)`.mapWith(Number) }).from(cards))[0].n, 1);

  // 很長的清單只用一個參數
  const many = Array.from({ length: 70_000 }, (_, i) => i + 1);
  assert.equal((await orm.select({ seq: cards.seq }).from(cards).where(anyOf(cards.seq, many))).length, 1);
  assert.equal((await orm.select().from(settings).where(anyOf(settings.key, []))).length, 0);

  // 看 SQL 文字的檢查也認得 Drizzle 的寫法（名稱有引號）
  const seen = [], check = Symbol.for('aigile.sqlCheck'), before = globalThis[check];
  globalThis[check] = text => seen.push(text);
  await orm.update(cards).set({ status: '進行中' }).where(eq(cards.seq, 1));
  globalThis[check] = before;
  assert.match(seen[0], /^update cards set status = \$1/);
  assert.ok(touchesAccess({ text: 'update "participants" set "projects" = $1' }, ['a']));
  assert.ok(!touchesAccess({ text: 'update "participants" set "last_seen_at" = $1' }, [1]));
  console.log('drizzle-client-test：全部通過');
} finally {
  await db.close(); await outside.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
