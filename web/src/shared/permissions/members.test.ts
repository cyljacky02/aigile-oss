import assert from 'node:assert/strict';
import { test } from 'node:test';
import { adminIdsOf, canAssignIn, isAdminOf, joinedIn } from './members.ts';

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

const person = (extra: object) => ({ participantId: 'p', name: 'P', memberType: 'human' as const, ...extra });

test('joining counts from either member list format, with or without a project role', () => {
  assert.equal(joinedIn(person({ projects: ['a'], projectRoles: { a: '' } }), 'a'), true);
  assert.equal(joinedIn(person({ memberships: [{ project: 'a' }] }), 'a'), true);
  assert.equal(joinedIn(person({ projects: ['b'] }), 'a'), false);
  assert.equal(joinedIn(person({ memberships: [{ project: 'b' }] }), 'a'), false);
  assert.equal(joinedIn(person({}), 'a'), false);
});

test('a cross-project member who has not joined a private project cannot be assigned there', () => {
  const list = { crossRoleIds: ['p'], readOnly: {} };
  assert.equal(canAssignIn(person({ projects: ['open'] }), 'private', list), false);
  assert.equal(canAssignIn(person({ projects: ['open'] }), 'open', list), true);
});

test('read-only and disabled members cannot be assigned', () => {
  assert.equal(canAssignIn(person({ projects: ['a'] }), 'a', { readOnly: { a: ['p'] } }), false);
  assert.equal(canAssignIn(person({ projects: ['a'], status: 'disabled' }), 'a', {}), false);
});
