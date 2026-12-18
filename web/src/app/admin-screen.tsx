// 「管理員設定」加上別區的私訊：本專案角色區的「跟 AI 討論新角色」
import type { ComponentProps } from 'react';
import { AdminPage } from '../features/admin/admin-page';
import type { Me } from '../shared/api/types';
import { useMyProjects } from '../shared/permissions/projects';
import { useAskAi } from './ask-ai';
import type { ShellRoute } from './shell/use-route';

type Props = Omit<ComponentProps<typeof AdminPage>, 'onDiscussRole'> & { me: Me; route: ShellRoute };

export function AdminScreen({ route, ...props }: Props) {
  const projects = useMyProjects(props.me);
  const askAi = useAskAi(props.me, route, projects);
  return (
    <>
      <AdminPage
        {...props}
        onDiscussRole={askAi.ready ? project => askAi.ask({ kind: 'role', projects: [project] }) : undefined}
      />
      {askAi.dialogs}
    </>
  );
}
