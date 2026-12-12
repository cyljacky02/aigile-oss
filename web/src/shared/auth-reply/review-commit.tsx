// 請示 commit 時附上卡片的審查結果；版本對不上就先建議退回（舊版 rvCommitBox）
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/api';
import { formatDateTime, L, t } from '../i18n';
import type { AuthMessage } from './types';

interface Review {
  required?: boolean;
  state?: string;
  passed?: { by?: { name: string }; version?: string; at?: string; comment?: string };
  voided?: { version?: string };
  asks?: Record<string, { mismatch?: string | null; reviewed?: string }>;
}

export const cardKeyIn = (text: string) => /\b[A-Z]{2,5}-\d+\b/.exec(text)?.[0] ?? null;
const short = (v = '') => (/^[0-9a-f]{40}$/.test(v) ? v.slice(0, 7) : v);

/** 沒開審查、還沒通過就回 null；mismatch 是「審過的」和「要 commit 的」兩個版本 */
export function useReviewCommit(message: AuthMessage, enabled: boolean) {
  const cardId = cardKeyIn(message.text ?? '');
  const review = useQuery({
    queryKey: ['commit-review', cardId, message.messageId] as const,
    queryFn: async () =>
      (await api<{ review?: Review }>(`/api/cards/${encodeURIComponent(cardId!)}`)).review ?? null,
    enabled: enabled && !!cardId,
    staleTime: 60_000,
    retry: false,
  }).data;
  if (!cardId || !review?.required || !['passed', 'void'].includes(review.state ?? '') || !review.passed)
    return null;
  // 版本比對由伺服器在 AI 發請示時算好；沒有比對結果（以前的請示）才看卡片是不是已作廢
  const check = review.asks?.[message.messageId];
  const target = check ? check.mismatch : review.state === 'void' ? review.voided?.version : null;
  return {
    cardId,
    passed: review.passed,
    mismatch: target ? { reviewed: check?.reviewed ?? review.passed.version, target } : null,
  };
}

export type ReviewCommit = NonNullable<ReturnType<typeof useReviewCommit>>;

export function ReviewBox({ info }: { info: ReviewCommit }) {
  const { passed, mismatch } = info;
  return (
    <div className={`rv-box ${mismatch ? 'rv-void' : 'rv-passed'} in-auth`}>
      <div className="rv-head">
        <b>{t('審查')}</b>{' '}
        <span className={`rv-pill ${mismatch ? 'warn' : 'ok'}`}>
          {mismatch ? t('⚠ 版本對不上') : t('✅ 已審查')}
        </span>
      </div>
      <p className="small">
        {L(
          `${passed.by?.name ?? ''} 通過 ${short(passed.version)}`,
          `${passed.by?.name ?? ''} passed ${short(passed.version)}`,
        )}
        {passed.at ? ` · ${formatDateTime(passed.at)}` : ''}
      </p>
      {passed.comment && (
        <p className="small">{L(`意見：${passed.comment}`, `Comment: ${passed.comment}`)}</p>
      )}
      {mismatch && (
        <p className="rv-comment bad">
          {L(
            `審過的是 ${short(mismatch.reviewed)}，要 commit 的是 ${short(mismatch.target)}。中間改過的程式沒人看過，建議先退回重新送審。`,
            `Reviewed ${short(mismatch.reviewed)}, but the commit is ${short(mismatch.target)}. The changes in between were not reviewed; send it back for review first.`,
          )}
        </p>
      )}
    </div>
  );
}

/** 退回重新送審時送出的原文（給 AI 讀，不翻譯） */
export const sendBackText = (m: NonNullable<ReviewCommit['mismatch']>) =>
  `[回覆] 版本對不上：審過的是 ${short(m.reviewed)}，要 commit 的是 ${short(m.target)}。中間改過的程式沒人看過，請重新送審（aigile_review_request），通過後再請同意 commit。`;
