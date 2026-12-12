// 讀角色範本與專案後開表單
import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { useProjects } from '../../../shared/api/queries';
import type { Me } from '../../../shared/api/types';
import { lang } from '../../../shared/i18n';
import type { MyProjects } from '../../../shared/permissions/projects';
import { toast } from '../../../shared/ui/toast';
import { ttlLabel } from '../../../shared/ui/file-ttl';
import { projectRole, type RoleDef } from '../form-logic';
import type { MyAiItem } from '../types';
import type { RoleField, SavedAi } from '../use-ai-form';
import { AiForm } from './ai-form';

interface Props {
  me: Me;
  token: string;
  ai: MyAiItem | null;
  here: string | null;
  projects: MyProjects;
  onClose: () => void;
  onSaved: (saved: SavedAi, where: 'local' | 'cloud' | 'external') => void | Promise<void>;
  onReload: () => void;
  onAskAvatar: (aiId: string) => void;
  onAskRole: (checked: string[]) => void;
  onProjectModels?: (project: string) => void;
}

export function AiFormHost({ me, ai, projects, ...rest }: Props) {
  const roles = useQuery({
    queryKey: keys.roles(),
    queryFn: () => api<{ items: RoleDef[]; fields: RoleField[] }>('/api/roles'),
    staleTime: Infinity,
  });
  const list = useProjects();
  const error = roles.error;
  const { onClose } = rest;
  useEffect(() => {
    if (!error) return;
    toast(error.message);
    onClose();
  }, [error, onClose]);
  if (!roles.data || !list.data || !projects.loaded) return null;

  const en = lang() === 'en';
  const builtIn = roles.data.items.map(r => (en && r.en ? { ...r, ...r.en } : r));
  // 加上自己所在專案的本專案角色（AI 已在用、但停用的也列出，免得選單空掉）
  const custom = projects.mine.flatMap(pj =>
    (list.data.items.find(p => p.id === pj)?.roles ?? [])
      .filter(d => d.status !== 'disabled' || ai?.roleKey === d.key)
      .map(d => projectRole(d, pj, en)),
  );
  return (
    <AiForm
      {...rest}
      ai={ai}
      projects={projects}
      roles={[...builtIn, ...custom]}
      fields={roles.data.fields}
      owner={String(me.name || '')}
      readOnlyIn={me.readOnlyIn ?? []}
      cross={!!ai && !!list.data.crossRoleIds?.includes(ai.participantId)}
      canMakeRole={projects.isAdmin ? projects.mine.length > 0 : projects.leads.length > 0}
      fileTtl={ttlLabel(me.fileTtlHours)}
    />
  );
}
