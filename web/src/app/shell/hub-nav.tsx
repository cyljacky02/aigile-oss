// 總覽時側欄直接列專案
import { useState } from 'react';
import { NewProjectModal } from '../../features/admin';
import { JoinListModal } from '../../features/settings';
import { L, t } from '../../shared/i18n';
import { badgeText, setHubView, useStartProject } from '../../shared/todo';
import type { MyProjects } from '../../shared/permissions/projects';
import { UiIcon } from '../../shared/ui/icon';
import { ProjectIcon } from '../../shared/ui/project-icon';
import type { ShellRoute } from './use-route';

interface Props {
  projects: MyProjects;
  route: ShellRoute;
  counts: Record<string, number>;
}
const count = (n: number | undefined) =>
  n ? (
    <span className="hs-n" aria-label={L(`要你處理 ${n} 件`, `${n} need you`)}>
      {badgeText(n)}
    </span>
  ) : null;

export function HubNav({ projects, route, counts }: Props) {
  const current = route.page === 'hub';
  const [dialog, setDialog] = useState<'join' | 'new' | null>(null);
  const start = useStartProject();
  const close = () => setDialog(null);
  return (
    <>
      <nav className="hub-side" aria-label={t('總覽')}>
        <button
          type="button"
          className={current ? 'hs-item on' : 'hs-item'}
          aria-current={current ? 'page' : undefined}
          data-proj="hub"
          onClick={() => route.setView('hub')}
        >
          <span className="hs-ico" aria-hidden="true">
            <UiIcon name="home" />
          </span>
          <span className="hs-name">{t('總覽')}</span>
        </button>
        <button
          type="button"
          className="hs-item"
          data-hub-todo-open=""
          onClick={() => {
            setHubView({ tab: 'needs' });
            if (!current) route.setView('hub');
          }}
        >
          <span className="hs-ico" aria-hidden="true">
            <UiIcon name="todo" />
          </span>
          <span className="hs-name">{t('要你處理')}</span>
          {count(counts.hub)}
        </button>
        <div className="hs-projects">
          <div className="hs-head">{t('我的專案')}</div>
          {projects.mine.map(id => (
            <button
              key={id}
              type="button"
              className="hs-item"
              data-testid="side-project"
              data-id={id}
              data-proj={id}
              title={projects.name(id)}
              onClick={() => route.setView(id)}
            >
              <ProjectIcon id={id} projects={projects} size={22} />
              <span className="hs-name">{projects.name(id)}</span>
              {count(counts[id])}
            </button>
          ))}
          {projects.loaded && !projects.mine.length && (
            <p className="muted small hs-empty">{t('還沒有加入任何專案')}</p>
          )}
          {projects.managed.length > 0 && (
            <details className="hs-managed" data-testid="side-managed">
              <summary className="hs-head">
                {L(
                  `可管理的其他專案（${projects.managed.length}）`,
                  `Other projects you manage (${projects.managed.length})`,
                )}
              </summary>
              {projects.managed.map(id => (
                <button
                  key={id}
                  type="button"
                  className="hs-item"
                  data-testid="side-managed-project"
                  data-id={id}
                  title={projects.name(id)}
                  onClick={() => route.setView(id)}
                >
                  <ProjectIcon id={id} projects={projects} size={22} />
                  <span className="hs-name">{projects.name(id)}</span>
                </button>
              ))}
            </details>
          )}
          <button type="button" className="hs-item hs-muted" onClick={() => route.setView('cross')}>
            <ProjectIcon id="cross" projects={projects} size={22} />
            <span className="hs-name">{t('跨專案頻道')}</span>
          </button>
          <button
            type="button"
            className="hs-item hs-add"
            data-join-open=""
            onClick={() => setDialog('join')}
          >
            <span className="hs-ico" aria-hidden="true">
              ↪
            </span>
            <span className="hs-name">{t('申請加入專案')}</span>
          </button>
          {start.may && (
            <button
              type="button"
              className="hs-item hs-add"
              data-hub-newproj=""
              onClick={() => setDialog('new')}
            >
              <span className="hs-ico" aria-hidden="true">
                ＋
              </span>
              <span className="hs-name">
                {start.requestOnly ? L('申請建立專案', 'Request a project') : t('新增專案')}
              </span>
            </button>
          )}
        </div>
      </nav>
      {dialog === 'join' && <JoinListModal onClose={close} />}
      {dialog === 'new' && <NewProjectModal requestOnly={start.requestOnly} onClose={close} />}
    </>
  );
}
