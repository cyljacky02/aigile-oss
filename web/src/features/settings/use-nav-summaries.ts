// 專案設定左欄每一項右邊的摘要（照舊版：幾個程式庫、幾人、幾步…）
import { useQuery } from '@tanstack/react-query';
import { api } from '../../shared/api/api';
import { useParticipants } from '../../shared/api/queries';
import { L } from '../../shared/i18n';
import { memberIn } from '../../shared/permissions/members';

type Project = { repo?: unknown; repositories?: unknown[] };
type Workflow = { flowV2?: boolean; flows: { steps: unknown[] }[] };
type Templates = { templates: { enabled?: boolean }[] };
type Models = { connections: unknown[] };
type Knowledge = { aiId?: string | null; candidates: { participantId: string; name: string }[] };

const count = (n: number, zh: string, en: string) => L(`${n} ${zh}`, `${n} ${en}${n === 1 ? '' : 's'}`);

/** 60 秒內換分頁沿用上次的，不把每個設定重讀 */
function useSummary<T>(projectId: string, path: string, enabled = true) {
  return useQuery({
    queryKey: ['settings-summary', projectId, path],
    queryFn: () => api<T>(`/api/projects/${encodeURIComponent(projectId)}${path}`),
    staleTime: 60_000,
    enabled,
  }).data;
}

export function useNavSummaries(projectId: string, project: Project | undefined): Record<string, string> {
  const people = useParticipants().data ?? [];
  const workflow = useSummary<Workflow>(projectId, '/workflow');
  const templates = useSummary<Templates>(projectId, '/card-templates');
  const models = useSummary<Models>(projectId, '/model-connections');
  const kb = useSummary<Knowledge>(projectId, '/kb/settings');
  const ext = useSummary<Models>(projectId, '/flow-ext', workflow?.flowV2 === true);
  if (!project) return {};

  const members = people.filter(
    p =>
      !['disabled', 'deleted'].includes(p.status ?? '') &&
      p.memberType !== 'system' &&
      memberIn(p, projectId),
  ).length;
  const repoCount = project.repositories?.length ?? Number(!!project.repo);
  const out: Record<string, string> = {};
  if (repoCount > 0) out.repositories = String(repoCount);
  if (members > 0) out.membership = String(members);
  if (workflow?.flows.length) {
    out.workflow = L(`${workflow.flows.length} 套`, `${workflow.flows.length}`);
  }
  if (templates) {
    const n = templates.templates.filter(x => x.enabled !== false).length;
    if (n > 0) out.templates = String(n);
  }
  if (models && models.connections.length > 0) {
    out.models = String(models.connections.length);
  }
  void kb;
  void ext;
  void count;
  return out;
}
