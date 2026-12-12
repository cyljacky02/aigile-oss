import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { api } from '../../../shared/api/api';
import { t } from '../../../shared/i18n';
import type { MyProjects } from '../../../shared/permissions/projects';
import { Modal } from '../../../shared/ui/modal';
import type { MyAiItem } from '../types';
import type { SavedAi } from '../use-ai-form';
import { SecretaryPermissions } from './secretary-permissions';

function Workspace({ id }: { id?: string }) {
  const { data, error } = useQuery({
    queryKey: ['workspaces', 'external-agent'],
    queryFn: () =>
      api<{ currentWorkspaceId: string; items: { id: string; name: string }[] }>('/api/workspaces'),
  });
  const current = data?.items.find(w => w.id === (id ?? data.currentWorkspaceId));
  if (error) return <span role="alert">{error.message}</span>;
  return (
    <span>
      {t('目前工作區')}：
      {current?.name === '預設工作區' ? t('預設工作區') : (current?.name ?? id ?? t('載入中…'))}
    </span>
  );
}

interface FormProps {
  owner: string;
  projects: MyProjects;
  readOnlyIn: string[];
  here: string | null;
  onClose: () => void;
  onSaved: (saved: SavedAi) => void | Promise<void>;
  children: ReactNode;
}

export function ExternalAgentForm({
  owner,
  projects,
  readOnlyIn,
  here,
  onClose,
  onSaved,
  children,
}: FormProps) {
  const eligible = projects.mine.filter(id => !readOnlyIn.includes(id));
  const [selected, setSelected] = useState(() => eligible.filter(id => id === here || eligible.length === 1));
  const scope = eligible.filter(id => selected.includes(id));
  const save = useMutation({
    mutationFn: (name: string) =>
      api<SavedAi>('/api/my-ais', { method: 'POST', body: { runtime: 'external', name, projects: scope } }),
    onSuccess: onSaved,
  });
  return (
    <Modal
      title={t('新增 AI')}
      size="form"
      onClose={onClose}
      foot={
        <>
          <button className="btn" type="button" onClick={onClose}>
            {t('取消')}
          </button>
          <button
            className="btn primary"
            type="submit"
            form="ai-form"
            data-testid="ai-save"
            disabled={save.isPending || !scope.length}
          >
            {t('建立 AI')}
          </button>
        </>
      }
    >
      <form
        id="ai-form"
        className="stack"
        onSubmit={event => {
          event.preventDefault();
          save.mutate(String(new FormData(event.currentTarget).get('name')).trim());
        }}
      >
        {children}
        <div className="group-title flush">{t('個人專案管理祕書')}</div>
        <div>
          {t('所屬人類')}：{owner} · <Workspace />
        </div>
        <label>
          {t('代理名稱')}
          <input name="name" required maxLength={40} />
        </label>
        <fieldset className="field">
          <legend className="field-label">{t('所屬專案（至少選一個）')}</legend>
          <div className="proj-row new-ai-proj">
            {eligible.map(id => (
              <label className="chk" key={id}>
                <input
                  type="checkbox"
                  checked={scope.includes(id)}
                  onChange={e => setSelected(e.target.checked ? [...scope, id] : scope.filter(p => p !== id))}
                />{' '}
                {projects.name(id)}
              </label>
            ))}
            {!eligible.length && <span className="muted small">{t('沒有可建立代理的專案')}</span>}
          </div>
        </fieldset>
        {save.error && (
          <p className="error" role="alert">
            {save.error.message}
          </p>
        )}
      </form>
    </Modal>
  );
}

interface RowProps {
  ai: MyAiItem;
  projects: MyProjects;
  open: boolean;
  onToggle: () => void;
  onAct: (ai: MyAiItem, action: string) => void;
}

export function ExternalAgentRow({ ai, projects, open, onToggle, onAct }: RowProps) {
  const disabled = ai.status === 'disabled';
  return (
    <div className={open ? 'ma-item open' : 'ma-item'} data-testid="ai-row" data-id={ai.participantId}>
      <button type="button" className="ma-row external-row" onClick={onToggle} aria-expanded={open}>
        <span className="ma-main">
          <span className="ma-nm">
            <b>{ai.name}</b> {t('外部代理')}
          </span>
          <span className="ma-meta">
            {t('所屬人類')}：{ai.ownerName}
          </span>
        </span>
        <span>{disabled ? t('已停用') : t('未連接')}</span>
      </button>
      {open && (
        <div className="external-details stack">
          <div>
            {t('個人專案管理祕書')} · <Workspace id={ai.workspaceId} />
          </div>
          <div>
            {t('專案')}：{ai.projects?.map(projects.name).join('、') || '—'}
          </div>
          <div>
            <SecretaryPermissions id={ai.participantId} />{' '}
            <button
              className="btn small"
              type="button"
              onClick={() => onAct(ai, disabled ? 'enable' : 'disable')}
            >
              {disabled ? t('重新啟用') : t('停用')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
