import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cardColumn,
  computeHiddenCounts,
  emptyCardsCache,
  mergeCardsSnapshot,
  mergeIncrementalCards,
  putCardInRecord,
} from './logic.ts';
import type { Card } from './types.ts';

function makeCard(overrides: Partial<Card> & { cardId: string }): Card {
  return {
    project: '平台',
    title: '測試卡',
    type: '工作',
    status: '進行中',
    version: 1,
    updatedAt: '2026-12-05T08:00:00.000Z',
    ...overrides,
  };
}

test('putCardInRecord 比對版本，晚到的舊資料不蓋掉較新的卡', () => {
  const newer = makeCard({ cardId: 'PLAT-1', title: '新版', version: 3 });
  const older = makeCard({ cardId: 'PLAT-1', title: '舊版', version: 2 });
  const m1 = putCardInRecord({}, newer);
  const m2 = putCardInRecord(m1, older);
  assert.equal(m2['PLAT-1'].title, '新版');
  assert.equal(m2['PLAT-1'].version, 3);
});

test('putCardInRecord 移專案換號時依 legacyId 移除舊卡號，避免出現兩張', () => {
  const oldCard = makeCard({ cardId: 'OLD-10', legacyId: 'C-10', version: 1 });
  const moved = makeCard({ cardId: 'NEW-10', legacyId: 'C-10', version: 2 });
  const m1 = putCardInRecord({}, oldCard);
  const m2 = putCardInRecord(m1, moved);
  assert.equal(m2['OLD-10'], undefined);
  assert.equal(m2['NEW-10'].version, 2);
});

test('putCardInRecord keepLinks 未結案卡沿用原 linkSum，已結案則不沿用', () => {
  const prev = makeCard({
    cardId: 'PLAT-2',
    status: '進行中',
    version: 1,
    linkSum: { waiting: ['PLAT-1'] },
  });
  const m1 = putCardInRecord({}, prev);
  const m2 = putCardInRecord(m1, makeCard({ cardId: 'PLAT-2', status: '受阻', version: 2 }), {
    keepLinks: true,
  });
  assert.deepEqual(m2['PLAT-2'].linkSum, { waiting: ['PLAT-1'] });

  const m3 = putCardInRecord(m2, makeCard({ cardId: 'PLAT-2', status: '已完成', version: 3 }), {
    keepLinks: true,
  });
  assert.equal(m3['PLAT-2'].linkSum, undefined);
});

test('mergeCardsSnapshot 保留讀取途中本機較高版本的卡', () => {
  const prev = { 'PLAT-5': makeCard({ cardId: 'PLAT-5', title: '剛改完', version: 5 }) };
  const merged = mergeCardsSnapshot(prev, [
    makeCard({ cardId: 'PLAT-5', title: '舊快照', version: 4 }),
    makeCard({ cardId: 'PLAT-6', title: '新卡', version: 1 }),
  ]);
  assert.equal(merged['PLAT-5'].title, '剛改完');
  assert.equal(merged['PLAT-6'].title, '新卡');
});

test('mergeIncrementalCards 增量併入、游標單調前進且不蓋新版本', () => {
  const base = {
    ...emptyCardsCache(),
    loaded: true,
    since: '2026-12-05T08:00:00.000Z',
    byId: { 'PLAT-1': makeCard({ cardId: 'PLAT-1', version: 4, title: 'v4' }) },
    countedIds: ['PLAT-1'],
  };
  const { next, changedIds, archMoved } = mergeIncrementalCards(
    base,
    [
      makeCard({ cardId: 'PLAT-1', version: 3, title: 'stale-v3' }),
      makeCard({ cardId: 'PLAT-2', version: 1, status: '已封存' }),
    ],
    '2026-12-05T08:05:00.000Z',
    12345,
  );
  assert.equal(next.byId['PLAT-1'].title, 'v4');
  assert.equal(next.byId['PLAT-2'].status, '已封存');
  assert.deepEqual(changedIds, ['PLAT-2']);
  assert.equal(archMoved, true);
  assert.equal(next.since, '2026-12-05T08:05:00.000Z');
  assert.equal(next.lastSync, 12345);
});

test('晚到的舊回應不蓋掉較新的手動順序，其他欄位照樣更新', () => {
  const moved = makeCard({
    cardId: 'A',
    version: 2,
    boardOrder: 9,
    boardMovedAt: '2026-12-05T08:00:02.000Z',
  });
  const stale = makeCard({ cardId: 'A', version: 3, title: '新標題', boardOrder: 1 });
  for (const next of [putCardInRecord({ A: moved }, stale), mergeCardsSnapshot({ A: moved }, [stale])]) {
    assert.equal(next.A?.boardOrder, 9);
    assert.equal(next.A?.title, '新標題');
  }
  // 之後換了欄：排序時間相同，拿伺服器的新位置
  const changed = makeCard({ ...moved, version: 3, boardOrder: 20 });
  assert.equal(putCardInRecord({ A: moved }, changed).A?.boardOrder, 20);
});

test('cardColumn 與 computeHiddenCounts 照舊版規則分類與計數', () => {
  assert.equal(cardColumn({ status: '待整理', type: '工作' }), '待處理');
  assert.equal(cardColumn({ status: '已完成', type: '工作' }), '待確認');
  assert.equal(cardColumn({ status: '已完成', type: '決策' }), '已完成');
  const byId = {
    'PLAT-1': makeCard({ cardId: 'PLAT-1', project: '平台', status: '待處理' }),
  };
  const { hidden } = computeHiddenCounts(byId, { byColumn: { 平台: { 待處理: 3, 進行中: 1 } } });
  assert.deepEqual(hidden, { 平台: { 待處理: 2, 進行中: 1 } });
});
