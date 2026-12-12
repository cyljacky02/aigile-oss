// 回覆之後看到的：已回覆列、同意進度、打字不算的提醒、流程結果
import { formatShortTime, L, t } from '../i18n';
import { parseQuestions } from './logic';
import { answerPicks, earlyIds, grantReplyShort, PROXY_RE, typedIgnoredIds, voidedBatch } from './status';
import type { Approval, AuthMessage, FlowNote } from './types';
import { scrollBehavior } from '../ui/motion';

const STEP: Record<string, [string, string]> = {
  commit: ['提交', 'Commit'],
  pushMain: ['推主分支', 'Push main'],
  deploy: ['部署', 'Deploy'],
  migrate: ['正式庫遷移', 'Migration'],
};
const ACT: Record<string, [string, string]> = {
  commit: ['commit', 'commit'],
  pushMain: ['push', 'push'],
  deploy: ['部署', 'deploy'],
  migrate: ['正式庫遷移', 'migration'],
};
const pick = (map: Record<string, [string, string]>, key: string) => (map[key] ? L(...map[key]) : key);
const time = (iso?: string) => formatShortTime(iso);
const oneLine = (text: string, max: number) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? line.slice(0, max) + '…' : line;
};

export function ApprovalsNote({ approvals = [] }: { approvals?: Approval[] }) {
  const stale = voidedBatch(approvals);
  if (stale) {
    const moved = stale.currentVersion && stale.currentVersion !== stale.version;
    return (
      <div className="muted small batch-void-note" role="status" data-batch-void>
        {moved
          ? L(
              `批次改到 v${stale.currentVersion}，要等 REL 重新請示`,
              `Batch changed to v${stale.currentVersion}. Wait for REL to request approval again.`,
            )
          : L(
              '請示與批次不符，要等 REL 重新請示',
              'This request does not match the batch. Wait for REL to request approval again.',
            )}
      </div>
    );
  }
  // 打字同意沒算也列出「已同意 0／1」；只要一位、還沒人同意時不顯示
  const typed = approvals.some(a => a.typedOkIgnored?.length || a.earlyIgnored?.length);
  if (!approvals.length) return null;
  if (!typed && approvals.every(a => a.need <= 1 && !a.have && !a.notCounted?.length)) return null;
  const names = (list: { name: string }[] = []) => list.map(p => p.name).join(L('、', ', '));
  return (
    <div className="muted small approvals-note" data-approvals>
      {approvals.map((a, i) => (
        <div key={i} className={`approval-line${a.done ? ' done' : ''}`}>
          <span>
            {pick(ACT, a.action)}
            {a.repoName ? ' ' + a.repoName : ''}
            {a.sha ? <code> {a.sha.slice(0, 7)}</code> : null}
          </span>
          {L(`：已同意 ${a.have}／${a.need}`, `: Approved ${a.have}/${a.need}`)}
          {a.done
            ? ' ✓'
            : a.missing?.length
              ? L(`，還差 ${names(a.missing)}`, `, waiting for ${names(a.missing)}`)
              : ''}
          {a.shaMismatch && (
            <span className="approval-warn" data-sha-mismatch>
              {L(
                `（跟卡上交的版本 ${a.shaMismatch.reported.slice(0, 7)} 不同，不算；要用交的版本重新請示）`,
                ` (does not match the version on the card, ${a.shaMismatch.reported.slice(0, 7)}; request approval again with that version)`,
              )}
            </span>
          )}
          {!!a.notCounted?.length && (
            <span className="approval-warn" data-not-counted>
              {L(
                `（${names(a.notCounted)} 不在能同意的人裡，不算）`,
                ` (${names(a.notCounted)} cannot approve this step, so it does not count)`,
              )}
            </span>
          )}
        </div>
      ))}
    </div>
  );
}

export function TypedHint({ approvals }: { approvals?: Approval[] }) {
  const ids = [...typedIgnoredIds(approvals)];
  if (!ids.length) return null;
  return (
    <div className="approval-warn" role="alert" data-typed-ok={ids.join(' ')}>
      {t('打字的「同意照辦」不算同意，請按上面的按鈕。')}
    </div>
  );
}

export function FlowNotes({
  note,
  onOpenCard,
}: {
  note?: FlowNote;
  onOpenCard?: (cardId: string, stepId?: string) => void;
}) {
  if (!note) return null;
  return (
    <>
      {note.counted?.map(x => (
        <div className="flow-note ok" role="status" key={'c' + x.cardId + x.stepName}>
          {L(
            `已同意，已算進流程：${x.cardId}「${x.stepName}」。卡片上不用再按。`,
            `Approved and counted: ${x.cardId} “${x.stepName}”. No need to approve on the card.`,
          )}
        </div>
      ))}
      {note.recorded?.map(x => (
        <div className="flow-note ok" role="status" key={'r' + x.cardId + x.stepName}>
          {L(
            `已同意，先記下來：${x.cardId}「${x.stepName}」。做的人標完成時版本沒變就直接往下走，你不用再按。`,
            `Approved, recorded: ${x.cardId} “${x.stepName}”. It moves on when the doer marks it done with the same version.`,
          )}
        </div>
      ))}
      {note.notCounted?.map(x => (
        <div className="flow-note warn" role="alert" key={'n' + x.cardId + x.stepName}>
          <b>{L(`沒算進流程：${x.text ?? ''}`, `Not counted: ${x.text ?? ''}`)}</b>
          <br />
          <a
            className="link small"
            href={x.link?.replace(/^\//, '') || `#card/${encodeURIComponent(x.cardId)}`}
            onClick={event => {
              if (!onOpenCard) return;
              event.preventDefault();
              onOpenCard(x.cardId, x.stepId ?? undefined);
            }}
          >
            {x.stepName
              ? L(`到 ${x.cardId}「${x.stepName}」 按`, `Open ${x.cardId} “${x.stepName}”`)
              : L(`打開卡片 ${x.cardId}`, `Open card ${x.cardId}`)}
          </a>
        </div>
      ))}
    </>
  );
}

export function Answered({ message, reply }: { message: AuthMessage; reply: AuthMessage }) {
  const approvals = message.approvals;
  const body = (reply.text ?? '').replace(/^\s*\[回覆\]\s*/, '');
  const plain = body.replace(PROXY_RE, '');
  const qs = parseQuestions(message.text ?? '');
  const picks = answerPicks(qs, plain);
  const stale = voidedBatch(approvals);
  const early = !stale && earlyIds(approvals).has(reply.messageId);
  const notYet = !stale && !early && typedIgnoredIds(approvals).has(reply.messageId);
  const label = stale
    ? t('已回覆（已作廢）')
    : early
      ? t('已回覆（還沒輪到，不算）：')
      : notYet
        ? t('已回覆（還沒算同意）：')
        : t('已回覆：');
  const short = grantReplyShort(plain);
  const steps = [
    ...new Set(
      (approvals ?? []).filter(a => !a.done && a.earlyIgnored?.length).map(a => pick(STEP, a.action)),
    ),
  ].join(L('、', ', '));
  const tone = stale ? ' batch-void' : early ? ' too-early' : notYet ? ' not-counted' : '';
  const jump = () =>
    document
      .getElementById(`msg-${reply.messageId}`)
      ?.scrollIntoView({ behavior: scrollBehavior(), block: 'center' });
  return (
    <div className={`auth-row sent answered${tone}`} data-answer-of={reply.messageId}>
      <button type="button" className="ans-jump" title={t('跳到這則回覆')} onClick={jump}>
        <b>{label}</b>
        {!stale && <span className="ans-text">{oneLine(short ? L(short.zh, short.en) : plain, 60)}</span>}
        <span className="muted small">
          · {PROXY_RE.exec(body)?.[1] ?? reply.author?.name} · {time(reply.createdAt)}
        </span>
      </button>
      {qs.some((_, i) => picks[i]) && (
        <div className="ans-picks">
          {qs.map((q, i) => {
            const chosen = q.opts.find(o => o.key === picks[i]);
            return (
              chosen && (
                <span className="ans-pick" key={i}>
                  {qs.length > 1 ? L(`問題${q.no} `, `Question ${q.no} `) : ''}
                  <b>{chosen.key}</b> {chosen.label}
                  <span className="ans-tag">{t('已選')}</span>
                </span>
              )
            );
          })}
        </div>
      )}
      {early && (
        <div className="muted small" data-early>
          {L(
            `你已同意，卡片的「${steps}」還沒輪到，這次不算；輪到時請再按一次。`,
            `You approved, but the card has not reached "${steps}" yet, so it does not count. Please press again when it does.`,
          )}
        </div>
      )}
      {!early && !notYet && <ApprovalsNote approvals={approvals} />}
    </div>
  );
}
