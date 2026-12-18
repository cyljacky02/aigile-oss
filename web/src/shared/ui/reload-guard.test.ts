import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RELOAD_GAP, shouldAutoReload, type GuardStore } from './reload-guard.ts';

const memory = (): GuardStore => {
  const data = new Map<string, string>();
  return { get: k => data.get(k) ?? null, set: (k, v) => void data.set(k, v) };
};

test('reloads once, then not again within the gap, then again after it', () => {
  const s = memory();
  assert.equal(shouldAutoReload(s, 100_000), true);
  assert.equal(shouldAutoReload(s, 100_000 + RELOAD_GAP - 1), false);
  assert.equal(shouldAutoReload(s, 100_000 + RELOAD_GAP), true);
});

test('never reloads when the guard cannot be remembered (storage blocked or full)', () => {
  const blocked: GuardStore = { get: () => null, set: () => {} }; // sessionStore 吞掉錯誤後的樣子
  for (let i = 0; i < 5; i++) assert.equal(shouldAutoReload(blocked, 100_000 + i * RELOAD_GAP), false);
});

test('never reloads when storage keeps an old value instead of the new one', () => {
  const stuck: GuardStore = { get: () => '1', set: () => {} };
  assert.equal(shouldAutoReload(stuck, 100_000), false);
});
