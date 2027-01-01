import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { L, lang, t } from '../../../shared/i18n';
import { confirmDialog } from '../../../shared/ui/confirm';
import { Modal } from '../../../shared/ui/modal';
import { toast } from '../../../shared/ui/toast';

interface CardTemplate {
  id: string;
  name: string;
  builtin?: boolean;
  enabled?: boolean;
  titlePrefix?: string;
  reason?: string;
  criteria?: string;
  createdByName?: string;
  usedCount?: number;
  updatedAt?: string;
}

interface CardTemplatesRes {
  templates: CardTemplate[];
  canEdit: boolean;
}

function templateName(template: CardTemplate) {
  if (!template.builtin) return template.name;
  const name = template.name.replace(/^\p{Extended_Pictographic}\uFE0F?\s*/u, '') || template.name;
  if (lang() !== 'en') return name;
  if (template.id === 'builtin_bug' && name === 'Bug 回報') return 'Bug report';
  if (template.id === 'builtin_feature' && name === '功能') return 'Feature';
  return name;
}

export function SettingsCardTemplatesSection({
  projectId,
  editable,
  onDirtyChange,
}: {
  projectId: string;
  editable: boolean;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const qc = useQueryClient();
  const base = `/api/projects/${encodeURIComponent(projectId)}/card-templates`;
  const q = useQuery({
    queryKey: [...keys.projects(), projectId, 'card-templates'],
    queryFn: () => api<CardTemplatesRes>(base),
  });
  const [editing, setEditing] = useState<CardTemplate | 'new' | null>(null);
  const [busy, setBusy] = useState(false);

  const [pending, setPending] = useState<Record<string, boolean>>({});
  const entries = Object.entries(pending);
  const dirty = editable && entries.length > 0;
  useEffect(() => {
    onDirtyChange(dirty);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);

  if (q.isLoading) return <p className="muted">{t('載入中…')}</p>;
  if (!q.data) return <p className="error">{(q.error as Error)?.message}</p>;

  const list = q.data.templates ?? [];
  const canEdit = editable && q.data.canEdit;

  if (!canEdit) {
    if (!list.length) return <p className="muted">{L('尚無範本', 'No templates yet')}</p>;
    return (
      <div className="stack">
        {list.map(tpl => (
          <div key={tpl.id} className="settings-detail">
            <b>{templateName(tpl)}</b>
            <span>
              {[
                tpl.enabled === false ? L('已停用', 'Disabled') : '',
                tpl.titlePrefix,
                tpl.reason,
                tpl.criteria,
              ]
                .filter(Boolean)
                .join(' · ') || '—'}
            </span>
          </div>
        ))}
      </div>
    );
  }

  function toggle(tpl: CardTemplate) {
    setPending(prev => {
      if (tpl.id in prev) {
        const next = { ...prev };
        delete next[tpl.id];
        return next;
      }
      return { ...prev, [tpl.id]: tpl.enabled === false };
    });
  }

  async function saveToggles() {
    setBusy(true);
    const written: string[] = [];
    try {
      for (const [id, enabled] of entries) {
        await api(`${base}/${encodeURIComponent(id)}`, { method: 'PATCH', body: { enabled } });
        written.push(id);
      }
    } catch (err) {
      toast((err as Error).message);
    } finally {
      if (written.length) {
        await qc.invalidateQueries({ queryKey: [...keys.projects(), projectId, 'card-templates'] });
        setPending(prev => {
          const next = { ...prev };
          for (const id of written) delete next[id];
          return next;
        });
      }
      setBusy(false);
    }
  }

  async function remove(tpl: CardTemplate) {
    const ok = await confirmDialog({
      title: L(`刪除「${tpl.name}」？`, `Delete "${tpl.name}"?`),
      confirmText: L('刪除', 'Delete'),
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await api(`${base}/${encodeURIComponent(tpl.id)}`, { method: 'DELETE' });
      await qc.invalidateQueries({ queryKey: [...keys.projects(), projectId, 'card-templates'] });
      toast(L('已刪除', 'Deleted'));
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div id="ctpl-mgr" className="stack">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <p className="muted small" style={{ margin: 0 }}>
          {L(
            '內建範本不能刪除，可以改文字、停用或回復預設；自訂範本停用後才可刪除。',
            'Built-in templates cannot be deleted, but can be edited, disabled, or reset. Custom templates can be deleted after disabling.',
          )}
        </p>
        <button type="button" className="btn primary small" onClick={() => setEditing('new')}>
          {L('＋ 新增範本', '+ New template')}
        </button>
      </div>
      <div className="ctpl-list">
        {list.map(tpl => {
          const off = !(pending[tpl.id] ?? tpl.enabled !== false);
          const meta = [
            tpl.createdByName ? L(`${tpl.createdByName} 建的`, `Created by ${tpl.createdByName}`) : '',
            L(`用過 ${tpl.usedCount || 0} 次`, `Used ${tpl.usedCount || 0} times`),
          ]
            .filter(Boolean)
            .join(' · ');
          return (
            <div key={tpl.id} className={`ctpl-row${off ? ' off' : ''}`}>
              <button type="button" className="ctpl-row-main" onClick={() => setEditing(tpl)}>
                <b>{templateName(tpl)}</b>
                {tpl.builtin && <span className="pill-tag blue">{L('內建', 'Built-in')}</span>}
                {off && <span className="pill-tag">{L('已停用', 'Disabled')}</span>}
              </button>
              <div className="ctpl-row-meta">
                <span className="muted small">{meta}</span>
                <button type="button" className="btn small" onClick={() => setEditing(tpl)}>
                  {t('編輯')}
                </button>
                <button
                  type="button"
                  className="btn small"
                  disabled={busy}
                  data-ctpl-toggle={tpl.id}
                  onClick={() => toggle(tpl)}
                >
                  {off ? L('啟用', 'Enable') : L('停用', 'Disable')}
                </button>
                {!tpl.builtin && tpl.enabled === false && off && (
                  <button
                    type="button"
                    className="btn small danger-outline"
                    disabled={busy}
                    onClick={() => void remove(tpl)}
                  >
                    {L('✕ 刪除', '✕ Delete')}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {dirty && (
        <div id="project-settings-save" className="row">
          <button
            type="button"
            className="btn primary"
            data-settings-save=""
            disabled={busy}
            onClick={() => void saveToggles()}
          >
            {t('儲存')}
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => setPending({})}>
            {t('取消')}
          </button>
        </div>
      )}
      {editing && (
        <TemplateEditorModal
          base={base}
          template={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void qc.invalidateQueries({ queryKey: [...keys.projects(), projectId, 'card-templates'] });
          }}
        />
      )}
    </div>
  );
}

function TemplateEditorModal({
  base,
  template,
  onClose,
  onSaved,
}: {
  base: string;
  template: CardTemplate | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(template?.name ?? '');
  const [titlePrefix, setTitlePrefix] = useState(template?.titlePrefix ?? '');
  const [reason, setReason] = useState(template?.reason ?? '');
  const [criteria, setCriteria] = useState(template?.criteria ?? '');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setSaving(true);
    try {
      const body = { name: name.trim(), titlePrefix: titlePrefix.trim(), reason, criteria };
      if (template) {
        const expectedUpdatedAt = template.updatedAt ?? null;
        await api(`${base}/${encodeURIComponent(template.id)}`, {
          method: 'PATCH',
          body: { ...body, expectedUpdatedAt },
        });
      } else {
        await api(base, { method: 'POST', body });
      }
      toast(L('已儲存', 'Saved'));
      onSaved();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function restore(id: string) {
    setError('');
    try {
      await api(`${base}/${encodeURIComponent(id)}/restore`, { method: 'POST' });
      toast(L('已回復預設內容', 'Default content restored'));
      onSaved();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <Modal
      onClose={onClose}
      title={template ? L('編輯卡片範本', 'Edit card template') : L('新增卡片範本', 'New card template')}
      size="form"
    >
      <form className="stack" onSubmit={e => void save(e)}>
        <label>
          {L('範本名稱', 'Template name')}
          <input maxLength={30} required value={name} onChange={e => setName(e.target.value)} />
        </label>
        <label>
          {L('標題前綴（選填）', 'Title prefix (optional)')}
          <input maxLength={30} value={titlePrefix} onChange={e => setTitlePrefix(e.target.value)} />
        </label>
        <label>
          {L('預設原因', 'Default reason')}
          <textarea rows={2} value={reason} onChange={e => setReason(e.target.value)} />
        </label>
        <label>
          {L('預設驗收條件', 'Default acceptance criteria')}
          <textarea rows={3} value={criteria} onChange={e => setCriteria(e.target.value)} />
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="row">
          {template?.builtin && (
            <button type="button" className="btn" id="ctpl-restore" onClick={() => void restore(template.id)}>
              {t('回復預設')}
            </button>
          )}
          <button type="button" className="btn" onClick={onClose}>
            {t('取消')}
          </button>
          <button type="submit" className="btn primary" disabled={saving}>
            {saving ? t('儲存中…') : t('儲存')}
          </button>
        </div>
      </form>
    </Modal>
  );
}
