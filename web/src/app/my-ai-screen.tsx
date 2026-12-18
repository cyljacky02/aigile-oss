// 「我的 AI」加上別區的技能庫：管理員和專案負責人進管理頁，其他人開視窗
import { useState } from 'react';
import { MyAiPage } from '../features/my-ai/pages/my-ai-page';
import { presetSkillProject, SkillsModal } from '../features/settings';
import type { Me } from '../shared/api/types';
import { useMyProjects } from '../shared/permissions/projects';
import { useAskAi } from './ask-ai';
import type { ShellRoute } from './shell/use-route';

export function MyAiScreen({ me, route }: { me: Me; route: ShellRoute }) {
  const projects = useMyProjects(me);
  const askAi = useAskAi(me, route, projects);
  const [skills, setSkills] = useState<string | null>(null);
  const scope = route.view === 'hub' || route.view === 'cross' ? null : route.view;
  return (
    <>
      <MyAiPage
        me={me}
        scope={scope}
        onAskAi={askAi.ask}
        onProjectModels={pj => route.goTo({ view: pj, page: 'settings', section: 'models' })}
        onSkillLibrary={project => {
          if (!projects.isAdmin && !projects.leads.length) return setSkills(project ?? '');
          presetSkillProject(project);
          route.goTo({ view: 'hub', page: 'perm', section: 'skills' });
        }}
      />
      {askAi.dialogs}
      {skills !== null && <SkillsModal initialProject={skills} onClose={() => setSkills(null)} />}
    </>
  );
}
