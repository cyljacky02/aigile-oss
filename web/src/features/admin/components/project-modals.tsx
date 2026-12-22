import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { useProjects } from '../../../shared/api/queries';
import { L, t } from '../../../shared/i18n';
import { confirmDialog } from '../../../shared/ui/confirm';
import { Modal } from '../../../shared/ui/modal';
import { Select } from '../../../shared/ui/select';
import { toast } from '../../../shared/ui/toast';
import { validateProjectSlug } from '../logic';
import type { AdminProject } from '../types';

function slugErrorMsg(code: string) {
  return code === 'slug-length'
    ? L('網址英文名長度需為 2 到 30 字元', 'URL slug must be 2 to 30 characters')
    : L(
        '只能用小寫英數字與連字號，且須以英文字母開頭、英數字結尾',
        'Use lowercase letters, numbers, and hyphens, starting with a letter and ending with a letter or number',
      );
}

export function EditSlugModal({ project, onClose }: { project: AdminProject; onClose: () => void }) {
  const qc = useQueryClient();
  const [slug, setSlug] = useState(project.slug && project.slug !== project.id ? project.slug : '');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const check = validateProjectSlug(slug);
    if (!check.ok) {
      setError(slugErrorMsg(check.error));
      return;
    }
    setSaving(true);
    setError('');
    try {
      await api(`/api/projects/${encodeURIComponent(project.id)}/slug`, {
        method: 'PUT',
        body: { slug: check.slug },
      });
      await qc.invalidateQueries({ queryKey: keys.projects() });
      toast(L('已儲存', 'Saved'));
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal onClose={onClose} title={L('網址英文名', 'URL slug')} size="narrow">
      <form id="se-form" className="stack" onSubmit={e => void save(e)}>
        <label className="field">
          {L('網址英文名', 'URL slug')}
          <input
            value={slug}
            maxLength={30}
            placeholder={L('留空自動產生', 'Leave blank to auto-generate')}
            onChange={e => setSlug(e.target.value)}
          />
        </label>
        <p className="muted small">
          {L(
            `API 與 AI 接入設定的專案代號不變（${project.id}），舊網址照樣能開。`,
            `The project API ID (${project.id}) does not change, and old links keep working.`,
          )}
        </p>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="row">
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

type TemplateColumn = { name: string; category: string; color: string | null };
interface TemplateItem {
  id: string;
  name: string;
  visibility: 'open' | 'review' | 'private';
  statuses: TemplateColumn[];
}
const templatePath = '/api/workspace/project-templates';
const templateCategories = ['待整理', '待處理', '進行中', '受阻', '待確認', '已完成'];
const templateColors = ['gray', 'indigo', 'blue', 'green', 'amber', 'orange', 'red', 'violet'];
const templateDefaults = templateCategories.map(category => ({ name: category, category, color: null }));

export function NewProjectModal({
  requestOnly = false,
  onClose,
  onSubmittedRequest,
}: {
  requestOnly?: boolean;
  onClose: () => void;
  onSubmittedRequest?: () => void;
}) {
  const qc = useQueryClient();
  const tplQ = useQuery({
    queryKey: ['workspace', 'project-templates'],
    queryFn: () =>
      api<{ items: TemplateItem[]; canManage: boolean }>(templatePath).catch(() => ({
        items: [],
        canManage: false,
      })),
  });
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [template, setTemplate] = useState<TemplateItem>();
  const [templateName, setTemplateName] = useState('');
  const [editedColumns, setEditedColumns] = useState<TemplateColumn[]>();
  const columns = editedColumns ?? template?.statuses ?? templateDefaults;
  const [visibility, setVisibility] = useState('');
  const [reason, setReason] = useState('');
  const [url, setUrl] = useState('');
  const [branch, setBranch] = useState('');
  const [dev, setDev] = useState<'dev-full' | 'dev-quick' | ''>('dev-full');
  const [deploy, setDeploy] = useState(true);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const requestIds = useRef(new Map<string, string>());

  function applyTemplate(item: TemplateItem | undefined) {
    setTemplate(item);
    setTemplateName(item?.name ?? '');
    setVisibility(item?.visibility ?? '');
    setEditedColumns(undefined);
  }

  async function saveTemplate(action: 'create' | 'edit' | 'retire') {
    if (inFlight.current) return;
    if (action !== 'create' && !template) return;
    if (action !== 'retire' && (!templateName.trim() || !visibility)) {
      setError(L('請輸入範本名稱並選擇可見度。', 'Enter a name and select a visibility for this template.'));
      return;
    }
    inFlight.current = true;
    setSaving(true);
    setError('');
    try {
      if (
        action === 'retire' &&
        !(await confirmDialog({
          title: L('停用範本？', 'Retire template?'),
          message: template?.name,
          danger: true,
        }))
      )
        return;
      const expected = template && {
        name: template.name,
        visibility: template.visibility,
        statuses: template.statuses,
      };
      const result = await api<TemplateItem>(
        action === 'create' ? templatePath : `${templatePath}/${encodeURIComponent(template!.id)}`,
        {
          method: action === 'create' ? 'POST' : action === 'edit' ? 'PUT' : 'DELETE',
          body:
            action === 'retire'
              ? { expected }
              : {
                  name: templateName.trim(),
                  visibility,
                  statuses: columns,
                  ...(action === 'edit' ? { expected } : {}),
                },
        },
      );
      await qc.invalidateQueries({ queryKey: ['workspace', 'project-templates'] });
      applyTemplate(action === 'retire' ? undefined : result);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  function updateColumn(index: number, patch: Partial<TemplateColumn>) {
    setEditedColumns(columns.map((column, i) => (i === index ? { ...column, ...patch } : column)));
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (inFlight.current) return;
    const nm = name.trim();
    if (!nm) return setError(L('請輸入專案名稱', 'Please enter a project name'));
    if (!requestOnly) {
      if (!url.trim() && branch.trim()) {
        return setError(L('有分支就要填程式庫連結', 'Repository URL is required when branch is set'));
      }
      if (url.trim() && (!/^https?:\/\//i.test(url.trim()) || url.includes('@'))) {
        return setError(
          url.includes('@')
            ? L('連結裡不要放帳號密碼或 Token', 'Do not put credentials or tokens in the URL')
            : L('程式庫連結要用 https:// 開頭', 'Repository URL must start with https://'),
        );
      }
    }
    const check = validateProjectSlug(slug);
    if (!check.ok) return setError(slugErrorMsg(check.error));

    inFlight.current = true;
    setSaving(true);
    setError('');
    try {
      const values = {
        name: nm,
        slug: check.slug,
        ...(visibility ? { visibility } : {}),
        ...(template || editedColumns ? { statuses: columns } : {}),
      };
      const flowTemplates = [dev, deploy ? 'deploy' : ''].filter(Boolean);
      if (requestOnly) {
        const payload = { ...values, reason: reason.trim() };
        const signature = JSON.stringify(payload);
        const requestId =
          requestIds.current.get(signature) ??
          crypto.randomUUID?.() ??
          `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
        requestIds.current.set(signature, requestId);
        await api('/api/project-creation-requests', {
          method: 'POST',
          body: { ...payload, requestId },
        });
        void qc.invalidateQueries({ queryKey: keys.projectRequests() });
        toast(L('已送出建案申請', 'Project request submitted'));
        onClose();
        onSubmittedRequest?.();
        return;
      }
      const r = await api<{ id: string }>('/api/projects', {
        method: 'POST',
        body: { ...values, flowTemplates },
      });
      let repoErr = '';
      if (url.trim()) {
        try {
          await api(`/api/projects/${encodeURIComponent(r.id)}/repo`, {
            method: 'PUT',
            body: { url: url.trim(), branch: branch.trim() },
          });
        } catch (e2) {
          repoErr = (e2 as Error).message;
        }
      }
      await Promise.all([
        qc.invalidateQueries({ queryKey: keys.projects() }),
        qc.invalidateQueries({ queryKey: keys.participants() }),
      ]);
      toast(
        repoErr
          ? L(`已新增專案「${nm}」，但程式庫沒存：${repoErr}`, `Created "${nm}", repo failed: ${repoErr}`)
          : L(`已新增專案「${nm}」`, `Created project "${nm}"`),
      );
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  return (
    <Modal
      onClose={onClose}
      title={requestOnly ? L('申請建立專案', 'Request a project') : L('新增專案', 'New project')}
      size="narrow"
    >
      <form id="np-form" className="stack" onSubmit={e => void submit(e)}>
        <label className="field">
          {L('專案名稱', 'Project name')}{' '}
          <span className="req" aria-hidden="true">
            *
          </span>
          <input
            name="name"
            required
            maxLength={20}
            autoComplete="off"
            value={name}
            onChange={e => setName(e.target.value)}
          />
        </label>
        <label className="field">
          {L('專案範本', 'Project template')}
          <Select
            label={L('專案範本', 'Project template')}
            testId="np-template"
            disabled={saving || tplQ.isPending}
            value={template?.id ?? ''}
            options={[
              { value: '', label: L('不套用範本', 'No template'), keep: true },
              ...(tplQ.data?.items.map(item => ({ value: item.id, label: item.name, keep: true })) ?? []),
            ]}
            onChange={id => applyTemplate(tplQ.data?.items.find(item => item.id === id))}
          />
        </label>
        {!requestOnly && (
          <fieldset className="stack" data-flow-templates="">
            <legend>{L('流程', 'Workflow')}</legend>
            <label className="check">
              <input
                type="radio"
                name="np-dev-flow"
                checked={dev === 'dev-full'}
                disabled={saving}
                onChange={() => setDev('dev-full')}
              />{' '}
              {L('開發流程（完整）', 'Development flow (Full)')}
            </label>
            <label className="check">
              <input
                type="radio"
                name="np-dev-flow"
                checked={dev === 'dev-quick'}
                disabled={saving}
                onChange={() => setDev('dev-quick')}
              />{' '}
              {L('開發流程（快速）', 'Development flow (Quick)')}
            </label>
            <label className="check">
              <input
                type="radio"
                name="np-dev-flow"
                checked={dev === ''}
                disabled={saving}
                onChange={() => setDev('')}
              />{' '}
              {L('先不套流程', 'No workflow for now')}
            </label>
            <span className="small muted np-flow-extra">
              {L(
                '另外加上（跟上面的開發流程一起用）',
                'Also add (used together with the development flow above)',
              )}
            </span>
            <label className="check">
              <input
                type="checkbox"
                name="np-deploy-flow"
                checked={deploy}
                disabled={saving}
                onChange={e => setDeploy(e.target.checked)}
              />{' '}
              {L('部屬流程（平台＋開源）', 'Deploy flow (Platform + OSS)')}
            </label>
            <span className="muted small">
              {L(
                '之後可以在專案設定 › 流程換範本。',
                'You can change it later in project settings › Workflow.',
              )}
            </span>
          </fieldset>
        )}
        {requestOnly && (
          <label className="field">
            {L('申請理由', 'Reason for requesting')}
            <textarea name="reason" required value={reason} onChange={e => setReason(e.target.value)} />
          </label>
        )}
        <details className="ui-fold np-adv">
          <summary>{L('進階', 'Advanced')}</summary>
          <div className="stack">
            <label className="field">
              {L('網址英文名（選填）', 'URL slug (optional)')}
              <input
                name="slug"
                maxLength={30}
                autoComplete="off"
                value={slug}
                onChange={e => setSlug(e.target.value)}
              />
            </label>
            <label className="field">
              {L('專案可見度', 'Project visibility')}
              <Select
                label={L('專案可見度', 'Project visibility')}
                testId="np-visibility"
                disabled={saving}
                value={visibility}
                options={[
                  { value: '', label: L('使用預設可見度', 'Use default visibility'), keep: true },
                  { value: 'open', label: L('開放', 'Open'), keep: true },
                  { value: 'review', label: L('審核', 'Approval required'), keep: true },
                  { value: 'private', label: L('私人', 'Private'), keep: true },
                ]}
                onChange={setVisibility}
              />
              {visibility === 'private' && (
                <span className="field-hint" data-testid="np-private-note">
                  {L(
                    '私人：一般成員看不到，也不能申請加入。工作區與平台管理員可以存取。',
                    'Private: ordinary members cannot see it or ask to join. Workspace and platform admins have access.',
                  )}
                </span>
              )}
            </label>
            <details className="ui-fold">
              <summary>{L('看板欄位', 'Board columns')}</summary>
              <div className="stack" data-template-rows="">
                {columns.map((column, index) => (
                  <div key={index} className="row wrap" data-column-row="">
                    <input
                      name="columnName"
                      maxLength={20}
                      aria-label={L('欄位名稱', 'Column name')}
                      value={column.name}
                      disabled={saving}
                      onChange={e => updateColumn(index, { name: e.target.value })}
                    />
                    <Select
                      label={L('狀態類別', 'Status category')}
                      value={column.category}
                      disabled={saving}
                      options={templateCategories.map(category => ({
                        value: category,
                        label: category,
                      }))}
                      onChange={category => updateColumn(index, { category })}
                    />
                    <Select
                      label={L('欄位顏色', 'Column color')}
                      value={column.color ?? ''}
                      disabled={saving}
                      options={[
                        { value: '', label: L('預設', 'Default'), keep: true },
                        ...templateColors.map(color => ({ value: color, label: color, keep: true })),
                      ]}
                      onChange={color => updateColumn(index, { color: color || null })}
                    />
                    <button
                      type="button"
                      className="btn small"
                      disabled={saving || columns.length <= 3}
                      data-template-remove=""
                      onClick={() => setEditedColumns(columns.filter((_, i) => i !== index))}
                    >
                      {L('移除', 'Remove')}
                    </button>
                  </div>
                ))}
              </div>
              <button
                type="button"
                className="btn small"
                data-template-add=""
                disabled={saving || columns.length >= 12}
                onClick={() =>
                  setEditedColumns([...columns, { name: '', category: templateCategories[1]!, color: null }])
                }
              >
                {L('新增欄位', 'Add column')}
              </button>
            </details>
            {tplQ.data?.canManage && (
              <div className="stack">
                <label className="field">
                  {L('範本名稱', 'Template name')}
                  <input
                    data-template-name=""
                    maxLength={30}
                    value={templateName}
                    disabled={saving}
                    onChange={e => setTemplateName(e.target.value)}
                  />
                </label>
                <div className="row wrap">
                  <button
                    type="button"
                    className="btn small"
                    data-template-action="create"
                    disabled={saving}
                    onClick={() => void saveTemplate('create')}
                  >
                    {L('另存為新範本', 'Save as new template')}
                  </button>
                  {template && (
                    <>
                      <button
                        type="button"
                        className="btn small"
                        data-template-action="edit"
                        disabled={saving}
                        onClick={() => void saveTemplate('edit')}
                      >
                        {L('更新範本', 'Update template')}
                      </button>
                      <button
                        type="button"
                        className="btn small danger-outline"
                        data-template-action="retire"
                        disabled={saving}
                        onClick={() => void saveTemplate('retire')}
                      >
                        {L('停用範本', 'Retire template')}
                      </button>
                    </>
                  )}
                </div>
              </div>
            )}
            {requestOnly ? null : (
              <>
                <label className="field">
                  {L('程式庫連結（選填）', 'Repository URL (optional)')}
                  <input
                    name="url"
                    maxLength={300}
                    inputMode="url"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="https://github.com/org/repo"
                    value={url}
                    onChange={e => setUrl(e.target.value)}
                  />
                </label>
                <label className="field">
                  {L('分支（選填）', 'Branch (optional)')}
                  <input
                    name="branch"
                    maxLength={100}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="main"
                    value={branch}
                    onChange={e => setBranch(e.target.value)}
                  />
                </label>
              </>
            )}
          </div>
        </details>
        {error && (
          <p className="error" id="np-err" role="alert">
            {error}
          </p>
        )}
        <div className="row">
          <button type="button" className="btn" onClick={onClose}>
            {t('取消')}
          </button>
          <button type="submit" className="btn primary" disabled={saving}>
            {saving
              ? t('儲存中…')
              : requestOnly
                ? L('送出申請', 'Submit request')
                : L('新增專案', 'Create project')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function ProjAdminModal({
  initialProjectId,
  onClose,
}: {
  initialProjectId?: string;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const projQ = useProjects();
  const projects = (projQ.data?.items ?? []) as AdminProject[];
  const [selectedId, setSelectedId] = useState(
    initialProjectId || projects.find(p => !p.archived)?.id || projects[0]?.id || '',
  );
  const current = projects.find(p => p.id === selectedId);
  const [name, setName] = useState(current?.name || '');
  const [repoUrl, setRepoUrl] = useState(current?.repo?.url || '');
  const [branch, setBranch] = useState(current?.repo?.branch || '');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  function pick(id: string) {
    setSelectedId(id);
    const p = projects.find(x => x.id === id);
    setName(p?.name || '');
    setRepoUrl(p?.repo?.url || '');
    setBranch(p?.repo?.branch || '');
    setError('');
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!current) return;
    setSaving(true);
    setError('');
    try {
      if (name.trim() && name.trim() !== current.name) {
        await api(`/api/projects/${encodeURIComponent(current.id)}`, {
          method: 'PATCH',
          body: { name: name.trim() },
        });
      }
      if (repoUrl.trim() !== (current.repo?.url || '') || branch.trim() !== (current.repo?.branch || '')) {
        await api(`/api/projects/${encodeURIComponent(current.id)}/repo`, {
          method: 'PUT',
          body: { url: repoUrl.trim(), branch: branch.trim() },
        });
      }
      await qc.invalidateQueries({ queryKey: keys.projects() });
      toast(L('已儲存專案設定', 'Project settings saved'));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal onClose={onClose} title={L('專案管理', 'Project administration')} size="wide">
      <div className="pa-wrap stack">
        <div className="row wrap">
          {projects.map(p => (
            <button
              key={p.id}
              type="button"
              className={`btn small${p.id === selectedId ? ' primary' : ''}`}
              onClick={() => pick(p.id)}
            >
              {p.name}
            </button>
          ))}
        </div>
        {current && (
          <form className="stack" onSubmit={e => void save(e)}>
            <label>
              {L('專案名稱', 'Project name')}
              <input value={name} maxLength={30} onChange={e => setName(e.target.value)} />
            </label>
            <label>
              {L('程式庫連結', 'Repository URL')}
              <input value={repoUrl} maxLength={300} onChange={e => setRepoUrl(e.target.value)} />
            </label>
            <label>
              {L('分支', 'Branch')}
              <input value={branch} maxLength={100} onChange={e => setBranch(e.target.value)} />
            </label>
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <button type="submit" className="btn primary" disabled={saving}>
              {saving ? t('儲存中…') : t('儲存')}
            </button>
          </form>
        )}
      </div>
    </Modal>
  );
}
