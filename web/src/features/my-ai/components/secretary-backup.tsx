import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { t } from '../../../shared/i18n';

type Terms = {
  connectionName?: string | null;
  model: string;
  maxTools: number;
  maxTokens: number;
};
const statuses: Record<string, string> = {
  active: '生效中',
  cost_changed: '費用條件已改變，需重新授權',
  backup_unavailable: '雲端代理目前不能接手',
  not_permitted: '祕書沒有留言權限，備援不會接手',
  sharing: '外部分享未開放，備援不會接手',
};
const takeoverStates: Record<string, string> = {
  running: '接手中',
  completed: '已由備援完成',
  failed: '備援未能完成，已交回',
};
interface Backup {
  items: {
    id: string;
    project: string;
    backupId: string;
    name: string | null;
    terms: Terms;
    dailyLimit: number;
    status: string;
  }[];
  candidates: { backupId: string; name: string; project: string; usable: boolean; terms: Terms }[];
  takeovers: {
    itemId: string;
    project: string;
    cardId: string;
    name: string | null;
    state: string;
    at: string;
  }[];
  dailyDefault: number;
  dailyMax: number;
}

const termsText = (terms: Terms) =>
  t('模型設定「{c}」· 模型 {m} · 每輪最多 {tools} 次工具、{tokens} token', {
    c: terms.connectionName ?? '—',
    m: terms.model,
    tools: terms.maxTools,
    tokens: terms.maxTokens,
  });

// Off by default: the owner picks one of their own cloud agents per project and
// authorizes the extra model cost on the terms shown; changing them voids it.
export function SecretaryBackup({
  aiId,
  path,
  available,
  editing,
}: {
  aiId: string;
  path: string;
  available: { id: string; name: string }[];
  editing: boolean;
}) {
  const endpoint = path + '/backup';
  const queryKey = keys.secretaryBackup(aiId);
  const backup = useQuery({ queryKey, queryFn: () => api<Backup>(endpoint), gcTime: 0 });
  const data = backup.data;
  const [selected, setSelected] = useState('');
  const [cost, setCost] = useState(false);
  const [daily, setDaily] = useState('');
  const change = useMutation({
    mutationFn: (id?: string) =>
      id
        ? api<Backup>(endpoint + '/' + id, { method: 'DELETE' })
        : api<Backup>(endpoint, {
            method: 'PUT',
            body: {
              backupId: selected,
              costAuthorized: cost,
              dailyLimit: Number(daily || data?.dailyDefault),
            },
          }),
    onSuccess: async (_, id) => {
      if (!id) {
        setSelected('');
        setCost(false);
        setDaily('');
      }
      await backup.refetch();
    },
  });
  const name = (project: string) => available.find(p => p.id === project)?.name ?? project;
  const candidate = data?.candidates.find(c => c.backupId === selected);
  const limit = Number(daily || data?.dailyDefault);
  const error = change.error ?? backup.error;
  return (
    <fieldset className="field stack" disabled={change.isPending} data-testid="secretary-backup">
      <legend className="field-label">{t('雲端代理備援')}</legend>
      <p className="muted small">
        {t(
          '預設關閉。開啟後，祕書逾時沒有處理受阻提醒時，由你指定的雲端代理接手同一件工作：只讀這張卡並留一則說明，權限、分享與核准規則都跟祕書相同。',
        )}
      </p>
      {error && (
        <p role="alert" className="error">
          {error.message}
        </p>
      )}
      {data?.items.length === 0 && <div>{t('未開啟')}</div>}
      {data?.items.map(item => (
        <div key={item.id} className="field">
          <span style={{ overflowWrap: 'anywhere' }}>
            {name(item.project)} · {item.name ?? item.backupId} · {termsText(item.terms)} ·{' '}
            {t('每天最多接手 {n} 次', { n: item.dailyLimit })} · {t(statuses[item.status] ?? item.status)}
          </span>
          <button className="btn small" type="button" onClick={() => change.mutate(item.id)}>
            {t('關閉備援')}
          </button>
        </div>
      ))}
      {data && !editing && data.candidates.length === 0 && <div>{t('你還沒有雲端代理可以指定。')}</div>}
      {data && !editing && data.candidates.length > 0 && (
        <>
          <label className="field">
            {t('指定雲端代理')}
            <select
              value={selected}
              onChange={e => {
                setSelected(e.target.value);
                setCost(false);
              }}
            >
              <option value="">{t('選擇雲端代理')}</option>
              {data.candidates.map(c => (
                <option key={c.backupId} value={c.backupId}>
                  {c.name} · {name(c.project)}
                </option>
              ))}
            </select>
          </label>
          {candidate && (
            <>
              <div className="muted small" style={{ overflowWrap: 'anywhere' }}>
                {termsText(candidate.terms)}
              </div>
              <label className="field">
                {t('每天最多接手次數')}
                <input
                  type="number"
                  min={1}
                  max={data.dailyMax}
                  value={daily || data.dailyDefault}
                  onChange={e => setDaily(e.target.value)}
                />
              </label>
              <label className="chk">
                <input type="checkbox" checked={cost} onChange={e => setCost(e.target.checked)} />{' '}
                {t('我授權這位雲端代理接手時使用專案的模型金鑰，產生上述條件內的額外費用')}
              </label>
              <button
                type="button"
                className="btn small"
                disabled={!cost || !Number.isInteger(limit) || limit < 1 || limit > data.dailyMax}
                onClick={() => change.mutate(undefined)}
              >
                {t('開啟備援')}
              </button>
            </>
          )}
        </>
      )}
      {data?.takeovers.slice(0, 5).map(item => (
        <div key={item.itemId} className="muted small" data-testid="backup-takeover">
          {item.cardId} · {name(item.project)} · {item.name ?? '—'} ·{' '}
          {t(takeoverStates[item.state] ?? item.state)} · {new Date(item.at).toLocaleString()}
        </div>
      ))}
    </fieldset>
  );
}
