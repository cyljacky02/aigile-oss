// 看板上的寫入：驗收、拖曳改狀態、批次改狀態、母子卡。寫入不自動重送
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../../../shared/api/api';
import {
  cardColumn,
  patchListCard,
  putListCards,
  syncCardsIncremental,
  type Card,
} from '../../../shared/cards';
import { L, t } from '../../../shared/i18n';
import { toast } from '../../../shared/ui/toast';
import type { BoardColumn, CardPlace } from './logic';
import { getWorkState, setWorkState } from './store';

const cardPath = (id: string) => `/api/cards/${encodeURIComponent(id)}`;
const sync = (client: QueryClient) => syncCardsIncremental(client).catch(() => {});

/** 已完成的卡標為已驗收（一張一張送）；失敗的照實說 */
async function verify(client: QueryClient, ids: string[]) {
  const bad: string[] = [];
  for (const id of ids) {
    try {
      putListCards(client, [await api<Card>(`${cardPath(id)}/verify`, { method: 'POST' })]);
      setWorkState({ doneSel: getWorkState().doneSel.filter(x => x !== id) });
    } catch (err) {
      bad.push(`${id}（${(err as Error).message}）`);
    }
  }
  const ok = ids.length - bad.length;
  toast(
    bad.length
      ? t(`${ok} 張驗收通過，${bad.length} 張沒成功：${bad.join('、')}`)
      : ids.length === 1
        ? t(`${ids[0]} 驗收通過`)
        : t(`已驗收通過 ${ids.length} 張`),
  );
  void sync(client);
}

async function patchStatus(client: QueryClient, card: Card, status: string) {
  try {
    const updated = await api<Card>(cardPath(card.cardId), {
      method: 'PATCH',
      body: { status, version: card.version },
    });
    putListCards(client, [updated]);
    return updated;
  } catch (err) {
    toast((err as Error).message);
    if ((err as ApiError).code === 'CONFLICT') await sync(client);
    return null;
  }
}

/** 欄內上下排：不改卡片版本，也不算有動靜 */
async function place(client: QueryClient, cardId: string, where: CardPlace) {
  try {
    const { respaced, ...order } = await api<
      Pick<Card, 'boardOrder' | 'boardMovedAt'> & { respaced?: boolean }
    >(`${cardPath(cardId)}/board-order`, { method: 'PUT', body: where });
    patchListCard(client, { ...order, cardId });
    if (respaced) await sync(client); // 其他卡的順序值也換了
  } catch (err) {
    toast((err as Error).message);
    await sync(client);
  }
}

/** 放到某一欄：改狀態或驗收通過，自訂欄再記下是哪一欄。真的換了欄才回 true */
async function drop(
  client: QueryClient,
  card: Card,
  column: BoardColumn,
  openCard: (id: string) => void,
): Promise<boolean> {
  const category = column.category;
  // 專案另有「待整理」欄時，拖到待處理也要改狀態（兩者的 cardColumn 相同）
  const moved = cardColumn(card) !== category || (card.status === '待整理' && category === '待處理');
  let updated: Card = card;
  if (category === '已完成' && card.status === '已完成' && moved) {
    await verify(client, [card.cardId]);
    return true;
  }
  if (moved && card.status !== category) {
    if (card.flow) {
      toast(
        L(
          '此卡由流程控制狀態，請在卡片內操作流程。',
          'This card’s status is controlled by its workflow; use the workflow inside the card.',
        ),
      );
      return false;
    }
    const result = await patchStatus(client, card, category);
    if (!result) return false;
    updated = result;
    if (category === '受阻' && result.status === '受阻') openCard(result.cardId);
  }
  if (updated.status !== category) return false;
  if (column.id == null || updated.statusId === column.id) return moved;
  if (updated.status === '已完成' && cardColumn(updated) !== category) return false;
  try {
    const result = await api<Card>(`${cardPath(updated.cardId)}/board-status`, {
      method: 'PUT',
      body: { statusId: column.id },
    });
    patchListCard(client, result);
    return true;
  } catch (err) {
    toast((err as Error).message);
    await sync(client);
    return false;
  }
}

interface BatchResult {
  id: string;
  ok: boolean;
  message?: string;
}
const failureText = (results: BatchResult[]) =>
  results
    .filter(r => !r.ok)
    .map(r => `${r.id} · ${r.message}`)
    .join('；');
const unselect = (results: BatchResult[]) => {
  const done = new Set(results.filter(r => r.ok).map(r => r.id));
  setWorkState({ batchSel: getWorkState().batchSel.filter(id => !done.has(id)) });
};

async function batchStatus(client: QueryClient, cards: Card[], status: string, reason: string) {
  const { results } = await api<{ results: BatchResult[] }>('/api/cards/batch-status', {
    method: 'POST',
    body: {
      cards: cards.map(c => ({ id: c.cardId, version: c.version })),
      status,
      statusReason: reason,
    },
  });
  unselect(results);
  await sync(client);
  toast(failureText(results) || L('已改狀態', 'Statuses updated'));
}

export interface ParentChange extends BatchResult {
  parent?: { cardId: string } | null;
  previousParent?: { cardId: string } | null;
}

/** 回成功的那幾張（復原要用） */
async function setParent(
  client: QueryClient,
  cards: { id: string; version?: number }[],
  parent: string | null,
) {
  const { results } = await api<{ results: ParentChange[] }>('/api/cards/batch-parent', {
    method: 'POST',
    body: { cards, parent },
  });
  unselect(results);
  await sync(client);
  if (failureText(results)) toast(failureText(results));
  return results.filter(r => r.ok);
}

/** 只復原之後沒再被別人改過母卡的 */
async function undoParent(client: QueryClient, changes: ParentChange[]) {
  try {
    for (const change of changes) {
      const latest = await api<Card>(cardPath(change.id));
      if ((latest.parent?.cardId || null) !== (change.parent?.cardId || null)) continue;
      await api(cardPath(change.id), {
        method: 'PATCH',
        body: { version: latest.version, parent: change.previousParent?.cardId || null },
      });
    }
    await sync(client);
  } catch (err) {
    toast((err as Error).message);
  }
}

export function useBoardWrites() {
  const client = useQueryClient();
  const showParentResult = (changes: ParentChange[]) => {
    if (!changes.length) return;
    toast(L(`已更新 ${changes.length} 張卡的母卡`, `Parent updated for ${changes.length} card(s)`), 6000, {
      label: L('復原', 'Undo'),
      run: () => void undoParent(client, changes),
    });
  };
  return {
    verify: (ids: string[]) => verify(client, ids),
    drop: (card: Card, column: BoardColumn, openCard: (id: string) => void) =>
      drop(client, card, column, openCard),
    place: (cardId: string, where: CardPlace) => place(client, cardId, where),
    batchStatus: (cards: Card[], status: string, reason: string) =>
      batchStatus(client, cards, status, reason),
    setParent: (cards: { id: string; version?: number }[], parent: string | null) =>
      setParent(client, cards, parent),
    showParentResult,
  };
}
