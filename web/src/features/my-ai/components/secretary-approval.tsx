import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { t } from '../../../shared/i18n';

interface Approval {
  id: string;
  version: number;
  state: 'pending' | 'approved' | 'rejected' | 'executing' | 'completed' | 'expired' | 'invalidated';
  action: string;
  agent: string;
  projectName: string;
  change: { title?: string } & Partial<ProjectChange>;
  expiresAt: string;
  result?: { cardId?: string; mode?: ProjectChange['mode']; projectId?: string };
}

interface ProjectChange {
  mode: 'create' | 'request';
  name: string;
  goal: string;
  visibility: string;
  columns: { name: string; category: string }[];
  delegation: 'included' | 'excluded' | 'future';
}

const ACTIONS: Record<string, string> = { 'card.create': '建立未指派工作卡', 'project.create': '建立專案' };
const MODES: Record<ProjectChange['mode'], string> = {
  create: '核准後直接建立專案',
  request: '核准後只提交建案申請，由工作區管理員審核',
};
const DELEGATION: Record<ProjectChange['delegation'], string> = {
  included: '納入祕書委託',
  excluded: '不納入祕書委託',
  future: '依「包含日後新增專案」設定納入祕書委託',
};
const RESULTS: Record<ProjectChange['mode'], string> = { create: '專案已建立', request: '已提交建案申請' };

// A project plan shows exactly what will exist: name, goal, each display column and its system category.
function ProjectPlan({ change }: { change: ProjectChange }) {
  return (
    <>
      <div>
        <dt>{t('方式')}</dt>
        <dd>{t(MODES[change.mode])}</dd>
      </div>
      <div>
        <dt>{t('專案名稱')}</dt>
        <dd>{change.name}</dd>
      </div>
      {change.goal && (
        <div>
          <dt>{t('專案目標')}</dt>
          <dd>{change.goal}</dd>
        </div>
      )}
      <div>
        <dt>{t('看板欄位')}</dt>
        <dd>
          <ul aria-label={t('看板欄位')}>
            {change.columns.map(column => (
              <li key={column.name}>
                {column.name} → {t(column.category)}
              </li>
            ))}
          </ul>
          <p>{t('看板欄位只是顯示分類，不變更工作流程或核准條件。')}</p>
        </dd>
      </div>
      <div>
        <dt>{t('祕書委託')}</dt>
        <dd>{t(DELEGATION[change.delegation])}</dd>
      </div>
    </>
  );
}
const STATES: Record<Approval['state'], string> = {
  pending: '待你決定',
  approved: '已核准，請回 ChatGPT 接續原計畫。',
  rejected: '已拒絕，不會執行。',
  executing: '執行中',
  completed: '已完成',
  expired: '已過期，請在 ChatGPT 重新預覽。',
  invalidated: '核准已失效，請重新預覽。',
};

// The link only locates the plan; the decision is the authenticated POST below.
export function SecretaryApproval() {
  const query = new URLSearchParams(location.search);
  const id = query.get('id') ?? '';
  const version = Number(query.get('version'));
  const client = useQueryClient();
  const key = ['secretary-approval', id];
  const plan = useQuery({
    queryKey: key,
    queryFn: () => api<Approval>('/api/secretary/approvals/' + encodeURIComponent(id)),
    enabled: !!id,
    retry: false,
  });
  const decide = useMutation({
    mutationFn: (decision: 'approve' | 'reject') =>
      api<Approval>('/api/secretary/approvals/' + encodeURIComponent(id), {
        method: 'POST',
        body: { decision, version },
      }),
    onSuccess: data => client.setQueryData(key, data),
    onError: () => void client.invalidateQueries({ queryKey: key }),
  });
  const p = plan.data;
  const current = p && p.version === version;
  return (
    <main className="stack chatgpt-consent">
      <h1>{t('核准祕書操作')}</h1>
      <p>{t('只有你在這裡按下核准才算同意。ChatGPT 的允許提示或對話中的同意都不算。')}</p>
      {(plan.error || !id) && <p role="alert">{t('找不到這項核准，或你不是它的所屬人類。')}</p>}
      {p && (
        <dl className="stack" data-testid="approval-plan">
          <div>
            <dt>{t('祕書')}</dt>
            <dd>{p.agent}</dd>
          </div>
          <div>
            <dt>{t('專案')}</dt>
            <dd>{p.projectName}</dd>
          </div>
          <div>
            <dt>{t('動作')}</dt>
            <dd>{t(ACTIONS[p.action] ?? p.action)}</dd>
          </div>
          {p.action === 'project.create' ? (
            <ProjectPlan change={p.change as ProjectChange} />
          ) : (
            <div>
              <dt>{t('標題')}</dt>
              <dd>{p.change.title}</dd>
            </div>
          )}
          <div>
            <dt>{t('版本')}</dt>
            <dd>{p.version}</dd>
          </div>
          <div>
            <dt>{t('期限')}</dt>
            <dd>{new Date(p.expiresAt).toLocaleString()}</dd>
          </div>
          <div>
            <dt>{t('狀態')}</dt>
            <dd role="status">
              {t(STATES[p.state])}
              {p.result?.cardId && ' ' + p.result.cardId}
              {p.result?.mode && ' ' + t(RESULTS[p.result.mode])}
            </dd>
          </div>
        </dl>
      )}
      {p && !current && <p role="alert">{t('此連結的版本已變更，請在 ChatGPT 重新預覽。')}</p>}
      {decide.error && <p role="alert">{t('核准已失效，請重新預覽。')}</p>}
      {p?.state === 'pending' && current && (
        <div className="row">
          <button className="btn" disabled={decide.isPending} onClick={() => decide.mutate('reject')}>
            {t('拒絕')}
          </button>
          <button
            className="btn primary"
            disabled={decide.isPending}
            onClick={() => decide.mutate('approve')}
          >
            {t('核准')}
          </button>
        </div>
      )}
    </main>
  );
}
