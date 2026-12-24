import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { refreshProjects } from '../../../shared/api/queries';
import { sessionStore, WORKSPACE_KEY } from '../../../shared/auth/store';
import { L, t } from '../../../shared/i18n';
import { useLiveStatus } from '../../../shared/live/live-provider';
import { Modal } from '../../../shared/ui/modal';
import { Select } from '../../../shared/ui/select';
import type { WorkspacesRes } from '../types';

interface RequestItem {
  id?: string;
  requestId?: string;
  name: string;
  status: string;
  reason?: string;
  canWithdraw?: boolean;
  requesterId?: string;
}

export function WorkspacesModal({ onClose, onOpenAdmin }: { onClose: () => void; onOpenAdmin: () => void }) {
  const qc = useQueryClient();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [newWsName, setNewWsName] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');

  const q = useQuery({
    queryKey: ['workspaces', 'modal'],
    queryFn: async () => {
      const [available, policy] = await Promise.all([
        api<WorkspacesRes>('/api/workspaces'),
        api<{ createProjects: string; canManage?: boolean }>('/api/workspace/settings'),
      ]);
      return { available, policy };
    },
  });

  const available = q.data?.available;
  const policy = q.data?.policy;
  const items = available?.items ?? [];
  const currentId = available?.currentWorkspaceId ?? '';
  const current = items.find(w => w.id === currentId);
  const manage = policy?.canManage ?? current?.role === 'admin';
  const targetId = selectedId && items.some(w => w.id === selectedId) ? selectedId : currentId;
  const onlyOne = items.length <= 1;

  function switchWorkspace(id: string) {
    if (!id || id === currentId) return;
    sessionStore.set(WORKSPACE_KEY, id);
    location.assign('/hub');
  }

  async function createWorkspace(e: React.FormEvent) {
    e.preventDefault();
    const name = newWsName.trim();
    if (!name || creating) return;
    setError('');
    setCreating(true);
    try {
      await api('/api/workspaces', { method: 'POST', body: { name } });
      setNewWsName('');
      await qc.invalidateQueries({ queryKey: ['workspaces', 'modal'] });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setCreating(false);
    }
  }

  return (
    <Modal onClose={onClose} title={L('工作區', 'Workspaces')} size="form">
      {q.isLoading ? (
        <p className="muted">{t('載入中…')}</p>
      ) : q.error ? (
        <p className="error">{(q.error as Error).message}</p>
      ) : (
        <div className="stack">
          <div className="stack">
            <span className="field-label">{L('目前工作區', 'Current workspace')}</span>
            <div className="row" style={{ alignItems: 'center', flexWrap: 'nowrap' }}>
              <div className="grow">
                <Select
                  label={L('目前工作區', 'Current workspace')}
                  value={targetId}
                  options={items.map(w => ({
                    value: w.id,
                    label: w.joined === false ? L(`${w.name}（未加入）`, `${w.name} (not joined)`) : w.name,
                    keep: true,
                  }))}
                  onChange={setSelectedId}
                />
              </div>
              <button
                type="button"
                className="btn"
                disabled={onlyOne || !targetId || targetId === currentId}
                data-switch-workspace={targetId}
                onClick={() => switchWorkspace(targetId)}
              >
                {L('切換', 'Switch')}
              </button>
            </div>
            {onlyOne && (
              <p className="muted small">{L('沒有別的可切換', 'No other workspace to switch to')}</p>
            )}
          </div>

          {available?.canCreate && (
            <form className="stack" onSubmit={e => void createWorkspace(e)}>
              <h3>{L('建立工作區', 'Create workspace')}</h3>
              <div className="row">
                <label className="grow">
                  {L('新工作區名稱', 'New workspace name')}
                  <input
                    required
                    placeholder={L('例如：行銷部', 'e.g. Marketing')}
                    value={newWsName}
                    onChange={e => {
                      setNewWsName(e.target.value);
                      if (error) setError('');
                    }}
                  />
                </label>
                <button type="submit" className="btn primary" disabled={creating}>
                  {L('建立', 'Create')}
                </button>
              </div>
              {error && (
                <p className="error" role="alert">
                  {error}
                </p>
              )}
            </form>
          )}

          {manage && (
            <div className="settings-detail" data-workspace-admin-entry="">
              <div>
                <b>{L('要管理這個工作區？', 'Manage this workspace?')}</b>
                <p className="muted small">
                  {L(
                    '成員、邀請、建案政策、附件保存都在管理後台。',
                    'Members, invites, project policy, and retention are in Admin settings.',
                  )}
                </p>
              </div>
              <button type="button" className="btn" data-go-admin="" onClick={onOpenAdmin}>
                {L('前往管理後台 ›', 'Go to Admin settings ›')}
              </button>
            </div>
          )}

          <div className="row end">
            <button type="button" className="btn" onClick={onClose}>
              {t('關閉')}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}

function requestStatus(status: string) {
  return (
    new Map([
      ['pending', L('待審核', 'Pending')],
      ['approved', L('已核准', 'Approved')],
      ['rejected', L('已拒絕', 'Rejected')],
      ['withdrawn', L('已撤回', 'Withdrawn')],
      ['cancelled', L('已取消', 'Cancelled')],
    ]).get(status) ?? status
  );
}

export function ProjectRequestsModal({
  meId,
  initialRequestId,
  mine = false,
  onClose,
}: {
  meId: string;
  initialRequestId?: string;
  mine?: boolean;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [selectedId, setSelectedId] = useState<string | null>(initialRequestId ?? null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const actionInFlight = useRef(false);

  const { sseConnected } = useLiveStatus();
  const listQ = useQuery({
    queryKey: [...keys.projectRequests(), 'history', mine],
    refetchInterval: sseConnected ? 60_000 : 10_000,
    queryFn: () =>
      api<{ items: RequestItem[]; canReview?: boolean }>(
        mine ? '/api/project-creation-requests?scope=mine' : '/api/project-creation-requests',
      ),
  });

  const detailQ = useQuery({
    queryKey: [...keys.projectRequests(), 'detail', selectedId],
    queryFn: () => api<RequestItem>(`/api/project-creation-requests/${encodeURIComponent(selectedId!)}`),
    enabled: !!selectedId,
  });

  function showList() {
    setSelectedId(null);
    setError('');
    setReason('');
  }

  async function act(action: 'approve' | 'reject' | 'withdraw') {
    if (!selectedId || actionInFlight.current) return;
    actionInFlight.current = true;
    setSaving(true);
    setError('');
    try {
      await api(`/api/project-creation-requests/${encodeURIComponent(selectedId)}/${action}`, {
        method: 'POST',
        body: action === 'withdraw' ? {} : { reason: reason.trim() },
      });
      await Promise.all([qc.invalidateQueries({ queryKey: keys.projectRequests() }), refreshProjects(qc)]);
      showList();
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'REQUEST_DECIDED' || err.status === 403)) {
        showList();
        await qc.invalidateQueries({ queryKey: keys.projectRequests() });
      } else {
        setError((err as Error).message);
      }
    } finally {
      actionInFlight.current = false;
      setSaving(false);
    }
  }

  return (
    <Modal onClose={onClose} title={L('建案申請紀錄', 'Project requests')} size="wide">
      {selectedId ? (
        detailQ.isLoading ? (
          <p className="muted">{t('載入中…')}</p>
        ) : detailQ.data ? (
          <div className="stack">
            <h3>{detailQ.data.name}</h3>
            <p>{detailQ.data.reason || ''}</p>
            <b>{requestStatus(detailQ.data.status)}</b>
            {detailQ.data.status === 'pending' && (
              <div className="stack">
                <label>
                  {L('審核說明', 'Review note')}
                  <textarea value={reason} onChange={e => setReason(e.target.value)} />
                </label>
                <div className="row">
                  {listQ.data?.canReview && (
                    <>
                      <button
                        type="button"
                        className="btn primary"
                        value="approve"
                        disabled={saving}
                        onClick={() => void act('approve')}
                      >
                        {L('核准', 'Approve')}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        value="reject"
                        disabled={saving}
                        onClick={() => void act('reject')}
                      >
                        {L('拒絕', 'Reject')}
                      </button>
                    </>
                  )}
                  {(detailQ.data.canWithdraw || detailQ.data.requesterId === meId) && (
                    <button
                      type="button"
                      className="btn"
                      value="withdraw"
                      disabled={saving}
                      onClick={() => void act('withdraw')}
                    >
                      {L('撤回申請', 'Withdraw')}
                    </button>
                  )}
                </div>
              </div>
            )}
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <button type="button" className="btn" disabled={saving} onClick={showList}>
              {L('返回清單', 'Back to list')}
            </button>
          </div>
        ) : (
          <div className="stack">
            {detailQ.error && <p role="alert">{detailQ.error.message}</p>}
            <button type="button" className="btn" onClick={showList}>
              {L('\u8fd4\u56de\u6e05\u55ae', 'Back to list')}
            </button>
          </div>
        )
      ) : (
        <div className="stack">
          {(listQ.data?.items ?? []).length ? (
            listQ.data!.items.map(q => {
              const id = q.id || q.requestId || '';
              return (
                <section key={id} className="settings-detail" data-request-row={id}>
                  <div>
                    <b>{q.name}</b> {requestStatus(q.status)}
                    <p>{q.reason || ''}</p>
                  </div>
                  <button
                    type="button"
                    className="btn small"
                    data-request-details=""
                    onClick={() => setSelectedId(id)}
                  >
                    {L('查看', 'View')}
                  </button>
                </section>
              );
            })
          ) : (
            <p className="muted">{L('目前沒有建案申請', 'No project requests')}</p>
          )}
        </div>
      )}
    </Modal>
  );
}
