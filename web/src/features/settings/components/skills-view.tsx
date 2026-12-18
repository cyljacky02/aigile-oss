// 角色技能庫（SkillsView / SkillsModal）；上傳、套用範本、詳情在 shared/ui
import { useState } from 'react';
import { presetSkillProject, rememberedSkillProject } from '../skill-filter';
import { useQueryClient } from '@tanstack/react-query';
import { useProjects } from '../../../shared/api/queries';
import { L, t } from '../../../shared/i18n';
import { Modal } from '../../../shared/ui/modal';
import { SkillIntro } from '../../../shared/ui/skill-intro';
import { SkillApply, SkillUpload } from '../../../shared/ui/skill-publish';
import { SharedPicker } from './shared-picker';
import { SharedLibrary, SharedTabs } from './shared-library';
import { SkillViewer } from '../../../shared/ui/skill-viewer';
import { filterSkills } from '../logic';
import { useSkillTemplates, useSkillsLibrary } from '../queries';
import { defaultSkillProject } from '../skill-library-logic';
import type { SkillTemplateItem, SkillsLibraryResponse } from '../types';
import { MultiProjectNote, ReviewAlert, SkillBar } from './skill-bar';
import { SkillCard } from './skill-card';
import { SkillEmpty } from './skill-empty';
import { SkillNewDialog } from './skill-new-dialog';

type Dialog =
  | { kind: 'new'; project: string; all?: boolean }
  | { kind: 'upload'; project: string }
  | { kind: 'shared-upload' }
  | { kind: 'pick'; project: string }
  | { kind: 'apply'; project: string; template: SkillTemplateItem };

function Library({
  data,
  start,
  showHeader = false,
}: {
  data: SkillsLibraryResponse;
  start: string | null;
  showHeader?: boolean;
}) {
  const queryClient = useQueryClient();
  const templates = useSkillTemplates().data ?? [];
  const recent = useProjects();
  const visited = recent.data?.items;
  const [chosen, setChosen] = useState(start);
  const choose = (project: string) => {
    presetSkillProject(project);
    setChosen(project);
  };
  const [query, setQuery] = useState('');
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [looking, setLooking] = useState('');
  const [tab, setTab] = useState<'projects' | 'shared'>('projects');
  const { projects, items } = data;
  const sharedItems = data.shared?.items ?? [];
  const isPlatformAdmin = !!data.shared?.canManage;
  if (chosen === null && recent.isPending) return <p className="muted small sk-pad">{t('載入中…')}</p>;

  const known = chosen === '' || projects.some(p => p.id === chosen);
  const filter = chosen !== null && known ? chosen : defaultSkillProject(projects, visited ?? []);
  const inView = projects.filter(p => !filter || p.id === filter);
  const shown = filterSkills(items, filter, query);
  const uploadable = projects.find(p => p.id === filter && p.canUpload) ?? projects.find(p => p.canUpload);
  const empty = query.trim()
    ? []
    : inView.filter(p => p.canUpload && !items.some(s => s.project === p.id && s.status !== 'removed'));
  const close = () => setDialog(null);
  const pickable = projects.find(p => p.id === filter && p.canManage);
  const published = sharedItems.filter(s => s.status === 'published');

  if (tab === 'shared' && isPlatformAdmin)
    return (
      <div className="sk-view" data-testid="skills-view">
        <SkillIntro />
        <SharedTabs tab={tab} count={sharedItems.length} projects={items.length} onTab={setTab} />
        <SharedLibrary
          items={sharedItems}
          onOpen={setLooking}
          onUpload={() => setDialog({ kind: 'shared-upload' })}
        />
        {dialog?.kind === 'shared-upload' && <SkillUpload shared onClose={close} />}
        {looking && (
          <SkillViewer
            skillId={looking}
            onClose={() => {
              setLooking('');
              void queryClient.invalidateQueries({ queryKey: ['skills-library'] });
            }}
          />
        )}
      </div>
    );

  return (
    <div className="sk-view" data-testid="skills-view">
      {isPlatformAdmin && (
        <SharedTabs tab={tab} count={sharedItems.length} projects={items.length} onTab={setTab} />
      )}
      <SkillBar
        projects={projects}
        items={items}
        filter={filter}
        query={query}
        showHeader={showHeader}
        intro={<SkillIntro />}
        onFilter={choose}
        onQuery={setQuery}
        onNew={uploadable && (() => setDialog({ kind: 'new', project: uploadable.id }))}
        onPick={
          pickable && published.length ? () => setDialog({ kind: 'pick', project: pickable.id }) : undefined
        }
      />
      <MultiProjectNote projects={inView} />
      <ReviewAlert
        items={items.filter(s => s.canReview && (!filter || s.project === filter))}
        onOpen={setLooking}
      />
      <div className="sk-grid">
        {shown.map(s => (
          <SkillCard
            key={s.skillId}
            skill={s}
            project={projects.find(p => p.id === s.project)}
            onOpen={() => setLooking(s.skillId)}
          />
        ))}
        {/* 「全部」時只出一張空專案卡，其餘列名字 */}
        {empty.slice(0, 1).map(p => (
          <SkillEmpty
            key={p.id}
            project={p}
            more={filter ? [] : empty.slice(1)}
            templates={templates}
            onTemplate={template => setDialog({ kind: 'apply', project: p.id, template })}
            onUpload={() => setDialog({ kind: 'upload', project: p.id })}
            onBrowse={() => setDialog({ kind: 'new', project: p.id, all: true })}
            onFilter={choose}
          />
        ))}
        {!shown.length && !empty.length && (
          <p className="muted">{t(query.trim() ? '沒有符合的技能。' : '目前沒有技能。')}</p>
        )}
      </div>

      {dialog?.kind === 'new' && (
        <SkillNewDialog
          projects={projects.filter(p => p.canUpload)}
          items={items}
          templates={templates}
          initialProject={dialog.project}
          all={dialog.all}
          onApply={(template, project) => setDialog({ kind: 'apply', project, template })}
          onUpload={project => setDialog({ kind: 'upload', project })}
          onShared={() => setDialog({ kind: 'shared-upload' })}
          onClose={close}
        />
      )}
      {dialog?.kind === 'shared-upload' && <SkillUpload shared onClose={close} />}
      {dialog?.kind === 'pick' && (
        <SharedPicker
          project={projects.find(p => p.id === dialog.project)!}
          shared={published}
          items={items}
          onClose={close}
        />
      )}
      {dialog?.kind === 'upload' && <SkillUpload initialProject={dialog.project} onClose={close} />}
      {dialog?.kind === 'apply' && (
        <SkillApply template={dialog.template} initialProject={dialog.project} onClose={close} />
      )}
      {looking && (
        <SkillViewer
          skillId={looking}
          project={items.find(s => s.skillId === looking && s.shared)?.project}
          onClose={() => {
            setLooking('');
            void queryClient.invalidateQueries({ queryKey: ['skills-library'] });
          }}
        />
      )}
    </div>
  );
}

/** initialProject：彈窗指定的專案（'' 是沒指定）；管理頁不傳，沿用上次選的 */
export function SkillsView({
  initialProject,
  showHeader = false,
}: {
  initialProject?: string;
  showHeader?: boolean;
}) {
  const { data, error } = useSkillsLibrary();
  if (error) return <p className="error">{(error as Error).message}</p>;
  if (!data) return <p className="muted small sk-pad">{t('載入中…')}</p>;
  const start = initialProject === undefined ? rememberedSkillProject() : initialProject || null;
  return <Library data={data} start={start} showHeader={showHeader} />;
}

export function SkillsModal({
  initialProject = '',
  onClose,
}: {
  initialProject?: string;
  onClose: () => void;
}) {
  return (
    <Modal
      title={t('技能')}
      sub={L(
        '所有成員都看得到自己專案的技能；AI 的主人在「我的 AI › 技能」同步後才會裝到 AI 的電腦。',
        'Members see the skills of their projects; they are installed after the AI owner syncs under My AIs › Skills.',
      )}
      size="wide"
      onClose={onClose}
    >
      <SkillsView initialProject={initialProject} />
    </Modal>
  );
}
