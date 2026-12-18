import { isAdminOf } from '../shared/permissions/members';
import { Suspense, useEffect, useMemo, useState } from 'react';
import { insertMentionInComposer } from '../shared/mention-insert';
import { useQuery } from '@tanstack/react-query';
import { useLocation, useNavigate } from 'react-router-dom';
import { api, ApiError, setApiHooks } from '../shared/api/api';
import { ReauthHost } from '../shared/auth/reauth';
import { keys } from '../shared/api/keys';
import type { DeviceToken, Me } from '../shared/api/types';
import { forgetDevice, getToken, logout, rememberDevice, useToken } from '../shared/auth/session';
import {
  rememberStyle,
  secondaryWorkspace,
  sessionStore,
  store,
  TOKEN_KEY,
  WORKSPACE_KEY,
} from '../shared/auth/store';
import { t } from '../shared/i18n';
import { confirmDialog } from '../shared/ui/confirm';
import { JoinPage, MustChangePage } from '../features/login';
import { parseRoute, type Page } from './shell/logic';
import { canKbTour, startHelpTour, type TourContext } from '../shared/tour';
import { CardDrawer } from '../features/card';
import { enterProject, setFilters } from '../features/board';
import { ProjectSettingsShell, TeamPage } from '../features/settings';
import { RecoveryModal, SetupWizardModal } from '../features/admin';
import { FilesPage } from '../features/docs';
import { HelpPage, ReleasesPage } from '../features/help';
import { APP_MODE } from './installed/mode';
import { useProjects } from '../shared/api/queries';
import { lazyPage } from '../shared/lazy';
import { LoadBoundary } from '../shared/ui/load-boundary';
import { Boot } from './boot';
import { loginCode, switchCode } from './qr';
import { Shell } from './shell/shell';
import { TeamTodoLink } from './shell/team-todo-link';
import { routePath } from './shell/logic';

// 各頁畫面用到才下載（外框 #page-work 那層負責載入中與出錯）
const ChatGPTConsent = lazyPage(
  () => import('../features/my-ai/components/chatgpt-consent').then(m => m.ChatGPTConsent),
  { idle: false },
);
const SecretaryApproval = lazyPage(
  () => import('../features/my-ai/components/secretary-approval').then(m => m.SecretaryApproval),
  { idle: false },
);
const TimelinePage = lazyPage(() => import('../features/timeline/timeline-page').then(m => m.TimelinePage));
const BoardPages = lazyPage(() => import('./board-pages').then(m => m.BoardPages));
const WorkScreen = lazyPage(() => import('./work-screen').then(m => m.WorkScreen));
const OverviewScreen = lazyPage(() => import('./overview-screen').then(m => m.OverviewScreen));
const MyAiScreen = lazyPage(() => import('./my-ai-screen').then(m => m.MyAiScreen));
const MessagesScreen = lazyPage(() => import('./messages-screen').then(m => m.MessagesScreen));
const AdminScreen = lazyPage(() => import('./admin-screen').then(m => m.AdminScreen));
const ChatsScreen = lazyPage(() => import('./mobile/chats-screen').then(m => m.ChatsScreen));
const MyCardsScreen = lazyPage(() => import('./mobile/my-cards-screen').then(m => m.MyCardsScreen));
// 裝起來的 app（手機主畫面、獨立視窗）整套另外一包，用瀏覽器開網站的人不用下載（閒置預抓也跳過；app 模式開頁時由 preloadFirstScreen 抓）
const AppShell = lazyPage(() => import('./installed/app-shell').then(m => m.AppShell), { idle: false });

// 已登入：趁 /api/me 還在路上，先抓網址對應的畫面（專案列表還沒來，用網址裡的代號猜；猜錯只是多抓一包）
const FIRST_SCREEN: Partial<Record<Page, { preload: () => Promise<unknown> }>> = {
  hub: BoardPages,
  inbox: BoardPages,
  messages: MessagesScreen,
  myai: MyAiScreen,
  perm: AdminScreen,
  chats: ChatsScreen,
  mine: MyCardsScreen,
  timeline: TimelinePage,
  work: WorkScreen,
  overview: OverviewScreen,
  team: TeamPage,
  files: FilesPage,
  settings: ProjectSettingsShell,
  help: HelpPage,
  releases: ReleasesPage,
};
function preloadFirstScreen() {
  if (!getToken()) return;
  const slug = location.pathname.split('/')[2] ?? '';
  const { page } = parseRoute(location.pathname, [{ id: slug, name: slug, slug }], [slug]);
  const screen =
    location.pathname === '/chatgpt/authorize'
      ? ChatGPTConsent
      : location.pathname === '/secretary/approval'
        ? SecretaryApproval
        : APP_MODE
          ? AppShell
          : FIRST_SCREEN[page];
  void screen?.preload().catch(() => {}); // 抓不到就算了，真的畫的時候再由 LoadBoundary 處理
}
preloadFirstScreen();

const BOOT_RETRY = 'aigile-boot-retry'; // 啟動失敗自動重試的次數（這個分頁）
const isAuthFail = (e: ApiError) =>
  e.status === 401 || e.code === 'INVALID_TOKEN' || e.code === 'TOKEN_EXPIRED';

async function fetchMe() {
  try {
    return await api<Me>('/api/me');
  } catch (e) {
    if (!secondaryWorkspace || (e as ApiError).status !== 404) throw e;
    sessionStore.del(WORKSPACE_KEY);
    location.replace('/hub');
    throw e;
  }
}
/** 舊的登入方式（瀏覽器存著登入碼、或掃 QR Code 進來）自動換成「這台裝置」的登入 */
async function toDeviceLogin() {
  try {
    const result = await api<DeviceToken>('/api/auth/code', { method: 'POST', body: { code: getToken() } });
    if (typeof result?.token !== 'string' || !result.token) return false;
    rememberDevice(result.token);
    return true;
  } catch {
    return false; // 換不成就照用原本的登入碼
  }
}
async function askSwitchAccount(me: Me, code: string) {
  const ok = await confirmDialog({
    title: t('改用這個登入碼登入？'),
    confirmText: t('改用它登入'),
    message: t(
      `你現在登入的是 ${me.name}。連結裡的登入碼會讓這台裝置換成另一個帳號；不是你自己產生的連結請按取消。`,
    ),
  });
  if (!ok) return;
  store.set(TOKEN_KEY, code);
  location.replace('/');
}

function readHashCardId(): string | null {
  const m = /^#card\/([\w%-]+)(?:\?|$)/.exec(location.hash);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]!);
  } catch {
    return m[1]!;
  }
}

function AuthenticatedApp({ me }: { me: Me }) {
  const navigate = useNavigate();
  const projData = useProjects().data;
  const amAdmin = isAdminOf(projData, me.participantId);
  const projects = useMemo(() => projData?.items ?? [], [projData?.items]);
  const [hashCardId, setHashCardId] = useState<string | null>(readHashCardId);
  // 卡片抽屜第一次打開才載入，之後一直掛著（關掉再開時保留抽屜裡的狀態，跟原本一樣）
  const [drawerUsed, setDrawerUsed] = useState(hashCardId !== null);
  if (hashCardId !== null && !drawerUsed) setDrawerUsed(true);
  const [recoveryProj, setRecoveryProj] = useState<string | null>(null);
  // 預設管理員改完帳密後的第一次設定引導（伺服器做完才會把旗標拿掉）
  const [wizard, setWizard] = useState(!!me.setupWizard);

  useEffect(() => {
    const onHash = () => setHashCardId(readHashCardId());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  // 全站搜尋、站內連結用 navigate()（pushState）換網址，不會觸發 hashchange；
  // 路由換了（含同一個網址再點一次）就重讀 #card/，抽屜才會開
  const routerKey = useLocation().key;
  const [seenKey, setSeenKey] = useState(routerKey);
  if (seenKey !== routerKey) {
    setSeenKey(routerKey);
    setHashCardId(readHashCardId());
  }

  useEffect(() => {
    const onTour = (e: Event) => {
      const { ch, el } = (e as CustomEvent<{ ch: number; el?: HTMLElement }>).detail ?? {};
      if (!ch) return;
      const tourCtx: TourContext = {
        myProjects: me.projects ?? [],
        isAdmin: amAdmin,
        leadersOf: (pj: string) => projData?.leaders?.[pj] ?? [],
        meId: me.participantId,
        currentRoute: () => parseRoute(location.pathname, projects, me.projects ?? []),
        goTo: next => navigate(routePath(next as Parameters<typeof routePath>[0], projects)),
        goTop: page =>
          navigate(
            routePath(
              {
                view:
                  page === 'myai' &&
                  (me.projects ?? []).includes(
                    parseRoute(location.pathname, projects, me.projects ?? []).view,
                  )
                    ? parseRoute(location.pathname, projects, me.projects ?? []).view
                    : 'hub',
                page: page as 'myai',
              },
              projects,
            ),
          ),
      };
      startHelpTour(ch, tourCtx, el ?? null);
    };
    window.addEventListener('aigile:start-tour', onTour);
    return () => window.removeEventListener('aigile:start-tour', onTour);
  }, [me.projects, me.participantId, amAdmin, projData?.leaders, projects, navigate]);

  function openCard(cardId: string | null, step?: string | null) {
    setHashCardId(cardId);
    const qs = step ? `?step=${encodeURIComponent(step)}` : '';
    const nextHash = cardId ? `#card/${encodeURIComponent(cardId)}${qs}` : '';
    if (location.hash !== nextHash) {
      history.replaceState(history.state, '', location.pathname + location.search + nextHash);
    }
  }

  const modals = (
    <>
      {wizard && <SetupWizardModal onClose={() => setWizard(false)} />}
      {recoveryProj !== null && (
        <RecoveryModal projectId={recoveryProj} onClose={() => setRecoveryProj(null)} />
      )}
    </>
  );
  // 裝起來的 app 只有訊息／活動／卡片／我
  if (APP_MODE)
    return (
      <>
        <LoadBoundary kind="page">
          <Suspense fallback={<Boot />}>
            <AppShell me={me} cardId={hashCardId} openCard={openCard} />
          </Suspense>
        </LoadBoundary>
        {modals}
      </>
    );

  return (
    <>
      <Shell me={me} openCardId={hashCardId}>
        {(route, adminDirectory) => {
          if (route.page === 'hub' || route.page === 'inbox') {
            return <BoardPages me={me} route={route} openCard={(id, step) => openCard(id, step)} />;
          }
          if (route.page === 'work' && route.view !== 'hub' && route.view !== 'cross') {
            return (
              <WorkScreen
                me={me}
                project={route.view}
                openCard={id => openCard(id)}
                goMessages={project => route.goTo({ view: project || route.view, page: 'messages' })}
              />
            );
          }
          if (route.page === 'timeline' && route.view !== 'hub' && route.view !== 'cross') {
            return (
              <TimelinePage
                key={route.view}
                project={route.view}
                meId={me.participantId}
                openCard={id => openCard(id)}
              />
            );
          }
          if (route.page === 'overview' && route.view !== 'hub' && route.view !== 'cross') {
            return <OverviewScreen me={me} route={route} openCard={id => openCard(id)} />;
          }
          if (route.page === 'chats') {
            return <ChatsScreen me={me} route={route} />;
          }
          if (route.page === 'mine') {
            return <MyCardsScreen me={me} openCard={id => openCard(id)} />;
          }
          if (route.page === 'myai') {
            return <MyAiScreen me={me} route={route} />;
          }
          if (route.page === 'team') {
            const projName = projects.find(p => p.id === route.view)?.name ?? route.view;
            return (
              <TeamPage
                meId={me.participantId}
                project={route.view}
                projectName={projName}
                todoLink={
                  <TeamTodoLink
                    me={me}
                    project={route.view}
                    onOpen={() => route.goTo({ view: route.view, page: 'inbox' })}
                  />
                }
                onOpenCard={id => openCard(id)}
                onOpenMessage={id => {
                  const path = routePath({ view: route.view, page: 'messages' }, projects);
                  void navigate(path + '#msg-' + encodeURIComponent(id));
                }}
                onOpenOwnedCards={participantId => {
                  enterProject(route.view);
                  setFilters({
                    owners: [participantId],
                    types: [],
                    sts: [],
                    time: '',
                    dateFrom: '',
                    dateTo: '',
                  });
                  void navigate(routePath({ view: route.view, page: 'work' }, projects));
                }}
                onMention={tag => {
                  void navigate(routePath({ view: route.view, page: 'messages' }, projects));
                  insertMentionInComposer(tag);
                }}
              />
            );
          }
          if (route.page === 'messages') {
            return <MessagesScreen me={me} view={route.view} onOpenCard={openCard} />;
          }
          if (route.page === 'files') {
            const pj = route.view === 'hub' || route.view === 'cross' ? null : route.view;
            return (
              <FilesPage
                me={me}
                projectId={pj}
                onOpenCard={id => openCard(id)}
                onGoAdminAudit={() => route.goTo({ view: 'hub', page: 'perm', section: 'audit' })}
                onGoKbSettings={p => route.goTo({ view: p, page: 'settings', section: 'knowledge' })}
              />
            );
          }
          if (route.page === 'releases') {
            return <ReleasesPage />;
          }
          if (route.page === 'help') {
            const tourCtx: TourContext = {
              myProjects: me.projects ?? [],
              isAdmin: amAdmin,
              leadersOf: (pj: string) => projData?.leaders?.[pj] ?? [],
              meId: me.participantId,
              currentRoute: () => parseRoute(location.pathname, projects, me.projects ?? []),
              goTo: next => route.goTo(next as Parameters<typeof route.goTo>[0]),
              goTop: page => route.goTop(page as Parameters<typeof route.goTop>[0]),
            };
            return (
              <HelpPage
                chapterParam={route.section}
                onSelectChapter={ch => route.setSection(ch ? String(ch) : '')}
                canKbTour={!!canKbTour(tourCtx)}
                onStartTour={(ch, el) => startHelpTour(ch, tourCtx, el)}
                onTryAction={go => {
                  if (go === 'myai') route.goTop('myai');
                  else if (go === 'admin') route.goTop('perm');
                  else if (go === 'kb' && projects[0]?.id)
                    void navigate(routePath({ view: projects[0].id, page: 'files' }, projects) + '?tab=kb');
                  else route.setView('hub');
                }}
              />
            );
          }
          if (route.page === 'perm') {
            return (
              <AdminScreen
                route={route}
                me={me}
                directoryTarget={adminDirectory}
                section={route.section}
                onSelectSection={sec => route.setSection(sec)}
                onOpenProjectSettings={(pj, sec) =>
                  route.goTo({ view: pj, page: 'settings', section: sec || 'basics' })
                }
                onGoHub={() => route.setView('hub')}
              />
            );
          }
          if (route.page === 'settings' && route.view !== 'hub' && route.view !== 'cross') {
            return (
              <ProjectSettingsShell
                projectId={route.view}
                section={route.section || 'basics'}
                me={me}
                onSelectSection={sec => route.setSection(sec)}
                onOpenCard={id => openCard(id)}
                onOpenRecovery={pj => setRecoveryProj(pj)}
                onGoAdminSkills={() => route.goTo({ view: 'hub', page: 'perm', section: 'skills' })}
              />
            );
          }
          return undefined;
        }}
      </Shell>
      {drawerUsed && (
        <CardDrawer
          cardId={hashCardId}
          me={me}
          onClose={() => openCard(null)}
          onSelectCard={id => openCard(id)}
        />
      )}
      {modals}
    </>
  );
}

function useMe(token: string | null) {
  return useQuery({ queryKey: keys.me(token), queryFn: fetchMe, enabled: !!token, staleTime: Infinity });
}

/** 只有登入碼真的無效才登出；網路不通、伺服器忙時留著登入、自動重試 */
function BootFailed({ error }: { error: ApiError }) {
  const [tries] = useState(() => Number(sessionStore.get(BOOT_RETRY)) || 0);
  useEffect(() => {
    console.error('boot failed', error);
    sessionStore.set(BOOT_RETRY, String(tries + 1));
    if (tries >= 2) return;
    const timer = setTimeout(() => location.reload(), 2000);
    return () => clearTimeout(timer);
  }, [error, tries]);
  return <Boot error={tries < 2 ? '' : error.message} />;
}

export function AuthGate() {
  const token = useToken();
  const me = useMe(token);
  const [tokenError, setTokenError] = useState('');
  const data = me.data;
  const error = me.error as ApiError | null;
  const authFail = !!error && isAuthFail(error);
  const ai = !!data && data.memberType !== 'human';
  // 舊的登入方式要先換成「這台裝置」的登入才畫主畫面（照舊版）：換登入碼會整個重掛，
  // 先畫的話，使用者剛打開的視窗、打到一半的字會不見
  const [swapFailed, setSwapFailed] = useState(false);
  const swapping = data?.authKind === 'code' && !data.mustChangeCredentials && !swapFailed;

  // 登入碼不能用：記下原因、忘掉這台裝置，回登入頁
  const rejected = !!token && (authFail || ai);
  const reason = !rejected
    ? ''
    : ai
      ? '這是 AI 的 Token，只能透過 API 存取，不能登入網頁。'
      : loginCode
        ? '這個登入碼無效或已換過，請在已登入的裝置重新複製。'
        : '';
  if (reason && t(reason) !== tokenError) setTokenError(t(reason));
  useEffect(() => {
    if (rejected) forgetDevice();
  }, [rejected]);

  useEffect(() => {
    if (!data || data.memberType !== 'human') return;
    sessionStore.del(BOOT_RETRY);
    // 用到一半 Token 失效就登出
    setApiHooks({ expired: () => void logout(false) });
    if (data.mustChangeCredentials) return;
    if (swapping) {
      void toDeviceLogin().then(ok => !ok && setSwapFailed(true));
      return;
    }
    rememberStyle(data.prefs?.style || 'a', data.prefs?.customStyles);
    if (switchCode) void askSwitchAccount(data, switchCode);
  }, [data, swapping]);

  if (!token || authFail || ai)
    return <JoinPage tokenError={tokenError} code={tokenError ? loginCode : ''} />;
  if (error) return <BootFailed error={error} />;
  if (!data || (data.memberType === 'human' && swapping)) return <Boot />;
  return data.mustChangeCredentials ? (
    <MustChangePage />
  ) : (
    <>
      <ReauthHost directory={data.loginProvider === 'directory'} />
      {location.pathname === '/chatgpt/authorize' || location.pathname === '/secretary/approval' ? (
        <LoadBoundary kind="page">
          <Suspense fallback={<Boot />}>
            {location.pathname === '/chatgpt/authorize' ? (
              <ChatGPTConsent owner={data.name} />
            ) : (
              <SecretaryApproval />
            )}
          </Suspense>
        </LoadBoundary>
      ) : (
        <AuthenticatedApp me={data} />
      )}
    </>
  );
}
