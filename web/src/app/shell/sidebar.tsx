import { useEffect, useState, type FocusEvent, type PointerEvent } from 'react';
import type { Participant } from '../../shared/api/types';
import { store } from '../../shared/auth/store';
import { L, t } from '../../shared/i18n';
import type { MyProjects } from '../../shared/permissions/projects';
import { groupName } from '../../shared/ui/group-name';
import { badgeText, useTeamStatus } from '../../shared/todo';
import { NavIcon } from '../../shared/ui/icon';
import { Logo } from '../../shared/ui/logo';
import { HubNav } from './hub-nav';
import { ProjectCard } from './project-card';
import { SettingsNav } from './settings-nav';
import type { ShellRoute } from './use-route';

const KEY = 'aigile-sidebar-collapsed';
export const PROJECT_NAV = [
  { page: 'overview', label: '專案首頁', cross: false },
  { page: 'messages', label: '訊息', cross: true },
  { page: 'work', label: '看板', cross: false },
  { page: 'timeline', label: '時程', cross: false },
  { page: 'inbox', label: '要你處理', cross: true },
  { page: 'team', label: '團隊', cross: true },
  { page: 'files', label: '文件', cross: true },
] as const;

/** 收合選單；按「[」也行 */
function useCollapsed() {
  const [collapsed, setCollapsed] = useState(() => store.get(KEY) === '1');
  const toggle = () =>
    setCollapsed(was => {
      store.set(KEY, was ? '0' : '1');
      return !was;
    });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (
        e.key !== '[' ||
        e.repeat ||
        e.isComposing ||
        e.ctrlKey ||
        e.altKey ||
        e.metaKey ||
        e.defaultPrevented
      )
        return;
      if (target.isContentEditable || target.closest('input, textarea, select, [role="textbox"]')) return;
      if (!matchMedia('(min-width: 900px)').matches) return;
      e.preventDefault();
      toggle();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);
  return [collapsed, toggle] as const;
}

export function Sidebar({ projects, route, people, counts, adminDirectoryRef }: Props) {
  const [collapsed, toggle] = useCollapsed();
  const [tooltip, setTooltip] = useState<{ label: string; left: number; top: number }>();
  const hideTooltip = () => setTooltip(undefined);
  function showTooltip(event: FocusEvent<HTMLElement> | PointerEvent<HTMLElement>) {
    if (!collapsed || !matchMedia('(min-width: 900px)').matches) return;
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest('button');
    if (!button || button.id === 'side-toggle') return;
    const badge = button.querySelector('.hs-n, .inbox-badge')?.textContent?.trim();
    const label = button.matches('[data-nav=inbox], [data-hub-todo-open]')
      ? L('要你處理', 'Needs you')
      : (
          button.querySelector('.hs-name')?.textContent ??
          button.getAttribute('aria-label') ??
          button.textContent
        )?.trim();
    if (!label) return;
    const rect = button.getBoundingClientRect();
    setTooltip({
      label: badge ? `${label} · ${badge}` : label,
      left: event.currentTarget.getBoundingClientRect().right + 6,
      top: rect.top + rect.height / 2,
    });
  }
  useEffect(() => {
    const dismiss = () => setTooltip(undefined);
    window.addEventListener('resize', dismiss);
    return () => window.removeEventListener('resize', dismiss);
  }, []);
  const hint = collapsed ? L('展開選單', 'Expand menu') : L('收起選單', 'Collapse menu');
  const active = people.filter(person => person.status !== 'disabled' && person.memberType !== 'system');
  const teamQ = useTeamStatus();
  const team = teamQ.data?.members ?? [];
  const online = active.filter(person => person.memberType === 'human' && person.isOnline).length;
  const usable = team.filter(person => person.memberType === 'ai' && !person.tokenExpired);
  const working = usable.filter(person => person.status?.state === 'working').length;
  const standby = usable.filter(person => person.isOnline && person.status?.state !== 'working').length;
  const expired = team.filter(person => person.memberType === 'ai' && person.tokenExpired).length;
  // 建好還沒接入的 AI 也寫出來（不然剛建好的 AI 在側欄看不到）
  const notConnected = team.filter(
    person => person.memberType === 'ai' && !person.tokenExpired && !person.lastSeenAt,
  ).length;
  const inProject = route.view !== 'hub';
  return (
    <aside
      className={`sidebar${collapsed ? ' narrow' : ''}${adminDirectoryRef ? ' has-admin-directory' : ''}`}
      aria-label={t('側欄')}
      onPointerOver={showTooltip}
      onPointerOut={hideTooltip}
      onFocus={showTooltip}
      onBlur={hideTooltip}
      onScrollCapture={hideTooltip}
      onClickCapture={hideTooltip}
    >
      {collapsed && tooltip && (
        <span
          className="side-hint"
          aria-hidden="true"
          style={{ left: tooltip.left, top: tooltip.top, transform: 'translateY(-50%)' }}
        >
          {tooltip.label}
        </span>
      )}
      {adminDirectoryRef && <div id="admin-directory" ref={adminDirectoryRef} />}
      <div className="side-brand-row">
        <button
          type="button"
          className="side-brand"
          aria-label={t('回我的專案')}
          onClick={() => route.setView('hub')}
        >
          <Logo size={32} />
          <span className="sb-text">
            <b>{groupName}</b>
            <span className="sb-presence">
              <span className="dot on" aria-hidden="true" />
              <span className="sb-presence-text">
                {people.length ? (
                  <>
                    <span className="nw">{L(`人類 ${online} 在線`, `Humans: ${online} online`)}</span>
                    <br />
                    {/* 還不知道就不要先說 0，但位置先留著，下面的項目才不會往下跳 */}
                    <span className="nw" style={teamQ.isFetched ? undefined : { visibility: 'hidden' }}>
                      {L(
                        `AI ${working} 在做事 · ${standby} 待命`,
                        `AIs: ${working} working · ${standby} on standby`,
                      )}
                    </span>
                    {expired > 0 && (
                      <>
                        <wbr />
                        <span className="nw">
                          {' · '}
                          {L(`${expired} Token 過期`, `${expired} token expired`)}
                        </span>
                      </>
                    )}
                    {notConnected > 0 && (
                      <>
                        <wbr />
                        <span className="nw">
                          {' · '}
                          {L(`${notConnected} 還沒接入`, `${notConnected} not connected yet`)}
                        </span>
                      </>
                    )}
                  </>
                ) : (
                  <>
                    {/* 先留兩行，名單到了下面的項目才不會往下跳 */}
                    …<br />
                    {'\u00a0'}
                  </>
                )}
              </span>
            </span>
          </span>
        </button>
        <button
          type="button"
          id="side-toggle"
          data-testid="side-toggle"
          title={hint}
          aria-label={hint}
          aria-expanded={!collapsed}
          aria-keyshortcuts="["
          onClick={toggle}
        >
          {collapsed ? '»' : '«'}
        </button>
      </div>
      <div id="desktop-projects" className="proj-switch" aria-label={t('專案')}>
        {inProject ? (
          <ProjectCard projects={projects} route={route} counts={counts} />
        ) : (
          <HubNav projects={projects} route={route} counts={counts} />
        )}
      </div>
      {inProject && (
        <nav id="desktop-navigation" className="side-nav" aria-label={t('主要功能')}>
          {PROJECT_NAV.filter(n => n.cross || route.view !== 'cross').map(n => (
            <button
              key={n.page}
              type="button"
              data-nav={n.page}
              data-testid={`nav-${n.page}`}
              aria-current={route.page === n.page ? 'page' : undefined}
              onClick={() => route.setPage(n.page)}
            >
              <NavIcon name={n.page} />
              {n.page === 'timeline' ? L('時程', 'Timeline') : t(n.label)}
              {n.page === 'inbox' && !!counts[route.view] && (
                <>
                  {' '}
                  <span className="badge inbox-badge">{badgeText(counts[route.view]!)}</span>
                </>
              )}
            </button>
          ))}
          <SettingsNav projects={projects} route={route} />
        </nav>
      )}
    </aside>
  );
}
interface Props {
  adminDirectoryRef?: (node: HTMLDivElement | null) => void;
  projects: MyProjects;
  route: ShellRoute;
  people: Participant[];
  /** 各檢視「要你處理」件數 */
  counts: Record<string, number>;
}
