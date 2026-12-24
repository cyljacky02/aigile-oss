// 卡片抽屜底部輸入區（.dcompose）：收合鈕、回覆／紀錄／交接／退回分頁、附件拖放與失敗重試
import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import type { Participant } from '../../../shared/api/types';
import { store, TOKEN_KEY, workspaceHeaders } from '../../../shared/auth/store';
import {
  addFiles as addAttachmentFiles,
  AttachmentButton,
  AttachmentGrid,
  clearAttachments,
  inlineAttachments,
  pasteInto,
  uploadCardAttachments,
  useFileDrop,
} from '../../../shared/attachments';
import { CardPicker } from '../../../shared/card-pick';
import { NOTE_TYPE } from '../../../shared/cards';
import { L, t } from '../../../shared/i18n';
import { InlineAnswer, type InlineSubmitPayload } from '../../../shared/inline-answer';
import { toast } from '../../../shared/ui/toast';
import type { CardDetail } from '../types';
import { CardSendBack } from './card-send-back';
import { memberIn } from '../../../shared/permissions/members';

type ComposeMode = 'reply' | 'note' | 'handover' | 'back';

interface PendingFile {
  id: string;
  file: File;
  docId?: string;
}

/** 交接按鈕旁的說明：交給誰、對方會怎麼知道 */
function handoverHint(to?: Participant) {
  if (!to) return t('這個專案沒有可以交接的人');
  const how = to.memberType === 'ai' ? t('會叫醒它') : t('會通知他');
  return t(`交接後負責人變 ${to.name}，${how}`);
}

export function CardCompose({
  card,
  meId,
  participants,
  onReplySubmit,
}: {
  card: CardDetail;
  meId: string;
  participants: Participant[];
  onReplySubmit: (payload: InlineSubmitPayload) => Promise<void>;
}) {
  const qc = useQueryClient();
  const isNote = card.type === NOTE_TYPE;
  const canReturn = !isNote && card.status === '待確認';
  const canHandover =
    !isNote && card.type !== '決策' && !['已完成', '已封存', '已取消'].includes(card.status) && !!card.owner;
  const modes: ComposeMode[] = isNote
    ? ['note']
    : [
        'reply',
        'note',
        ...(canHandover ? (['handover'] as const) : []),
        ...(canReturn ? (['back'] as const) : []),
      ];

  const [open, setOpen] = useState(isNote);
  const [mode, setMode] = useState<ComposeMode>(isNote ? 'note' : 'reply');
  const [noteText, setNoteText] = useState('');
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);
  const [retryState, setRetryState] = useState<{ noteId: string; msg: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState('');

  const hoCandidates = participants.filter(
    person => person.participantId !== meId && memberIn(person, card.project),
  );
  const [selectedHoId, setHoTo] = useState('');
  const hoTo =
    hoCandidates.find(person => person.participantId === selectedHoId)?.participantId ??
    hoCandidates[0]?.participantId ??
    '';
  const [hoProgress, setHoProgress] = useState('');
  const [hoNext, setHoNext] = useState('');

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const noteTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  const effectiveMode: ComposeMode = isNote ? 'note' : modes.includes(mode) ? mode : 'reply';

  function addFiles(list: FileList | File[]) {
    const added: PendingFile[] = [];
    for (const f of Array.from(list)) {
      added.push({ id: `${f.name}-${f.size}-${Math.random().toString(36).slice(2)}`, file: f });
    }
    if (added.length) setPendingFiles(prev => [...prev, ...added]);
  }

  const noteDrop = useFileDrop(files => addFiles(files), { disabled: busy });
  const handoverDrop = useFileDrop(files => addAttachmentFiles(`h:${card.cardId}`, files), {
    disabled: busy,
  });

  async function uploadPendingFiles(noteId: string, list: PendingFile[]): Promise<PendingFile[]> {
    const token = store.get(TOKEN_KEY);
    const updated = [...list];
    for (let i = 0; i < updated.length; i++) {
      const item = updated[i]!;
      if (item.docId) continue;
      const q = new URLSearchParams({ name: item.file.name, cardId: card.cardId, noteId });
      const res = await fetch(`/api/projects/${encodeURIComponent(card.project)}/docs?${q}`, {
        method: 'POST',
        headers: {
          ...workspaceHeaders(),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: item.file,
      });
      const data = (await res.json().catch(() => ({}))) as {
        doc?: { docId?: string };
        error?: { message?: string };
      };
      if (!res.ok) {
        setPendingFiles(updated);
        throw new Error(`${item.file.name}：${data?.error?.message || `HTTP ${res.status}`}`);
      }
      updated[i] = { ...item, docId: data?.doc?.docId || 'ok' };
    }
    return updated;
  }

  async function handleAddNote() {
    const rawText = (noteTextareaRef.current?.value ?? noteText).trim();
    if (!rawText && !pendingFiles.length) {
      setErrMsg(L('請寫一點內容或附上檔案', 'Enter a note or attach a file'));
      return;
    }
    setBusy(true);
    setErrMsg('');
    try {
      const res = await api<{ noteId?: string; note?: { noteId?: string } }>(
        `/api/cards/${encodeURIComponent(card.cardId)}/notes`,
        {
          method: 'POST',
          body: { text: rawText || L('（附件）', '(Attachment)') },
        },
      );
      const noteId = res.noteId || res.note?.noteId || '';
      if (pendingFiles.length) {
        try {
          await uploadPendingFiles(noteId, pendingFiles);
        } catch (err) {
          const msg = (err as Error).message;
          setRetryState({ noteId, msg });
          setErrMsg(msg);
          await qc.invalidateQueries({ queryKey: keys.cardDetail(card.cardId) });
          return;
        }
      }
      setNoteText('');
      if (noteTextareaRef.current) noteTextareaRef.current.value = '';
      setPendingFiles([]);
      setRetryState(null);
      await qc.invalidateQueries({ queryKey: keys.cardDetail(card.cardId) });
      toast(L('已記下', 'Note saved'));
    } catch (err) {
      setErrMsg((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleRetryUpload() {
    if (!retryState) return;
    setBusy(true);
    setErrMsg('');
    try {
      await uploadPendingFiles(retryState.noteId, pendingFiles);
      setNoteText('');
      if (noteTextareaRef.current) noteTextareaRef.current.value = '';
      setPendingFiles([]);
      setRetryState(null);
      await qc.invalidateQueries({ queryKey: keys.cardDetail(card.cardId) });
      toast(L('附件已存上', 'Attachments uploaded'));
    } catch (err) {
      const msg = `附件還是沒存上：${(err as Error).message}`;
      setRetryState({ ...retryState, msg });
      setErrMsg(msg);
    } finally {
      setBusy(false);
    }
  }

  async function handleHandover() {
    if (!hoTo || !hoProgress.trim()) {
      setErrMsg(L('請選擇對象並填寫做到哪', 'Select a recipient and describe progress'));
      return;
    }
    setBusy(true);
    setErrMsg('');
    try {
      await uploadCardAttachments(`h:${card.cardId}`, card.project, card.cardId);
      clearAttachments(`h:${card.cardId}`);
      await api(`/api/cards/${encodeURIComponent(card.cardId)}/handover`, {
        method: 'POST',
        body: {
          toId: hoTo,
          ...(hoNext.trim()
            ? { progress: hoProgress.trim(), nextStep: hoNext.trim() }
            : { note: hoProgress.trim() }),
          version: card.version,
        },
      });
      setHoProgress('');
      setHoNext('');
      await qc.invalidateQueries({ queryKey: keys.cardDetail(card.cardId) });
      await qc.invalidateQueries({ queryKey: keys.cards() });
      toast(L('已交接', 'Handed over'));
    } catch (err) {
      setErrMsg((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const modeLabel: Record<ComposeMode, string> = {
    reply: L('回覆', 'Reply'),
    note: L('紀錄', 'Note'),
    handover: L('交接', 'Hand over'),
    back: L('退回', 'Send back'),
  };

  if (!open && !isNote) {
    const label = L(
      `寫${modes.map(m => modeLabel[m]).join('、')}…`,
      `Write: ${modes.map(m => modeLabel[m]).join(', ')}…`,
    );
    return (
      <div className="dcompose dcompose-min" aria-label={L('輸入區', 'Input')}>
        <button
          type="button"
          className={`dcompose-open${noteText.trim() || pendingFiles.length ? ' has-draft' : ''}`}
          data-act="compose-open"
          aria-expanded="false"
          onClick={() => setOpen(true)}
        >
          {label}
        </button>
      </div>
    );
  }
  const selectedHoName = participants.find(p => p.participantId === hoTo)?.name || '…';

  return (
    <div className="dcompose" aria-label={L('輸入區', 'Input')}>
      {modes.length > 1 && (
        <div className="cmode-row">
          <div className="seg-scope cmode" role="tablist" aria-label={L('要做什麼', 'Action')}>
            {modes.map(m => (
              <button
                key={m}
                type="button"
                role="tab"
                data-cmode={m}
                aria-selected={effectiveMode === m}
                onClick={() => {
                  setErrMsg('');
                  setMode(m);
                }}
              >
                {modeLabel[m]}
              </button>
            ))}
          </div>
          {!isNote && (
            <button
              type="button"
              className="btn small dcompose-fold"
              data-act="compose-fold"
              aria-expanded="true"
              onClick={() => setOpen(false)}
            >
              {L('收起', 'Collapse')}
            </button>
          )}
        </div>
      )}

      {retryState && (
        <div className="cretry" role="status">
          <span className="small">{retryState.msg}</span>
          <button
            type="button"
            className="btn small"
            data-act="att-retry"
            disabled={busy}
            onClick={() => void handleRetryUpload()}
          >
            {busy ? L('上傳中…', 'Uploading…') : L('重試上傳附件', 'Retry upload')}
          </button>
        </div>
      )}

      {effectiveMode === 'reply' && (
        <InlineAnswer
          itemKey={`k:${card.cardId}`}
          kind="card"
          meId={meId}
          card={card}
          members={participants}
          attachments={inlineAttachments}
          onSubmit={onReplySubmit}
        />
      )}

      {effectiveMode === 'note' && (
        <div className={`att-box ${noteDrop.dropClass}`} {...noteDrop.dropProps}>
          {pendingFiles.length > 0 && (
            <div className="att-grid">
              {pendingFiles.map(item => (
                <div key={item.id} className="up-cell">
                  <span className="small">{item.file.name}</span>
                  <button
                    type="button"
                    className="btn icon small"
                    aria-label={t('移除')}
                    onClick={() => setPendingFiles(prev => prev.filter(x => x.id !== item.id))}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="inl-field">
            <textarea
              ref={noteTextareaRef}
              id="note-text"
              className="inl-text"
              rows={2}
              maxLength={1000}
              defaultValue={noteText}
              placeholder={L('寫一筆紀錄（只存卡上，不通知）', 'Write a note (card only, no notification)')}
              aria-label={L('寫一筆紀錄', 'Write a note')}
              onChange={e => setNoteText(e.target.value)}
            />
            <CardPicker project={card.project} selfId={card.cardId} />
          </div>
          <div className="att-bar">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              onChange={e => {
                if (e.target.files?.length) addFiles(e.target.files);
                e.target.value = '';
              }}
            />
            <button type="button" className="btn small" onClick={() => fileInputRef.current?.click()}>
              📎 {L('附加檔案', 'Attach')}
            </button>
            {!retryState && (
              <button
                type="button"
                className="btn small primary"
                data-act="add-note"
                disabled={busy}
                onClick={() => void handleAddNote()}
              >
                {L('記下', 'Save note')}
              </button>
            )}
          </div>
        </div>
      )}

      {effectiveMode === 'handover' && (
        <div className="stack">
          <label className="cfield">
            {L('給', 'To')}{' '}
            <select
              data-ho-to
              value={hoTo}
              aria-label={L('交給誰', 'Hand over to')}
              onChange={e => setHoTo(e.target.value)}
            >
              {hoCandidates.map(p => (
                <option key={p.participantId} value={p.participantId}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <div className={`att-box ${handoverDrop.dropClass}`} {...handoverDrop.dropProps}>
            <AttachmentGrid itemKey={`h:${card.cardId}`} />
            <div className="inl-field">
              <textarea
                className="inl-text"
                rows={2}
                maxLength={200}
                data-cdraft={`h:${card.cardId}`}
                value={hoProgress}
                placeholder={L('做到哪：我做完了什麼（必填）', 'Progress: what I finished (required)')}
                onChange={e => setHoProgress(e.target.value)}
                onPaste={e => pasteInto(`h:${card.cardId}`, e)}
              />
              <CardPicker project={card.project} selfId={card.cardId} />
            </div>
            <div className="inl-field">
              <textarea
                className="inl-text ho-next"
                rows={1}
                maxLength={90}
                data-cdraft={`hn:${card.cardId}`}
                value={hoNext}
                placeholder={L('下一步：希望對方接著做什麼（選填）', 'Next step (optional)')}
                onChange={e => setHoNext(e.target.value)}
              />
              <CardPicker project={card.project} selfId={card.cardId} />
            </div>
            <div className="att-bar">
              <AttachmentButton itemKey={`h:${card.cardId}`} />
              <span className="muted small ho-hint">
                {handoverHint(participants.find(p => p.participantId === hoTo))}
              </span>
              <button
                type="button"
                className="btn small primary"
                data-act="ho-go"
                disabled={!hoTo || busy}
                onClick={() => void handleHandover()}
              >
                {L(`交接給 ${selectedHoName}`, `Hand over to ${selectedHoName}`)}
              </button>
            </div>
          </div>
        </div>
      )}

      <CardSendBack card={card} active={effectiveMode === 'back'} onError={setErrMsg} />

      <p className="error small" id="cmp-err" role="alert">
        {errMsg}
      </p>
    </div>
  );
}
