import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ApiError, api } from '../../../shared/api/api';
import type { CustomStyle } from '../../../shared/api/types';
import { rememberStyle } from '../../../shared/auth/store';
import { L } from '../../../shared/i18n';
import { Modal } from '../../../shared/ui/modal';
import { toast } from '../../../shared/ui/toast';
import {
  CLOUD_AI_ID,
  EXAMPLES,
  INITIAL_TIMEOUT_SEC,
  formatElapsed,
  formatSeenAgo,
  pickDefaultAi,
  type AiCandidate,
  type CustomStylesMeta,
  type GenerateResponse,
  type GeneratedDraft,
  type ThemeJob,
} from './ai-style-helpers';

interface Props {
  onClose: () => void;
  onGoMyAi?: () => void;
  onSaved: (prefs: { style?: string; customStyles?: CustomStyle[]; aiThemeReady?: boolean }) => void;
}

export function AskAiStyleModal({ onClose, onGoMyAi, onSaved }: Props) {
  const [prompt, setPrompt] = useState('');
  const [refineOpen, setRefineOpen] = useState(false);
  const [refineText, setRefineText] = useState('');
  const [loadingCloud, setLoadingCloud] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [errorIsBadFormat, setErrorIsBadFormat] = useState(false);
  const [draft, setDraft] = useState<GeneratedDraft | null>(null);
  const [name, setName] = useState('');
  const [editingName, setEditingName] = useState(false);
  const [previewMode, setPreviewMode] = useState<'light' | 'dark'>('light');

  const [metaLoaded, setMetaLoaded] = useState(false);
  const [ais, setAis] = useState<AiCandidate[]>([]);
  const [hasCloudAi, setHasCloudAi] = useState(false);
  const [selectedAiId, setSelectedAiId] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);

  // 非同步自有 AI 任務狀態
  const [job, setJob] = useState<ThemeJob | null>(null);
  const [existingBannerJob, setExistingBannerJob] = useState<ThemeJob | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [timeoutSec, setTimeoutSec] = useState(INITIAL_TIMEOUT_SEC);
  const [switchOpen, setSwitchOpen] = useState(false);
  const [offlineDismissed, setOfflineDismissed] = useState(false);
  const [failedAiId, setFailedAiId] = useState<string | null>(null);

  const reqSeq = useRef(0);
  const pickerRef = useRef<HTMLDivElement | null>(null);

  const onlineAis = useMemo(() => ais.filter(a => a.online), [ais]);
  const offlineAis = useMemo(() => ais.filter(a => !a.online), [ais]);
  const isWaitingAi = !!job && (job.status === 'sent' || job.status === 'received');
  const waitingJobId = isWaitingAi ? (job?.jobId ?? null) : null;
  const busy = loadingCloud || isWaitingAi;
  const timedOut = isWaitingAi && elapsedSec >= timeoutSec;
  const wentOffline = isWaitingAi && job?.aiOnline === false && !offlineDismissed;

  useEffect(() => {
    let cancelled = false;
    api<CustomStylesMeta>('/api/me/custom-styles')
      .then(res => {
        if (cancelled) return;
        const list = Array.isArray(res.ais) ? res.ais : [];
        const cloudOk = !!res.hasCloudAi || (list.length === 0 && !!res.aiThemeReady);
        setAis(list);
        setHasCloudAi(cloudOk);
        setSelectedAiId(prev => {
          if (prev === CLOUD_AI_ID && cloudOk) return prev;
          if (prev && list.some(a => a.id === prev && a.online)) return prev;
          return pickDefaultAi(list, cloudOk, res.lastThemeAiId);
        });
        if (res.activeJob && (res.activeJob.status === 'sent' || res.activeJob.status === 'received')) {
          setExistingBannerJob(res.activeJob);
        } else {
          setExistingBannerJob(null);
        }
      })
      .catch(() => {
        if (cancelled) return;
        // 測試或舊環境若只 mock /api/me 仍允許使用雲端 fallback
        setHasCloudAi(true);
        setSelectedAiId(prev => prev || CLOUD_AI_ID);
      })
      .finally(() => {
        if (!cancelled) setMetaLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!pickerOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setPickerOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPickerOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [pickerOpen]);

  // 本地每秒推進經過時間
  useEffect(() => {
    if (!isWaitingAi) return;
    const id = window.setInterval(() => {
      setElapsedSec(prev => prev + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, [isWaitingAi]);

  // 每 2 秒輪詢任務狀態
  useEffect(() => {
    if (!waitingJobId) return;
    const currentJobId = waitingJobId;
    let active = true;

    const poll = async () => {
      try {
        const res = await api<{ job: ThemeJob | null }>(
          `/api/me/custom-styles/job?jobId=${encodeURIComponent(currentJobId)}`,
        );
        if (!active || !res.job || res.job.jobId !== currentJobId) return;
        const next = res.job;
        setElapsedSec(prev => Math.max(prev, next.elapsedSec || 0));

        if (next.status === 'done' && next.result) {
          setJob(null);
          setSwitchOpen(false);
          setFailedAiId(null);
          setDraft(next.result);
          setName(next.result.name.slice(0, 8));
          setEditingName(false);
          setError('');
          setErrorIsBadFormat(false);
          setRefineText('');
          setRefineOpen(false);
        } else if (next.status === 'error') {
          setJob(null);
          setSwitchOpen(false);
          setFailedAiId(next.aiId);
          setErrorIsBadFormat(next.error?.code === 'INVALID_THEME_FORMAT');
          setError(
            next.error?.message ||
              L('AI 回傳的配色格式有問題，請再試一次或換一隻 AI。', 'Invalid theme format from AI.'),
          );
        } else if (next.status === 'cancelled') {
          setJob(null);
          setSwitchOpen(false);
        } else {
          setJob(next);
          if (next.aiOnline === true) setOfflineDismissed(false);
        }
      } catch {
        // 暫時性網路錯誤，下一輪再試
      }
    };

    const timer = window.setInterval(() => void poll(), 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [waitingJobId]);

  const selectedLabel = useMemo(() => {
    if (selectedAiId === CLOUD_AI_ID) {
      return {
        name: L('雲端 AI', 'Cloud AI'),
        role: L('站台', 'Site'),
        sub: L('站台設定的連線 · 約 10 秒', 'Site connection · ~10s'),
        online: true,
      };
    }
    const found = ais.find(a => a.id === selectedAiId);
    if (found) {
      return {
        name: found.name,
        role: found.toolLabel || found.role || 'AI',
        sub: formatSeenAgo(found.lastSeenAt, found.online),
        online: found.online,
      };
    }
    return null;
  }, [ais, selectedAiId]);

  const canGenerate = !!prompt.trim() && !!selectedAiId && !busy;

  async function generate(isRefine = false, opts?: { aiId?: string; replaceJobId?: string }) {
    const trimmed = prompt.trim();
    const refineTrimmed = isRefine ? refineText.trim() : '';
    if (!trimmed) return;
    if (isRefine && !refineTrimmed) return;
    const targetAiId = opts?.aiId ?? selectedAiId;
    if (!targetAiId) return;

    const seq = ++reqSeq.current;
    setError('');
    setErrorIsBadFormat(false);
    setSwitchOpen(false);
    setOfflineDismissed(false);
    setPickerOpen(false);
    if (targetAiId === CLOUD_AI_ID) setLoadingCloud(true);

    try {
      const res = await api<GenerateResponse>('/api/me/custom-styles/generate', {
        method: 'POST',
        body: {
          prompt: trimmed,
          aiId: targetAiId,
          ...(opts?.replaceJobId ? { replaceJobId: opts.replaceJobId } : {}),
          ...(isRefine && draft ? { refinePrompt: refineTrimmed, previous: draft } : {}),
        },
      });
      if (reqSeq.current !== seq) return;

      if (res.mode === 'ai' && 'job' in res && res.job) {
        setExistingBannerJob(null);
        setSelectedAiId(res.job.aiId);
        setJob(res.job);
        setElapsedSec(res.job.elapsedSec || 0);
        setTimeoutSec(INITIAL_TIMEOUT_SEC);
      } else {
        const cloudDraft = res as GeneratedDraft;
        setDraft(cloudDraft);
        setName(cloudDraft.name.slice(0, 8));
        setEditingName(false);
        if (isRefine) {
          setRefineText('');
          setRefineOpen(false);
        }
      }
    } catch (err) {
      if (reqSeq.current !== seq) return;
      if (err instanceof ApiError && err.code === 'JOB_IN_PROGRESS' && err.detail?.job) {
        setExistingBannerJob(err.detail.job as ThemeJob);
        return;
      }
      setError((err as Error).message || L('產生失敗，請再試一次', 'Generation failed. Please try again.'));
    } finally {
      if (reqSeq.current === seq) setLoadingCloud(false);
    }
  }

  async function cancelGenerate() {
    reqSeq.current += 1;
    setLoadingCloud(false);
    const activeId = job?.jobId || existingBannerJob?.jobId;
    setJob(null);
    setExistingBannerJob(null);
    setSwitchOpen(false);
    if (activeId) {
      try {
        await api('/api/me/custom-styles/job/cancel', {
          method: 'POST',
          body: { jobId: activeId },
        });
      } catch {
        // ignore cancel errors
      }
    }
  }

  function resumeExistingJob() {
    if (!existingBannerJob) return;
    setPrompt(existingBannerJob.prompt || prompt);
    setSelectedAiId(existingBannerJob.aiId);
    setJob(existingBannerJob);
    setElapsedSec(existingBannerJob.elapsedSec || 0);
    setTimeoutSec(Math.max(INITIAL_TIMEOUT_SEC, (existingBannerJob.elapsedSec || 0) + 60));
    setExistingBannerJob(null);
    setError('');
  }

  async function saveAndApply() {
    if (!draft || !draft.passed || saving) return;
    const finalName = name.trim().slice(0, 8) || draft.name.slice(0, 8);
    if (!finalName) return;
    setSaving(true);
    setError('');
    try {
      const res = await api<{
        item: CustomStyle;
        prefs: { style?: string; customStyles?: CustomStyle[]; aiThemeReady?: boolean };
      }>('/api/me/custom-styles', {
        method: 'POST',
        body: {
          name: finalName,
          description: draft.description,
          light: draft.light,
          dark: draft.dark,
          radius: draft.radius,
        },
      });
      rememberStyle(res.item.id, res.prefs.customStyles);
      onSaved(res.prefs);
      toast(L(`已換成「${finalName}」風格`, `Switched to "${finalName}" style`));
      onClose();
    } catch (err) {
      setError((err as Error).message || L('儲存失敗', 'Save failed'));
    } finally {
      setSaving(false);
    }
  }

  const previewTokens = draft ? (previewMode === 'dark' ? draft.dark : draft.light) : null;
  const previewVars = (
    previewTokens ? { ...previewTokens, '--radius': draft?.radius || '12px' } : {}
  ) as CSSProperties;

  const contrastItems = draft
    ? [
        { key: 'text', label: L('一般文字', 'Body text'), ratio: draft.contrast.text },
        { key: 'muted', label: L('次要文字', 'Muted text'), ratio: draft.contrast.muted },
        { key: 'primary', label: L('按鈕文字', 'Button text'), ratio: draft.contrast.primary },
        { key: 'mention', label: L('連結／強調字', 'Accent / link'), ratio: draft.contrast.mention },
      ]
    : [];

  const switchCandidates = useMemo(() => {
    const currentId = job?.aiId || failedAiId;
    const list: Array<{ id: string; name: string; sub: string; wasUnresponsive: boolean }> = onlineAis.map(
      a => ({
        id: a.id,
        name: a.name,
        sub: a.id === currentId ? L('剛剛沒回應', 'Did not respond') : formatSeenAgo(a.lastSeenAt, true),
        wasUnresponsive: a.id === currentId,
      }),
    );
    if (hasCloudAi) {
      list.push({
        id: CLOUD_AI_ID,
        name: L('雲端 AI', 'Cloud AI'),
        sub: L('站台設定的連線 · 約 10 秒', 'Site connection · ~10s'),
        wasUnresponsive: currentId === CLOUD_AI_ID,
      });
    }
    return list;
  }, [onlineAis, hasCloudAi, job?.aiId, failedAiId]);

  const allOwnOffline = metaLoaded && ais.length > 0 && onlineAis.length === 0 && !hasCloudAi;
  const noAiAtAll = metaLoaded && ais.length === 0 && !hasCloudAi;
  const progressPct = Math.min(100, Math.round((elapsedSec / Math.max(1, timeoutSec)) * 100));
  const step2Done = job?.status === 'received' || job?.status === 'done';

  return (
    <Modal
      onClose={onClose}
      className="ai-style-dialog"
      title={L('請 AI 設計風格', 'Ask AI to design a style')}
    >
      <div className="ai-style-body">
        {existingBannerJob && !isWaitingAi && (
          <div className="ai-style-active-banner" data-testid="ai-style-existing-job" role="status">
            <div className="ai-style-active-text">
              <strong>
                {L(
                  `已經有一件設計進行中（請 ${existingBannerJob.aiName}，已等 ${formatElapsed(existingBannerJob.elapsedSec)}）`,
                  `A style design is already in progress (${existingBannerJob.aiName}, waited ${formatElapsed(existingBannerJob.elapsedSec)})`,
                )}
              </strong>
              <span className="muted small">{existingBannerJob.prompt}</span>
            </div>
            <div className="ai-style-banner-actions">
              <button type="button" className="btn small primary" onClick={resumeExistingJob}>
                {L('回到那一件', 'Return to job')}
              </button>
              <button type="button" className="btn small" onClick={() => void cancelGenerate()}>
                {L('取消那一件', 'Cancel job')}
              </button>
            </div>
          </div>
        )}

        <label className="ai-style-label" htmlFor="ai-style-prompt">
          <span>
            {L('描述你想要的風格', 'Describe your desired style')}
            {busy && (
              <span className="ai-style-lock-tag" data-testid="ai-prompt-locked">
                {L('設計中已鎖定', 'Locked while designing')}
              </span>
            )}
          </span>
          <span className="muted small">{prompt.length} / 200</span>
        </label>
        <textarea
          id="ai-style-prompt"
          rows={2}
          maxLength={200}
          value={prompt}
          disabled={busy}
          placeholder={L(
            '例如：森林系淺綠護眼、深夜海軍藍、暖秋奶茶…',
            'e.g., Forest sage light, midnight navy, warm milk tea...',
          )}
          onChange={e => setPrompt(e.target.value)}
        />
        <div className="ai-style-pills" aria-label={L('範例風格', 'Example prompts')}>
          {EXAMPLES.map((ex, i) => (
            <button
              key={i}
              type="button"
              className="ghost sm ai-style-pill"
              disabled={busy}
              onClick={() => setPrompt(L(ex.zh, ex.en))}
            >
              {L(ex.zh, ex.en)}
            </button>
          ))}
        </div>

        {/* 請哪隻 AI 做 */}
        {metaLoaded && (ais.length > 0 || hasCloudAi) && (
          <div className="ai-style-picker-wrap" ref={pickerRef}>
            <span className="ai-style-label" id="ai-picker-label">
              {L('請哪隻 AI 做', 'Choose an AI')}
            </span>
            <button
              type="button"
              className="ai-style-picker-trigger"
              data-testid="ai-picker-trigger"
              aria-labelledby="ai-picker-label"
              aria-haspopup="listbox"
              aria-expanded={pickerOpen}
              disabled={busy}
              onClick={() => setPickerOpen(v => !v)}
            >
              {selectedLabel ? (
                <span className="ai-picker-main">
                  <span
                    className={`ai-dot ${selectedLabel.online ? 'is-on' : 'is-off'}`}
                    aria-hidden="true"
                  />
                  <b>{selectedLabel.name}</b>
                  <span className="ai-picker-role">{selectedLabel.role}</span>
                  <span className="muted small ai-picker-sub">{selectedLabel.sub}</span>
                </span>
              ) : (
                <span className="ai-picker-main muted">
                  <span className="ai-dot is-off" aria-hidden="true" />
                  <span>{L('目前沒有在線的 AI', 'No online AI available')}</span>
                </span>
              )}
              <span className="ai-picker-caret" aria-hidden="true">
                {pickerOpen ? '▴' : '▾'}
              </span>
            </button>

            {pickerOpen && (
              <div className="ai-style-picker-menu" role="listbox" data-testid="ai-picker-menu">
                {onlineAis.length > 0 && (
                  <div className="ai-picker-group">
                    <div className="ai-picker-group-title">
                      {L('在線（最近在線的排前面）', 'Online (most recent first)')}
                    </div>
                    {onlineAis.map(a => (
                      <button
                        key={a.id}
                        type="button"
                        role="option"
                        aria-selected={selectedAiId === a.id}
                        className={`ai-picker-opt ${selectedAiId === a.id ? 'is-selected' : ''}`}
                        onClick={() => {
                          setSelectedAiId(a.id);
                          setPickerOpen(false);
                        }}
                      >
                        <span className="ai-dot is-on" aria-hidden="true" />
                        <b>{a.name}</b>
                        {(a.toolLabel || a.role) && (
                          <span className="ai-picker-role">{a.toolLabel || a.role}</span>
                        )}
                        <span className="muted small ai-picker-sub">{formatSeenAgo(a.lastSeenAt, true)}</span>
                      </button>
                    ))}
                  </div>
                )}

                {offlineAis.length > 0 && (
                  <div className="ai-picker-group">
                    <div className="ai-picker-group-title">
                      {L('不在線（選不了）', 'Offline (unavailable)')}
                    </div>
                    {offlineAis.map(a => (
                      <button
                        key={a.id}
                        type="button"
                        role="option"
                        aria-selected={false}
                        disabled
                        className="ai-picker-opt is-disabled"
                      >
                        <span className="ai-dot is-off" aria-hidden="true" />
                        <span>{a.name}</span>
                        {(a.toolLabel || a.role) && (
                          <span className="ai-picker-role">{a.toolLabel || a.role}</span>
                        )}
                        <span className="muted small ai-picker-sub">
                          {formatSeenAgo(a.lastSeenAt, false)}
                        </span>
                      </button>
                    ))}
                  </div>
                )}

                {hasCloudAi && (
                  <div className="ai-picker-group">
                    <div className="ai-picker-group-title">{L('站台', 'Site')}</div>
                    <button
                      type="button"
                      role="option"
                      aria-selected={selectedAiId === CLOUD_AI_ID}
                      className={`ai-picker-opt ${selectedAiId === CLOUD_AI_ID ? 'is-selected' : ''}`}
                      onClick={() => {
                        setSelectedAiId(CLOUD_AI_ID);
                        setPickerOpen(false);
                      }}
                    >
                      <span className="ai-dot is-cloud" aria-hidden="true" />
                      <b>{L('雲端 AI', 'Cloud AI')}</b>
                      <span className="muted small ai-picker-sub">
                        {L('站台設定的連線 · 約 10 秒', 'Site connection · ~10s')}
                      </span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {allOwnOffline && (
          <div className="ai-style-warn" data-testid="ai-all-offline-hint" role="status">
            <span>
              {L(
                '你的 AI 現在都不在線。到「我的 AI」按「自動啟動」叫醒一隻，再回來按「產生」。',
                'All your AIs are offline. Wake one up in "My AI" and come back to generate.',
              )}
            </span>
            {onGoMyAi && (
              <button type="button" className="link small" onClick={onGoMyAi}>
                {L('前往我的 AI ›', 'Go to My AI ›')}
              </button>
            )}
          </div>
        )}

        {noAiAtAll && (
          <div className="ai-style-warn" data-testid="ai-none-hint" role="status">
            <span>
              {L(
                '你還沒有接上任何 AI。到「我的 AI」接一隻就能用。',
                'You have not connected an AI yet. Connect one in "My AI" to get started.',
              )}
            </span>
            {onGoMyAi && (
              <button type="button" className="link small" onClick={onGoMyAi}>
                {L('前往我的 AI ›', 'Go to My AI ›')}
              </button>
            )}
          </div>
        )}

        <div className="ai-style-gen-row">
          <button
            type="button"
            className="btn primary"
            disabled={!canGenerate}
            onClick={() => void generate(false)}
          >
            {busy ? L('AI 設計中…', 'AI designing...') : L('產生', 'Generate')}
          </button>
          {busy && (
            <button type="button" className="btn" onClick={() => void cancelGenerate()}>
              {L('取消', 'Cancel')}
            </button>
          )}
        </div>

        {/* 自有 AI 等待進度（UX C1–C4） */}
        {isWaitingAi && job && (
          <div className="ai-style-waiting" data-testid="ai-style-waiting" aria-live="polite">
            <div className="ai-wait-head">
              <strong>{L(`正在等 ${job.aiName} 設計配色…`, `Waiting for ${job.aiName} to design...`)}</strong>
              <span className="muted small" data-testid="ai-wait-timer">
                {L(`已等 ${formatElapsed(elapsedSec)}`, `Waited ${formatElapsed(elapsedSec)}`)}
              </span>
            </div>

            <ol className="ai-wait-steps">
              <li className="is-done">
                <span className="ai-step-ic" aria-hidden="true">
                  ✓
                </span>
                <span>{L(`已交給 ${job.aiName}`, `Sent to ${job.aiName}`)}</span>
              </li>
              <li className={step2Done ? 'is-done' : 'is-now'}>
                <span className="ai-step-ic" aria-hidden="true">
                  {step2Done ? '✓' : '…'}
                </span>
                <span>{L(`${job.aiName} 已收到`, `${job.aiName} received`)}</span>
              </li>
              <li className={step2Done ? 'is-now' : ''}>
                <span className="ai-step-ic" aria-hidden="true">
                  {step2Done ? '●' : '○'}
                </span>
                <span>{L('設計中…', 'Designing...')}</span>
              </li>
              <li>
                <span className="ai-step-ic" aria-hidden="true">
                  ○
                </span>
                <span>{L('配色回填、自動出現預覽', 'Palette returned, preview appears automatically')}</span>
              </li>
            </ol>

            <div className="ai-wait-bar-wrap" aria-hidden="true">
              <div className="ai-wait-bar" style={{ width: `${progressPct}%` }} />
            </div>
            <div className="ai-wait-foot muted small">
              <span>{L(`最久等 ${formatElapsed(timeoutSec)}`, `Max wait ${formatElapsed(timeoutSec)}`)}</span>
            </div>

            {/* UX C4：中途離線 */}
            {wentOffline && (
              <div className="ai-style-alert is-danger" data-testid="ai-wait-offline" role="alert">
                <p>
                  {L(
                    `${job.aiName} 剛剛離線了。已等 ${formatElapsed(elapsedSec)}，可能不會再回應。`,
                    `${job.aiName} just went offline after ${formatElapsed(elapsedSec)}.`,
                  )}
                </p>
                <div className="ai-style-banner-actions">
                  <button type="button" className="btn small primary" onClick={() => setSwitchOpen(true)}>
                    {L('換一隻 AI', 'Switch AI')}
                  </button>
                  <button type="button" className="btn small" onClick={() => setOfflineDismissed(true)}>
                    {L('等牠回來再試', 'Wait for return')}
                  </button>
                </div>
              </div>
            )}

            {/* UX C2：超過 3 分鐘逾時 */}
            {timedOut && !wentOffline && (
              <div className="ai-style-alert is-warn" data-testid="ai-wait-timeout" role="alert">
                <p>
                  {L(
                    `${job.aiName} ${Math.round(timeoutSec / 60)} 分鐘內沒有交回配色。可能正在忙別的事，或連線中斷了。`,
                    `${job.aiName} has not returned a palette within ${Math.round(timeoutSec / 60)} minutes.`,
                  )}
                </p>
                <div className="ai-style-banner-actions">
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => setTimeoutSec(s => s + INITIAL_TIMEOUT_SEC)}
                  >
                    {L('再等 3 分鐘', 'Wait 3 more min')}
                  </button>
                  <button type="button" className="btn small primary" onClick={() => setSwitchOpen(true)}>
                    {L('換一隻 AI', 'Switch AI')}
                  </button>
                  <button type="button" className="btn small" onClick={() => void cancelGenerate()}>
                    {L('取消', 'Cancel')}
                  </button>
                </div>
              </div>
            )}

            {/* UX C3：換一隻 AI */}
            {switchOpen && (
              <div className="ai-style-switcher" data-testid="ai-style-switcher">
                <div className="ai-switcher-title">
                  {L('換一隻在線的 AI 接手', 'Switch to another online AI')}
                </div>
                <p className="muted small ai-switcher-note">
                  {L(
                    `換成另一隻後，${job.aiName} 如果之後才交回，系統會自動忽略，不會蓋掉你的新配色。`,
                    `After switching, any late reply from ${job.aiName} will be ignored automatically.`,
                  )}
                </p>
                <div className="ai-switcher-list">
                  {switchCandidates.map(c => (
                    <button
                      key={c.id}
                      type="button"
                      className="btn small ai-switcher-item"
                      disabled={c.wasUnresponsive}
                      onClick={() =>
                        void generate(refineOpen && !!refineText.trim(), {
                          aiId: c.id,
                          replaceJobId: job.jobId,
                        })
                      }
                    >
                      <span>{c.name}</span>
                      <span className="muted small">{c.sub}</span>
                    </button>
                  ))}
                  {switchCandidates.every(c => c.wasUnresponsive) && (
                    <span className="muted small">
                      {L('目前沒有其他在線 AI 可切換。', 'No other online AI available.')}
                    </span>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {error && (
          <div className="ai-style-error" data-testid="ai-style-error" role="alert">
            <span>{error}</span>
            <div className="ai-style-banner-actions">
              <button
                type="button"
                className="btn small"
                disabled={busy || !selectedAiId}
                onClick={() => void generate(refineOpen && !!refineText.trim())}
              >
                {L('再試一次', 'Try again')}
              </button>
              {(errorIsBadFormat || switchCandidates.some(c => !c.wasUnresponsive)) && (
                <button
                  type="button"
                  className="btn small"
                  disabled={busy}
                  onClick={() => setPickerOpen(true)}
                >
                  {L('換一隻 AI', 'Switch AI')}
                </button>
              )}
            </div>
          </div>
        )}

        {loadingCloud && !draft && (
          <div className="ai-style-skeleton" aria-busy="true">
            <div className="ai-style-sk-bar" />
            <div className="ai-style-sk-box" />
          </div>
        )}

        {draft && (
          <div className="ai-style-result" data-testid="ai-style-result">
            {draft.byAiName && (
              <div className="ai-style-done-meta" data-testid="ai-style-done-meta">
                {L(
                  `由 ${draft.byAiName} 設計${draft.durationSec ? `，用時 ${draft.durationSec} 秒` : ''}，預覽已自動出現`,
                  `Designed by ${draft.byAiName}${draft.durationSec ? ` in ${draft.durationSec}s` : ''}; preview loaded automatically`,
                )}
              </div>
            )}

            <div className="ai-style-result-head">
              <div className="ai-style-name-wrap">
                {editingName ? (
                  <input
                    type="text"
                    maxLength={8}
                    value={name}
                    autoFocus
                    aria-label={L('風格名稱', 'Style name')}
                    onChange={e => setName(e.target.value)}
                    onBlur={() => setEditingName(false)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229)
                        setEditingName(false);
                    }}
                  />
                ) : (
                  <>
                    <strong className="ai-style-name">{name || draft.name}</strong>
                    <button
                      type="button"
                      className="btn small"
                      title={L('改名稱', 'Rename')}
                      onClick={() => setEditingName(true)}
                    >
                      ✎
                    </button>
                  </>
                )}
              </div>
              <div className="ai-style-mode-tabs" role="group" aria-label={L('預覽模式', 'Preview mode')}>
                <button
                  type="button"
                  className={previewMode === 'light' ? 'btn small primary' : 'btn small'}
                  aria-pressed={previewMode === 'light'}
                  onClick={() => setPreviewMode('light')}
                >
                  {L('淺色', 'Light')}
                </button>
                <button
                  type="button"
                  className={previewMode === 'dark' ? 'btn small primary' : 'btn small'}
                  aria-pressed={previewMode === 'dark'}
                  onClick={() => setPreviewMode('dark')}
                >
                  {L('深色', 'Dark')}
                </button>
              </div>
            </div>

            <div className="ai-style-preview" style={previewVars}>
              <div className="ai-pv-sb">
                <div className="ai-pv-sb-title">{L('工作區', 'Workspace')}</div>
                <div className="ai-pv-sb-item is-active">{L('設計討論', 'Design')}</div>
                <div className="ai-pv-sb-item">{L('待辦看板', 'Board')}</div>
              </div>
              <div className="ai-pv-main">
                <div className="ai-pv-msg">
                  <div className="ai-pv-msg-who">{L('設計師', 'Designer')}</div>
                  <div>
                    {L('這套配色看來很清爽！', 'This palette looks crisp!')}{' '}
                    <span className="ai-pv-mention">@AI</span>
                  </div>
                </div>
                <div className="ai-pv-msg">
                  <div className="ai-pv-msg-who muted">{L('剛剛', 'Just now')}</div>
                  <div className="muted">
                    {L('文字與按鈕對比度已同步檢查。', 'Contrast checked for text and buttons.')}
                  </div>
                </div>
                <div className="ai-pv-compose">
                  <span className="ai-pv-input muted">{L('輸入訊息…', 'Type a message...')}</span>
                  <span className="ai-pv-send">{L('送出', 'Send')}</span>
                </div>
              </div>
            </div>

            <div className="ai-style-contrast">
              <div className="ai-style-contrast-grid">
                {contrastItems.map(item => (
                  <div key={item.key} className={`ai-c-item ${item.ratio >= 4.5 ? 'is-ok' : 'is-bad'}`}>
                    <span>{item.label}</span>
                    <b>{item.ratio.toFixed(1)}:1</b>
                  </div>
                ))}
              </div>
              {draft.adjusted && draft.passed && (
                <p className="ai-c-note is-info" data-testid="ai-contrast-adjusted">
                  {L(
                    '已自動微調部分顏色，淺色與深色對比度皆達 4.5:1 以上。',
                    'Adjusted colors automatically so both light and dark modes pass >= 4.5:1.',
                  )}
                  {draft.adjustedDetails && draft.adjustedDetails.length > 0 && (
                    <>
                      {' '}
                      {L(
                        `調整項目：${draft.adjustedDetails.map(d => d.label).join('、')}。`,
                        `Adjusted: ${draft.adjustedDetails.map(d => d.label).join(', ')}.`,
                      )}
                    </>
                  )}
                </p>
              )}
              {!draft.passed && (
                <p className="ai-c-note is-err">
                  {L(
                    '自動調整後仍有項目未達 4.5:1 對比度，請「再改一下」後再套用。',
                    'Some colors are still below 4.5:1 after adjustment. Please refine before applying.',
                  )}
                </p>
              )}
            </div>

            {refineOpen && (
              <div className="ai-style-refine-box">
                <div className="ai-style-refine-meta muted small">
                  <span>
                    {L(
                      `由 ${selectedLabel?.name || draft.byAiName || 'AI'} 接續調整`,
                      `Refining with ${selectedLabel?.name || draft.byAiName || 'AI'}`,
                    )}
                  </span>
                  {(onlineAis.length > 1 || (onlineAis.length >= 1 && hasCloudAi)) && (
                    <button type="button" className="link small" onClick={() => setPickerOpen(true)}>
                      {L('換一隻', 'Switch AI')}
                    </button>
                  )}
                </div>
                <div className="ai-style-refine">
                  <input
                    type="text"
                    maxLength={200}
                    value={refineText}
                    disabled={busy}
                    placeholder={L(
                      '想怎麼微調？（例如：主色再深一點、背景偏米白）',
                      'How to refine? (e.g., darker primary, warmer bg)',
                    )}
                    onChange={e => setRefineText(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn small primary"
                    disabled={busy || !refineText.trim() || !selectedAiId}
                    onClick={() => void generate(true)}
                  >
                    {L('再產生', 'Regenerate')}
                  </button>
                </div>
              </div>
            )}

            <div className="ai-style-actions">
              <button
                type="button"
                className="btn"
                disabled={busy || saving}
                onClick={() => setRefineOpen(v => !v)}
              >
                {L('再改一下', 'Refine')}
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={busy || saving || !draft.passed}
                onClick={() => void saveAndApply()}
              >
                {saving ? L('儲存中…', 'Saving...') : L('套用並儲存', 'Apply & Save')}
              </button>
            </div>
          </div>
        )}

        <p className="ai-style-footnote muted small" data-testid="ai-style-footnote">
          {L(
            '只有你看得到，存進帳號換裝置也一樣，最多 3 套。',
            'Only visible to you. Saved to your account across devices (up to 3 styles).',
          )}
        </p>
      </div>
    </Modal>
  );
}
