// 雲端 AI 的「雲端」分頁與每輪上限
import { useState, type FormEvent } from 'react';
import { api } from '../../../shared/api/api';
import { L, t } from '../../../shared/i18n';
import { Modal } from '../../../shared/ui/modal';
import { toast } from '../../../shared/ui/toast';
import { when } from '../when';
import type { MyAiItem } from '../types';

const shortCount = (n: number | undefined) =>
  n && n >= 1000 ? `${Math.round(n / 100) / 10}k`.replace('.0k', 'k') : String(n || 0);
const RESULT: Record<string, [string, string]> = {
  replied: ['已回覆', ''],
  idle: ['沒有要做的', ''],
  limit: ['到上限停', 'error'],
  error: ['出錯', 'error'],
  running: ['處理中', ''],
};

export function CloudPanel({
  ai,
  onAct,
  onModels,
}: {
  ai: MyAiItem;
  onAct: (act: string) => void;
  /** 開專案的模型設定；沒給＝這個人不能改，只說已通知誰 */
  onModels?: () => void;
}) {
  const c = ai.cloud!;
  const runs = c.runs ?? [];
  return (
    <div className="cl-panel">
      {c.state === 'error' && (
        <p className="cl-alert" role="alert">
          ⚠ {c.stateNote}
          {onModels ? (
            <>
              {' '}
              <button type="button" className="link small" onClick={onModels}>
                {t('到模型設定')}
              </button>
            </>
          ) : (
            t('（已通知專案負責人和管理員）')
          )}
        </p>
      )}
      {c.state === 'retry' && (
        <p className="cl-wait" role="status">
          {c.stateNote}
        </p>
      )}
      <p className="cl-today">
        <b>{t('今天')}</b>{' '}
        <span className="muted">
          {L(
            `叫醒 ${c.today?.runs ?? 0} 次 · 共 ${shortCount(c.today?.tokens)} token`,
            `woken ${c.today?.runs ?? 0} times · ${shortCount(c.today?.tokens)} tokens`,
          )}
        </span>
      </p>
      <p className="muted small">
        {L(
          `每輪上限：最多 ${c.maxTools} 次工具、${shortCount(c.maxTokens)} token。用量只有主人和管理員看得到。`,
          `Per-run limit: up to ${c.maxTools} tool calls, ${shortCount(c.maxTokens)} tokens. Only the owner and admins see usage.`,
        )}
      </p>
      {runs.length ? (
        <div className="cl-runs">
          <table>
            <caption className="sr-only">{L('執行紀錄', 'Run history')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('時間')}</th>
                <th scope="col">{t('叫醒原因')}</th>
                <th scope="col" className="num">
                  {t('工具')}
                </th>
                <th scope="col" className="num">
                  token
                </th>
                <th scope="col">{t('結果')}</th>
              </tr>
            </thead>
            <tbody>
              {runs.map(r => {
                const [label, tone] = RESULT[r.result] ?? [r.result, ''];
                return (
                  <tr key={r.startedAt}>
                    <td>{when(r.startedAt)}</td>
                    <td>{r.reason ? t(r.reason) : '—'}</td>
                    <td className="num">{r.tools}</td>
                    <td className="num">{shortCount(r.tokens)}</td>
                    <td>
                      <span className={tone || undefined}>{t(label)}</span>
                      {r.result === 'error' && r.note && (
                        <span className="muted small cl-note">{r.note}</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted small">{t('還沒被叫醒過。在群組 @ 它試試。')}</p>
      )}
      <div className="row">
        <button className="btn small" type="button" onClick={() => onAct('cloud-limit')}>
          {t('每輪上限')}
        </button>
        <button
          className="btn small"
          type="button"
          disabled={c.state === 'error'}
          onClick={() => onAct('cloud-run')}
        >
          {t('再跑一輪')}
        </button>
        <button className="btn small" type="button" onClick={() => onAct('edit')}>
          {t('編輯')}
        </button>
      </div>
    </div>
  );
}

export function CloudLimitDialog({ ai, onClose }: { ai: MyAiItem; onClose: (saved: boolean) => void }) {
  const [tools, setTools] = useState(String(ai.cloud?.maxTools ?? 20));
  const [tokens, setTokens] = useState(String(ai.cloud?.maxTokens ?? 50_000));
  const [error, setError] = useState('');
  async function save(event: FormEvent) {
    event.preventDefault();
    try {
      await api(`/api/my-ais/${encodeURIComponent(ai.participantId)}/cloud`, {
        method: 'PATCH',
        body: { maxTools: Number(tools), maxTokens: Number(tokens) },
      });
      toast(t('已儲存每輪上限'));
      onClose(true);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <Modal
      title={`${t('每輪上限')} · ${ai.name}`}
      size="narrow"
      onClose={() => onClose(false)}
      foot={
        <>
          <button className="btn" type="button" onClick={() => onClose(false)}>
            {t('取消')}
          </button>
          <button className="btn primary" type="submit" form="cl-form">
            {t('儲存')}
          </button>
        </>
      }
    >
      <form id="cl-form" noValidate onSubmit={e => void save(e)}>
        <p className="muted small">
          {t('一輪是被叫醒一次到回覆完。到上限就停下來交代進度，主人可以再跑一輪。')}
        </p>
        <div className="limit-row">
          {L('最多 ', 'Up to ')}
          <input
            type="number"
            min={1}
            max={100}
            autoFocus
            value={tools}
            aria-label={t('每輪工具次數')}
            onChange={e => setTools(e.target.value)}
          />{' '}
          {L('次工具、', 'tool calls, ')}
          <input
            type="number"
            min={1000}
            max={1_000_000}
            step={1000}
            value={tokens}
            aria-label={t('每輪 token')}
            onChange={e => setTokens(e.target.value)}
          />{' '}
          {L('token', 'tokens')}
        </div>
        <p className="error" role="alert">
          {error}
        </p>
      </form>
    </Modal>
  );
}
