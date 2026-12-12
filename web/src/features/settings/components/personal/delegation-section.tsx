// 個人設定 › 代理同意（舊版 renderDelegation，/api/me/delegation）
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../../shared/api/api';
import { useProjects } from '../../../../shared/api/queries';
import { formatShortTime, L, t } from '../../../../shared/i18n';
import { toast } from '../../../../shared/ui/toast';
import { DelegationForm } from './delegation-form';
import { scopeLabels, type Delegation, type DelegationData } from './delegation-model';

interface HistoryItem {
  at: string;
  title: string;
  sha?: string;
}

const KEY = ['my-delegation'] as const;
const PATH = '/api/me/delegation';

const formatted = (value?: string) => (value ? formatShortTime(value) : '—');

export function DelegationSection() {
  const qc = useQueryClient();
  const { data, error } = useQuery({ queryKey: KEY, queryFn: () => api<DelegationData>(PATH) });
  const projects = useProjects().data?.items ?? [];
  const projName = (id: string) => projects.find(p => p.id === id)?.name ?? id;
  const [editId, setEditId] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [history, setHistory] = useState<Record<string, HistoryItem[] | null>>({});
  if (error) return <p className="error">{error.message}</p>;
  if (!data) return <span className="muted small">{t('載入中…')}</span>;

  const rows = data.delegations ?? (data.delegation ? [data.delegation] : []);
  const draft = rows.find(r => r.id === editId);
  const active = rows.find(r => r.active);
  const allProjects = L('我所有的專案', 'All my projects');
  const statusLabel: Record<string, string> = {
    active: L('生效中', 'Active'),
    scheduled: L('排定', 'Scheduled'),
    expired: L('已到期', 'Expired'),
    ended: L('已結束', 'Ended'),
  };

  async function reload(message: string) {
    await qc.invalidateQueries({ queryKey: KEY });
    setEditId(null);
    setVersion(v => v + 1);
    toast(message);
  }
  async function end(id: string) {
    try {
      await api(PATH, { method: 'PUT', body: { id, end: true } });
      await reload(L('已結束代理', 'Delegation ended'));
    } catch (err) {
      toast((err as Error).message);
    }
  }
  async function toggleHistory(id: string) {
    if (history[id]) {
      setHistory(h => ({ ...h, [id]: null }));
      return;
    }
    try {
      const out = await api<{ items: HistoryItem[] }>(`${PATH}/${encodeURIComponent(id)}/history`);
      setHistory(h => ({ ...h, [id]: out.items }));
    } catch (err) {
      toast((err as Error).message);
    }
  }
  const endButton = (row: Delegation) => (
    <button className="btn small" type="button" data-del-end={row.id} onClick={() => void end(row.id)}>
      {row.active ? L('提早結束', 'End early') : L('取消排定', 'Cancel schedule')}
    </button>
  );

  return (
    <div data-my-delegation="">
      {active && (
        <div className="sy-banner">
          <span className="grow">
            {L(
              `目前由 ${active.toName} 代理同意，到 ${formatted(active.until)}。`,
              `${active.toName} is approving on your behalf until ${formatted(active.until)}.`,
            )}
          </span>
          {endButton(active)}
        </div>
      )}
      {(data.incoming ?? []).map(row => (
        <p key={row.id} className="sy-banner">
          {L(
            `你正在代 ${row.ownerName} 同意，到 ${formatted(row.until)}。`,
            `You are approving on behalf of ${row.ownerName} until ${formatted(row.until)}.`,
          )}
        </p>
      ))}
      <DelegationForm
        key={`${editId ?? 'new'}-${version}`}
        data={data}
        draft={draft}
        projName={projName}
        onCancel={() => setEditId(null)}
        onSaved={() => void reload(L('已儲存代理設定', 'Delegation saved'))}
      />
      <section aria-label={L('我的代理', 'My delegations')}>
        <strong>{L('我的代理', 'My delegations')}</strong>
        {rows.length ? (
          <ul className="del-list">
            {rows.map(row => {
              const live = row.active || row.status === 'scheduled';
              const items = history[row.id];
              const tone = row.active ? 'green' : row.status === 'scheduled' ? 'blue' : 'grey';
              return (
                <li key={row.id}>
                  <strong>{row.toName}</strong>{' '}
                  <span className={`pill-tag ${tone}`}>{statusLabel[row.status ?? ''] || ''}</span>
                  <div className="muted small">
                    {row.project ? projName(row.project) : allProjects} ·{' '}
                    {scopeLabels()[row.scope ?? 'standard']} · {formatted(row.from)} – {formatted(row.until)}
                  </div>
                  <div className="row">
                    {live ? (
                      <>
                        <button
                          type="button"
                          className="btn small"
                          data-del-edit={row.id}
                          onClick={() => setEditId(row.id)}
                        >
                          {row.active ? L('修改結束時間', 'Change end time') : L('修改', 'Edit')}
                        </button>
                        {endButton(row)}
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn small"
                        data-del-history={row.id}
                        onClick={() => void toggleHistory(row.id)}
                      >
                        {L(
                          `看紀錄（代按 ${row.approvalCount || 0} 次）`,
                          `History (${row.approvalCount || 0})`,
                        )}
                      </button>
                    )}
                  </div>
                  {items && (
                    <div className="muted small">
                      {items.length
                        ? items.map((item, i) => (
                            <div key={i}>
                              {formatted(item.at)} · {item.title}
                              {item.sha && (
                                <>
                                  {' '}
                                  · <code>{item.sha}</code>
                                </>
                              )}
                            </div>
                          ))
                        : L('沒有代按紀錄。', 'No delegated approvals.')}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="muted small">{L('目前沒有設定代理人。', 'No delegate is set.')}</p>
        )}
      </section>
    </div>
  );
}
