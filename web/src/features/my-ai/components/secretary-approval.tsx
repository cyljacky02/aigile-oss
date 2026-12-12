import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { t } from '../../../shared/i18n';
import { DispatchPlan, type DispatchChange } from './dispatch-plan';

interface Approval {
  id: string;
  version: number;
  state: 'pending' | 'approved' | 'rejected' | 'executing' | 'completed' | 'expired' | 'invalidated';
  action: string;
  agent: string;
  projectName: string;
  change: {
    title?: string;
    cardId?: string;
    version?: number;
    change?: Record<string, string>;
  } & Partial<DispatchChange>;
  expiresAt: string;
  result?: { cardId?: string };
}

const ACTIONS: Record<string, string> = {
  'card.create': '建立未指派工作卡',
  'card.update': '修改其他成員的卡片',
  'card.dispatch': '派新工作給成員',
};
// Field labels for a change to an existing card, in board order.
const FIELDS: [string, string][] = [
  ['title', '標題'],
  ['reason', '原因'],
  ['next', '下一步'],
  ['blocker', '阻礙'],
  ['criteria', '完成條件'],
  ['status', '狀態'],
];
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
          {p.action === 'card.dispatch' && p.change.assignee ? (
            <DispatchPlan change={p.change as DispatchChange} />
          ) : p.change.change ? (
            <>
              <div>
                <dt>{t('卡號')}</dt>
                <dd>{p.change.cardId}</dd>
              </div>
              <div>
                <dt>{t('卡片版本')}</dt>
                <dd>{p.change.version}</dd>
              </div>
              {FIELDS.filter(([key]) => p.change.change?.[key] !== undefined).map(([key, label]) => (
                <div key={key}>
                  <dt>{t('改為') + ' ' + t(label)}</dt>
                  <dd>{p.change.change?.[key]}</dd>
                </div>
              ))}
            </>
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
