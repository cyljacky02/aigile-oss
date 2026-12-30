// 流程設定「💬 跟 AI 討論」側欄：支援專案雲端模型與在線「我的 AI」、以目前存的流程為底開新討論、
// 舊討論清單與清除紀錄、.md/.txt 附檔、選項快捷鈕、未儲存提醒，以及把 AI 提案送到左側流程圖預覽
import { useEffect, useRef, useState, type ChangeEvent, type DragEvent, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../../../shared/api/api';
import { L, t } from '../../../shared/i18n';
import { confirmDialog } from '../../../shared/ui/confirm';
import { Menu, MenuItem } from '../../../shared/ui/menu';
import { toast } from '../../../shared/ui/toast';
import { shortTime } from '../../card/logic';
import type { WorkflowAfterConfig, WorkflowStepConfig } from '../types';

export interface FlowAiProposal {
  steps: WorkflowStepConfig[];
  why?: string;
  dropped?: string[];
  reselect?: string[];
  warnings?: string[];
  next?: { flowId: string; flow: string; how: string; title?: string };
}

interface FlowAiMessage {
  from: 'me' | 'ai';
  at: string;
  name?: string;
  text: string;
  options?: string[];
  files?: Array<string | { name?: string }>;
  proposal?: FlowAiProposal;
}

interface FlowAiView {
  ready: boolean;
  models: Array<{ connectionId: string; name: string; model: string }>;
  talkers: Array<{ aiId: string; name: string; online: boolean }>;
  limits: { turns: number; tokens: number; dayTokens: number; files: number; fileChars: number };
  today: { day: string; tokens: number; calls: number };
  baseline: { revision: number; name: string | null; others: string[]; at?: string; by?: string | null };
  historyCount: number;
  session: {
    id: string;
    turns: number;
    tokens: number;
    messages: FlowAiMessage[];
    wait?: { aiId: string; name: string; at: string };
  };
}

interface FlowAiHistorySummary {
  items: Array<{ id: string; title: string; at: string; by?: string; turns: number; draft?: boolean }>;
  clear: { count: number; turns: number };
}

interface FlowAiPastSession {
  id: string;
  at: string;
  by?: string;
  turns: number;
  messages: FlowAiMessage[];
}

export interface AiPreviewState {
  sessionId: string;
  msgIndex: number;
  steps: WorkflowStepConfig[];
  next?: WorkflowAfterConfig;
  extra: string;
  stepsSame: boolean;
  hide: boolean;
}

function fmtTok(n: number): string {
  return n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n || 0);
}

function findLastProposalIndex(msgs: FlowAiMessage[]): number {
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.proposal) return i;
  }
  return -1;
}

export function FlowAiPanel({
  project,
  flowId,
  dirty,
  currentSteps,
  otherFlows,
  currentAfter,
  onSaveBeforeChat,
  onPreviewProposal,
  onClose,
}: {
  project: string;
  flowId: string | null;
  dirty: boolean;
  currentSteps: WorkflowStepConfig[];
  otherFlows: Array<{ id: string; name: string }>;
  currentAfter?: WorkflowAfterConfig | null;
  onSaveBeforeChat: () => Promise<boolean>;
  onPreviewProposal: (preview: AiPreviewState | null) => void;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const base = `/api/projects/${encodeURIComponent(project)}/flow-ai`;

  const [data, setData] = useState<FlowAiView | null>(null);
  const [loadError, setLoadError] = useState('');
  const [sendError, setSendError] = useState('');
  const [busy, setBusy] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [ignoreDirty, setIgnoreDirty] = useState(false);
  const [selectedModel, setSelectedModel] = useState('');
  const [typed, setTyped] = useState('');
  const [pickedFiles, setPickedFiles] = useState<Array<{ name: string; text: string }>>([]);
  const [dragOver, setDragOver] = useState(false);
  const [seenMsgIndex, setSeenMsgIndex] = useState<number | null>(null);
  const [historyList, setHistoryList] = useState<FlowAiHistorySummary | null>(null);
  const [pastSession, setPastSession] = useState<FlowAiPastSession | null>(null);

  const chatRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const pickDefaultModel = (v: FlowAiView, prev: string) => {
    if (prev) {
      if (!prev.startsWith('ai|') || v.talkers.some(a => `ai|${a.aiId}` === prev && a.online)) {
        return prev;
      }
    }
    if (v.session.wait) return `ai|${v.session.wait.aiId}`;
    if (v.models[0]) return `${v.models[0].connectionId}|${v.models[0].model}`;
    const online = v.talkers.find(a => a.online);
    return online ? `ai|${online.aiId}` : '';
  };

  const runReset = async () => {
    try {
      const next = await api<FlowAiView>(`${base}/reset`, {
        method: 'POST',
        body: { flowId },
      });
      if (!mountedRef.current) return;
      setLoadError('');
      setSendError('');
      setData(next);
      setSelectedModel(prev => pickDefaultModel(next, prev));
      setTyped('');
      setPickedFiles([]);
      setSeenMsgIndex(null);
      setHistoryList(null);
      setPastSession(null);
      setIgnoreDirty(false);
      onPreviewProposal(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setLoadError((err as Error).message);
    }
  };

  const resetSession = () => {
    setLoadError('');
    setSendError('');
    // 換新討論的期間先不能打字和送出：新討論回來會清空輸入，送給舊討論的會被拒絕
    setResetting(true);
    return runReset().finally(() => {
      if (mountedRef.current) setResetting(false);
    });
  };

  useEffect(() => {
    let active = true;
    api<FlowAiView>(`${base}/reset`, {
      method: 'POST',
      body: { flowId },
    })
      .then(next => {
        if (!active || !mountedRef.current) return;
        setLoadError('');
        setSendError('');
        setData(next);
        setSelectedModel(prev => pickDefaultModel(next, prev));
        setTyped('');
        setPickedFiles([]);
        setSeenMsgIndex(null);
        setHistoryList(null);
        setPastSession(null);
        setIgnoreDirty(false);
        onPreviewProposal(null);
      })
      .catch(err => {
        if (!active || !mountedRef.current) return;
        setLoadError((err as Error).message);
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, flowId]);

  useEffect(() => {
    if (chatRef.current) {
      chatRef.current.scrollTop = chatRef.current.scrollHeight;
    }
  }, [data?.session.messages.length, data?.session.wait, pastSession]);

  const sendPreviewFor = (view: FlowAiView, msgIndex: number) => {
    const p = view.session.messages[msgIndex]?.proposal;
    if (!p) {
      onPreviewProposal(null);
      return;
    }
    const validNext =
      p.next &&
      (p.next.how === 'pick' || p.next.how === 'join') &&
      otherFlows.some(f => f.id === p.next!.flowId)
        ? p.next
        : undefined;
    const nextChanged =
      !!validNext &&
      (!currentAfter ||
        currentAfter.flowId !== validNext.flowId ||
        (!!validNext.title && validNext.title !== currentAfter.title));
    const extra = nextChanged
      ? L(
          `結束之後：請人選「${validNext.flow}」的母卡${validNext.title ? `；建議標題：${validNext.title}` : ''}`,
          `After it ends: pick a parent card in “${validNext.flow}”${validNext.title ? `; suggested title: ${validNext.title}` : ''}`,
        )
      : '';
    const sameNames =
      JSON.stringify(currentSteps.map(s => [s.name, s.assignee?.id])) ===
        JSON.stringify(p.steps.map(s => [s.name, s.assignee?.id])) && currentSteps.length === p.steps.length;
    onPreviewProposal({
      sessionId: view.session.id,
      msgIndex,
      steps: p.steps,
      next: nextChanged
        ? { flowId: validNext!.flowId, ...(validNext!.title ? { title: validNext!.title } : {}) }
        : undefined,
      extra,
      stepsSame: sameNames && nextChanged,
      hide: false,
    });
    setSeenMsgIndex(msgIndex);
  };

  // 等待本機 AI 回覆時每 3 秒輪詢
  useEffect(() => {
    const wait = data?.session.wait;
    const sessionId = data?.session.id;
    if (!wait || !sessionId || historyList) return;
    const timer = setInterval(() => {
      void api<FlowAiView>(base)
        .then(next => {
          if (!mountedRef.current || next.session.id !== sessionId) return;
          setData(next);
          const idx = findLastProposalIndex(next.session.messages);
          if (idx >= 0 && seenMsgIndex !== idx) sendPreviewFor(next, idx);
        })
        .catch(() => {
          /* 網路暫斷下次再看 */
        });
    }, 3000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data?.session.wait?.aiId, data?.session.id, historyList]);

  async function sendText(rawText: string) {
    if (!data || busy) return;
    const text = rawText.trim();
    if (!text && !pickedFiles.length) return;
    const files = pickedFiles;
    setBusy(true);
    setSendError('');
    setTyped('');
    setPickedFiles([]);
    try {
      const cutAt = selectedModel.indexOf('|');
      const isLocal = selectedModel.startsWith('ai|');
      const next = await api<FlowAiView>(`${base}/message`, {
        method: 'POST',
        body: {
          text,
          sessionId: data.session.id,
          ...(files.length ? { files } : {}),
          ...(isLocal
            ? { aiId: selectedModel.slice(3) }
            : { connectionId: selectedModel.slice(0, cutAt), model: selectedModel.slice(cutAt + 1) }),
        },
      });
      if (!mountedRef.current) return;
      setData(next);
      const lastPropIdx = findLastProposalIndex(next.session.messages);
      if (lastPropIdx >= 0 && lastPropIdx !== seenMsgIndex) {
        sendPreviewFor(next, lastPropIdx);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setTyped(rawText);
      setPickedFiles(files);
      setSendError((err as Error).message);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  async function handleFiles(fileList: FileList | null) {
    if (!fileList?.length || !data) return;
    setSendError('');
    const next = [...pickedFiles];
    for (const f of [...fileList]) {
      if (!/\.(md|markdown|txt)$/i.test(f.name)) {
        setSendError(L(`「${f.name}」不能附，只收 .md、.txt`, `"${f.name}": only .md and .txt`));
        continue;
      }
      const text = f.size > 200_000 ? '' : await f.text();
      if (!text.trim() || text.length > (data.limits.fileChars || 20_000)) {
        setSendError(
          text.trim() || f.size > 200_000
            ? L(`「${f.name}」太長，每個最多 ${data.limits.fileChars} 字`, `"${f.name}" is too long`)
            : L(`「${f.name}」是空的`, `"${f.name}" is empty`),
        );
        continue;
      }
      const idx = next.findIndex(x => x.name === f.name);
      if (idx >= 0) next[idx] = { name: f.name, text };
      else next.push({ name: f.name, text });
    }
    setPickedFiles(next.slice(0, data.limits.files || 5));
  }

  async function openHistory() {
    try {
      const h = await api<FlowAiHistorySummary>(`${base}/history`);
      if (!mountedRef.current) return;
      setHistoryList(h);
      setPastSession(null);
      onPreviewProposal(null);
    } catch (err) {
      toast((err as Error).message);
    }
  }

  async function clearHistory() {
    try {
      const h = await api<FlowAiHistorySummary>(`${base}/history`);
      const ok = await confirmDialog({
        title: L('清除專案討論紀錄？', 'Clear project conversation history?'),
        message: L(
          `會永久清除 ${h.clear.count} 段、共 ${h.clear.turns} 輪與未放進流程的草稿，包含正在進行的討論。已存流程、版本紀錄與卡片會保留。`,
          `Permanently clears ${h.clear.count} conversations, ${h.clear.turns} turns and unapplied drafts. Saved flows and cards stay.`,
        ),
        confirmText: L('清除紀錄', 'Clear history'),
        cancelText: t('取消'),
        danger: true,
      });
      if (!ok) return;
      await api(`${base}/history`, { method: 'DELETE' });
      await resetSession();
      toast(L('已清除討論紀錄', 'Conversation history cleared'));
    } catch (err) {
      toast((err as Error).message);
    }
  }

  if (loadError) {
    return (
      <div className="fai-panel" data-testid="flow-ai-panel">
        <div className="fai-h">
          <b>💬 {L('跟 AI 討論', 'Discuss with AI')}</b>
          <span className="grow" />
          <button type="button" className="btn small" onClick={onClose} aria-label={t('關閉')}>
            ✕
          </button>
        </div>
        <p className="error" role="alert">
          {loadError}
        </p>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="fai-panel" data-testid="flow-ai-panel">
        <div className="fai-h">
          <b>💬 {L('跟 AI 討論', 'Discuss with AI')}</b>
          <span className="grow" />
          <button type="button" className="btn small" onClick={onClose} aria-label={t('關閉')}>
            ✕
          </button>
        </div>
        <p className="muted small">{t('載入中…')}</p>
      </div>
    );
  }

  const s = data.session;
  const withAi = selectedModel.startsWith('ai|');
  const overLimit =
    s.turns >= data.limits.turns ||
    (!withAi && (s.tokens >= data.limits.tokens || data.today.tokens >= data.limits.dayTokens));
  const wait = s.wait;
  const disabled = busy || resetting || overLimit || !!wait;
  const lastMsg = s.messages[s.messages.length - 1];
  const stamp = [data.baseline.at ? shortTime(data.baseline.at) : '', data.baseline.by]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="fai-panel" data-testid="flow-ai-panel">
      <div className="fai-h">
        <b>💬 {L('跟 AI 討論', 'Discuss with AI')}</b>
        <span className="fai-turns">{L('新討論', 'New')}</span>
        {data.ready && !historyList && (
          <span className="fai-turns" data-testid="flow-ai-turns">
            {L(`已談 ${s.turns} 輪`, `${s.turns} turns`)}
          </span>
        )}
        <span className="grow" />
        <Menu
          className="av-menu fai-menu"
          label={L('討論選項', 'Discussion menu')}
          trigger={
            <button
              type="button"
              className="btn small"
              data-testid="flow-ai-menu"
              aria-label={L('更多', 'More')}
            >
              ⋯
            </button>
          }
        >
          <MenuItem asChild>
            <button type="button" data-testid="flow-ai-history-btn" onClick={() => void openHistory()}>
              {L(`舊討論 (${data.historyCount}) ›`, `Past conversations (${data.historyCount}) ›`)}
            </button>
          </MenuItem>
          <MenuItem asChild>
            <button
              type="button"
              data-testid="flow-ai-reset-btn"
              disabled={busy}
              onClick={() => void resetSession()}
            >
              {L('開新討論', 'New conversation')}
            </button>
          </MenuItem>
          <MenuItem asChild>
            <button type="button" data-testid="flow-ai-clear-btn" onClick={() => void clearHistory()}>
              {L('清除紀錄…', 'Clear history…')}
            </button>
          </MenuItem>
        </Menu>
        <button
          type="button"
          className="btn small"
          data-testid="flow-ai-close"
          onClick={onClose}
          aria-label={t('關閉')}
        >
          ✕
        </button>
      </div>

      {historyList ? (
        <div className="stack" data-testid="flow-ai-history">
          <div className="fai-history-nav row">
            <b>
              {L('舊討論', 'Past conversations')} ({historyList.items.length})
            </b>
            <span className="grow" />
            <button
              type="button"
              className="link small"
              onClick={() => {
                if (pastSession) setPastSession(null);
                else setHistoryList(null);
              }}
            >
              {pastSession
                ? L('回舊討論清單', 'Back to past conversations')
                : L('回新討論', 'Back to new conversation')}
            </button>
          </div>
          {pastSession ? (
            <>
              <p className="fai-baseline">
                {L(
                  `這是 ${shortTime(pastSession.at)} 的舊討論，只能看，AI 不會讀它。`,
                  `Past conversation from ${shortTime(pastSession.at)}, read-only.`,
                )}
              </p>
              <div className="fai-chat">
                {pastSession.messages.map((m, idx) => (
                  <div key={idx} className="stack">
                    <div className={`fai-msg ${m.from === 'me' ? 'me' : ''}`}>
                      {m.name && <b>{m.name}</b>}
                      {m.text}
                    </div>
                    {m.proposal && (
                      <div className="fai-plan">
                        <ol>
                          {m.proposal.steps.map(st => (
                            <li key={st.id}>{st.name}</li>
                          ))}
                        </ol>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </>
          ) : (
            <div className="fai-history">
              {historyList.items.length === 0 ? (
                <p className="muted small">{L('目前沒有舊討論', 'No past conversations yet')}</p>
              ) : (
                historyList.items.map(item => (
                  <div key={item.id} className="fai-history-row">
                    <div>
                      <b>{item.title || L('未命名討論', 'Untitled conversation')}</b>
                      <small className="muted">
                        {[
                          shortTime(item.at),
                          item.by,
                          L(`${item.turns} 輪`, `${item.turns} turns`),
                          item.draft ? L('有草稿未放進流程', 'Draft not applied') : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </small>
                    </div>
                    <button
                      type="button"
                      className="link small"
                      onClick={() =>
                        void api<FlowAiPastSession>(`${base}/history/${encodeURIComponent(item.id)}`)
                          .then(p => setPastSession(p))
                          .catch(err => toast((err as Error).message))
                      }
                    >
                      {L('看', 'View')}
                    </button>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      ) : (
        <>
          {dirty && !ignoreDirty && (
            <div className="fai-dirty" role="status" data-testid="flow-ai-dirty">
              {L(
                `左邊有還沒儲存的改動，AI 讀的是已存的 v${data.baseline.revision}。`,
                `There are unsaved changes on the left. AI reads saved v${data.baseline.revision}.`,
              )}{' '}
              <button
                type="button"
                className="btn small primary"
                onClick={() =>
                  void onSaveBeforeChat().then(saved => {
                    if (saved) void resetSession();
                  })
                }
              >
                {L('先儲存再談', 'Save before chatting')}
              </button>{' '}
              <button type="button" className="link small" onClick={() => setIgnoreDirty(true)}>
                {L('照已存的談', 'Use saved flow')}
              </button>
            </div>
          )}

          <p className="fai-baseline">
            {L('以目前存的流程為底', 'Based on saved flow')} ·{' '}
            <b>
              {data.baseline.name
                ? `${data.baseline.name} v${data.baseline.revision}${stamp ? ` (${stamp})` : ''}`
                : L('這條流程尚未儲存', 'Not saved yet')}
            </b>
            <br />
            {L('舊討論和草稿可在「⋯ › 舊討論」查看。', 'See past chats in “⋯ › Past conversations”.')}
          </p>

          {!data.ready ? (
            <div className="fai-none" role="note" data-testid="flow-ai-not-ready">
              <b>{L('現在沒有可以談的 AI', 'No AI to talk to yet')}</b>
              <p>{L('兩種接法，選一種：', 'Connect one of these:')}</p>
              <p>
                1.{' '}
                {L(
                  '打開你自己的 AI 視窗（例如 Claude、Codex），等它在「我的 AI」顯示「待命」，再回來。',
                  'Open one of your AI windows and wait until My AIs shows it standing by.',
                )}{' '}
                <button type="button" className="link small" onClick={() => navigate('/my-ai')}>
                  {L('怎麼開 ›', 'How ›')}
                </button>
              </p>
              <p>
                2.{' '}
                {L(
                  '到專案設定 › 模型加一組雲端金鑰或地端網址，勾一個模型。費用算在這個專案。',
                  'Add a model in Project settings › Models.',
                )}{' '}
                <button
                  type="button"
                  className="link small"
                  onClick={() => navigate(`/p/${encodeURIComponent(project)}/settings/models`)}
                >
                  {L('去設定 ›', 'Settings ›')}
                </button>
              </p>
              <p>
                {L('不接也能點方塊手動排完。', 'You can also build the workflow by clicking, without AI.')}
              </p>
            </div>
          ) : (
            <>
              <div className="row wrap">
                <label className="small grow">
                  {L('跟誰談', 'Talk to')}{' '}
                  <select
                    aria-label={L('跟誰談', 'Talk to')}
                    disabled={!!wait}
                    value={selectedModel}
                    onChange={e => setSelectedModel(e.target.value)}
                  >
                    {data.talkers.map(a => (
                      <option key={a.aiId} value={`ai|${a.aiId}`} disabled={!a.online}>
                        {L('我的 AI · ', 'My AI · ') +
                          a.name +
                          (a.online ? '' : L('（沒開著）', ' (not running)'))}
                      </option>
                    ))}
                    {data.models.map(m => (
                      <option key={`${m.connectionId}|${m.model}`} value={`${m.connectionId}|${m.model}`}>
                        {`${m.name} · ${m.model}`}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <p className="muted small" style={{ margin: 0 }}>
                {L(
                  '用平常講話的方式說你們怎麼做事，AI 會問幾題再排。按「放進流程」才改左邊，按「儲存」才生效。',
                  'Describe how you work. Nothing changes until you put the draft in and save.',
                )}
              </p>

              <div className="fai-chat" ref={chatRef} aria-live="polite">
                {s.messages.map((m, idx) => (
                  <div key={idx} className="stack">
                    <div className={`fai-msg ${m.from === 'me' ? 'me' : ''}`}>
                      {m.name && (
                        <>
                          <b>{m.name}</b>
                          {'\n'}
                        </>
                      )}
                      {m.text}
                      {m.files?.length ? (
                        <div className="fai-files">
                          {m.files.map((fn, fi) => (
                            <span key={fi} className="fai-file">
                              📎 {typeof fn === 'string' ? fn : fn.name}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                    {m.proposal && (
                      <div className="fai-plan">
                        <ol>
                          {m.proposal.steps.map(st => (
                            <li key={st.id}>{st.name}</li>
                          ))}
                        </ol>
                        {m.proposal.why && (
                          <p>
                            <b>{L('為什麼這樣排：', 'Why: ')}</b>
                            {m.proposal.why}
                          </p>
                        )}
                        {m.proposal.reselect?.length ? (
                          <p className="warn">
                            <b>{L('⚠ 要你看一下：', '⚠ Needs your look: ')}</b>
                            {m.proposal.reselect.join('；')}
                          </p>
                        ) : null}
                        {m.proposal.dropped?.length ? (
                          <p className="warn">
                            <b>{L('拿掉或改掉的：', 'Removed or changed: ')}</b>
                            {m.proposal.dropped.join('；')}
                          </p>
                        ) : null}
                        {m.proposal.warnings?.length ? (
                          <p className="warn">
                            <b>{L('提醒：', 'Note: ')}</b>
                            {m.proposal.warnings.join('；')}
                          </p>
                        ) : null}
                        <p>
                          {seenMsgIndex === idx && (
                            <span className="muted small">{L('看過了 ', 'Handled ')}</span>
                          )}
                          <button
                            type="button"
                            className="link small"
                            data-testid={`flow-ai-show-${idx}`}
                            onClick={() => sendPreviewFor(data, idx)}
                          >
                            {L('在地圖上看這份 ›', 'Show on the map ›')}
                          </button>
                        </p>
                      </div>
                    )}
                    {m === lastMsg && m.options?.length && !disabled ? (
                      <div className="fai-opts">
                        {m.options.map(opt => (
                          <button
                            key={opt}
                            type="button"
                            className="btn small"
                            onClick={() => void sendText(opt)}
                          >
                            {opt}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ))}
                {wait && (
                  <div className="fai-msg muted">
                    {L(`等 ${wait.name} 回…`, `Waiting for ${wait.name}…`)}{' '}
                    <button
                      type="button"
                      className="btn small"
                      onClick={() =>
                        void api<FlowAiView>(`${base}/cancel`, {
                          method: 'POST',
                          body: { sessionId: s.id },
                        })
                          .then(setData)
                          .catch(err => toast((err as Error).message))
                      }
                    >
                      {t('取消')}
                    </button>
                  </div>
                )}
                {busy && !wait && <div className="fai-msg muted">{L('AI 正在想…', 'Thinking…')}</div>}
              </div>

              {sendError && (
                <p className="error" role="alert">
                  {sendError}
                </p>
              )}
              {overLimit && (
                <p className="error" role="alert">
                  {L('這次對話或今天的用量到上限了。', 'The limit is reached.')}
                </p>
              )}

              {pickedFiles.length > 0 && (
                <div className="fai-files">
                  {pickedFiles.map((f, idx) => (
                    <span key={f.name} className="fai-file">
                      📎 {f.name}{' '}
                      <button
                        type="button"
                        className="link small"
                        onClick={() => setPickedFiles(prev => prev.filter((_, i) => i !== idx))}
                        aria-label={L(`拿掉 ${f.name}`, `Remove ${f.name}`)}
                      >
                        ✕
                      </button>
                    </span>
                  ))}
                </div>
              )}

              <form
                className={`fai-in${dragOver ? ' drop' : ''}`}
                onSubmit={(e: FormEvent) => {
                  e.preventDefault();
                  void sendText(typed);
                }}
                onDragOver={(e: DragEvent) => {
                  if (e.dataTransfer?.types?.includes('Files')) {
                    e.preventDefault();
                    setDragOver(true);
                  }
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e: DragEvent) => {
                  if (!e.dataTransfer?.files?.length) return;
                  e.preventDefault();
                  e.stopPropagation();
                  setDragOver(false);
                  if (!disabled) void handleFiles(e.dataTransfer.files);
                }}
              >
                <button
                  type="button"
                  className="btn icon small"
                  disabled={disabled}
                  title={L('附上寫好的 .md 或 .txt', 'Attach a .md or .txt file')}
                  aria-label={L('附上寫好的 .md 或 .txt', 'Attach a .md or .txt file')}
                  onClick={() => fileRef.current?.click()}
                >
                  📎
                </button>
                <input
                  ref={fileRef}
                  type="file"
                  accept=".md,.markdown,.txt"
                  multiple
                  hidden
                  onChange={(e: ChangeEvent<HTMLInputElement>) => {
                    void handleFiles(e.target.files);
                    e.target.value = '';
                  }}
                />
                <textarea
                  rows={2}
                  maxLength={2000}
                  disabled={disabled}
                  value={typed}
                  onChange={e => setTyped(e.target.value)}
                  aria-label={L('想說什麼', 'Message')}
                  placeholder={L(
                    '例如：PO 寫規格，AI 寫程式，UX 和測試同時看，上線要我同意。',
                    'e.g. PO writes spec, AI codes, UX and QA check together, I approve release.',
                  )}
                />
                <button
                  type="submit"
                  className="btn small primary"
                  disabled={disabled}
                  data-testid="flow-ai-send"
                >
                  {L('送出', 'Send')}
                </button>
              </form>

              <div className="muted small">
                {withAi
                  ? L('用量看不到（用你的訂閱額度）', 'usage not visible (your own subscription)')
                  : L(
                      `${fmtTok(s.tokens)}／${fmtTok(data.limits.tokens)} token · 專案今天 ${fmtTok(data.today.tokens)}／${fmtTok(data.limits.dayTokens)}`,
                      `${fmtTok(s.tokens)}/${fmtTok(data.limits.tokens)} tokens · today ${fmtTok(data.today.tokens)}/${fmtTok(data.limits.dayTokens)}`,
                    )}
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
