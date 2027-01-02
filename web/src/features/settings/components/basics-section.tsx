import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { refreshProjects } from '../../../shared/api/queries';
import type { ProjectList } from '../../../shared/api/types';
import { L, t } from '../../../shared/i18n';
import { confirmDialog } from '../../../shared/ui/confirm';
import { Modal } from '../../../shared/ui/modal';
import { Select } from '../../../shared/ui/select';
import { toast } from '../../../shared/ui/toast';
import './basics-section.css';

export interface ProjectBasicsInfo {
  id: string;
  name: string;
  slug?: string;
  description?: string;
  visibility?: 'open' | 'review' | 'private';
  canManage?: boolean;
}

interface StatusItem {
  id: string;
  name: string;
  category: string;
  color?: string | null;
}

interface StatusesRes {
  items: StatusItem[];
  categories: string[];
  colors: string[];
  canManage?: boolean;
  limits?: { max?: number };
}

interface ProjectMemberItem {
  participantId: string;
  name: string;
  title?: string;
  role: string;
  memberType: 'human' | 'ai';
}

interface ProjectMembersRes {
  members: ProjectMemberItem[];
  canManage?: boolean;
}

interface RosterMember {
  participantId: string;
  name: string;
  memberType: 'human' | 'ai';
}

const VIS_OPTS = [
  { value: 'open', label: '開放', keep: false },
  { value: 'review', label: '審核', keep: false },
  { value: 'private', label: '私人', keep: false },
];

function roleLabel(role: string) {
  if (role === 'admin') return L('管理員', 'Admin');
  if (role === 'member') return L('成員', 'Member');
  if (role === 'viewer') return L('唯讀', 'Viewer');
  return role;
}

/** AI 只能是成員：不能當專案管理員，唯讀沿用所屬人類（伺服器對 AI 只收 member） */
const roleOptions = (human: boolean) =>
  (human ? ['admin', 'member', 'viewer'] : ['member']).map(v => (
    <option key={v} value={v}>
      {roleLabel(v)}
    </option>
  ));

function ProjectAccessModal({ project, onClose }: { project: ProjectBasicsInfo; onClose: () => void }) {
  const qc = useQueryClient();
  const memQ = useQuery({
    queryKey: [...keys.projects(), project.id, 'members-access'],
    queryFn: () => api<ProjectMembersRes>(`/api/projects/${encodeURIComponent(project.id)}/members`),
  });
  const rosterQ = useQuery({
    queryKey: [...keys.participants(), 'roster'],
    queryFn: () => api<{ members: RosterMember[] }>('/api/roster'),
  });
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [addRole, setAddRole] = useState('member');
  const [busy, setBusy] = useState(false);

  const info = memQ.data;
  const members = info?.members ?? [];
  const manage = info?.canManage === true;
  const candidates = (rosterQ.data?.members ?? []).filter(
    r => !members.some(m => m.participantId === r.participantId),
  );

  async function changeVisibility(visibility: string) {
    setBusy(true);
    try {
      await api(`/api/projects/${encodeURIComponent(project.id)}/visibility`, {
        method: 'PUT',
        body: { visibility },
      });
      await qc.invalidateQueries({ queryKey: keys.projects() });
      toast(L('已儲存', 'Saved'));
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function editMember(id: string, remove: boolean, nextRole?: string) {
    const path = `/api/projects/${encodeURIComponent(project.id)}/members/${encodeURIComponent(id)}`;
    const method = remove ? 'DELETE' : 'PUT';
    const body = remove ? {} : { role: nextRole };
    setBusy(true);
    try {
      const preview = await api<{ returnedCards?: unknown; ais?: unknown }>(path, {
        method,
        body: { ...body, dryRun: true },
      });
      const count = (v: unknown) => (Array.isArray(v) ? v.length : Number(v) || 0);
      const message = L(
        `退回的卡片：${count(preview.returnedCards)}。受影響的 AI：${count(preview.ais)}。`,
        `Cards returned: ${count(preview.returnedCards)}. Affected AIs: ${count(preview.ais)}.`,
      );
      const ok = await confirmDialog({
        title: remove
          ? L('移除專案成員？', 'Remove project member?')
          : L('變更專案角色？', 'Change project role?'),
        message,
        danger: remove,
      });
      if (!ok) return;
      await api(path, { method, body });
      await Promise.all([
        qc.invalidateQueries({ queryKey: [...keys.projects(), project.id, 'members-access'] }),
        refreshProjects(qc),
      ]);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function addSelected(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedIds.length) return;
    setBusy(true);
    try {
      await api(`/api/projects/${encodeURIComponent(project.id)}/members`, {
        method: 'POST',
        body: { participantIds: selectedIds, role: shownAddRole },
      });
      setSelectedIds([]);
      await Promise.all([
        qc.invalidateQueries({ queryKey: [...keys.projects(), project.id, 'members-access'] }),
        refreshProjects(qc),
      ]);
      toast(L('已加入專案', 'Added to project'));
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const hasAiSelected = selectedIds.some(
    id => candidates.find(c => c.participantId === id)?.memberType !== 'human',
  );
  const shownAddRole = hasAiSelected && addRole === 'admin' ? 'member' : addRole;

  return (
    <Modal onClose={onClose} title={L('專案成員與可見度', 'Project members and visibility')} size="wide">
      {memQ.isLoading || rosterQ.isLoading ? (
        <p className="muted">{t('載入中…')}</p>
      ) : (
        <div className="stack">
          <label>
            {L('專案可見度', 'Project visibility')}
            <select
              data-visibility=""
              value={project.visibility ?? 'open'}
              disabled={!project.canManage || busy}
              onChange={e => void changeVisibility(e.target.value)}
            >
              {VIS_OPTS.map(o => (
                <option key={o.value} value={o.value}>
                  {t(o.label)}
                </option>
              ))}
            </select>
            {project.visibility === 'private' && (
              <span className="field-hint" data-testid="private-note">
                {L(
                  '私人：一般成員看不到，也不能申請加入。工作區與平台管理員可以存取。',
                  'Private: ordinary members cannot see it or ask to join. Workspace and platform admins have access.',
                )}
              </span>
            )}
          </label>
          {members.map(m => (
            <div key={m.participantId} className="settings-detail" data-member-id={m.participantId}>
              <b>{m.name}</b>
              <span>{m.title || ''}</span>
              {manage ? (
                <>
                  <select
                    aria-label={L('專案角色', 'Project role')}
                    data-member-role=""
                    value={m.role}
                    disabled={busy}
                    onChange={e => void editMember(m.participantId, false, e.target.value)}
                  >
                    {roleOptions(m.memberType === 'human')}
                  </select>
                  <button
                    type="button"
                    className="btn small danger-outline"
                    data-remove-member=""
                    disabled={busy}
                    onClick={() => void editMember(m.participantId, true)}
                  >
                    {L('移除', 'Remove')}
                  </button>
                </>
              ) : (
                <span>{roleLabel(m.role)}</span>
              )}
            </div>
          ))}
          {manage && candidates.length > 0 && (
            <form className="stack" data-add-members="" onSubmit={e => void addSelected(e)}>
              <label>
                {L('新增成員', 'Add members')}
                <select
                  name="people"
                  multiple
                  required
                  value={selectedIds}
                  onChange={e => setSelectedIds([...e.target.selectedOptions].map(o => o.value))}
                >
                  {candidates.map(c => (
                    <option key={c.participantId} value={c.participantId}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {L('專案角色', 'Project role')}
                <select name="role" value={shownAddRole} onChange={e => setAddRole(e.target.value)}>
                  {roleOptions(!hasAiSelected)}
                </select>
              </label>
              <button type="submit" className="btn primary" disabled={busy}>
                {L('加入專案', 'Add to project')}
              </button>
            </form>
          )}
        </div>
      )}
    </Modal>
  );
}

function ProjectColumnsModal({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const qc = useQueryClient();
  const base = `/api/projects/${encodeURIComponent(projectId)}/statuses`;
  const q = useQuery({
    queryKey: [...keys.projects(), projectId, 'statuses'],
    queryFn: () => api<StatusesRes>(base),
  });
  const [orderIds, setOrderIds] = useState<string[] | null>(null);
  const [editing, setEditing] = useState<StatusItem | 'new' | null>(null);
  const [colName, setColName] = useState('');
  const [colCat, setColCat] = useState('待處理');
  const [colColor, setColColor] = useState('');
  const [deleting, setDeleting] = useState<StatusItem | null>(null);
  const [moveTo, setMoveTo] = useState('');
  const [busy, setBusy] = useState(false);

  const cfg = q.data;
  const editable = cfg?.canManage === true;
  const items = orderIds
    ? orderIds.map(id => cfg?.items.find(x => x.id === id)).filter((x): x is StatusItem => !!x)
    : (cfg?.items ?? []);

  async function write(path: string, method: string, body: unknown) {
    setBusy(true);
    try {
      await api(base + path, { method, body });
      setOrderIds(null);
      setEditing(null);
      setDeleting(null);
      await qc.invalidateQueries({ queryKey: [...keys.projects(), projectId, 'statuses'] });
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function move(idx: number, target: number) {
    const ids = items.map(x => x.id);
    if (idx < 0 || target === idx || target < 0 || target >= ids.length) return;
    const [moved] = ids.splice(idx, 1);
    ids.splice(target, 0, moved!);
    setOrderIds(ids);
  }

  function openEditor(col: StatusItem | 'new') {
    setDeleting(null);
    setEditing(col);
    if (col === 'new') {
      setColName('');
      setColCat(cfg?.categories[0] ?? '待處理');
      setColColor('');
    } else {
      setColName(col.name);
      setColCat(col.category);
      setColColor(col.color || '');
    }
  }

  return (
    <Modal onClose={onClose} title={L('看板欄位', 'Board columns')} size="form">
      {q.isLoading ? (
        <p className="muted">{t('載入中…')}</p>
      ) : !cfg ? (
        <p className="error">{(q.error as Error)?.message}</p>
      ) : (
        <div className="stack">
          {items.map((c, idx) => (
            <div
              key={c.id}
              className="settings-detail"
              data-column-row
              data-sid={c.id}
              onDragOver={event => {
                if (editable && !busy && event.dataTransfer.types.includes('application/x-aigile-column')) {
                  event.preventDefault();
                }
              }}
              onDrop={event => {
                const source = event.dataTransfer.getData('application/x-aigile-column');
                if (!editable || busy || !source) return;
                event.preventDefault();
                move(
                  items.findIndex(item => String(item.id) === source),
                  idx,
                );
              }}
            >
              <span>
                <b>{c.name}</b> · {c.category} {c.color || ''}
              </span>
              {editable && (
                <span className="row">
                  <span
                    className="repo-grip"
                    data-column-grip
                    draggable={!busy}
                    aria-hidden="true"
                    title={L('拖曳排序', 'Drag to reorder')}
                    onDragStart={event => {
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData('application/x-aigile-column', c.id);
                    }}
                  >
                    ↕
                  </span>
                  <button
                    type="button"
                    className="btn small"
                    data-move-up
                    disabled={idx === 0 || busy}
                    onClick={() => move(idx, idx - 1)}
                  >
                    {L('上移', 'Move up')}
                  </button>
                  <button
                    type="button"
                    className="btn small"
                    data-move-down
                    disabled={idx === items.length - 1 || busy}
                    onClick={() => move(idx, idx + 1)}
                  >
                    {L('下移', 'Move down')}
                  </button>
                  <button type="button" className="btn small" onClick={() => openEditor(c)}>
                    {t('編輯')}
                  </button>
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => {
                      setEditing(null);
                      setDeleting(c);
                      const alt = cfg.items.find(x => x.category === c.category && x.id !== c.id);
                      setMoveTo(alt?.id || '');
                    }}
                  >
                    {t('刪除')}
                  </button>
                </span>
              )}
            </div>
          ))}
          {editable && (
            <div className="row">
              <button
                type="button"
                className="btn"
                disabled={items.length >= (cfg.limits?.max ?? 12) || busy}
                onClick={() => openEditor('new')}
              >
                {L('新增欄位', 'Add column')}
              </button>
              <button
                type="button"
                className="btn primary"
                data-save-order
                disabled={!orderIds || busy}
                onClick={() => void write('/order', 'PUT', { ids: items.map(x => x.id) })}
              >
                {L('儲存順序', 'Save order')}
              </button>
            </div>
          )}
          {editing && (
            <form
              className="stack"
              onSubmit={e => {
                e.preventDefault();
                const body = { name: colName.trim(), category: colCat, color: colColor || null };
                if (editing === 'new') void write('', 'POST', body);
                else void write('/' + encodeURIComponent(editing.id), 'PATCH', body);
              }}
            >
              <label>
                {L('欄位名稱', 'Column name')}
                <input maxLength={20} required value={colName} onChange={e => setColName(e.target.value)} />
              </label>
              <div className="field">
                <span className="field-label">{L('狀態類別', 'Status category')}</span>
                <Select
                  label={L('狀態類別', 'Status category')}
                  value={colCat}
                  disabled={editing !== 'new'}
                  options={cfg.categories.map(c => ({ value: c, label: c, keep: true }))}
                  onChange={setColCat}
                />
              </div>
              <div className="field">
                <span className="field-label">{L('顏色', 'Color')}</span>
                <Select
                  label={L('顏色', 'Color')}
                  value={colColor}
                  options={[
                    { value: '', label: L('預設', 'Default'), keep: true },
                    ...cfg.colors.map(c => ({ value: c, label: c, keep: true })),
                  ]}
                  onChange={setColColor}
                />
              </div>
              <button type="submit" className="btn primary" disabled={busy}>
                {L('儲存欄位', 'Save column')}
              </button>
            </form>
          )}
          {deleting && (
            <form
              className="stack"
              onSubmit={e => {
                e.preventDefault();
                void write('/' + encodeURIComponent(deleting.id), 'DELETE', moveTo ? { moveTo } : {});
              }}
            >
              <b>
                {L('刪除欄位', 'Delete column')} · {deleting.name}
              </b>
              {cfg.items.some(x => x.category === deleting.category && x.id !== deleting.id) && (
                <div className="field">
                  <span className="field-label">{L('將卡片移到', 'Move cards to')}</span>
                  <Select
                    label={L('將卡片移到', 'Move cards to')}
                    value={moveTo}
                    options={cfg.items
                      .filter(x => x.category === deleting.category && x.id !== deleting.id)
                      .map(x => ({ value: x.id, label: x.name, keep: true }))}
                    onChange={setMoveTo}
                  />
                </div>
              )}
              <button type="submit" className="btn danger" disabled={busy}>
                {L('確認刪除', 'Confirm deletion')}
              </button>
            </form>
          )}
        </div>
      )}
    </Modal>
  );
}

export function SettingsBasicsSection({
  project,
  editable,
  onOpenRecovery,
  onDirtyChange,
}: {
  project: ProjectBasicsInfo;
  editable: boolean;
  onOpenRecovery?: (projectId: string) => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description || '');
  const [saving, setSaving] = useState(false);
  const [showAccess, setShowAccess] = useState(false);
  const [showColumns, setShowColumns] = useState(false);

  const changes = Number(name !== project.name) + Number(description !== (project.description || ''));
  const dirty = editable && changes > 0;
  useEffect(() => {
    onDirtyChange(dirty);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!dirty || !name.trim()) return;
    setSaving(true);
    try {
      await api(`/api/projects/${encodeURIComponent(project.id)}`, {
        method: 'PATCH',
        body: { name: name.trim(), description },
      });
      // 存好就算存好：等重讀專案才更新的話，這時候換頁會被問「放棄變更？」
      setName(name.trim());
      qc.setQueryData<ProjectList>(
        keys.projects(),
        old =>
          old && {
            ...old,
            items: old.items.map(p => (p.id === project.id ? { ...p, name: name.trim(), description } : p)),
          },
      );
      await qc.invalidateQueries({ queryKey: keys.projects() });
      toast(L('已儲存', 'Saved'));
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const visText =
    project.visibility === 'open'
      ? L('開放', 'Open')
      : project.visibility === 'review'
        ? L('審核', 'Review')
        : L('私人', 'Private');

  return (
    <div className="settings-basics-cards" data-testid="settings-basics-sections">
      <section className="settings-card" data-testid="settings-section-basics">
        <div className="settings-card-head">
          <h3>{L('基本資料', 'Basics')}</h3>
          <p>
            {L(
              '專案的名稱和說明。API 代號是固定的，不能改。',
              "The project's name and description. The API code is fixed and cannot be changed.",
            )}
          </p>
        </div>
        {!editable ? (
          <div className="stack">
            <div className="settings-detail">
              <b>{L('名稱', 'Name')}</b>
              <span>{project.name}</span>
            </div>
            <div className="settings-detail">
              <b>{L('API 代號', 'API code')}</b>
              <span>{project.id}</span>
            </div>
            <div className="settings-detail">
              <b>{L('說明', 'Description')}</b>
              <span>{project.description || '—'}</span>
            </div>
          </div>
        ) : (
          <form className="stack" onSubmit={e => void save(e)}>
            <label>
              <span className="settings-field-head">
                <span>{L('名稱', 'Name')}</span>
                <span className="settings-field-hint">{L('最多 30 字', 'Up to 30 chars')}</span>
              </span>
              <input
                name="name"
                maxLength={30}
                required
                placeholder={L('專案名稱', 'Project name')}
                value={name}
                onChange={e => setName(e.target.value)}
              />
            </label>
            <div className="stack" style={{ gap: 4 }}>
              <span className="settings-field-head">
                <span style={{ fontWeight: 600, fontSize: 13.5 }}>{L('API 代號', 'API code')}</span>
                <span className="settings-field-hint">{L('不能改', 'Read-only')}</span>
              </span>
              <div className="settings-ro-field" data-settings-api-code="">
                {project.id}
              </div>
            </div>
            <label>
              <span className="settings-field-head">
                <span>{L('說明', 'Description')}</span>
                <span className="settings-field-hint">{L('最多 40 字', 'Up to 40 chars')}</span>
              </span>
              <textarea
                name="description"
                maxLength={40}
                rows={2}
                placeholder={L('這個專案做什麼', 'What this project is for')}
                value={description}
                onChange={e => setDescription(e.target.value)}
              />
            </label>
            <div className="settings-save-row" data-settings-save-row="">
              {dirty ? (
                <span className="settings-save-status dirty" data-unsaved-count="">
                  {L(`有 ${changes} 處沒儲存`, `${changes} unsaved change${changes === 1 ? '' : 's'}`)}
                </span>
              ) : (
                <span className="settings-save-status" data-unsaved-empty="">
                  {L('沒有未儲存的變更', 'No unsaved changes')}
                </span>
              )}
              <div className="settings-save-actions">
                <button
                  type="button"
                  className="btn"
                  data-settings-cancel=""
                  disabled={!dirty || saving}
                  onClick={() => {
                    setName(project.name);
                    setDescription(project.description || '');
                  }}
                >
                  {t('取消')}
                </button>
                <button
                  type="submit"
                  className="btn primary"
                  data-settings-save=""
                  disabled={!dirty || saving}
                >
                  {saving ? t('儲存中…') : t('儲存')}
                </button>
              </div>
            </div>
          </form>
        )}
      </section>

      {project.visibility && (
        <section className="settings-card" data-testid="settings-section-visibility">
          <div className="settings-card-head">
            <h3>{L('成員與可見度', 'Members and visibility')}</h3>
            <p>
              {L(
                '誰能進這個專案、各自是什麼角色，以及專案對誰開放。',
                'Who can enter this project, their roles, and who can see the project.',
              )}
            </p>
          </div>
          <div className="settings-action-row">
            <span className="settings-action-copy">
              {L(`目前可見度：${visText}`, `Current visibility: ${visText}`)}
            </span>
            <button type="button" className="btn" data-project-access="" onClick={() => setShowAccess(true)}>
              {editable
                ? L('管理成員與可見度', 'Manage members and visibility')
                : L('查看成員與可見度', 'View members and visibility')}
            </button>
          </div>
        </section>
      )}

      {project.visibility && (
        <section className="settings-card" data-testid="settings-section-columns">
          <div className="settings-card-head">
            <h3>{L('看板欄位', 'Board columns')}</h3>
            <p>{L('看板上有哪幾欄、順序和顏色。', 'Which columns the board has, their order and color.')}</p>
          </div>
          <div className="settings-action-row">
            <span className="settings-action-copy">
              {editable
                ? L('可新增、改名、排序、刪除欄位', 'Add, rename, reorder or delete columns')
                : L('查看看板上的欄位與順序', 'View board columns and order')}
            </span>
            <button
              type="button"
              className="btn"
              data-project-columns=""
              onClick={() => setShowColumns(true)}
            >
              {editable ? L('編輯看板欄位', 'Edit board columns') : L('查看看板欄位', 'View board columns')}
            </button>
          </div>
        </section>
      )}

      {editable && project.visibility && project.canManage && (
        <section
          className="settings-card"
          data-testid="settings-section-chat"
          role="group"
          aria-label={L('群聊', 'Project chat')}
        >
          <div className="settings-card-head">
            <h3>{L('群聊', 'Project chat')}</h3>
            <p>
              {L(
                '專案群聊的紀錄。清空後在復原期內可以還原。',
                "The project's chat history. Cleared chat can be restored during the retention period.",
              )}
            </p>
          </div>
          <div className="settings-action-row">
            <div className="settings-action-copy">
              <b>{L('找回之前清空的訊息', 'Bring back messages cleared earlier')}</b>
              <small className="muted">
                {L(
                  '要清空群聊，請到最下面的「危險操作」。',
                  'To clear the chat, go to "Danger zone" at the bottom.',
                )}
              </small>
            </div>
            <button
              type="button"
              className="btn"
              data-restore-cleared-chat=""
              onClick={() => onOpenRecovery?.(project.id)}
            >
              {L('復原已清空的群聊', 'Restore cleared conversations')}
            </button>
          </div>
        </section>
      )}

      {showAccess && <ProjectAccessModal project={project} onClose={() => setShowAccess(false)} />}
      {showColumns && <ProjectColumnsModal projectId={project.id} onClose={() => setShowColumns(false)} />}
    </div>
  );
}
