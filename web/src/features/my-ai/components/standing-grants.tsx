import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { t } from '../../../shared/i18n';

const states = { active: '生效中', expired: '已過期', invalidated: '已失效', revoked: '已撤銷' };
type Grant = {
  id: string;
  project: string;
  workType: string;
  targetId: string;
  expiresAt: string | null;
  status: keyof typeof states;
};
type Member = { participantId: string; name: string; role: string };

export function StandingGrants({
  aiId,
  path,
  available,
  effective,
  editing,
}: {
  aiId: string;
  path: string;
  available: { id: string; name: string }[];
  effective: Record<string, string[]>;
  editing: boolean;
}) {
  const endpoint = path + '/standing-grants';
  const queryKey = keys.standingGrants(aiId);
  const grants = useQuery({ queryKey, queryFn: () => api<{ items: Grant[] }>(endpoint), gcTime: 0 });
  const projects = available.filter(p => effective[p.id]?.includes('dispatch.plan'));
  const [selected, setProject] = useState('');
  const project = projects.find(p => p.id === selected)?.id ?? projects[0]?.id;
  const [targetId, setTarget] = useState('');
  const [workType, setWork] = useState('');
  const [expires, setExpires] = useState('');
  const team = useQuery({
    queryKey: keys.standingGrantMembers(aiId, project),
    enabled: !!project,
    gcTime: 0,
    queryFn: () => api<{ members: Member[] }>(`/api/projects/${encodeURIComponent(project)}/members`),
  });
  const targets = team.data?.members.filter(m => m.role !== 'viewer') ?? [];
  const change = useMutation({
    mutationFn: (id?: string) =>
      id
        ? api(endpoint + '/' + id, { method: 'DELETE' })
        : api(endpoint, {
            method: 'POST',
            body: {
              project,
              workType,
              targetId,
              expiresAt: expires ? new Date(expires).toISOString() : undefined,
            },
          }),
    onSuccess: async (_, id) => {
      if (!id) {
        setTarget('');
        setWork('');
        setExpires('');
      }
      await grants.refetch();
    },
  });
  const error = change.error ?? grants.error ?? team.error;
  if (!project && !grants.data?.items.length && !error) return null;
  return (
    <fieldset className="field stack" disabled={change.isPending}>
      <legend className="field-label">{t('持續授權')}</legend>
      {error && (
        <p role="alert" className="error">
          {error.message}
        </p>
      )}
      {project && !editing && (
        <>
          <label className="field">
            {t('專案')}
            <select
              value={project}
              onChange={e => {
                setProject(e.target.value);
                setTarget('');
              }}
            >
              {projects.map(p => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            {t('適用工作')}
            <input maxLength={48} value={workType} onChange={e => setWork(e.target.value)} />
          </label>
          <label className="field">
            {t('可指派對象')}
            <select value={targetId} onChange={e => setTarget(e.target.value)}>
              <option value="">{t('選擇成員')}</option>
              {targets.map(m => (
                <option key={m.participantId} value={m.participantId}>
                  {m.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            {t('到期時間（選填）')}
            <input type="datetime-local" value={expires} onChange={e => setExpires(e.target.value)} />
          </label>
          <button
            type="button"
            className="btn small"
            disabled={
              !workType.trim() ||
              !targets.some(m => m.participantId === targetId) ||
              !!(expires && Number.isNaN(Date.parse(expires)))
            }
            onClick={() => change.mutate(undefined)}
          >
            {t('確認持續授權')}
          </button>
        </>
      )}
      {grants.data?.items.map(g => (
        <div key={g.id} className="field">
          <span style={{ overflowWrap: 'anywhere' }}>
            {available.find(p => p.id === g.project)?.name} · {g.workType} ·{' '}
            {(g.project === project && targets.find(m => m.participantId === g.targetId)?.name) || g.targetId}{' '}
            · {t(states[g.status])}
            {g.expiresAt && ` · ${new Date(g.expiresAt).toLocaleString()}`}
          </span>
          {g.status === 'active' && (
            <button className="btn small" type="button" onClick={() => change.mutate(g.id)}>
              {t('撤銷授權')}
            </button>
          )}
        </div>
      ))}
    </fieldset>
  );
}
