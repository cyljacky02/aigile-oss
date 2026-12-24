// 成員與角色（openMemberRoles / editProjRole）及加入申請（openJoinList / openJoinReview）
import { useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { refreshProjects } from '../../../shared/api/queries';
import { L, t } from '../../../shared/i18n';
import { Modal } from '../../../shared/ui/modal';
import { Select } from '../../../shared/ui/select';
import { toast } from '../../../shared/ui/toast';
import { useJoinRequests, useJoinableProjects, useMemberIntros, useUpdateMemberIntro } from '../queries';
import type { JoinRequestItem, MemberIntro, RoleTemplateDef } from '../types';

export function MemberRolesPanel({ project, canEdit }: { project: string; canEdit: boolean }) {
  const { data, isLoading, error } = useMemberIntros(project);
  const updateIntro = useUpdateMemberIntro(project);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [roleVal, setRoleVal] = useState('');
  const [respVal, setRespVal] = useState('');

  if (isLoading) return <p className="muted">{t('載入中…')}</p>;
  if (error) return <p className="error">{(error as Error).message}</p>;

  const humans = (data?.members ?? []).filter(m => m.kind === 'human');

  function startEdit(m: MemberIntro) {
    setEditingId(m.id);
    setRoleVal(m.role ?? '');
    setRespVal(m.responsibility ?? '');
  }

  async function save(m: MemberIntro) {
    await updateIntro.mutateAsync({ id: m.id, role: roleVal, responsibility: respVal });
    toast(L('已儲存', 'Saved'));
    setEditingId(null);
  }

  return (
    <div className="stack" data-role-list="" data-testid="member-roles-panel">
      <p className="role-editors muted small">
        {L('能改：管理員、專案負責人', 'Can edit: administrator or project lead')}
        {(data?.leaderNames?.length ?? 0) > 0 ? `（${data!.leaderNames.join('、')}）` : ''}
      </p>
      <div className="role-list-head">
        <b>{L('成員', 'Member')}</b>
        <b>{L('角色', 'Role')}</b>
        <b>{L('在這個專案負責什麼', 'Responsible for in this project')}</b>
      </div>
      {humans.map(m => (
        <section key={m.id} className="intro-member">
          <div className="role-row">
            <b>{m.name}</b>
            <span>{m.role ? <span className="pill-tag blue">{m.role}</span> : '—'}</span>
            <span className={m.responsibility ? '' : 'muted'}>{m.responsibility || '—'}</span>
            {m.canEdit && canEdit && editingId !== m.id && (
              <button type="button" className="btn small" onClick={() => startEdit(m)}>
                {L('編輯', 'Edit')}
              </button>
            )}
          </div>
          {m.updatedAt && m.updatedByOther && (
            <small className="muted" data-role-history>
              {m.updatedAt.slice(5, 10).replace('-', '/')}{' '}
              {L(`由 ${m.updatedBy || '—'} 修改`, `edited by ${m.updatedBy || '—'}`)}
            </small>
          )}
          {editingId === m.id && (
            <form
              className="stack"
              onSubmit={e => {
                e.preventDefault();
                void save(m);
              }}
            >
              <label>
                {L('角色', 'Role')}
                <input maxLength={10} value={roleVal} onChange={e => setRoleVal(e.target.value)} />
              </label>
              <label>
                {L('在這個專案負責什麼', 'Responsibilities')}
                <textarea rows={2} value={respVal} onChange={e => setRespVal(e.target.value)} />
              </label>
              <div className="row">
                <button type="submit" className="btn primary small" disabled={updateIntro.isPending}>
                  {L('儲存', 'Save')}
                </button>
                <button type="button" className="btn small" onClick={() => setEditingId(null)}>
                  {t('取消')}
                </button>
              </div>
            </form>
          )}
        </section>
      ))}
    </div>
  );
}

export function EditProjRoleModal({
  project,
  roleDef,
  onClose,
}: {
  project: string;
  roleDef: RoleTemplateDef;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [role, setRole] = useState(roleDef.role);
  const [duties, setDuties] = useState(roleDef.duties);
  const [style, setStyle] = useState(roleDef.style);
  const [autonomy, setAutonomy] = useState(roleDef.autonomy);
  const [mustConfirm, setMustConfirm] = useState(roleDef.mustConfirm);
  const [handoff, setHandoff] = useState(roleDef.handoff);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api(`/api/projects/${encodeURIComponent(project)}/roles/${encodeURIComponent(roleDef.key)}`, {
        method: 'PUT',
        body: { role: role.trim(), duties, style, autonomy, mustConfirm, handoff },
      });
      void queryClient.invalidateQueries({ queryKey: keys.projects() });
      toast(L('已儲存角色', 'Role saved'));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={`${L('編輯角色', 'Edit role')} · ${roleDef.role}（${roleDef.key}）`}
      size="form"
      onClose={onClose}
      foot={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t('取消')}
          </button>
          <button type="submit" form="pr-form" className="btn primary" disabled={busy}>
            {t('儲存')}
          </button>
        </>
      }
    >
      <form id="pr-form" className="stack" onSubmit={e => void handleSubmit(e)}>
        <label>
          {L('名稱', 'Name')}
          <input required maxLength={10} value={role} onChange={e => setRole(e.target.value)} />
        </label>
        <label>
          {t('主要職責')}
          <textarea
            rows={2}
            required
            maxLength={1000}
            value={duties}
            onChange={e => setDuties(e.target.value)}
          />
        </label>
        <label>
          {t('溝通風格')}
          <textarea
            rows={2}
            required
            maxLength={1000}
            value={style}
            onChange={e => setStyle(e.target.value)}
          />
        </label>
        <label>
          {t('可自主處理')}
          <textarea
            rows={2}
            required
            maxLength={1000}
            value={autonomy}
            onChange={e => setAutonomy(e.target.value)}
          />
        </label>
        <label>
          {t('必須確認')}
          <textarea
            rows={2}
            required
            maxLength={1000}
            value={mustConfirm}
            onChange={e => setMustConfirm(e.target.value)}
          />
        </label>
        <label>
          {t('完成與交接')}
          <textarea
            rows={2}
            required
            maxLength={1000}
            value={handoff}
            onChange={e => setHandoff(e.target.value)}
          />
        </label>
        {error && <p className="error small">{error}</p>}
      </form>
    </Modal>
  );
}

export function JoinListModal({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const { data: items = [], isLoading } = useJoinableProjects();
  const [formFor, setFormFor] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  async function joinOpen(projectId: string) {
    setBusyId(projectId);
    try {
      await api(`/api/projects/${encodeURIComponent(projectId)}/join`, { method: 'POST' });
      void refreshProjects(queryClient);
      void queryClient.invalidateQueries({ queryKey: ['joinable-projects'] });
      toast(L('已加入專案', 'Joined project'));
      onClose();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function submitApply(e: FormEvent, projectId: string) {
    e.preventDefault();
    setBusyId(projectId);
    try {
      await api(`/api/projects/${encodeURIComponent(projectId)}/join-requests`, {
        method: 'POST',
        body: { note: note.trim() },
      });
      void queryClient.invalidateQueries({ queryKey: ['joinable-projects'] });
      setFormFor(null);
      setNote('');
      toast(L('已送出申請', 'Request sent'));
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <Modal
      title={L('申請加入專案', 'Request to join a project')}
      size="narrow"
      onClose={onClose}
      foot={
        <button type="button" className="btn" onClick={onClose}>
          {t('關閉')}
        </button>
      }
    >
      <div className="jl stack" data-testid="join-list-modal">
        {isLoading && <p className="muted small">{t('載入中…')}</p>}
        {!isLoading && items.length === 0 && (
          <p className="muted">{L('目前沒有開放申請的專案。', 'No projects open to join requests.')}</p>
        )}
        {items.map(p => (
          <div key={p.id} className="stack">
            <div className="jl-row">
              <div className="jl-main">
                <b>{p.name}</b>
                <div className="muted small">
                  {p.memberCount ?? 0} {L('位成員', 'members')}
                </div>
              </div>
              {p.status === 'pending' ? (
                <span className="pill-tag yellow">{L('審核中', 'Pending')}</span>
              ) : p.visibility === 'open' ? (
                <button
                  type="button"
                  className="btn primary small"
                  disabled={busyId === p.id}
                  onClick={() => void joinOpen(p.id)}
                >
                  {L('加入', 'Join')}
                </button>
              ) : (
                <button type="button" className="btn primary small" onClick={() => setFormFor(p.id)}>
                  {L('申請', 'Request')}
                </button>
              )}
            </div>
            {formFor === p.id && (
              <form className="jl-form stack" onSubmit={e => void submitApply(e, p.id)}>
                <textarea
                  maxLength={200}
                  rows={2}
                  placeholder={L('想做什麼（選填）', 'What you want to help with (optional)')}
                  value={note}
                  onChange={e => setNote(e.target.value)}
                />
                <div className="row">
                  <button type="button" className="btn small" onClick={() => setFormFor(null)}>
                    {t('取消')}
                  </button>
                  <button type="submit" className="btn primary small" disabled={busyId === p.id}>
                    {L('送出申請', 'Submit')}
                  </button>
                </div>
              </form>
            )}
          </div>
        ))}
      </div>
    </Modal>
  );
}

export function JoinReviewModal({ project = '', onClose }: { project?: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const { data: items = [], isLoading } = useJoinRequests(project);
  const [roles, setRoles] = useState<Record<string, string>>({});
  const [readOnlyMap, setReadOnlyMap] = useState<Record<string, string>>({});
  const [rejectTarget, setRejectTarget] = useState<JoinRequestItem | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  async function approve(item: JoinRequestItem) {
    setBusyId(item.id);
    try {
      await api(`/api/join-requests/${encodeURIComponent(item.id)}/approve`, {
        method: 'POST',
        body: { role: roles[item.id] ?? item.role ?? '', readOnly: readOnlyMap[item.id] === '1' },
      });
      toast(L(`已核准 ${item.name}`, `Approved ${item.name}`));
      void queryClient.invalidateQueries({ queryKey: keys.joinRequests() });
      void queryClient.invalidateQueries({ queryKey: keys.participants() });
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function submitReject(e: FormEvent) {
    e.preventDefault();
    if (!rejectTarget || !rejectReason.trim()) return;
    setBusyId(rejectTarget.id);
    try {
      await api(`/api/join-requests/${encodeURIComponent(rejectTarget.id)}/reject`, {
        method: 'POST',
        body: { reason: rejectReason.trim() },
      });
      toast(L(`已拒絕 ${rejectTarget.name}`, `Rejected ${rejectTarget.name}`));
      setRejectTarget(null);
      setRejectReason('');
      void queryClient.invalidateQueries({ queryKey: keys.joinRequests() });
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <Modal
      title={L('待審申請', 'Pending requests')}
      size="form"
      onClose={onClose}
      foot={
        <button type="button" className="btn" onClick={onClose}>
          {t('關閉')}
        </button>
      }
    >
      <div className="jr stack" data-testid="join-review-modal">
        {isLoading && <p className="muted small">{t('載入中…')}</p>}
        {!isLoading && items.length === 0 && (
          <p className="muted">{L('沒有待審的申請。', 'No pending requests.')}</p>
        )}
        {items.map(item => (
          <div key={item.id} className="jr-row stack">
            <div>
              <b>{item.name}</b> <span className="muted small">{item.projectName}</span>
            </div>
            {item.note && <div className="jr-note">「{item.note}」</div>}
            <div className="jr-acts row">
              <Select
                label={L('權限', 'Access')}
                value={readOnlyMap[item.id] ?? ''}
                options={[
                  { value: '', label: L('一般（可以發文、改卡片）', 'Standard'), keep: true },
                  { value: '1', label: L('唯讀（只能看）', 'Read-only'), keep: true },
                ]}
                onChange={v => setReadOnlyMap(prev => ({ ...prev, [item.id]: v }))}
              />
              <input
                placeholder={L('角色（選填）', 'Role (optional)')}
                value={roles[item.id] ?? item.role ?? ''}
                onChange={e => setRoles(prev => ({ ...prev, [item.id]: e.target.value }))}
              />
              <button
                type="button"
                className="btn small danger-outline"
                disabled={busyId === item.id}
                onClick={() => setRejectTarget(item)}
              >
                {L('拒絕', 'Reject')}
              </button>
              <button
                type="button"
                className="btn small primary"
                disabled={busyId === item.id}
                onClick={() => void approve(item)}
              >
                {L('核准加入', 'Approve')}
              </button>
            </div>
          </div>
        ))}

        {rejectTarget && (
          <form className="stack" onSubmit={e => void submitReject(e)}>
            <label>
              {L(`拒絕 ${rejectTarget.name} 的原因`, `Reason for rejecting ${rejectTarget.name}`)}
              <textarea
                required
                rows={2}
                maxLength={200}
                value={rejectReason}
                onChange={e => setRejectReason(e.target.value)}
              />
            </label>
            <div className="row">
              <button type="button" className="btn small" onClick={() => setRejectTarget(null)}>
                {t('取消')}
              </button>
              <button type="submit" className="btn small danger" disabled={busyId === rejectTarget.id}>
                {L('確認拒絕', 'Confirm reject')}
              </button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}
