import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { t } from '../../../shared/i18n';
import type { MyProjects } from '../../../shared/permissions/projects';
import { Modal } from '../../../shared/ui/modal';
import type { MyAiItem } from '../types';

interface Props {
  ai: MyAiItem;
  projects: MyProjects;
}
interface Entry {
  id: number;
  action: string;
  at: string;
  result: string;
  project: string | null;
  ownerId: string;
  executorId: string;
  basis: string;
  approval: string;
  source: string;
  basisId?: string;
  approvalId?: string;
  workId?: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}
interface Activity {
  items: Entry[];
  nextBefore: number | null;
  paused: boolean;
  work: { workId: string; state: string; project: string; cardId?: string }[];
}
const groups = {
  tracking: '追蹤中',
  anomaly: '異常',
  pending_approval: '待核准',
  failed: '失敗',
  no_response: '未回應',
  rule: '生效規則',
};

export function SecretaryActivity({ ai, projects }: Props) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="btn small" onClick={() => setOpen(true)}>
        {t('祕書活動')}
      </button>
      {open && <ActivityDialog ai={ai} projects={projects} close={() => setOpen(false)} />}
    </>
  );
}

function ActivityDialog({ ai, projects, close }: Props & { close: () => void }) {
  const path = `/api/my-ais/${encodeURIComponent(ai.participantId)}/secretary/activity`;
  const client = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const [result, setResult] = useState('');
  const query = useInfiniteQuery({
    queryKey: [...keys.myAis(), ai.participantId, 'activity', result],
    initialPageParam: 0,
    queryFn: ({ pageParam }) => api<Activity>(`${path}?before=${pageParam}&result=${result}`),
    getNextPageParam: page => page.nextBefore,
    gcTime: 0,
  });
  const data = query.data?.pages[0];
  const control = useMutation({
    mutationFn: ({
      action,
      ...body
    }: {
      action: string;
      workId?: string;
      project?: string;
      cardId?: string;
    }) => api(`${path}/${action}`, { method: 'POST', body }),
    onSuccess: async () => {
      setConfirm(false);
      await client.invalidateQueries({ queryKey: keys.myAis() });
    },
  });
  const busy = control.isPending;
  const error = control.error || query.error;
  const scope = ai.projects ?? [];
  return (
    <Modal title={t('祕書活動')} sub={ai.name} onClose={close}>
      <div className="stack" style={{ overflowWrap: 'anywhere' }}>
        {error && (
          <p role="alert" className="error">
            {error.message}
          </p>
        )}
        {query.isPending && <p role="status">{t('載入中…')}</p>}
        {data && (
          <>
            <div>
              <button
                className="btn small"
                disabled={busy}
                onClick={() => control.mutate({ action: data.paused ? 'resume' : 'pause' })}
              >
                {data.paused ? t('恢復自動化') : t('暫停全部自動化')}
              </button>{' '}
              <button
                className="btn small"
                disabled={busy || !scope.length}
                onClick={() => setConfirm(!confirm)}
              >
                {t('撤銷委託')}
              </button>{' '}
              <button className="btn small" disabled={query.isFetching} onClick={() => void query.refetch()}>
                {t('重新整理')}
              </button>
            </div>
            {confirm && (
              <div role="alert">
                {t('清除全部專案委託並停止追蹤？')}{' '}
                <button
                  className="btn small"
                  disabled={busy}
                  onClick={() => control.mutate({ action: 'revoke' })}
                >
                  {t('確認撤銷')}
                </button>{' '}
                <button className="btn small" onClick={() => setConfirm(false)}>
                  {t('取消')}
                </button>
              </div>
            )}
            {!!scope.length && (
              <form
                onSubmit={e => {
                  e.preventDefault();
                  const form = new FormData(e.currentTarget);
                  control.mutate({
                    action: 'track',
                    project: String(form.get('project')),
                    cardId: String(form.get('cardId')).trim(),
                  });
                }}
              >
                <label>
                  {t('專案')}
                  <select name="project">
                    {scope.map(id => (
                      <option key={id} value={id}>
                        {projects.name(id)}
                      </option>
                    ))}
                  </select>
                </label>{' '}
                <label>
                  {t('卡號')}
                  <input name="cardId" required maxLength={36} />
                </label>{' '}
                <button className="btn small" disabled={busy || data.paused}>
                  {t('追蹤卡片')}
                </button>
              </form>
            )}
            <div>
              {Object.entries(groups).map(([state, name]) => {
                const work = data.work.filter(w => w.state === state);
                return (
                  <section key={state}>
                    <div className="group-title">
                      {t(name)} ({work.length})
                    </div>
                    {work.map(w => (
                      <p key={w.workId}>
                        {projects.name(w.project)} · {w.cardId || w.workId}{' '}
                        {w.cardId && (
                          <button
                            className="btn small"
                            disabled={busy || data.paused}
                            onClick={() => control.mutate({ action: 'check', workId: w.workId })}
                          >
                            {t('重新檢查')}
                          </button>
                        )}{' '}
                        <button
                          className="btn small"
                          disabled={busy}
                          onClick={() => control.mutate({ action: 'stop', workId: w.workId })}
                        >
                          {t('停止')}
                        </button>
                      </p>
                    ))}
                  </section>
                );
              })}
            </div>
            <section>
              <h3 className="group-title">{t('操作紀錄')}</h3>
              <label>
                {t('結果')}
                <select value={result} onChange={e => setResult(e.target.value)}>
                  <option value="">{t('全部')}</option>
                  <option value="failed">{t('失敗')}</option>
                  <option value="refused">{t('已拒絕')}</option>
                  <option value="backup">{t('備援接手')}</option>
                </select>
              </label>
              {query.data?.pages
                .flatMap(page => page.items)
                .map(row => (
                  <details key={row.id}>
                    <summary>
                      {new Date(row.at).toLocaleString()} · {row.project && projects.name(row.project)}{' '}
                      {row.action} · {row.result} {row.workId}
                    </summary>
                    <div className="muted small">
                      {t('所屬人類')}：{row.ownerId} · {t('執行者')}：{row.executorId} · {t('活動來源')}：
                      {row.source === 'unknown' ? t('未知') : row.source}
                      <br />
                      {t('操作依據')}：{row.basis} {row.basisId} · {t('核准狀態')}：{row.approval}{' '}
                      {row.approvalId}
                      {(row.before || row.after) && (
                        <div>
                          {JSON.stringify(row.before)} → {JSON.stringify(row.after)}
                        </div>
                      )}
                    </div>
                  </details>
                ))}
              {query.hasNextPage && (
                <button
                  className="btn small"
                  disabled={query.isFetching}
                  onClick={() => void query.fetchNextPage()}
                >
                  {t('載入更多')}
                </button>
              )}
            </section>
          </>
        )}
      </div>
    </Modal>
  );
}
