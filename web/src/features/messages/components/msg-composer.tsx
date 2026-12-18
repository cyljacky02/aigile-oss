import { adminIdsOf } from '../../../shared/permissions/members';
import { ttlLabel } from '../../../shared/ui/file-ttl';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { api, type ApiError } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { useParticipants, useProjects } from '../../../shared/api/queries';
import type { Participant } from '../../../shared/api/types';
import { mentionBody, mentionPeople, noteRecentAt, recentAt, RECENT_SHOWN } from '../mention';
import { ComposerHints, SendTo } from './composer-hints';
import { AmbiguousMention, replaceAmbiguous, type Ambiguity } from './ambiguous-mention';
import { MentionPicker } from './mention-picker';
import {
  addFiles,
  AttachmentButton,
  AttachmentGrid,
  attachmentProblem,
  clearAttachments,
  pasteInto,
  setBusy as setAttBusy,
  uploadAttachments,
  useAttachments,
  useFileDrop,
} from '../../../shared/attachments';
import { CardPicker } from '../../../shared/card-pick';
import { L, t } from '../../../shared/i18n';
import { useLive } from '../../../shared/live';
import { Select } from '../../../shared/ui/select';
import { setFlowNote } from '../../../shared/auth-reply/flow-note-store';
import type { FlowNote } from '../../../shared/auth-reply/types';
import { markAnswered } from '../../../shared/todo';
import { toast } from '../../../shared/ui/toast';
import { takePendingMention } from '../../../shared/mention-insert';
import { MSG_TAGS } from '../logic';
import type { MsgItem } from '../types';

export const COMPOSER_ATT = 'composer';

function newRequestId() {
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function MsgComposer({
  fileTtlHours,
  project,
  meId,
  replyTo,
  onClearReply,
  onSent,
  loading,
}: {
  fileTtlHours?: number;
  project: string;
  meId: string;
  replyTo: (MsgItem & { replyCardId?: string }) | null;
  onClearReply: () => void;
  loading?: boolean;
  onSent: (msg: MsgItem) => void;
}) {
  const live = useLive();
  const qc = useQueryClient();
  const partQ = useParticipants();
  const att = useAttachments(COMPOSER_ATT);
  const input = useRef<HTMLTextAreaElement>(null);
  // 從別頁按「@ 提及」過來：訊息頁剛載好時把 @名字 接上
  useEffect(() => takePendingMention(input.current), []);
  const mentionAt = useRef<number | null>(null);
  const [tag, setTag] = useState('');
  const [text, setText] = useState('');
  // 手機寬度：提示字改短，不然被截成「…mention a membe」
  const phoneWidth = typeof matchMedia === 'function' && matchMedia('(max-width: 600px)').matches;
  const [mentionOpen, setMentionOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const composerDrop = useFileDrop(files => addFiles(COMPOSER_ATT, files), { disabled: sending });

  const people = (partQ.data ?? []).filter(p => p.participantId !== meId && p.memberType !== 'system');
  const targetProject = replyTo?.project || (project === 'hub' || project === 'cross' ? 'all' : project);

  const meta = useProjects().data;
  const mentionScope = {
    project: targetProject === 'all' ? null : targetProject,
    meId,
    adminIds: adminIdsOf(meta),
    readOnly: meta?.readOnly,
  };
  const mentionOptions = mentionOpen ? withRecentFirst(mentionPeople(people, mentionScope)) : [];

  function openMention() {
    const start = input.current?.selectionStart ?? text.length;
    const end = input.current?.selectionEnd ?? start;
    const before = text.slice(0, start);
    const separator = before && !/\s$/.test(before) ? ' ' : '';
    mentionAt.current = start + separator.length;
    setText(before + separator + '@' + text.slice(end));
    setMentionOpen(true);
  }

  const [ambiguity, setAmbiguity] = useState<Ambiguity | null>(null);
  const [ask, setAsk] = useState<ReadonlyMap<string, boolean>>(() => new Map());

  function insertMention(name: string, participantId?: string) {
    if (participantId) noteRecentAt(participantId);
    const at = mentionAt.current;
    setText(prev =>
      at !== null && prev[at] === '@'
        ? prev.slice(0, at) + `@${name} ` + prev.slice(at + 1)
        : `${prev.trimEnd()}${prev.trim() ? ' ' : ''}@${name} `,
    );
    mentionAt.current = null;
    setMentionOpen(false);
    input.current?.focus();
  }

  async function send() {
    const trimmed = text.trim();
    const hasFiles = att.items.length > 0;
    if ((!trimmed && !hasFiles) || sending) return;

    if (loading) {
      toast(L('訊息還在載入，載好再送', 'Messages are still loading. Send once they appear.'));
      return;
    }

    const maxLen = hasFiles ? 1500 : 2000;
    if (trimmed.length > maxLen) {
      toast(L(`訊息上限 ${maxLen} 字（目前 ${trimmed.length} 字）`, `Message limit is ${maxLen} chars`));
      return;
    }

    const problem = attachmentProblem(COMPOSER_ATT);
    if (problem) {
      setError(t(problem));
      return;
    }

    const fullText = tag && trimmed && !trimmed.startsWith(`[${tag}]`) ? `[${tag}] ${trimmed}` : trimmed;
    const to = mentionBody(fullText, partQ.data ?? [], mentionScope, replyTo?.author?.participantId, ask);

    setError('');
    setAmbiguity(null);
    setSending(true);
    setAttBusy(COMPOSER_ATT, true);
    let uploading = hasFiles;
    try {
      let fileIds: string[] | undefined;
      if (hasFiles) {
        fileIds = (await uploadAttachments(COMPOSER_ATT, targetProject)) ?? undefined;
        uploading = false;
      }
      const msg = await api<MsgItem & { flowNote?: FlowNote }>('/api/messages', {
        method: 'POST',
        body: {
          ...(fullText ? { text: fullText } : {}),
          ...(fileIds?.length ? { fileIds } : {}),
          requestId: newRequestId(),
          ...(replyTo ? { replyToMessageId: replyTo.messageId } : {}),
          ...(replyTo?.replyCardId ? { cardId: replyTo.replyCardId } : {}),
          ...to,
          project: targetProject,
        },
      });
      setText('');
      setTag('');
      setAsk(new Map());
      if (hasFiles) clearAttachments(COMPOSER_ATT);
      onClearReply();
      onSent(msg);
      live?.pullSoon();
      if (replyTo) {
        setFlowNote(replyTo.messageId, msg.flowNote); // 打「同意照辦」算進流程了沒，留在那則訊息上
        // 回覆了某則訊息＝處理了它：「要你處理」「要你回覆」馬上移走，不等輪詢（伺服器同時把那則的通知標已讀）
        markAnswered([replyTo.messageId]);
        void qc.invalidateQueries({ queryKey: keys.team() });
        void qc.invalidateQueries({ queryKey: keys.notifications() });
      }
    } catch (err) {
      const { code, detail, raw } = err as ApiError;
      // 伺服器只給候選人；撞名的那個名字寫在原文的「@名字」裡
      const name = /「@(.+?)」/.exec(raw ?? '')?.[1];
      const candidates = detail?.candidates as Ambiguity['candidates'] | undefined;
      if (code === 'AMBIGUOUS_MENTION' && name && candidates) setAmbiguity({ name, candidates });
      else if (code === 'INVALID_ENCODING')
        setError(
          L(
            '訊息含亂碼字元（�），請確認編碼或刪掉那個字元後再送。',
            'The message contains garbled characters (�). Fix them and send again.',
          ),
        );
      else if (hasFiles) {
        const why = (err as Error).message;
        setError(
          uploading
            ? L(
                `上傳失敗：${why}（文字和附件都還在，可以再按一次送出）`,
                `Upload failed: ${why} (your text and files are kept; send again)`,
              )
            : L(
                `送出失敗：${why}（文字和附件都還在，可以再按一次送出）`,
                `Send failed: ${why} (your text and files are kept; send again)`,
              ),
        );
      } else setError((err as Error).message);
    } finally {
      setSending(false);
      setAttBusy(COMPOSER_ATT, false);
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  }

  return (
    <div
      className={`composer ${composerDrop.dropClass}`}
      data-testid="msg-composer"
      {...composerDrop.dropProps}
    >
      {replyTo && (
        <div className="reply-bar" role="status">
          <span className="reply-bar-main">
            {L('回覆', 'Replying to')} <b>{replyTo.author?.name || '?'}</b>
            {replyTo.replyCardId ? (
              <span className="reply-card-pill" data-reply-card={replyTo.replyCardId}>
                {L(`接在 ${replyTo.replyCardId} 的討論`, `in ${replyTo.replyCardId} thread`)}
              </span>
            ) : (
              `：${(replyTo.text || '').slice(0, 60)}`
            )}
          </span>
          <button
            type="button"
            className="btn icon small"
            aria-label={L('取消回覆', 'Cancel reply')}
            onClick={onClearReply}
          >
            ✕
          </button>
        </div>
      )}

      <AttachmentGrid itemKey={COMPOSER_ATT} />

      {mentionOptions.length > 0 && (
        <div className="mention-pop row wrap" role="listbox" aria-label={L('找人', 'Mention member')}>
          {mentionOptions.map(p => (
            <button
              key={p.participantId}
              type="button"
              className="btn small"
              onClick={() => insertMention(p.name, p.participantId)}
            >
              @{p.name}
            </button>
          ))}
        </div>
      )}

      <div className="composer-row">
        <div className="input-wrap">
          <textarea
            id="input"
            ref={input}
            rows={1}
            maxLength={2000}
            disabled={sending}
            placeholder={
              phoneWidth
                ? L('輸入訊息…', 'Message…')
                : L('輸入訊息，輸入 @ 提及成員', 'Type a message; type @ to mention a member')
            }
            aria-describedby="composer-hint"
            value={text}
            onChange={e => {
              setText(e.target.value);
              setMentionOpen(false);
              setError('');
            }}
            onKeyDown={onKeyDown}
            onPaste={e => pasteInto(COMPOSER_ATT, e)}
          />
          {ambiguity && (
            <AmbiguousMention
              value={ambiguity}
              ownerOf={id => {
                const owner = (partQ.data ?? []).find(p => p.participantId === id)?.ownerParticipantId;
                return (partQ.data ?? []).find(p => p.participantId === owner)?.name;
              }}
              onPick={replacement => {
                setText(prev => replaceAmbiguous(prev, ambiguity.name, replacement));
                setAmbiguity(null);
                input.current?.focus();
              }}
              onClose={() => setAmbiguity(null)}
            />
          )}
          <MentionPicker
            people={partQ.data ?? []}
            scope={mentionScope}
            projectName={meta?.items.find(p => p.id === mentionScope.project)?.name}
          />
          <CardPicker
            id="mention-list"
            project={targetProject === 'all' ? null : targetProject}
            allProjects={targetProject === 'all'}
          />
        </div>

        <div className="composer-tools">
          <AttachmentButton itemKey={COMPOSER_ATT} disabled={sending} />
          <button
            type="button"
            className="btn attach"
            id="at-btn"
            aria-expanded={mentionOpen}
            aria-label={L('提及成員', 'Mention a member')}
            onClick={() => (mentionOpen ? setMentionOpen(false) : openMention())}
          >
            @
          </button>
          <Select
            className="composer-tag"
            label={L('訊息類型', 'Message tag')}
            value={tag}
            options={MSG_TAGS.map(([k, zh, en]) => ({
              value: k,
              label: k ? `[${k}] ${L(zh, en)}` : L('類型：一般', 'Type: General'),
              keep: true,
            }))}
            onChange={setTag}
          />
          <SendTo
            scope={mentionScope}
            projects={meta?.items ?? []}
            following={
              !!replyTo && replyTo.project !== (project === 'hub' || project === 'cross' ? 'all' : project)
            }
          />
          <button
            id="send"
            type="button"
            className="btn primary send"
            disabled={loading || sending || (!text.trim() && att.items.length === 0)}
            onClick={() => void send()}
          >
            {sending ? L('送出中…', 'Sending…') : L('送出', 'Send')}
          </button>
        </div>
      </div>

      <ComposerHints
        text={text}
        people={partQ.data ?? []}
        scope={mentionScope}
        projects={meta?.items ?? []}
        replyAuthor={replyTo?.author?.participantId}
        ask={ask}
        onAsk={setAsk}
      />
      {error && (
        <p id="composer-error" className="error small" role="alert">
          {error}
        </p>
      )}
      <p id="composer-hint" className="composer-hint">
        {replyTo
          ? replyTo.replyCardId
            ? L(
                `送出後：掛在 ${replyTo.replyCardId}，排在這個群組最後`,
                `After sending: attached to ${replyTo.replyCardId}, at the end of this group`,
              )
            : L('送出後：一般回覆，不掛任何卡', 'After sending: a normal reply, not tied to any card')
          : L(
              `Enter 送出 · Shift+Enter 換行 · 輸入 @ 提及成員 · 上傳的文件於 ${ttlLabel(fileTtlHours)}後自動刪除`,
              `Enter to send · Shift+Enter for new line · type @ to mention · uploaded files are deleted after ${ttlLabel(fileTtlHours)}`,
            )}
      </p>
    </div>
  );
}

/** 最近 @ 過的人排在前面（最多 5 位），其餘維持原順序 */
function withRecentFirst(list: Participant[]) {
  const recent = recentAt()
    .flatMap(id => list.find(p => p.participantId === id) ?? [])
    .slice(0, RECENT_SHOWN);
  return [...recent, ...list.filter(p => !recent.includes(p))];
}
