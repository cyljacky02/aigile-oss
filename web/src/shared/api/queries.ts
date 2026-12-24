// 兩區以上都要的查詢
import { useQuery, type QueryClient } from '@tanstack/react-query';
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

const myProjects = (client: QueryClient) =>
  client
    .getQueriesData<Me>({ queryKey: keys.anyMe() })
    .map(([, me]) => me?.projects?.join() ?? '')
    .join('|');

/**
 * 專案或成員資格可能變了：「我的專案」記在 me、專案資料在 projects、名單在 participants，三份要一起重讀。
 * 我的專案真的變了，訊息與卡片也整批重讀（增量同步補不到新專案的舊內容）
 */
export async function refreshProjects(client: QueryClient) {
  const before = myProjects(client);
  await Promise.all([
    client.invalidateQueries({ queryKey: keys.anyMe() }),
    client.invalidateQueries({ queryKey: keys.projects() }),
    client.invalidateQueries({ queryKey: keys.participants() }),
  ]);
  if (myProjects(client) === before) return;
  void client.invalidateQueries({ queryKey: keys.messages() });
  void client.invalidateQueries({ queryKey: keys.cards() });
}
