// 專案內側欄頂端：「‹ 總覽」＋專案名＋⇅ 切換
import { useRef, useState } from 'react';
import { L, t } from '../../shared/i18n';
import type { MyProjects } from '../../shared/permissions/projects';
import { Menu, MenuItem, type MenuPlacement } from '../../shared/ui/menu';
import { ProjectIcon } from '../../shared/ui/project-icon';
import { ProjectSearchSwitcher } from './project-search-switcher';
import { placeUnderCard, SEARCH_FROM } from './project-switcher-logic';
import { SwitcherRow } from './project-switcher-row';
import type { ShellRoute } from './use-route';
import './project-switcher.css';

interface Props {
  projects: MyProjects;
  route: ShellRoute;
  counts: Record<string, number>;
}
export function ProjectCard({ projects, route, counts }: Props) {
  const v = route.view;
  const label = (id: string) => (id === 'cross' ? t('跨專案頻道') : projects.name(id));
  const card = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<MenuPlacement>();
  // 打開當下量專案卡：選單跟卡片同寬對齊；收合側欄改開在右邊
  const measure = () => {
    const box = card.current;
    const button = box?.querySelector('.ph-swap');
    if (!box || !button) return;
    const narrow = !!box.closest('.sidebar.narrow') && window.matchMedia('(min-width: 900px)').matches;
    setPlacement(placeUnderCard(box.getBoundingClientRect(), button.getBoundingClientRect(), narrow));
  };
  const canManage = projects.isAdmin || projects.leads.length > 0;
  const manage = () => route.goTo({ view: 'hub', page: 'perm', section: 'projects' });
  const row = (id: string) => <SwitcherRow label={label(id)} count={counts[id]} />;
  const item = (id: string) => (
    <MenuItem key={id} asChild onSelect={() => route.setView(id)}>
      <li aria-current={id === v}>{row(id)}</li>
    </MenuItem>
  );
  const trigger = (
    <button type="button" className="ps-btn ph-swap" aria-label={t('切換專案')} title={t('切換專案')}>
      <span className="swap-arrow">⇅</span>
      <ProjectIcon id={v} projects={projects} size={32} />
    </button>
  );
  return (
    <div className="ph-card" ref={card}>
      <ProjectIcon id={v} projects={projects} />
      <span className="ph-name">
        <button type="button" className="ph-back in-card" onClick={() => route.setView('hub')}>
          {t('‹ 總覽')}
        </button>
        <b>{label(v)}</b>
        {projects.managed.includes(v) && (
          <span className="muted small" data-testid="managed-note">
            {L('你以管理員身分檢視，不是成員', 'Viewing as an admin, not a member')}
          </span>
        )}
      </span>
      {projects.mine.length > SEARCH_FROM ? (
        <ProjectSearchSwitcher
          trigger={trigger}
          placement={placement}
          onOpen={measure}
          ids={projects.mine}
          current={v}
          label={label}
          counts={counts}
          onPick={id => route.setView(id)}
          onManage={canManage ? manage : undefined}
        />
      ) : (
        <Menu
          label={t('切換專案')}
          className="ps-list ps-menu"
          placement={placement}
          onOpen={measure}
          trigger={trigger}
        >
          <ul role="none" className="ps-scroll">
            {projects.mine.map(item)}
          </ul>
          <ul role="none" className="ps-foot">
            {item('cross')}
            {canManage && (
              <>
                <li className="ps-sep" role="separator" aria-hidden="true" />
                <MenuItem asChild onSelect={manage}>
                  <li className="ps-act" data-ps-manage="">
                    {L('管理專案', 'Manage projects')}
                  </li>
                </MenuItem>
              </>
            )}
          </ul>
        </Menu>
      )}
    </div>
  );
}
