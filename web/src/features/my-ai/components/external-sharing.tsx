import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { t } from '../../../shared/i18n';
import type { MyProjects } from '../../../shared/permissions/projects';
import { Modal } from '../../../shared/ui/modal';

const labels: Record<string, string> = {
  projects: '專案',
  cards: '卡片',
  workflows: '流程',
  messages: '群組訊息',
  knowledge: '知識庫',
  documents: '文件',
  attachments: '附件',
  dms: '私訊',
  otherMemory: '其他 AI 的工作記憶',
};
type Policy = { enabled: boolean; services: string[]; projects: 'all' | string[]; categories: string[] };
export type SharingPreview = { categories: string[]; effective: Record<string, string[]> };
type Settings = Policy | SharingPreview;
type Props = { id?: string; projects: MyProjects };
const toggle = (list: string[], key: string) =>
  list.includes(key) ? list.filter(x => x !== key) : [...list, key];

function Editor({ id, projects, title, close }: Props & { title: string; close: () => void }) {
  const path = id
    ? `/api/my-ais/${encodeURIComponent(id)}/external-sharing`
    : '/api/workspace/external-sharing';
  const queryKey = keys.externalSharing(id);
  const client = useQueryClient();
  const { data, isFetching, error } = useQuery({ queryKey, queryFn: () => api<Settings>(path), gcTime: 0 });
  const [draft, setDraft] = useState<Settings>();
  const current = draft ?? data;
  const policy = current && 'enabled' in current ? current : undefined;
  const save = useMutation({
    mutationFn: (value: Settings) =>
      api<Settings>(path, {
        method: 'PUT',
        body: 'effective' in value ? { categories: value.categories } : value,
      }),
    onSuccess: value => {
      client.setQueryData(queryKey, value);
      setDraft(undefined);
      void client.invalidateQueries({ queryKey: keys.myAis(), exact: true });
    },
  });
  function change(value: Settings) {
    save.reset();
    setDraft(value);
  }
  return (
    <Modal
      title={title}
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
            disabled={!draft || save.isPending || isFetching || !!error}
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
      {!data && isFetching && <p>{t('載入中…')}</p>}
      {current && !error && (
        <fieldset className="field stack" disabled={save.isPending}>
          <legend>{t('外部 AI 資料分享')}</legend>
          {policy && (
            <>
              <label className="chk">
                <input
                  type="checkbox"
                  checked={policy.enabled}
                  onChange={e => change({ ...policy, enabled: e.target.checked })}
                />{' '}
                {t('允許外部 AI')}
              </label>
              <label className="chk">
                <input
                  type="checkbox"
                  checked={policy.services.includes('chatgpt')}
                  onChange={() => change({ ...policy, services: toggle(policy.services, 'chatgpt') })}
                />{' '}
                ChatGPT
              </label>
              <fieldset className="field">
                <legend>{t('專案')}</legend>
                <label className="chk">
                  <input
                    type="checkbox"
                    checked={policy.projects === 'all'}
                    onChange={e => change({ ...policy, projects: e.target.checked ? 'all' : [] })}
                  />{' '}
                  {t('全部專案（含未來新增）')}
                </label>
                {policy.projects !== 'all' &&
                  projects.all
                    .filter(p => !p.archived)
                    .map(({ id: project }) => (
                      <label className="chk" key={project}>
                        <input
                          type="checkbox"
                          checked={policy.projects.includes(project)}
                          onChange={() =>
                            Array.isArray(policy.projects) &&
                            change({ ...policy, projects: toggle(policy.projects, project) })
                          }
                        />{' '}
                        {projects.name(project)}
                      </label>
                    ))}
              </fieldset>
            </>
          )}
          <div className="proj-row new-ai-proj">
            {Object.entries(labels).map(([key, label]) => (
              <label key={key} className="chk">
                <input
                  type="checkbox"
                  checked={current.categories.includes(key)}
                  onChange={() => change({ ...current, categories: toggle(current.categories, key) })}
                />{' '}
                {t(label)}
              </label>
            ))}
          </div>
          {data && 'effective' in data && (
            <div data-testid="sharing-effective">
              <b>{t('已儲存的分享上限（仍需連接授權）')}</b>
              {Object.entries(data.effective).map(([project, values]) => (
                <div key={project}>
                  {projects.name(project)}：{values.map(key => t(labels[key])).join('、')}
                </div>
              ))}
              {!Object.keys(data.effective).length && <div>{t('沒有權限')}</div>}
            </div>
          )}
          <p>{t('解除連接會停止後續存取，但無法收回已送出的內容。')}</p>
        </fieldset>
      )}
    </Modal>
  );
}

export function ExternalSharing(props: Props) {
  const [open, setOpen] = useState(false);
  const title = props.id ? t('代理分享範圍') : t('工作區外部分享政策');
  return (
    <>
      <button type="button" className="btn small" onClick={() => setOpen(true)}>
        {title}
      </button>
      {open && <Editor {...props} title={title} close={() => setOpen(false)} />}
    </>
  );
}
