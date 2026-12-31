// 查詢失敗的錯誤會寫進日誌，不能帶出值（訊息內容、密碼雜湊、Token）。
// 用法：node scripts/database-errors-test.js
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { databaseError, openOrm } from '../src/db/client.ts';
import { credentials } from '../src/db/schema.ts';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('database-errors');
try {
  const orm = openOrm(kit.db), add = participant_id => orm.insert(credentials).values({ participant_id, username: 'same', pwd_hash: 'must-not-leak', updated_at: 1 });
  await add('a');
  const error = await add('b').then(() => assert.fail('同一個帳號要失敗'), error => error);
  assert.match(error.message, /insert into "credentials"/); assert.ok(!inspect(error, { depth: 9 }).includes('must-not-leak'));
  assert.equal(databaseError(error).code, '23505');
  console.log('database-errors-test：全部通過');
} finally { await kit.close(); }
