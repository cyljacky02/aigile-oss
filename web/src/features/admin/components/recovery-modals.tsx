import { useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { refreshProjects } from '../../../shared/api/queries';
import { formatDateTime, L, t } from '../../../shared/i18n';
import { DatePicker } from '../../../shared/ui/date-picker';
import { Modal } from '../../../shared/ui/modal';
import { Select } from '../../../shared/ui/select';
import { toast } from '../../../shared/ui/toast';
import { formatRemainingTime } from '../logic';

interface RecoveryItem {
  id?: string;
  projectId?: string;
  clearId?: string;
  name?: string;
  projectName?: string;
  project?: string;
  purgeAt: string;
  canRestore?: boolean;
}

interface PurgePreview {
  name: string;
  counts?: Record<string, number>;
  evidence?: Record<string, number>;
}

export function RecoveryModal({ projectId = '', onClose }: { projectId?: string; onClose: () => void }) {
  const qc = useQueryClient();
  const [showExpired, setShowExpired] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');

  const q = useQuery({
    queryKey: ['recovery', projectId],
    queryFn: async () => {
      const [projectsRes, clearsRes] = await Promise.all([
        projectId
          ? Promise.resolve({ items: [] as RecoveryItem[] })
          : api<{ items: RecoveryItem[] }>('/api/projects/deleted'),
        api<{ items: RecoveryItem[] }>(
          '/api/message-clears' + (projectId ? '?project=' + encodeURIComponent(projectId) : ''),
        ),
      ]);
      return { projects: projectsRes.items, clears: clearsRes.items };
    },
  });

  if (showExpired) {
    return <ExpiredProjectsModal onBack={() => setShowExpired(false)} onClose={onClose} />;
  }

  async function restore(kind: 'project' | 'clear', item: RecoveryItem) {
    const id = kind === 'clear' ? item.clearId || item.id || '' : item.projectId || item.id || '';
    const path =
      kind === 'clear'
        ? `/api/message-clears/${encodeURIComponent(id)}/restore`
        : `/api/projects/${encodeURIComponent(id)}/restore`;
    setBusyId(id);
    setError('');
    try {
      await api(path, { method: 'POST' });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['recovery'] }),
        refreshProjects(qc),
        qc.invalidateQueries({ queryKey: keys.messages() }),
      ]);
      toast(
        kind === 'clear'
          ? L('群聊已復原', 'Conversation restored')
          : L('專案已復原為封存', 'Project restored to archived'),
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyId(null);
    }
  }

  function renderDeadline(purgeAt: string) {
    const rem = formatRemainingTime(purgeAt);
    if (rem.expired) return L('復原期已過', 'Recovery period expired');
    if (rem.days > 0)
      return L(`剩餘 ${rem.days} 天 ${rem.hours} 小時`, `${rem.days}d ${rem.hours}h remaining`);
    return L(`剩餘 ${rem.hours} 小時 ${rem.minutes} 分`, `${rem.hours}h ${rem.minutes}m remaining`);
  }

  return (
    <Modal onClose={onClose} title={L('復原區', 'Recovery')} size="wide">
      {q.isLoading ? (
        <p className="muted">{t('載入中…')}</p>
      ) : q.error ? (
        <p className="error">{(q.error as Error).message}</p>
      ) : (
        <div className="stack">
          {!projectId && (
            <section className="stack">
              <h3>{L('已刪除的專案', 'Deleted projects')}</h3>
              {q.data?.projects.length ? (
                q.data.projects.map(x => {
                  const id = x.projectId || x.id || '';
                  return (
                    <div key={id} className="settings-detail">
                      <b>{x.name || x.projectName || id}</b>
                      <span>
                        {L('可復原至', 'Recoverable until')} {formatDateTime(x.purgeAt)} ·{' '}
                        {renderDeadline(x.purgeAt)}
                      </span>
                      {x.canRestore && (
                        <button
                          type="button"
                          className="btn small"
                          data-restore-row
                          disabled={busyId === id}
                          onClick={() => void restore('project', x)}
                        >
                          {L('復原', 'Restore')}
                        </button>
                      )}
                    </div>
                  );
                })
              ) : (
                <p className="muted">{L('沒有可復原的項目', 'No items to restore')}</p>
              )}
            </section>
          )}
          <section className="stack">
            <h3>{L('已清空的群聊', 'Cleared conversations')}</h3>
            {q.data?.clears.length ? (
              q.data.clears.map(x => {
                const id = x.clearId || x.id || '';
                return (
                  <div key={id} className="settings-detail">
                    <b>{x.name || x.projectName || x.projectId || x.project}</b>
                    <span>
                      {L('可復原至', 'Recoverable until')} {formatDateTime(x.purgeAt)} ·{' '}
                      {renderDeadline(x.purgeAt)}
                    </span>
                    {x.canRestore && (
                      <button
                        type="button"
                        className="btn small"
                        data-restore-row
                        disabled={busyId === id}
                        onClick={() => void restore('clear', x)}
                      >
                        {L('復原', 'Restore')}
                      </button>
                    )}
                  </div>
                );
              })
            ) : (
              <p className="muted">{L('沒有可復原的項目', 'No items to restore')}</p>
            )}
          </section>
          {!projectId && (
            <div>
              <button
                type="button"
                className="btn"
                data-expired-projects
                onClick={() => setShowExpired(true)}
              >
                {L('查看已過復原期的專案', 'View projects past their recovery period')}
              </button>
            </div>
          )}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
    </Modal>
  );
}

function ExpiredProjectsModal({ onBack, onClose }: { onBack: () => void; onClose: () => void }) {
  const q = useQuery({
    queryKey: ['recovery', 'expired'],
    queryFn: () => api<{ items: RecoveryItem[] }>('/api/projects/deleted?expired=1'),
  });
  const [preview, setPreview] = useState<PurgePreview | null>(null);
  const [error, setError] = useState('');

  async function loadPreview(projectId: string) {
    setError('');
    setPreview(null);
    try {
      const detail = await api<PurgePreview>(`/api/projects/${encodeURIComponent(projectId)}/purge-preview`);
      setPreview(detail);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const projects = (q.data?.items ?? []).filter(p => p.canRestore === false);

  return (
    <Modal onClose={onClose} title={L('已過復原期的專案', 'Projects past their recovery period')} size="wide">
      <div className="stack">
        <div data-expired-list>
          {q.isLoading ? (
            <p className="muted">{t('載入中…')}</p>
          ) : projects.length ? (
            projects.map(p => (
              <div key={p.projectId || p.id} className="settings-detail">
                <b>{p.name}</b>
                <time>{formatDateTime(p.purgeAt)}</time>
                <button
                  type="button"
                  className="btn small"
                  data-preview-project
                  onClick={() => void loadPreview(p.projectId || p.id || '')}
                >
                  {L('查看保留資料', 'View retained data')}
                </button>
              </div>
            ))
          ) : (
            <p className="muted">{L('沒有已過復原期的專案', 'No projects are past their recovery period')}</p>
          )}
        </div>
        <div data-expired-preview aria-live="polite">
          {preview && (
            <div className="stack">
              <h3>{preview.name}</h3>
              <p>
                {L(
                  '復原期已過，排程會永久清除專案資料；流程證據與稽核紀錄保留。',
                  'The recovery period has ended. A scheduled job permanently purges project data and keeps workflow evidence and audit records.',
                )}
              </p>
              <h4>{L('專案資料總數', 'Project data totals')}</h4>
              {(
                [
                  ['messages', '訊息', 'Messages'],
                  ['cards', '卡片', 'Cards'],
                  ['docs', '文件', 'Documents'],
                  ['files', '附件', 'Attachments'],
                  ['skills', '技能', 'Skills'],
                ] as const
              ).map(([k, zh, en]) => (
                <div key={k} className="settings-detail">
                  <span>{L(zh, en)}</span>
                  <b>{preview.counts?.[k] ?? '—'}</b>
                </div>
              ))}
              <h4>{L('流程證據總數', 'Workflow evidence totals')}</h4>
              {(
                [
                  ['batches', '發布批次', 'Release batches'],
                  ['approvals', '核准紀錄', 'Approval records'],
                  ['reviews', '審查紀錄', 'Review records'],
                  ['decisions', '決策', 'Decisions'],
                  ['childCards', '子卡', 'Child cards'],
                  ['auditEvents', '稽核事件', 'Audit events'],
                ] as const
              ).map(([k, zh, en]) => (
                <div key={k} className="settings-detail">
                  <span>{L(zh, en)}</span>
                  <b>{preview.evidence?.[k] ?? '—'}</b>
                </div>
              ))}
            </div>
          )}
        </div>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div>
          <button type="button" className="btn" data-back onClick={onBack}>
            {L('返回復原區', 'Back to recovery')}
          </button>
        </div>
      </div>
    </Modal>
  );
}

interface DeletePolicyData {
  workspaceRecoveryDays: number | null;
  defaultRecoveryDays: number;
  deleteOwnMessages: string;
}

export function DeletePolicyModal({ onClose }: { onClose: () => void }) {
  const q = useQuery({
    queryKey: ['workspace', 'delete-policy'],
    queryFn: () => api<DeletePolicyData>('/api/workspace/delete-policy'),
  });

  return (
    <Modal onClose={onClose} title={L('復原期限設定', 'Recovery settings')} size="narrow">
      {q.isLoading ? (
        <p className="muted">{t('載入中…')}</p>
      ) : q.error ? (
        <p className="error">{(q.error as Error).message}</p>
      ) : q.data ? (
        <DeletePolicyForm initial={q.data} />
      ) : null}
    </Modal>
  );
}

function DeletePolicyForm({ initial }: { initial: DeletePolicyData }) {
  const [days, setDays] = useState(
    initial.workspaceRecoveryDays == null ? '' : String(initial.workspaceRecoveryDays),
  );
  const [own, setOwn] = useState(initial.deleteOwnMessages || 'members');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setSaving(true);
    try {
      await api('/api/workspace/delete-policy', {
        method: 'PUT',
        body: {
          recoveryDays: days === '' ? null : Number(days),
          deleteOwnMessages: own,
        },
      });
      toast(L('已儲存', 'Saved'));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="stack" onSubmit={e => void save(e)}>
      <label>
        {L('復原天數', 'Recovery period (days)')}
        <input
          type="number"
          min={0}
          max={365}
          value={days}
          placeholder={String(initial.defaultRecoveryDays)}
          onChange={e => setDays(e.target.value)}
        />
      </label>
      <p className="muted small">
        {L(
          '留空＝跟平台預設（灰字天數）；0＝刪除後立即清除。',
          'Leave empty to use the platform default shown in grey. 0 purges immediately after deletion.',
        )}
      </p>
      <div className="field">
        <span className="field-label">{L('誰能刪除自己的訊息', 'Who can delete their own messages')}</span>
        <Select
          label={L('誰能刪除自己的訊息', 'Who can delete their own messages')}
          value={own}
          options={[
            { value: 'members', label: L('成員', 'Members'), keep: true },
            { value: 'admins', label: L('僅管理員', 'Admins only'), keep: true },
          ]}
          onChange={setOwn}
        />
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <button type="submit" className="btn primary" disabled={saving}>
        {saving ? t('儲存中…') : t('儲存')}
      </button>
    </form>
  );
}

interface AuditLogItem {
  at: string;
  action: string;
  actorId?: string;
  project?: string;
  targetId?: string;
}

export function ManagementAuditModal({ onClose }: { onClose: () => void }) {
  const [project, setProject] = useState('');
  const [action, setAction] = useState('');
  const [actorId, setActorId] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [filters, setFilters] = useState('');
  const audit = useInfiniteQuery({
    queryKey: ['admin', 'management-audit', filters],
    initialPageParam: '',
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams(filters);
      params.set('limit', '50');
      if (pageParam) params.set('before', pageParam);
      return api<{ items: AuditLogItem[]; nextBefore?: number | null }>('/api/audit-log?' + params);
    },
    getNextPageParam: last => (last.nextBefore ? String(last.nextBefore) : undefined),
  });
  const items = audit.data?.pages.flatMap(page => page.items) ?? [];

  function search(e: React.FormEvent) {
    e.preventDefault();
    const params = new URLSearchParams();
    if (project.trim()) params.set('project', project.trim());
    if (action.trim()) params.set('action', action.trim());
    if (actorId.trim()) params.set('actorId', actorId.trim());
    if (startDate) params.set('from', new Date(startDate + 'T00:00:00').toISOString());
    if (endDate) {
      const end = new Date(endDate + 'T00:00:00');
      end.setDate(end.getDate() + 1);
      params.set('until', end.toISOString());
    }
    const next = params.toString();
    if (next === filters) void audit.refetch();
    else setFilters(next);
  }

  return (
    <Modal onClose={onClose} title={L('管理稽核', 'Management audit')} size="wide">
      <div className="stack">
        <form className="row wrap" onSubmit={search}>
          <label>
            {L('專案', 'Project')}
            <input name="project" value={project} onChange={e => setProject(e.target.value)} />
          </label>
          <label>
            {L('操作', 'Action')}
            <input name="action" value={action} onChange={e => setAction(e.target.value)} />
          </label>
          <label>
            {L('操作者 ID', 'Actor ID')}
            <input name="actorId" value={actorId} onChange={e => setActorId(e.target.value)} />
          </label>
          <div className="field">
            <span className="field-label">{L('日期', 'Date')}</span>
            <DatePicker
              mode="range"
              presets="past"
              maxDate="today"
              from={startDate}
              to={endDate}
              ariaLabel={L('日期範圍', 'Date range')}
              placeholder={L('選日期', 'Pick a date')}
              triggerAttrs={{ 'data-audit-date': '' }}
              onRangeChange={(f, t) => {
                setStartDate(f);
                setEndDate(t);
              }}
            />
          </div>
          <button type="submit" className="btn small" disabled={audit.isFetching}>
            {L('查詢', 'Search')}
          </button>
        </form>
        <div className="stack" data-audit-list="">
          {audit.isSuccess && items.length === 0 && (
            <p className="muted">{L('沒有符合的紀錄', 'No matching records')}</p>
          )}
          {items.map((x, i) => (
            <div key={i} className="settings-detail">
              <time>{formatDateTime(x.at)}</time>
              <b>{x.action}</b>
              <span>
                {x.actorId || ''} · {x.project || ''} {x.targetId || ''}
              </span>
            </div>
          ))}
        </div>
        {audit.error && (
          <p className="error" role="alert">
            {audit.error.message}
          </p>
        )}
        {audit.hasNextPage && (
          <button
            type="button"
            className="btn"
            disabled={audit.isFetching}
            data-audit-more=""
            onClick={() => void audit.fetchNextPage()}
          >
            {L('載入更多', 'Load more')}
          </button>
        )}
      </div>
    </Modal>
  );
}
