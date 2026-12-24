// 兩區以上都要的查詢
import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { secondaryWorkspace } from '../auth/store';
import { api } from './api';
import { keys } from './keys';
import type { Me, Participant, ProjectList } from './types';

export const useProjects = () =>
  useQuery({
    queryKey: keys.projects(),
    queryFn: () => api<ProjectList>('/api/projects'),
    staleTime: 60_000,
  });

async function fetchParticipants() {
  if (!secondaryWorkspace) return (await api<{ items: Participant[] }>('/api/participants')).items;
  return (await api<{ members: Participant[] }>('/api/roster')).members;
}
export const useParticipants = () =>
  useQuery({ queryKey: keys.participants(), queryFn: fetchParticipants, staleTime: 60_000 });

/** 專案或成員資格可能變了：「我的專案」記在 me、專案資料在 projects、名單在 participants，三份要一起重讀 */
export const refreshProjects = (client: QueryClient) =>
  Promise.all([
    client.invalidateQueries({ queryKey: keys.anyMe() }),
    client.invalidateQueries({ queryKey: keys.projects() }),
    client.invalidateQueries({ queryKey: keys.participants() }),
  ]);

/**
 * 我的專案變了就整批重讀訊息與卡片：增量同步補不到新專案的舊內容。
 * 看 me 本身有沒有變，不看是誰重讀的；換風格、換頭像也會重讀 me，可能比專案更新早一步
 */
export function useReloadOnMembershipChange(me: Me) {
  const client = useQueryClient();
  const joined = (me.projects ?? []).join();
  const seen = useRef(joined);
  useEffect(() => {
    if (seen.current === joined) return;
    seen.current = joined;
    void client.invalidateQueries({ queryKey: keys.messages() });
    void client.invalidateQueries({ queryKey: keys.cards() });
  }, [client, joined]);
}
