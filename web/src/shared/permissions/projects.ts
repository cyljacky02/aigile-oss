// 我看得到哪些專案、是不是管理員。規則照舊版，把關在伺服器
import { useProjects } from '../api/queries';
import type { Me } from '../api/types';
import { lang } from '../i18n';
import { isAdminOf } from './members';

export function projectDisplayName(id: string, name = id) {
  return lang() === 'en' && id === '預設專案' && name === id ? 'Default project' : name;
}

export function useMyProjects(me: Me) {
  const { data } = useProjects();
  const all = data?.items ?? [];
  const active = all.filter(p => !p.archived);
  const mine = (me.projects ?? []).filter(id => active.some(p => p.id === id));
  // 沒加入但有管理權：打得開、管得了，不算「我的專案」
  const managed = active.filter(p => p.joined === false && !mine.includes(p.id)).map(p => p.id);
  const isAdmin = isAdminOf(data, me.participantId);
  const leads = mine.filter(id => data?.leaders?.[id]?.includes(me.participantId));
  const name = (id: string) => projectDisplayName(id, all.find(p => p.id === id)?.name);
  return { loaded: !!data, all, mine, managed, openable: [...mine, ...managed], isAdmin, leads, name };
}
export type MyProjects = ReturnType<typeof useMyProjects>;
