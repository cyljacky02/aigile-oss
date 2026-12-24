import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyCardsCache } from '../../../shared/cards/logic.ts';
import type { Card } from '../../../shared/cards/types.ts';
import {
  activityAt,
  boardColumns,
  byCardOrder,
  columnOfCard,
  EMPTY_FILTERS,
  matchFilters,
  matchTime,
  openCounts,
  parseYmd,
  placeFromDrop,
  placeFromStep,
  visibleCards,
} from './logic.ts';

const card = (over: Partial<Card> & { cardId: string }): Card => ({
  project: '甲',
  title: over.cardId,
  type: '工作',
  status: '進行中',
  version: 1,
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...over,
});

test('最近有動靜的排前面，別的專案不算', () => {
  const old = card({ cardId: 'A' });
  const fresh = card({ cardId: 'B', staleHint: { latestMessageAt: '2026-12-03T00:00:00.000Z' } });
  const other = card({ cardId: 'C', project: '乙' });
  assert.equal(activityAt(fresh), '2026-12-03T00:00:00.000Z');
  assert.deepEqual(
    visibleCards([old, fresh, other], '甲', EMPTY_FILTERS, false).map(c => c.cardId),
    ['B', 'A'],
  );
});

test('篩選：同一欄或、不同欄且；算選項張數時不看自己那欄', () => {
  const c = card({ cardId: 'PLAT-7', title: '登入頁', owner: { participantId: 'p1', name: '甲' } });
  const f = { ...EMPTY_FILTERS, q: 'plat-7', owners: ['none'] };
  assert.equal(matchFilters(c, f, false), false);
  assert.equal(matchFilters(c, f, false, 'owner'), true);
  assert.equal(matchFilters(c, { ...EMPTY_FILTERS, sts: ['受阻'] }, false), false);
});

test('時間篩選與自訂日期', () => {
  const now = new Date(2026, 11, 5, 12);
  const c = card({ cardId: 'A', updatedAt: new Date(2026, 11, 1, 12).toISOString() });
  assert.equal(matchTime(c, 'stale3d', EMPTY_FILTERS, now), true);
  assert.equal(matchTime(c, '3d', EMPTY_FILTERS, now), false);
  assert.equal(matchTime(c, '7d', EMPTY_FILTERS, now), true);
  const range = { ...EMPTY_FILTERS, dateFrom: '2026/12/1', dateTo: '2026-12-01' };
  assert.equal(matchTime(c, 'custom', range, now), true);
  assert.equal(parseYmd('2026-02-30'), null);
});

test('自訂看板欄：沒有自訂欄的類別補預設欄，卡片依 statusId 分欄', () => {
  const columns = boardColumns([
    { id: 1, name: '待處理', category: '待處理' },
    { id: 2, name: '寫程式', category: '進行中' },
    { id: 3, name: '測試中', category: '進行中' },
  ]);
  assert.deepEqual(
    columns.map(c => c.key),
    ['待處理', '2', '3', '受阻', '待確認', '已完成', '已封存'],
  );
  assert.equal(columnOfCard(columns, card({ cardId: 'A', statusId: 3 }))?.key, '3');
  assert.equal(columnOfCard(columns, card({ cardId: 'B' }))?.key, '2');
});

test('超過上限時標題顯示實際總數；有篩選就只算載進來的', () => {
  const cache = { ...emptyCardsCache(), openHidden: 5, hidden: { 甲: { 待處理: 5, 已完成: 9 } } };
  const shown = [card({ cardId: 'A', status: '待處理' }), card({ cardId: 'B', status: '已封存' })];
  assert.deepEqual(openCounts(cache, '甲', shown, EMPTY_FILTERS), { loaded: 1, total: 6, capped: true });
  assert.deepEqual(openCounts(cache, '甲', shown, { ...EMPTY_FILTERS, q: 'a' }), {
    loaded: 1,
    total: 1,
    capped: false,
  });
});

test('欄內照手動順序排，跟最近有沒有動靜無關', () => {
  const cards = [
    card({ cardId: 'A', legacyId: 'C-101', boardOrder: 5, updatedAt: '2026-12-09T00:00:00.000Z' }),
    card({ cardId: 'B', legacyId: 'C-102', boardOrder: 9 }),
    card({ cardId: 'C', legacyId: 'C-103', boardOrder: 5 }),
  ];
  assert.deepEqual(
    cards.sort(byCardOrder).map(c => c.cardId),
    ['B', 'C', 'A'],
  );
});

test('拖放：緊貼下方那張的前面，欄尾接在最後一張後面，原地放開不動', () => {
  const ids = ['A', 'B', 'C'];
  assert.deepEqual(placeFromDrop(ids, 'C', 'A'), { before: 'A' });
  assert.deepEqual(placeFromDrop(ids, 'A', 'C'), { before: 'C' });
  assert.deepEqual(placeFromDrop(ids, 'A', undefined), { after: 'C' });
  assert.equal(placeFromDrop(ids, 'A', 'B'), null);
  assert.equal(placeFromDrop(ids, 'C', undefined), null);
  assert.deepEqual(placeFromDrop(ids, '別欄', 'B'), { before: 'B' });
  assert.deepEqual(placeFromDrop(ids, '別欄', undefined), { after: 'C' });
  assert.deepEqual(placeFromDrop([], '別欄', undefined), {});
});

test('選單：到頂到底不能再移；篩選中仍可移到最上面', () => {
  const ids = ['A', 'B', 'C'];
  assert.deepEqual(placeFromStep(ids, 'B', 'up'), { before: 'A' });
  assert.deepEqual(placeFromStep(ids, 'B', 'down'), { after: 'C' });
  assert.deepEqual(placeFromStep(ids, 'B', 'top'), {});
  assert.equal(placeFromStep(ids, 'A', 'up'), null);
  assert.equal(placeFromStep(ids, 'C', 'down'), null);
  assert.equal(placeFromStep(ids, 'A', 'top'), null);
  assert.deepEqual(placeFromStep(ids, 'A', 'top', true), {});
});
