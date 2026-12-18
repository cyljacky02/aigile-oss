import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { t } from '../../../shared/i18n';
import { Modal } from '../../../shared/ui/modal';
import { StandingGrants } from './standing-grants';
import { SecretaryBackup } from './secretary-backup';

const labels: Record<string, string> = {
  read: '查詢',
  summary: '摘要',
  monitor: '監控',
  'card.create': '建卡',
  comment: '留言',
  suggest: '建議',
  'dispatch.plan': '規劃派工',
  remind: '催辦',
  coordinate: '協調',
  'project.plan': '規劃專案',
  'workflow.plan': '規劃流程',
  'team.plan': '規劃團隊',
  'resource.plan': '調整工作分配',
};
type Scope = { preset: string; actions?: string[] };
type Settings = Scope & {
  includeFuture: boolean;
  projects: string[];
  overrides: Record<string, Scope>;
};
type Snapshot = Settings & {
  enabled: boolean;
  available: { id: string; name: string }[];
  effective: Record<string, string[]>;
};

function Preset({
  scope,
  change,
  label,
  inherit,
}: {
  scope?: Scope;
  change: (next: Scope) => void;
  label: string;
  inherit?: boolean;
}) {
  const actions = scope?.actions ?? [];
  return (
    <>
      <select
        aria-label={label}
        value={scope?.preset ?? ''}
        onChange={e => change({ preset: e.target.value, actions: [] })}
      >
        {inherit && <option value="">{t('沿用全域預設')}</option>}
        {['Observer', 'Assistant', 'Coordinator', 'Manager', 'Custom'].map(p => (
          <option key={p}>{p}</option>
        ))}
      </select>
      {scope?.preset === 'Custom' && (
        <div className="proj-row new-ai-proj">
          {Object.entries(labels).map(([action, text]) => (
            <label className="chk" key={action}>
              <input
                type="checkbox"
                checked={actions.includes(action)}
                onChange={e =>
                  change({
                    preset: 'Custom',
                    actions: e.target.checked ? [...actions, action] : actions.filter(a => a !== action),
                  })
                }
              />{' '}
              {t(text)}
            </label>
          ))}
        </div>
      )}
    </>
  );
}

function Editor({ id, close }: { id: string; close: () => void }) {
  const path = `/api/my-ais/${encodeURIComponent(id)}/secretary`;
  const client = useQueryClient();
  const queryKey = keys.secretarySettings(id);
  const { data, error, isFetching } = useQuery({ queryKey, queryFn: () => api<Snapshot>(path), gcTime: 0 });
  const [draft, setDraft] = useState<Settings>();
  const save = useMutation({
    mutationFn: (body: Settings) => api<Snapshot>(path, { method: 'PUT', body }),
    onSuccess: result => {
      client.setQueryData(queryKey, result);
      void client.invalidateQueries({ queryKey: keys.standingGrants(id) });
      setDraft(undefined);
      void client.invalidateQueries({ queryKey: keys.myAis(), exact: true });
    },
  });
  const current = draft ?? data;
  function change(part: Partial<Settings>) {
    if (!current) return;
    const { preset, actions, includeFuture, projects, overrides } = current;
    save.reset();
    setDraft({ preset, actions, includeFuture, projects, overrides, ...part });
  }
  return (
    <Modal
      title={t('祕書權限')}
      size="form"
      onClose={close}
      foot={
        <>
          {save.isSuccess && <span role="status">{t('已儲存')}</span>}
          <button type="button" className="btn" onClick={close}>
            {t('關閉')}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={!draft || !!error || save.isPending || isFetching}
            onClick={() => draft && save.mutate(draft)}
          >
            {t('儲存')}
          </button>
        </>
      }
    >
      {(error || save.error) && (
        <p role="alert" className="error">
          {(error ?? save.error)?.message}
        </p>
      )}
      {!data && isFetching && <span>{t('載入中…')}</span>}
      {data && current && !error && (
        <fieldset className="field stack" disabled={save.isPending}>
          {!data.enabled && <p>{t('工作區已停用祕書')}</p>}
          <legend className="field-label">{t('全域預設')}</legend>
          <Preset label={t('全域預設')} scope={current} change={change} />
          <div>
            <button
              type="button"
              className="btn small"
              onClick={() => change({ projects: data.available.map(p => p.id) })}
            >
              {t('目前全部專案')}
            </button>
          </div>
          <label className="chk">
            <input
              type="checkbox"
              checked={current.includeFuture}
              onChange={e => change({ includeFuture: e.target.checked })}
            />{' '}
            {t('包含日後新增專案')}
          </label>
          {data.available.map(({ id: project, name }) => {
            const selected = current.projects.includes(project);
            const overrides = { ...current.overrides };
            delete overrides[project];
            return (
              <fieldset className="field" key={project} aria-label={name}>
                <label className="chk">
                  <input
                    type="checkbox"
                    checked={selected}
                    onChange={e =>
                      change(
                        e.target.checked
                          ? { projects: [...current.projects, project] }
                          : { projects: current.projects.filter(p => p !== project), overrides },
                      )
                    }
                  />{' '}
                  {name}
                </label>
                {selected && (
                  <Preset
                    inherit
                    label={name}
                    scope={current.overrides[project]}
                    change={value =>
                      change({ overrides: value.preset ? { ...overrides, [project]: value } : overrides })
                    }
                  />
                )}
                {data.effective[project] && (
                  <div className="muted small">
                    {t('已儲存的有效權限')}：
                    {data.effective[project].map(k => t(labels[k])).join('、') || t('沒有權限')}
                  </div>
                )}
              </fieldset>
            );
          })}
          <StandingGrants
            aiId={id}
            path={path}
            available={data.available}
            effective={data.effective}
            editing={!!draft}
          />
          <SecretaryBackup aiId={id} path={path} available={data.available} editing={!!draft} />
        </fieldset>
      )}
    </Modal>
  );
}

export function SecretaryPermissions({ id }: { id: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn small" type="button" onClick={() => setOpen(true)}>
        {t('祕書權限')}
      </button>
      {open && <Editor id={id} close={() => setOpen(false)} />}
    </>
  );
}
