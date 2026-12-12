import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { t } from '../../../shared/i18n';
import { Modal } from '../../../shared/ui/modal';

type Monitor = { enabled: boolean } & Record<string, number | boolean>;
type Monitors = Record<string, Monitor>;

// Order, names and editable thresholds of the improvement monitors.
const monitors: {
  key: string;
  name: string;
  fields: { key: string; label: string; min: number; max: number; step: number }[];
}[] = [
  {
    key: 'duplicateWork',
    name: '重複工作',
    fields: [{ key: 'minSimilarity', label: '標題相似度門檻', min: 0.5, max: 1, step: 0.05 }],
  },
  {
    key: 'roleGap',
    name: '角色缺口（無人負責的工作）',
    fields: [
      { key: 'minUnassigned', label: '至少幾張無人負責', min: 1, max: 50, step: 1 },
      { key: 'minAgeHours', label: '超過幾小時無人接手', min: 0, max: 720, step: 1 },
    ],
  },
  {
    key: 'bottleneck',
    name: '瓶頸（多張卡等待同一人）',
    fields: [{ key: 'minWaiting', label: '至少幾張卡在等', min: 2, max: 50, step: 1 }],
  },
  {
    key: 'loadImbalance',
    name: '負載失衡',
    fields: [
      { key: 'minOpen', label: '至少幾張未完成', min: 2, max: 100, step: 1 },
      { key: 'ratio', label: '高於其他成員幾倍', min: 1.5, max: 10, step: 0.5 },
    ],
  },
];

function Editor({ id, close }: { id: string; close: () => void }) {
  const path = `/api/my-ais/${encodeURIComponent(id)}/secretary/improvement-monitors`;
  const client = useQueryClient();
  const queryKey = [...keys.myAis(), id, 'improvement-monitors'];
  const { data, error, isFetching } = useQuery({
    queryKey,
    queryFn: () => api<{ monitors: Monitors }>(path),
    gcTime: 0,
  });
  const [draft, setDraft] = useState<Monitors>();
  const save = useMutation({
    mutationFn: (body: Monitors) =>
      api<{ monitors: Monitors }>(path, { method: 'PUT', body: { monitors: body } }),
    onSuccess: result => {
      client.setQueryData(queryKey, result);
      setDraft(undefined);
    },
  });
  const current = draft ?? data?.monitors;
  function change(monitor: string, field: string, value: number | boolean) {
    if (!current) return;
    save.reset();
    setDraft({ ...current, [monitor]: { ...current[monitor], [field]: value } });
  }
  const invalid =
    !!draft &&
    monitors.some(m =>
      m.fields.some(f => {
        const v = draft[m.key][f.key];
        return typeof v !== 'number' || !Number.isFinite(v) || v < f.min || v > f.max;
      }),
    );
  return (
    <Modal
      title={t('改善建議監控')}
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
            disabled={!draft || invalid || !!error || save.isPending || isFetching}
            onClick={() => draft && save.mutate(draft)}
          >
            {t('儲存')}
          </button>
        </>
      }
    >
      <p className="muted small">
        {t('祕書只依可讀且可分享的專案提出附依據的建議，不會自行更動專案；關閉的監控不再產生建議。')}
      </p>
      {(error || save.error) && (
        <p role="alert" className="error">
          {(error ?? save.error)?.message}
        </p>
      )}
      {!data && isFetching && <span role="status">{t('載入中…')}</span>}
      {current && !error && (
        <div className="stack">
          {monitors.map(m => (
            <fieldset className="field" key={m.key} aria-label={t(m.name)} disabled={save.isPending}>
              <label className="chk">
                <input
                  type="checkbox"
                  checked={current[m.key].enabled}
                  onChange={e => change(m.key, 'enabled', e.target.checked)}
                />{' '}
                {t(m.name)}
              </label>
              {m.fields.map(f => (
                <label className="field" key={f.key}>
                  <span className="field-label">
                    {t(f.label)} ({f.min}–{f.max})
                  </span>
                  <input
                    type="number"
                    min={f.min}
                    max={f.max}
                    step={f.step}
                    disabled={!current[m.key].enabled}
                    value={String(current[m.key][f.key])}
                    onChange={e => change(m.key, f.key, e.target.value === '' ? NaN : Number(e.target.value))}
                  />
                </label>
              ))}
            </fieldset>
          ))}
        </div>
      )}
    </Modal>
  );
}

export function SecretaryMonitors({ id }: { id: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn small" type="button" onClick={() => setOpen(true)}>
        {t('改善建議監控')}
      </button>
      {open && <Editor id={id} close={() => setOpen(false)} />}
    </>
  );
}
