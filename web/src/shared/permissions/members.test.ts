import assert from 'node:assert/strict';
import { test } from 'node:test';
import { adminIdsOf, isAdminOf } from './members.ts';

test('every admin in adminIds counts as an admin, not only the first', () => {
  const list = { adminId: 'a', adminIds: ['a', 'b'] };
  assert.equal(isAdminOf(list, 'a'), true);
  assert.equal(isAdminOf(list, 'b'), true);
  assert.equal(isAdminOf(list, 'c'), false);
  assert.deepEqual(adminIdsOf(list), ['a', 'b']);
});

test('an older server with only adminId still works', () => {
  assert.equal(isAdminOf({ adminId: 'a' }, 'a'), true);
  assert.equal(isAdminOf({ adminId: 'a' }, 'b'), false);
  assert.deepEqual(adminIdsOf({ adminId: 'a' }), ['a']);
});

test('no list or no id is never an admin', () => {
  assert.equal(isAdminOf(undefined, 'a'), false);
  assert.equal(isAdminOf({ adminIds: ['a'] }, null), false);
  assert.deepEqual(adminIdsOf(null), []);
});

test('a platform admin viewing a workspace counts as its admin without being listed', () => {
  const list = { adminIds: ['a'], viewerAdminId: 'platform' };
  assert.equal(isAdminOf(list, 'platform'), true);
  assert.equal(isAdminOf(list, 'someone'), false);
  assert.deepEqual(adminIdsOf(list), ['a']);
});
