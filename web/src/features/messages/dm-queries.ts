import { useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../shared/api/api';
import { keys } from '../../shared/api/keys';
import { getToken } from '../../shared/auth/session';
import { workspaceHeaders } from '../../shared/auth/store';
import { t } from '../../shared/i18n';
import type { NotesBundle } from '../../shared/todo';
import { toast } from '../../shared/ui/toast';
import type { DmMessage, DmSummaryItem } from './types';

/** 清單的最後一句：每個專案查一次，之後只在有私訊通知或打開對話時更新 */
export function useDmSummary(project: string, enabled: boolean) {
  return useQuery({
    queryKey: [...keys.dmSummary(), project],
    queryFn: () => api<{ items: DmSummaryItem[] }>('/api/dm/summary'),
    enabled,
    staleTime: Infinity,
    select: data => new Map(data.items.map(x => [x.aiId, x])),
  });
}

/** 打開對話後：清單最後一句跟著更新（不另外查），伺服器已標已讀的通知從畫面拿掉 */
export function useDmRead(aiId: string, meId: string, items: DmMessage[] | undefined, loadedAt: number) {
  const qc = useQueryClient();
  useEffect(() => {
    if (!loadedAt) return;
    const theirs = (n: { dm?: boolean; sender: { participantId: string } }) =>
      !!n.dm && n.sender.participantId === aiId;
    if (!qc.getQueryData<NotesBundle>(keys.notifications())?.notices.some(theirs)) return;
    // 還在路上的舊通知清單不能把它蓋回來
    void qc
      .cancelQueries({ queryKey: keys.notifications() })
      .then(() =>
        qc.setQueryData<NotesBundle>(keys.notifications(), old =>
          old ? { ...old, notices: old.notices.filter(n => !theirs(n)) } : old,
        ),
      );
  }, [qc, aiId, loadedAt]);

  const last = items?.[items.length - 1];
  useEffect(() => {
    if (!last) return;
    const pending = last.proposal?.status === 'pending';
    let text = last.text.slice(0, 80);
    if (last.roleProposal)
      text = last.roleProposal.status === 'pending' ? '有角色提案' : '角色提案（已處理）';
    else if (last.proposal) text = pending ? '有頭像提案' : '頭像提案（已處理）';
    const item: DmSummaryItem = {
      aiId,
      fromMe: last.from.participantId === meId,
      fromSystem: last.from.participantId === 'system',
      text,
      proposalPending: pending,
      createdAt: last.createdAt,
    };
    qc.setQueriesData<{ items: DmSummaryItem[] }>({ queryKey: keys.dmSummary() }, old =>
      old ? { items: [...old.items.filter(x => x.aiId !== aiId), item] } : old,
    );
  }, [qc, aiId, meId, last]);
}

/** 提案圖要帶登入資訊才拿得到 */
export function useProposalImage(id: string, enabled: boolean) {
  const q = useQuery({
    queryKey: ['avatar-proposal-image', id],
    queryFn: async () => {
      const res = await fetch(`/api/avatar-proposals/${encodeURIComponent(id)}/image`, {
        headers: { ...workspaceHeaders(), Authorization: `Bearer ${getToken()}` },
      });
      return res.ok ? URL.createObjectURL(await res.blob()) : null;
    },
    enabled,
    staleTime: Infinity,
  });
  return q.data ?? null;
}

interface ApResult {
  proposal: NonNullable<DmMessage['proposal']>;
  ai?: { participantId: string; name: string };
}

/** 頭像提案「套用為頭像」「不要」 */
export function useAvatarProposal(aiId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, apply }: { id: string; apply: boolean }) =>
      api<ApResult>(`/api/avatar-proposals/${encodeURIComponent(id)}/${apply ? 'apply' : 'skip'}`, {
        method: 'POST',
      }),
    onSuccess: async ({ proposal, ai }, { id, apply }) => {
      const key = ['dm-thread', aiId];
      await qc.cancelQueries({ queryKey: key });
      qc.setQueryData<{ items: DmMessage[] }>(key, old =>
        old
          ? { ...old, items: old.items.map(d => (d.proposal?.proposalId === id ? { ...d, proposal } : d)) }
          : old,
      );
      if (!apply) return void toast(t('已略過，圖已刪掉'));
      await Promise.all([
        qc.invalidateQueries({ queryKey: keys.participants() }),
        qc.invalidateQueries({ queryKey: keys.anyMe() }),
      ]);
      if (!ai) return void toast(t('已換成新頭像；更換頭像裡可以換回上一張'));
      void qc.invalidateQueries({ queryKey: keys.myAis() });
      toast(t(`已換成 ${ai.name} 的新頭像；我的 AI › 編輯 › 頭像可以換回上一張`));
    },
    onError: (error: Error) => toast(error.message),
  });
}
