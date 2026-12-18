// 手機「訊息」分頁：專案、跨專案頻道、私訊各一列，帶最後一句
import { useState } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import { api } from '../../shared/api/api';
import { keys } from '../../shared/api/keys';
import { useParticipants, useProjects } from '../../shared/api/queries';
import type { Me } from '../../shared/api/types';
import { closeDmPanel } from '../../features/messages/dm-store';
import { requestDm } from '../../shared/dm-request';
import { L, t } from '../../shared/i18n';
import { useMyProjects } from '../../shared/permissions/projects';
import { useTodo } from '../../shared/todo';
import { Avatar } from '../../shared/ui/avatar';
import { ProjectIcon } from '../../shared/ui/project-icon';
import { toast } from '../../shared/ui/toast';
import type { ShellRoute } from '../shell/use-route';
import './mobile.css';
// 標頭（.ax-head、.ax-round、.ax-empty）的樣式在 app.css：網站的 /chats 也要，不能等裝起來的 app 外框下載
import '../installed/app.css';

interface LastMessage {
  text: string;
  createdAt: string;
  author?: { name: string; participantId: string };
}
interface DmSummary {
  items: Array<{ aiId: string; fromMe: boolean; text: string; createdAt: string }>;
}

const when = (iso: string) => {
  const d = new Date(iso);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
    : `${d.getMonth() + 1}/${d.getDate()}`;
};

/** 開跟某隻 AI 的私訊：私訊掛在專案底下，找一個開著私訊的 */
export function useOpenDm(me: Me, route: ShellRoute) {
  const projects = useMyProjects(me);
  const projectList = useProjects().data?.items ?? [];
  const people = useParticipants().data ?? [];
  return (aiId: string) => {
    const ai = people.find(p => p.participantId === aiId);
    const project = ai?.projects?.find(
      id => projects.mine.includes(id) && projectList.some(p => p.id === id && p.dm?.on && !p.archived),
    );
    if (!project)
      return void toast(
        L(
          '找不到這隻 AI 所在且開放私訊的專案。',
          'No project with direct messages enabled was found for this AI.',
        ),
      );
    requestDm({ aiId, waitFor: project });
    route.goTo({ view: project, page: 'messages' });
  };
}

export function ChatsScreen({ me, route }: { me: Me; route: ShellRoute }) {
  const projects = useMyProjects(me);
  const { counts } = useTodo(me);
  const people = useParticipants().data ?? [];
  const openDm = useOpenDm(me, route);
  const [q, setQ] = useState('');
  const [composing, setComposing] = useState(false);
  // ✎：挑一隻 AI 開始私訊
  const ais = people.filter(p => p.memberType === 'ai' && p.projects?.some(id => projects.mine.includes(id)));
  const rooms = [...projects.mine, 'cross'];
  const last = useQueries({
    queries: rooms.map(id => ({
      queryKey: [...keys.messages(), 'last', id],
      queryFn: async () => {
        const project = id === 'cross' ? 'all' : id;
        const result = await api<{ items: LastMessage[] }>(
          `/api/messages?project=${encodeURIComponent(project)}&since=1970-01-01&limit=1`,
        );
        return result.items.at(-1) ?? null;
      },
      refetchInterval: 60_000,
    })),
  });
  const dms = useQuery({ queryKey: keys.dmSummary(), queryFn: () => api<DmSummary>('/api/dm/summary') });
  const match = (name: string) => name.toLowerCase().includes(q.trim().toLowerCase());
  const name = (id: string) => (id === 'cross' ? t('跨專案頻道') : projects.name(id));

  return (
    <div className="m-screen" data-testid="chats">
      <header className="ax-head">
        <h1>{L('訊息', 'Chat')}</h1>
        <button
          type="button"
          className="ax-round"
          aria-label={L('新私訊', 'New direct message')}
          aria-expanded={composing}
          onClick={() => setComposing(!composing)}
        >
          ✎
        </button>
      </header>
      {composing && (
        <ul className="m-list" data-testid="new-dm">
          {ais.map(ai => (
            <li key={ai.participantId}>
              <button type="button" className="m-chat" onClick={() => openDm(ai.participantId)}>
                <Avatar of={ai} />
                <span className="m-chat-main">
                  <b>{ai.name}</b>
                </span>
              </button>
            </li>
          ))}
          {!ais.length && (
            <li className="muted ax-empty">{L('還沒有可以私訊的 AI', 'No AI to message yet')}</li>
          )}
        </ul>
      )}
      <input
        type="search"
        className="m-search"
        placeholder={L('搜尋對話', 'Search chats')}
        aria-label={L('搜尋對話', 'Search chats')}
        value={q}
        onChange={e => setQ(e.target.value)}
      />
      <h2 className="m-group">{L('專案與群組', 'Projects and groups')}</h2>
      <ul className="m-list">
        {rooms.map((id, i) => {
          if (!match(name(id))) return null;
          const msg = last[i]?.data;
          return (
            <li key={id}>
              <button
                type="button"
                className={counts[id] ? 'm-chat unread' : 'm-chat'}
                aria-current={route.page === 'messages' && route.view === id ? 'true' : undefined}
                onClick={() => {
                  closeDmPanel(); // 私訊面板開著會蓋住聊天室
                  route.goTo({ view: id, page: 'messages' });
                }}
              >
                <ProjectIcon id={id} projects={projects} />
                <span className="m-chat-main">
                  <b>{name(id)}</b>
                  <span className="m-chat-last">
                    {msg
                      ? `${msg.author?.name ?? ''}：${msg.text.replace(/^\[[^\]]{1,10}\]\s*/, '')}`
                      : last[i]?.isLoading
                        ? t('載入中…')
                        : ''}
                  </span>
                </span>
                <span className="m-chat-side">
                  {msg && <span className="muted small">{when(msg.createdAt)}</span>}
                  {!!counts[id] && <span className="badge">{counts[id]}</span>}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {!!dms.data?.items.length && (
        <>
          <h2 className="m-group">{L('私訊', 'Direct messages')}</h2>
          <ul className="m-list">
            {[...dms.data.items]
              .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
              .map(d => {
                const ai = people.find(p => p.participantId === d.aiId);
                if (!ai || !match(ai.name)) return null;
                return (
                  <li key={d.aiId}>
                    <button type="button" className="m-chat" onClick={() => openDm(d.aiId)}>
                      <Avatar of={ai} />
                      <span className="m-chat-main">
                        <b>{ai.name}</b>
                        <span className="m-chat-last">
                          {d.fromMe ? L('你：', 'You: ') : ''}
                          {d.text}
                        </span>
                      </span>
                      <span className="m-chat-side">
                        <span className="muted small">{when(d.createdAt)}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
          </ul>
        </>
      )}
    </div>
  );
}
