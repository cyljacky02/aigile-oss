// 主畫面外框：側欄、頂欄、個人選單。類名照舊版，樣式沿用 style.css
import { Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { DmButton, DmPanel } from '../../features/messages';
import { useWide } from '../../features/board';
import { useParticipants, useProjects } from '../../shared/api/queries';
import { isReadOnly } from '../../shared/permissions/members';
import type { Me, Participant } from '../../shared/api/types';
import { L, t } from '../../shared/i18n';
import { useMyProjects } from '../../shared/permissions/projects';
import { toast } from '../../shared/ui/toast';
import { ConnBanner, LiveProvider, useLiveEvents } from '../../shared/live';
import { store } from '../../shared/auth/store';
import { PersonalSettingsModal } from '../../features/settings';
import { ActivityControls } from './activity-controls';
import { SiteSearch } from './site-search';
import { useAskAi } from '../ask-ai';
import { AvatarMenu } from './avatar-menu';
import { TodoBadges } from './todo-badges';
import { useRecordVisit } from './use-record-visit';
import { parseHelpChapter } from '../../features/help';
import { pageName } from './page-name';
import { Sheet, SheetTitle } from '../../shared/ui/sheet';
import { LoadBoundary } from '../../shared/ui/load-boundary';
import { preloadWhenIdle } from '../../shared/lazy';
import { NavIcon } from '../../shared/ui/icon';
import { badgeText } from '../../shared/todo';
import { SettingsNav } from './settings-nav';
import { PROJECT_NAV, Sidebar } from './sidebar';
import { TokenAlert } from './token-alert';
import { useOpenManaged } from './use-open-managed';
import { rememberPage, useShellRoute } from './use-route';
import type { ShellRoute } from './use-route';

/** 放在頁面那層 Suspense 裡：第一個畫面真的畫出來後才開始在閒置時預抓其他畫面，不跟它搬頻寬 */
function PreloadAfterFirstScreen() {
  useEffect(preloadWhenIdle, []);
  return null;
}

function JoinResultToast() {
  useLiveEvents({
    onJoinDecided: ({ name, status }) => {
      const project = typeof name === 'string' ? name : '';
      if (status === 'approved') {
        toast(
          project
            ? L(`你已加入「${project}」`, `You joined ${project}`)
            : L('你已加入新專案', 'You joined a new project'),
        );
      } else if (status === 'rejected') {
        toast(
          project
            ? L(
                `「${project}」沒有核准你的申請，原因在「要你處理」`,
                `Your request to join ${project} was declined. See the reason in your inbox.`,
              )
            : L(
                '申請沒有核准，原因在「要你處理」',
                'Your request was declined. See the reason in your inbox.',
              ),
        );
      }
    },
  });
  return null;
}

export function Shell({
  me,
  openCardId = null,
  children,
}: {
  me: Me;
  openCardId?: string | null;
  children?: (route: ShellRoute, adminDirectory: HTMLDivElement | null) => ReactNode;
}) {
  const projects = useMyProjects(me);
  const route = useShellRoute(projects, me.participantId);
  const askAi = useAskAi(me, route, projects);
  const desktopAdmin = useWide() && route.page === 'perm';
  const [adminDirectory, setAdminDirectory] = useState<HTMLDivElement | null>(null);
  const people = useParticipants().data ?? [];
  const person: Participant = people.find(p => p.participantId === me.participantId) ?? me;
  const helpCh = route.page === 'help' ? parseHelpChapter(route.section) : 0;
  const title = helpCh
    ? `${pageName(route.page)} · ${L(`第 ${helpCh} 章`, `Chapter ${helpCh}`)}`
    : pageName(route.page);
  const inProject = projects.mine.includes(route.view);
  useOpenManaged(projects.managed.includes(route.view) ? route.view : '');
  const roleHintKey = `aigile-role-hint:${me.participantId}:${route.view}`;
  const [roleHintDismissed, setRoleHintDismissed] = useState<string | null>(null);
  const [mobileMenu, setMobileMenu] = useState(false);
  const [editRole, setEditRole] = useState(false);
  const showRoleHint =
    inProject &&
    me.memberType === 'human' &&
    !projects.isAdmin &&
    me.projectRoles &&
    !me.projectRoles[route.view] &&
    roleHintDismissed !== roleHintKey &&
    !store.get(roleHintKey);

  useEffect(() => {
    document.body.dataset.page = route.page;
    document.body.classList.toggle('at-hub', route.page === 'hub');
    return () => {
      delete document.body.dataset.page;
      document.body.classList.remove('at-hub');
    };
  }, [route.page]);
  // 唯讀（舊版 body.ro-here）：樣式把寫入入口藏起來；跨專案頻道只要任一專案唯讀就算
  const readOnly = useProjects().data?.readOnly;
  const ro =
    route.view === 'cross'
      ? projects.mine.some(id => isReadOnly(readOnly, person, id))
      : inProject && isReadOnly(readOnly, person, route.view);
  useEffect(() => {
    document.body.classList.toggle('ro-here', ro);
    return () => document.body.classList.remove('ro-here');
  }, [ro]);
  useRecordVisit(inProject ? route.view : '');
  useEffect(() => {
    if (inProject) rememberPage(me.participantId, route.view, route.page);
  }, [inProject, me.participantId, route.view, route.page]);

  const menu = (mobile?: boolean) => (
    <AvatarMenu me={me} person={person} projects={projects} route={route} mobile={mobile} />
  );
  const topbar = useRef<HTMLDivElement>(null);
  const content = children?.(route, desktopAdmin ? adminDirectory : null);
  return (
    <LiveProvider page={route.page} openCardId={openCardId}>
      <JoinResultToast />
      <TodoBadges me={me}>
        {counts => (
          <section id="app" className="app" data-testid="app">
            <Sidebar
              projects={projects}
              route={route}
              people={people}
              counts={counts}
              adminDirectoryRef={desktopAdmin ? setAdminDirectory : undefined}
            />
            <div className="main">
              <div className="topbar" ref={topbar}>
                <h1 className="tb-title" id="topbar-title">
                  {title}
                </h1>
                {/* 頁面自己的按鈕放這兩格（用 portal） */}
                <div id="tb-page" className="tb-page" />
                <div id="tb-act" className="tb-act" />
                <div className="tb-right">
                  <ActivityControls me={me} route={route} projects={projects.all} />
                  <SiteSearch projects={projects.all} project={route.view} desktop />
                  <a
                    href="/help"
                    className="dm-btn help-btn"
                    aria-label={t('說明')}
                    aria-current={route.page === 'help' ? 'page' : undefined}
                  >
                    <span className="dm-ico help-q" aria-hidden="true">
                      ？
                    </span>
                    <span className="dm-btn-t" aria-hidden="true">
                      {t('說明')}
                    </span>
                  </a>
                  <DmButton me={me} view={route.view} viewKnown={projects.loaded} />
                  {menu()}
                </div>
              </div>
              <header className="mobile-top">
                {route.view !== 'hub' && (
                  <button
                    type="button"
                    className="m-back"
                    aria-label={t('回我的專案')}
                    onClick={() => route.setView('hub')}
                  >
                    ‹
                  </button>
                )}
                <div className="mobile-title">
                  <div className="m-tt">
                    <h1 id="m-title">{title}</h1>
                    {inProject && <span className="m-sub muted small">{projects.name(route.view)}</span>}
                  </div>
                </div>
                <DmButton me={me} view={route.view} viewKnown={projects.loaded} mobile />
                <SiteSearch projects={projects.all} project={route.view} />
                <button
                  id="menu-btn"
                  type="button"
                  className="top-btn menu-btn"
                  aria-haspopup="dialog"
                  aria-expanded={mobileMenu}
                  onClick={() => setMobileMenu(true)}
                >
                  {L('選單', 'Menu')}
                  {!!counts.hub && <span className="badge menu-n">{badgeText(counts.hub)}</span>}
                </button>
                {menu(true)}
              </header>
              <TokenAlert me={person} people={people} onFix={() => location.assign('/my-ai')} />
              <ConnBanner />
              {showRoleHint && (
                <div id="role-banner" className="role-banner">
                  <span>
                    {L(
                      `你在「${projects.name(route.view)}」還沒設角色`,
                      `You haven't set your role in "${projects.name(route.view)}"`,
                    )}
                  </span>
                  <button type="button" className="btn small" data-role-set onClick={() => setEditRole(true)}>
                    {L('設定', 'Set role')}
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    data-role-dismiss={route.view}
                    aria-label={L('不再提醒', 'Dismiss role reminder')}
                    onClick={() => {
                      store.set(roleHintKey, '1');
                      setRoleHintDismissed(roleHintKey);
                    }}
                  >
                    ×
                  </button>
                </div>
              )}
              {editRole && (
                <PersonalSettingsModal
                  me={me}
                  projects={projects.all}
                  initialTab="proj"
                  focusProject={route.view}
                  onAskAvatar={() => askAi.ask({ kind: 'my-avatar' })}
                  onAskRole={project => askAi.ask({ kind: 'role', projects: [project] })}
                  onClose={() => setEditRole(false)}
                />
              )}
              {askAi.dialogs}
              {ro && (
                <div id="ro-note" className="ro-note" role="status">
                  {L('你在這個專案是', 'You are ')}
                  <b>{L('唯讀', 'read-only')}</b>
                  {L(
                    '：看得到全部內容，但不能發訊息、回覆或操作卡片。',
                    ' in this project: you can see everything, but cannot post, reply or change cards.',
                  )}
                </div>
              )}
              <div id="page-work" className="page page-work">
                {/* 頁面程式用到才下載：只在第一次顯示「載入中…」，之後換頁先留著舊畫面，新畫面好了才換 */}
                <LoadBoundary kind="page" resetKey={`${route.view}/${route.page}`}>
                  <Suspense
                    fallback={
                      <p className="muted" role="status">
                        {t('載入中…')}
                      </p>
                    }
                  >
                    <PreloadAfterFirstScreen />
                    {content ?? <p className="muted">{t('這一頁還沒轉成 React')}</p>}
                  </Suspense>
                </LoadBoundary>
              </div>
              {mobileMenu && (
                <Sheet className="react-mobile-sheet" onClose={() => setMobileMenu(false)}>
                  <div className="stack">
                    <SheetTitle>{L('選單', 'Menu')}</SheetTitle>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        route.setView('hub');
                        setMobileMenu(false);
                      }}
                    >
                      {t('總覽')}
                    </button>
                    {route.view === 'hub' &&
                      projects.openable.map(id => (
                        <button
                          key={id}
                          type="button"
                          className="btn"
                          onClick={() => {
                            route.setView(id);
                            setMobileMenu(false);
                          }}
                        >
                          {projects.name(id)}
                        </button>
                      ))}
                    {route.view !== 'hub' &&
                      PROJECT_NAV.filter(item => item.cross || route.view !== 'cross').map(item => (
                        <button
                          key={item.page}
                          type="button"
                          className="btn"
                          aria-current={route.page === item.page ? 'page' : undefined}
                          onClick={() => {
                            route.setPage(item.page);
                            setMobileMenu(false);
                          }}
                        >
                          <NavIcon name={item.page} />{' '}
                          {item.page === 'timeline' ? L('時程', 'Timeline') : t(item.label)}
                          {item.page === 'inbox' && !!counts[route.view] && (
                            <span className="badge">{badgeText(counts[route.view]!)}</span>
                          )}
                        </button>
                      ))}
                    {route.view !== 'hub' && (
                      <SettingsNav
                        projects={projects}
                        route={route}
                        sheet
                        onDone={() => setMobileMenu(false)}
                      />
                    )}
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        route.goTop('myai');
                        setMobileMenu(false);
                      }}
                    >
                      {t('我的 AI')}
                    </button>
                    <button type="button" className="btn" onClick={() => setMobileMenu(false)}>
                      {t('關閉')}
                    </button>
                  </div>
                </Sheet>
              )}
            </div>
            <DmPanel me={me} route={route} topbar={topbar} />
          </section>
        )}
      </TodoBadges>
    </LiveProvider>
  );
}
