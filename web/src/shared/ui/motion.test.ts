import assert from 'node:assert/strict';
import test from 'node:test';
import { prefersReducedMotion, scrollBehavior } from './motion.ts';

function fakeMedia(matches: boolean) {
  const asked: string[] = [];
  (globalThis as unknown as { matchMedia: (q: string) => { matches: boolean } }).matchMedia = q => {
    asked.push(q);
    return { matches };
  };
  return asked;
}

test('開了減少動態：捲動直接到位', () => {
  const asked = fakeMedia(true);
  assert.equal(prefersReducedMotion(), true);
  assert.equal(scrollBehavior(), 'auto');
  assert.deepEqual(asked, ['(prefers-reduced-motion: reduce)', '(prefers-reduced-motion: reduce)']);
});

test('沒開減少動態：照舊平滑捲動', () => {
  fakeMedia(false);
  assert.equal(prefersReducedMotion(), false);
  assert.equal(scrollBehavior(), 'smooth');
});
