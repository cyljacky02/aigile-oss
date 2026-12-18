import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { L, t } from '../../../shared/i18n';
import { confirmDialog } from '../../../shared/ui/confirm';
import { Modal } from '../../../shared/ui/modal';
import { SearchInput } from '../../../shared/ui/search-input';
import { Select } from '../../../shared/ui/select';
import { toast } from '../../../shared/ui/toast';
import type { WorkspacesRes } from '../types';

interface RosterMember {
  participantId: string;
  name: string;
  shortCode?: string;
  status?: string;
  isOnline?: boolean;
  memberType: 'human' | 'ai';
  ownerName?: string;
  workspaceRole?: string;
  platformRole?: string;
}

interface Candidate {
  participantId: string;
  name: string;
  memberType: 'human' | 'ai';
  role?: string;
  shortCode?: string;
}

export function WorkspaceRosterPanel({ meId, onOpenInvites }: { meId: string; onOpenInvites: () => void }) {
  const qc = useQueryClient();
  const [showAdd, setShowAdd] = useState(false);
  const [linkTarget, setLinkTarget] = useState<{ id: string; name: string } | null>(null);

  const wsQ = useQuery({
    queryKey: ['admin', 'workspaces'],
    queryFn: () => api<WorkspacesRes>('/api/workspaces'),
  });
  const rosterQ = useQuery({
    queryKey: ['workspace', 'roster-full'],
    queryFn: () =>
      api<{
        members: RosterMember[];
        can: { assignWorkspaceAdmin?: boolean; assignPlatformAdmin?: boolean; removeMember?: boolean };
      }>('/api/roster'),
  });

  const can = rosterQ.data?.can;
  const hasRosterActions = !!(can?.assignWorkspaceAdmin || can?.assignPlatformAdmin || can?.removeMember);
  const currentWsId = wsQ.data?.currentWorkspaceId || 'default';
  if (!hasRosterActions && currentWsId === 'default') return null;

  async function setRank(id: string, kind: 'workspace-role' | 'platform-role', role: string) {
    try {
      await api(`/api/participants/${encodeURIComponent(id)}/${kind}`, {
        method: 'PUT',
        body: { role },
      });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['workspace', 'roster-full'] }),
        qc.invalidateQueries({ queryKey: keys.participants() }),
        qc.invalidateQueries({ queryKey: keys.projects() }),
      ]);
      toast(L('已更新權限', 'Role updated'));
    } catch (err) {
      toast((err as Error).message);
    }
  }

  async function removeMember(m: RosterMember) {
    const ok = await confirmDialog({
      title: L('移出工作區？', 'Remove from workspace?'),
      message: m.name,
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/participants/${encodeURIComponent(m.participantId)}/remove`, {
        method: 'POST',
        body: {},
      });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['workspace', 'roster-full'] }),
        qc.invalidateQueries({ queryKey: keys.participants() }),
      ]);
      toast(L(`已將 ${m.name} 移出工作區`, `Removed ${m.name} from workspace`));
    } catch (err) {
      toast((err as Error).message);
    }
  }

  const members = rosterQ.data?.members ?? [];

  return (
    <section className="ws-roster-panel" data-workspace-roster-panel="">
      <div className="ws-roster-head">
        <div className="ws-roster-title">
          <h3>{L('工作區成員與角色', 'Workspace members & roles')}</h3>
          <p className="muted small">
            {L(
              '工作區角色、平台管理員、移出、連結公司身分都在這裡；加人改從清單選。',
              'Workspace role, platform admin, removal, and company identity link are managed here.',
            )}
          </p>
        </div>
        <div className="ws-roster-head-actions">
          <button
            type="button"
            className="btn primary small"
            data-open-ws-add-member=""
            onClick={() => setShowAdd(true)}
          >
            {L('＋ 加入成員', '+ Add members')}
          </button>
          <button type="button" className="btn small" onClick={onOpenInvites}>
            {L('邀請新的人 ›', 'Invite someone new ›')}
          </button>
        </div>
      </div>

      {rosterQ.isLoading ? (
        <p className="muted">{t('載入中…')}</p>
      ) : (
        <div className="ws-roster-list">
          {members
            .filter(m => m.memberType === 'human')
            .map(m => (
              <div key={m.participantId} className="ws-roster-row" data-ws-roster-person={m.participantId}>
                <div className="ws-roster-who">
                  <b>{m.name}</b> {m.shortCode && <small className="muted">{m.shortCode}</small>}
                  <small className="muted">
                    {m.status === 'active' ? L('已啟用', 'Active') : m.status || ''}
                    {typeof m.isOnline === 'boolean' &&
                      ` · ${m.isOnline ? L('在線', 'Online') : L('離線', 'Offline')}`}
                  </small>
                </div>
                <div className="ws-roster-actions">
                  {can?.assignWorkspaceAdmin && (
                    <span data-rank="workspaceRole">
                      <Select
                        label={L('工作區角色', 'Workspace role')}
                        value={m.workspaceRole || 'member'}
                        options={[
                          { value: 'member', label: L('成員', 'Member'), keep: true },
                          { value: 'admin', label: L('管理員', 'Admin'), keep: true },
                        ]}
                        onChange={v => void setRank(m.participantId, 'workspace-role', v)}
                      />
                    </span>
                  )}
                  {can?.assignPlatformAdmin && (
                    <Select
                      label={L('平台角色', 'Platform role')}
                      value={m.platformRole || 'none'}
                      options={[
                        { value: 'none', label: L('無', 'None'), keep: true },
                        { value: 'admin', label: L('管理員', 'Admin'), keep: true },
                      ]}
                      onChange={v => void setRank(m.participantId, 'platform-role', v)}
                    />
                  )}
                  {can?.assignPlatformAdmin && (
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => setLinkTarget({ id: m.participantId, name: m.name })}
                    >
                      {L('連結公司身分', 'Link company identity')}
                    </button>
                  )}
                  {can?.removeMember && m.participantId !== meId && (
                    <button type="button" className="btn small" onClick={() => void removeMember(m)}>
                      {L('移出…', 'Remove…')}
                    </button>
                  )}
                </div>
              </div>
            ))}
        </div>
      )}

      {showAdd && (
        <AddWorkspaceMembersModal
          workspaceId={currentWsId}
          onClose={() => setShowAdd(false)}
          onOpenInvites={() => {
            setShowAdd(false);
            onOpenInvites();
          }}
        />
      )}
      {linkTarget && (
        <DirectoryLinkModal
          participantId={linkTarget.id}
          name={linkTarget.name}
          onClose={() => setLinkTarget(null)}
        />
      )}
    </section>
  );
}

function AddWorkspaceMembersModal({
  workspaceId,
  onClose,
  onOpenInvites,
}: {
  workspaceId: string;
  onClose: () => void;
  onOpenInvites: () => void;
}) {
  const qc = useQueryClient();
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [saving, setSaving] = useState(false);

  const candQ = useQuery({
    queryKey: ['workspace', 'member-candidates', workspaceId],
    queryFn: () =>
      api<{ items: Candidate[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/member-candidates`),
  });

  const kw = query.trim().toLowerCase();
  const items = (candQ.data?.items ?? []).filter(
    c =>
      !kw ||
      c.name.toLowerCase().includes(kw) ||
      (c.shortCode ?? '').toLowerCase().includes(kw) ||
      (c.role ?? '').toLowerCase().includes(kw),
  );

  function toggle(id: string) {
    setPicked(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function submit() {
    if (!picked.size || saving) return;
    setSaving(true);
    try {
      for (const participantId of picked) {
        await api(`/api/workspaces/${encodeURIComponent(workspaceId)}/members`, {
          method: 'POST',
          body: { participantId },
        });
      }
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['workspace', 'roster-full'] }),
        qc.invalidateQueries({ queryKey: ['workspace', 'member-candidates', workspaceId] }),
        qc.invalidateQueries({ queryKey: keys.participants() }),
      ]);
      toast(L(`已加入 ${picked.size} 位成員`, `Added ${picked.size} members`));
      onClose();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal onClose={onClose} title={L('加入成員', 'Add members')} size="form">
      <div className="stack">
        <SearchInput
          value={query}
          onValue={setQuery}
          placeholder={L('找帳號名稱', 'Search accounts')}
          aria-label={L('找帳號名稱', 'Search accounts')}
        />
        {candQ.isLoading ? (
          <p className="muted">{t('載入中…')}</p>
        ) : candQ.isError ? (
          <p className="error">{(candQ.error as Error).message}</p>
        ) : items.length ? (
          <div className="stack" data-ws-candidate-list="">
            {items.map(c => (
              <label key={c.participantId} className="check" data-ws-candidate={c.participantId}>
                <input
                  type="checkbox"
                  checked={picked.has(c.participantId)}
                  onChange={() => toggle(c.participantId)}
                />
                <span className="grow">
                  <b>{c.name}</b> {c.shortCode && <small className="muted">{c.shortCode}</small>}
                  {c.role && <small className="muted"> · {c.role}</small>}
                </span>
              </label>
            ))}
          </div>
        ) : (
          <p className="muted">{L('目前沒有可加入的帳號。', 'No available accounts to add.')}</p>
        )}
        <p className="muted small">
          {L(
            '只列「不在這個工作區」的帳號；要邀請新的人，按「邀請新的人」。',
            'Only accounts not in this workspace are listed. To invite someone new, click "Invite someone new".',
          )}{' '}
          <button type="button" className="btn-link" onClick={onOpenInvites}>
            {L('邀請新的人 ›', 'Invite someone new ›')}
          </button>
        </p>
        <div className="row end">
          <button type="button" className="btn" onClick={onClose}>
            {t('取消')}
          </button>
          <button
            type="button"
            className="btn primary"
            data-ws-add-confirm=""
            disabled={!picked.size || saving}
            onClick={() => void submit()}
          >
            {L(`加入 ${picked.size} 位`, `Add ${picked.size}`)}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function DirectoryLinkModal({
  participantId,
  name,
  onClose,
}: {
  participantId: string;
  name: string;
  onClose: () => void;
}) {
  const [login, setLogin] = useState('');
  const [found, setFound] = useState<{ id: string; displayName: string } | null>(null);
  const [error, setError] = useState('');

  async function search(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setFound(null);
    try {
      const id = await api<{ id: string; displayName: string }>(
        '/api/platform/directory-identity?login=' + encodeURIComponent(login.trim()),
      );
      setFound(id);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function confirmLink() {
    if (!found) return;
    try {
      await api(`/api/participants/${encodeURIComponent(participantId)}/directory-identity`, {
        method: 'PUT',
        body: { directoryId: found.id },
      });
      toast(L('已連結公司身分', 'Company identity linked'));
      onClose();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <Modal onClose={onClose} title={L('連結公司身分', 'Link company identity')}>
      <div className="stack">
        <p>{name}</p>
        <form className="stack" onSubmit={e => void search(e)}>
          <label>
            {L('公司登入名稱', 'Company sign-in name')}
            <input
              maxLength={256}
              required
              value={login}
              onChange={e => {
                setLogin(e.target.value);
                setFound(null);
                setError('');
              }}
            />
          </label>
          <button type="submit" className="btn">
            {L('查詢身分', 'Find identity')}
          </button>
        </form>
        {found && (
          <div>
            <p>
              {found.displayName} · {found.id}
            </p>
            <button type="button" className="btn primary" onClick={() => void confirmLink()}>
              {L('確認連結', 'Confirm link')}
            </button>
          </div>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}
