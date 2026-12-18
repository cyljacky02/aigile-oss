// 裝起來的 app 外框：只有訊息、活動、卡片、我。
// 窄畫面：下方四個分頁，一次一頁。寬畫面：左側直欄＋清單＋內容。
import { Suspense, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { DmPanel } from '../../features/messages';
import { closeDmPanel } from '../../features/messages/dm-store';
import type { Me } from '../../shared/api/types';
import { L, t } from '../../shared/i18n';
import { ConnBanner, LiveProvider } from '../../shared/live';
import { useMyProjects } from '../../shared/permissions/projects';
import { badgeText, useTodo } from '../../shared/todo';
import { toast } from '../../shared/ui/toast';
import { LoadBoundary } from '../../shared/ui/load-boundary';
import { BoardPages } from '../board-pages';
import { ChatsScreen, useOpenDm } from '../mobile/chats-screen';
import { isMyTurn } from '../mobile/logic';
import { routePath } from '../shell/logic';
import { useShellRoute, type ShellRoute } from '../shell/use-route';
import type { Activity } from './activity-logic';
import { ActivityScreen, useActivities } from './activity-screen';
import { AppCardScreen } from './card-screen';
import { CardsScreen, savedBoardView } from './cards-screen';
import { ChatRoom } from './chat-room';
import { MeScreen } from './me-screen';
import { FROM_PUSH } from './mode';
import '../mobile/mobile.css';
import './app.css';

type Section = 'chats' | 'activity' | 'cards' | 'me';

const ICONS: Record<Section, string> = {
  chats: 'M4 5h16v11H8l-4 3z',
  activity: 'M6 16V11a6 6 0 0 1 12 0v5l2 2H4zM10 21h4',
  cards: 'M4 5h7v14H4zM13 5h7v9h-7z',
  me: 'M12 4.5a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7zM5 20a7 7 0 0 1 14 0',
};

const sectionOf = (page: ShellRoute['page']): Section =>
  page === 'activity' || page === 'hub' || page === 'inbox'
    ? 'activity'
    : page === 'mine'
      ? 'cards'
      : page === 'me'
        ? 'me'
        : 'chats';

function Nav({ me, section, go }: { me: Me; section: Section; go: (page: ShellRoute['page']) => void }) {
  const open = useActivities(me).list.filter(x => !x.handled).length;
  const { counts, input, projects } = useTodo(me);
  const unread = [...projects.mine, 'cross'].reduce((sum, id) => sum + (counts[id] ?? 0), 0);
  const turn = input.cards.filter(c => c.status !== '已封存' && isMyTurn(c, me.participantId)).length;
  const tab = (key: Section, label: string, page: ShellRoute['page'], count = 0) => (
    <button
      type="button"
      data-tab={key}
      aria-current={section === key ? 'page' : undefined}
      onClick={() => go(page)}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d={ICONS[key]} />
      </svg>
      <span>{label}</span>
      {!!count && <span className="badge">{badgeText(count)}</span>}
    </button>
  );
  return (
    <nav className="ax-nav" aria-label={L('主要分頁', 'Main tabs')}>
      {tab('chats', L('訊息', 'Chat'), 'chats', unread)}
      {tab('activity', L('活動', 'Activity'), 'activity', open)}
      {tab('cards', L('卡片', 'Cards'), 'mine', turn)}
      {tab('me', L('我', 'Me'), 'me')}
    </nav>
  );
}

function useOffline() {
  const [offline, setOffline] = useState(() => !navigator.onLine);
  useEffect(() => {
    const update = () => setOffline(!navigator.onLine);
    addEventListener('online', update);
    addEventListener('offline', update);
    return () => {
      removeEventListener('online', update);
      removeEventListener('offline', update);
    };
  }, []);
  return offline;
}

export function AppShell({
  me,
  cardId,
  openCard,
}: {
  me: Me;
  cardId: string | null;
  openCard: (cardId: string | null, step?: string | null) => void;
}) {
  const projects = useMyProjects(me);
  const route = useShellRoute(projects, me.participantId);
  const location = useLocation();
  const navigate = useNavigate();
  const [board, setBoard] = useState(savedBoardView);
  const topbar = useRef<HTMLDivElement>(null);
  const section = sectionOf(route.page);

  // 從圖示打開是「/」：停在訊息（通知帶的 #card/ 要留著）
  useEffect(() => {
    if (location.pathname === '/')
      void navigate({ pathname: '/chats', hash: location.hash }, { replace: true });
  }, [location.pathname, location.hash, navigate]);
  useEffect(() => {
    document.body.dataset.page = route.page;
    document.body.classList.add('ax-body');
    return () => {
      delete document.body.dataset.page;
      document.body.classList.remove('ax-body');
    };
  }, [route.page]);

  const offline = useOffline();
  useEffect(() => {
    const told = () => toast(L('從通知打開：已直接帶你到這裡', 'Opened from a notification'));
    if (FROM_PUSH) told();
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type === 'open') told();
    };
    navigator.serviceWorker?.addEventListener('message', onMessage);
    return () => navigator.serviceWorker?.removeEventListener('message', onMessage);
  }, []);

  const go = (page: ShellRoute['page']) => {
    openCard(null);
    closeDmPanel();
    route.goTo({ view: 'hub', page });
  };
  const openDm = useOpenDm(me, route);
  function openActivity(item: Activity) {
    if (item.cardId) return openCard(item.cardId);
    if (item.dmFrom) return openDm(item.dmFrom);
    const view = item.project ?? projects.mine[0] ?? 'cross';
    if (item.messageId)
      return void navigate(
        routePath({ view: item.project ? view : 'cross', page: 'messages' }, projects.all) +
          '#msg-' +
          encodeURIComponent(item.messageId),
      );
    route.goTo({ view, page: 'inbox' });
  }

  const detail = cardId ? (
    <AppCardScreen cardId={cardId} me={me} onBack={() => openCard(null)} openCard={openCard} />
  ) : route.page === 'messages' ? (
    <ChatRoom
      key={route.view}
      me={me}
      view={route.view}
      projects={projects}
      onBack={() => go('chats')}
      openCard={openCard}
    />
  ) : route.page === 'inbox' ? (
    <div className="ax-scroll">
      <button type="button" className="btn ax-back" onClick={() => go('activity')}>
        ‹ {L('活動', 'Activity')}
      </button>
      <BoardPages me={me} route={route} openCard={openCard} />
    </div>
  ) : null;

  return (
    <LiveProvider page={route.page} openCardId={cardId}>
      <section
        id="app"
        className="ax"
        data-testid="app-shell"
        data-section={section}
        data-detail={detail ? '' : undefined}
        data-offline={offline ? '' : undefined}
        data-board={section === 'cards' && board && !cardId ? '' : undefined}
      >
        <Nav me={me} section={section} go={go} />
        <div className="ax-list">
          {section === 'chats' && <ChatsScreen me={me} route={route} />}
          {section === 'activity' && <ActivityScreen me={me} onOpen={openActivity} />}
          {section === 'cards' && (
            <CardsScreen me={me} board={board} onBoard={setBoard} openCard={id => openCard(id)} />
          )}
          {section === 'me' && <MeScreen me={me} route={route} />}
        </div>
        <main className="ax-main">
          {/* 文件等頁面用到才下載（shared/lazy.tsx）：載入中、出錯在這一層處理 */}
          <LoadBoundary kind="page" resetKey={`${section}/${route.page}/${route.view}`}>
            <Suspense
              fallback={
                <p className="muted" role="status">
                  {t('載入中…')}
                </p>
              }
            >
              {detail ?? <p className="muted ax-empty">{L('從左邊選一個', 'Pick something on the left')}</p>}
            </Suspense>
          </LoadBoundary>
        </main>
        <div ref={topbar} hidden />
        <div className="ax-banner">
          {offline ? (
            <div className="ax-offline" role="status">
              ⚠ {L('目前沒網路，連上後會自動更新', 'You are offline. This updates when you reconnect.')}
            </div>
          ) : (
            <ConnBanner />
          )}
        </div>
      </section>
      <DmPanel me={me} route={route} topbar={topbar} />
    </LiveProvider>
  );
}
