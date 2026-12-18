// 自己的 AI Token 已過期／快到期的頂部提醒（舊版 drawTokenAlert）：一行、可收起；有新的過期才再出現
import { useState } from 'react';
import { stamp, tokenLevel, useNow } from '../../features/my-ai';
import type { Participant } from '../../shared/api/types';
import { store } from '../../shared/auth/store';
import { L, t } from '../../shared/i18n';

const KEY = 'aigile.tokenAlertHidden';

interface Props {
  me: Participant;
  people: Participant[];
  onFix: () => void;
}
export function TokenAlert({ me, people, onFix }: Props) {
  const [hidden, setHidden] = useState(() => store.get(KEY) ?? '');
  const [open, setOpen] = useState(false);
  const now = useNow(30_000);
  if (me.memberType !== 'human') return null;

  const mine = people
    .filter(p => p.memberType === 'ai' && p.ownerParticipantId === me.participantId && p.status === 'active')
    .map(p => ({ p, level: tokenLevel(p.expiresAt, now) }))
    .filter(x => x.level);
  const sig = (x: (typeof mine)[number]) => `${x.p.participantId}:${x.level}:${x.p.expiresAt}`;
  const seen = new Set(hidden.split(',').filter(Boolean));
  const show = mine.filter(x => !seen.has(sig(x)));
  if (!show.length) return null;

  const hide = () => {
    const value = mine.map(sig).join(',');
    store.set(KEY, value);
    setHidden(value);
    setOpen(false);
  };
  const close = (
    <button
      type="button"
      className="alert-close"
      aria-label={t('收起這則提醒')}
      title={t('收起（有新的過期才會再出現）')}
      onClick={hide}
    >
      ×
    </button>
  );
  // 已過期的排最前面，其次是最快到期的
  const critical = show
    .filter(x => x.level === 'expired' || x.level === '2h')
    .sort((a, b) => Date.parse(a.p.expiresAt!) - Date.parse(b.p.expiresAt!));
  const first = critical[0];
  if (first) {
    const left = Date.parse(first.p.expiresAt!) - now;
    const hours = Math.floor(left / 3600_000);
    const minutes = Math.floor((left % 3600_000) / 60_000);
    const what =
      first.level === 'expired'
        ? L('的 Token 已過期，AI 已停止連線', "'s token has expired and the AI is disconnected")
        : L(`的 Token 剩 ${hours} 小時 ${minutes} 分到期`, `'s token expires in ${hours}h ${minutes}m`);
    const more = critical.length > 1 ? L(`（共 ${critical.length} 位）`, ` (${critical.length} AIs)`) : '';
    return (
      <div id="token-alert" className="token-alert critical" role="status">
        <span className="token-alert-text" title={`${first.p.name} ${what}${more}`}>
          <b>{first.p.name}</b> {what}
          {more}
        </span>
        <button type="button" className="btn alert-btn" onClick={onFix}>
          {t('重發 Token')}
        </button>
        {close}
      </div>
    );
  }
  const list = show
    .map(x => {
      const at = stamp(x.p.expiresAt!);
      return L(
        `「${x.p.name}」Token 24 小時內到期（${at}）`,
        `"${x.p.name}" token expires within 24 hours (${at})`,
      );
    })
    .join(L('、', ', '));
  const text = L(`你的 AI ${list}，到期後 AI 會停止連線。`, `Your AI ${list}. It disconnects once expired.`);
  return (
    <div id="token-alert" className="token-alert" role="status">
      {open ? (
        <div className="ta-card">
          <div>{text}</div>
          <div className="ta-actions">
            <button type="button" className="btn alert-btn primary" onClick={onFix}>
              {t('重發 Token')}
            </button>
            <button type="button" className="btn alert-later" onClick={hide}>
              {t('稍後')}
            </button>
          </div>
        </div>
      ) : (
        <>
          <button type="button" className="ta-one" onClick={() => setOpen(true)}>
            <span className="token-alert-text">{text}</span>
            <span className="ta-go">{t('處理 ›')}</span>
          </button>
          {close}
        </>
      )}
    </div>
  );
}
