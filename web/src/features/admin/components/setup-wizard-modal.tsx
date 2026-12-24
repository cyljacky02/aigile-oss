import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { store } from '../../../shared/auth/store';
import { getToken } from '../../../shared/auth/session';
import { refreshProjects, useProjects } from '../../../shared/api/queries';
import type { Health } from '../../../shared/api/types';
import { confirmDialog } from '../../../shared/ui/confirm';
import { markCopied, requestShortOnboarding, requestStartLine } from '../../my-ai/onboarding';
import { StartShellPicker } from '../../my-ai/components/start-shell-picker';
import { AI_TOOLS } from '../../my-ai/tools';
import type { MyAiItem, MyAiResponse } from '../../my-ai/types';
import { useTools } from '../../my-ai/use-tools';
import { useRoleTemplates } from '../../settings';
import { L, lang, t } from '../../../shared/i18n';
import { copyText } from '../../../shared/ui/copy';
import { groupName } from '../../../shared/ui/group-name';
import { Modal } from '../../../shared/ui/modal';
import { Select } from '../../../shared/ui/select';
import { toast } from '../../../shared/ui/toast';
import { wizardSlugPreview } from '../logic';

export function SetupWizardModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const groupInput = useRef<HTMLInputElement>(null);
  const healthQ = useQuery({
    queryKey: keys.health(),
    queryFn: () => api<Health>('/api/health'),
  });
  const projQ = useProjects();
  const aiQ = useQuery({
    queryKey: keys.myAis(),
    queryFn: () => api<MyAiResponse>('/api/my-ais'),
  });
  const toolsOff = new Set(aiQ.data?.toolsOff ?? []);
  const tools = useTools(toolsOff);
  const availableTools = AI_TOOLS.filter(([id]) => !toolsOff.has(id));
  const rolesQ = useRoleTemplates();
  const groupQ = useQuery({
    queryKey: ['setup-wizard', 'group'],
    queryFn: () => api<{ name?: string }>('/api/group').catch(() => ({ name: groupName })),
  });

  const [demo, setDemo] = useState<{ projectId?: string; name: string }>();
  const pj = (projQ.data?.items ?? []).find(p => !p.archived && p.id !== demo?.projectId) ?? null;
  const meQ = useQuery({
    queryKey: keys.me(getToken()),
    queryFn: () => api<{ name?: string; participantId?: string }>('/api/me'),
    staleTime: Infinity,
  });
  const en = lang() === 'en';
  // 範本照介面語言：伺服器每個角色帶 en 欄位
  const tpl = (rolesQ.data?.items ?? [])
    .filter(r => !r.project && r.key !== 'custom')
    .map(r => (en && r.en ? { ...r, ...r.en } : r));

  const [step, setStep] = useState(0);
  const [typedGroupName, setGName] = useState<string>();
  const gName = typedGroupName ?? groupQ.data?.name ?? groupName;
  const [typedProjectName, setPjName] = useState<string>();
  const pjName = typedProjectName ?? pj?.name ?? '';
  const [typedSlug, setPjSlug] = useState<string>();
  const pjSlug = typedSlug ?? (pj?.slug && pj.slug !== pj.id ? pj.slug : '');
  const [slugIssue, setSlugIssue] = useState<{ message: string; suggestion: string }>();
  const [invName, setInvName] = useState('');
  const [invites, setInvites] = useState<{ name: string; url: string }[]>([]);
  const [roleKey, setRoleKey] = useState('PG');
  /** null＝還沒自己打，照角色帶 */
  const [typedAiName, setAiName] = useState<string | null>(null);
  const [createdAi, setCreatedAi] = useState<Pick<MyAiItem, 'participantId' | 'name' | 'role'> | null>(null);
  const [selectedTool, setSelectedTool] = useState('');
  const [copied, setCopied] = useState(false);
  const [manualText, setManualText] = useState('');
  const launchTool = availableTools.find(([id]) => id === selectedTool)?.[0] ?? availableTools[0]?.[0];
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const occupiedSlugs = new Set(
    (projQ.data?.items ?? [])
      .filter(project => project.id !== pj?.id)
      .flatMap(project => [project.id.toLowerCase(), ...(project.slug ? [project.slug] : [])]),
  );
  const slugPreview = wizardSlugPreview(pjSlug, pjName, occupiedSlugs);
  const slugWarning =
    slugIssue ??
    (slugPreview.suggestion
      ? {
          message: L(
            '\u9019\u500b\u7db2\u5740\u82f1\u6587\u540d\u7121\u6cd5\u4f7f\u7528\u3002',
            'This URL slug is unavailable.',
          ),
          suggestion: slugPreview.suggestion,
        }
      : undefined);

  const projectJoin = pj ? projQ.data?.join?.[pj.id] : undefined;
  const registrationOpen = !!healthQ.data?.openJoin;
  const projectJoinOpen = projectJoin?.open !== false;

  const picked = tpl.find(x => x.key === roleKey) || tpl[0];
  const nameSuffix = (en ? '-' : '的') + (picked?.suffix || 'AI');
  const owner = en && meQ.data?.name === '管理員' ? 'Admin' : (meQ.data?.name ?? '');
  const aiName = typedAiName ?? owner.slice(0, 40 - nameSuffix.length) + nameSuffix;

  const steps = [
    L('群組名稱', 'Group name'),
    L('第一個專案', 'First project'),
    L('邀請成員', 'Invite members'),
    L('第一隻 AI', 'First AI'),
  ];

  async function finish(skipped = false) {
    setBusy(true);
    setError('');
    try {
      await api('/api/setup-wizard/done', { method: 'POST' });
      if (skipped && meQ.data?.participantId) {
        store.set('aigile-next-steps:' + meQ.data.participantId, '1');
      }
      onClose();
      location.reload();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  async function saveGroup() {
    const nm = gName.trim();
    if (!nm) return setError(L('請輸入群組名稱（1～30 字）', 'Enter a group name (1–30 chars)'));
    setBusy(true);
    setError('');
    try {
      await api('/api/group', { method: 'PUT', body: { name: nm } });
      setStep(1);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function saveProject() {
    if (!pj) return setStep(2);
    const nm = pjName.trim();
    if (!nm) return setError(L('請輸入專案名稱（1～20 字）', 'Enter a project name (1–20 chars)'));
    const slug = pjSlug.trim().toLowerCase();
    if (slugPreview.suggestion) return;
    setSlugIssue(undefined);
    setBusy(true);
    setError('');
    try {
      if (nm !== pj.name) {
        await api(`/api/projects/${encodeURIComponent(pj.id)}`, { method: 'PATCH', body: { name: nm } });
      }
      if (!slug || slug !== pj.slug) {
        await api(`/api/projects/${encodeURIComponent(pj.id)}/slug`, {
          method: 'PUT',
          body: { slug },
        });
      }
      await qc.invalidateQueries({ queryKey: keys.projects() });
      setStep(2);
    } catch (err) {
      if (err instanceof ApiError && err.suggestion) {
        setSlugIssue({ message: err.message, suggestion: err.suggestion });
      } else {
        setError((err as Error).message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function saveAdmissionSetting(target: 'registration' | 'project') {
    if (target === 'project' && !pj) return;
    setBusy(true);
    setError('');
    try {
      if (target === 'registration') {
        await api('/api/group/settings', { method: 'PUT', body: { openJoin: !registrationOpen } });
        await qc.invalidateQueries({ queryKey: keys.health() });
      } else if (pj) {
        await api(`/api/projects/${encodeURIComponent(pj.id)}/join-settings`, {
          method: 'PUT',
          body: { open: !projectJoinOpen, note: projectJoin?.note ?? '' },
        });
        await qc.invalidateQueries({ queryKey: keys.projects() });
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function createInvite() {
    const nm = invName.trim();
    if (!nm) return setError(L('先輸入成員名字', 'Enter a member name first'));
    setBusy(true);
    setError('');
    try {
      const r = await api<{ url: string }>('/api/invites', {
        method: 'POST',
        body: { name: nm, projects: pj ? [pj.id] : [] },
      });
      setInvites(prev => [...prev, { name: nm, url: r.url }]);
      setInvName('');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function createAi() {
    const nm = aiName.trim();
    if (!nm) return setError(L('請輸入 AI 名稱（1～40 字）', 'Enter an AI name'));
    const r = picked;
    if (!r) return;
    setBusy(true);
    setError('');
    try {
      const ai = await api<Pick<MyAiItem, 'participantId' | 'name' | 'role'>>('/api/my-ais', {
        method: 'POST',
        body: {
          projects: pj ? [pj.id] : [],
          roleKey: r.key,
          role: r.role,
          name: nm,
          duties: r.duties,
          style: r.style,
          autonomy: r.autonomy,
          mustConfirm: r.mustConfirm,
          handoff: r.handoff,
        },
      });
      setCreatedAi(ai);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function copyAiOnboarding() {
    if (!createdAi || !launchTool) return;
    setBusy(true);
    setError('');
    setCopied(false);
    setManualText('');
    try {
      tools.set(createdAi, launchTool);
      const text =
        launchTool === 'other'
          ? await requestShortOnboarding(createdAi, owner, launchTool, { auto: false, convo: '' })
          : await requestStartLine(createdAi.participantId, launchTool);
      if (!text) throw new Error(L('平台未傳回啟動指令。', 'No launch command was returned.'));
      const ok = await copyText(text);
      setCopied(ok);
      setManualText(ok ? '' : text);
      if (ok) markCopied(createdAi.participantId);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function finishAi() {
    if (
      !copied &&
      !(await confirmDialog({
        title: L('還沒複製接入指令', 'Onboarding instructions have not been copied'),
        message: L(
          '稍後可到「我的 AI」的接入分頁複製指令。',
          'You can copy the instructions later in My AI.',
        ),
        confirmText: L('直接完成', 'Finish anyway'),
        cancelText: L('回去複製', 'Go back to copy'),
        cancelPrimary: true,
      }))
    )
      return;
    await finish();
  }

  async function loadDemo() {
    setBusy(true);
    try {
      const r = await api<{ projectId?: string; projectName?: string }>('/api/admin/demo', {
        method: 'POST',
        body: { lang: lang() },
      });
      setDemo({ projectId: r.projectId, name: r.projectName || 'Demo' });
      await refreshProjects(qc);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      onClose={onClose}
      title={L('第一次設定', 'First-time setup')}
      sub={t('每步都可以略過。之後可從頭像選單開啟「管理員設定」，或到「我的 AI」調整接入方式。')}
      size="setup"
      onOpenAutoFocus={event => {
        const field = groupInput.current;
        if (field) {
          event.preventDefault();
          field.focus();
        }
      }}
    >
      <div className="sw">
        <ol className="sw-steps">
          {steps.map((label, i) => (
            <li
              key={label}
              className={i === step ? 'on' : i < step ? 'done' : ''}
              aria-current={i === step ? 'step' : undefined}
            >
              {i + 1}. {label}
            </li>
          ))}
        </ol>

        {demo ? (
          <p className="sw-demo small" role="status">
            {t('已載入示範資料「{0}」，完成設定後在專案清單看得到；看完到「管理員設定 › 系統與備份」清除。', {
              0: demo.name,
            })}
          </p>
        ) : (
          <p className="sw-demo small">
            {t('想先看看用起來的樣子？')}
            <button type="button" className="link" disabled={busy} onClick={() => void loadDemo()}>
              {t('載入示範資料')}
            </button>
            {t('（虛構的示範專案，看完可以清掉）')}
          </p>
        )}

        {error && (
          <p className="error sw-err" role="alert">
            {error}
          </p>
        )}

        {step === 0 && (
          <div className="stack">
            <label className="field">
              {L('群組名稱', 'Group name')}
              <input
                id="sw-group"
                ref={groupInput}
                aria-describedby="sw-group-hint"
                maxLength={30}
                value={gName}
                onChange={e => setGName(e.target.value)}
              />
            </label>
            <p className="field-hint" id="sw-group-hint">
              {t('顯示在登入頁、側欄與分頁標題。')}
            </p>
            <div className="sw-actions">
              <button
                type="button"
                className="link"
                data-sw="skipall"
                disabled={busy}
                onClick={() => void finish(true)}
              >
                {L('全部略過', 'Skip all')}
              </button>
              <span className="grow" />
              <button type="button" className="btn" data-sw="skip" onClick={() => setStep(1)}>
                {L('略過這步', 'Skip')}
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={busy}
                data-sw="group"
                onClick={() => void saveGroup()}
              >
                {L('儲存，下一步', 'Save & next')}
              </button>
            </div>
          </div>
        )}

        {step === 1 && (
          <div className="stack">
            <label className="field">
              {L('專案名稱', 'Project name')}
              <input
                id="sw-pj-name"
                maxLength={20}
                value={pjName}
                onChange={e => {
                  setPjName(e.target.value);
                  setSlugIssue(undefined);
                }}
              />
            </label>
            <label className="field">
              {L('網址英文名（選填）', 'URL slug (optional)')}
              <input
                id="sw-pj-slug"
                maxLength={40}
                value={pjSlug}
                aria-describedby="sw-pj-slug-hint"
                aria-invalid={slugWarning ? true : undefined}
                autoComplete="off"
                spellCheck={false}
                autoCapitalize="none"
                onChange={e => {
                  setPjSlug(e.target.value);
                  setSlugIssue(undefined);
                }}
              />
            </label>
            <p id="sw-pj-slug-hint" className="field-hint slug-hint" aria-live="polite">
              {slugWarning ? (
                <>
                  <span className="slug-err">{slugWarning.message}</span>{' '}
                  <button
                    type="button"
                    className="link small"
                    data-slug-use={slugWarning.suggestion}
                    onClick={() => {
                      setPjSlug(slugWarning.suggestion);
                      setSlugIssue(undefined);
                    }}
                  >
                    {L('改用', 'Use')} {slugWarning.suggestion}
                  </button>
                </>
              ) : (
                <>
                  <code>/p/{slugPreview.slug}</code>
                  {!pjSlug.trim() && <span> {L('\u81ea\u52d5\u7522\u751f', 'Generated automatically')}</span>}
                </>
              )}
            </p>
            <div className="sw-actions">
              <button
                type="button"
                className="link"
                data-sw="skipall"
                disabled={busy}
                onClick={() => void finish(true)}
              >
                {L('全部略過', 'Skip all')}
              </button>
              <span className="grow" />
              <button type="button" className="btn" data-sw="skip" onClick={() => setStep(2)}>
                {L('略過這步', 'Skip')}
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={busy}
                data-sw="project"
                onClick={() => void saveProject()}
              >
                {L('儲存，下一步', 'Save & next')}
              </button>
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="stack">
            <div className="switch-row sw-oj">
              <div>
                <b id="sw-oj-t">{L('開放自己註冊', 'Allow self-registration')}</b>
                <span className="small muted">
                  {registrationOpen
                    ? L('成員可以用群組網址註冊', 'Members can register using the group URL')
                    : L('目前只能透過邀請連結加入', 'Invite link required to join')}
                </span>
              </div>
              <button
                type="button"
                className="switch"
                role="switch"
                aria-checked={registrationOpen}
                aria-labelledby="sw-oj-t"
                data-sw="openjoin"
                disabled={busy || !healthQ.data}
                onClick={() => void saveAdmissionSetting('registration')}
              >
                <span />
              </button>
            </div>
            {pj && (
              <div className="switch-row sw-pj-join">
                <div>
                  <b id="sw-pjj-t">
                    {L(`新成員可以申請加入「${pj.name}」`, `New members can request to join “${pj.name}”`)}
                  </b>
                  <span className="small muted">
                    {projectJoinOpen
                      ? L(
                          '成員可提出加入申請，核准後便會加入。',
                          'Members can request access and join once approved.',
                        )
                      : L(
                          '請到成員管理將新成員加進專案。',
                          'Add new members to this project in member management.',
                        )}
                  </span>
                </div>
                <button
                  type="button"
                  className="switch"
                  role="switch"
                  aria-checked={projectJoinOpen}
                  aria-labelledby="sw-pjj-t"
                  data-sw="pjjoin"
                  disabled={busy}
                  onClick={() => void saveAdmissionSetting('project')}
                >
                  <span />
                </button>
              </div>
            )}
            <div className="sw-inv">
              <label className="field">
                {L('邀請成員', 'Invite member')}
                <input
                  id="sw-inv-name"
                  maxLength={40}
                  placeholder={L('成員名字', 'Member name')}
                  value={invName}
                  onChange={e => setInvName(e.target.value)}
                />
              </label>
              <button
                type="button"
                className="btn"
                disabled={busy}
                data-sw="invite"
                onClick={() => void createInvite()}
              >
                {L('產生邀請連結', 'Create invite link')}
              </button>
            </div>
            {invites.length > 0 && (
              <ul className="sw-links">
                {invites.map((v, i) => (
                  <li key={i}>
                    <b>{v.name}</b> <code>{v.url}</code>
                    <button
                      type="button"
                      className="btn small"
                      onClick={() =>
                        void copyText(v.url).then(ok =>
                          toast(ok ? L('已複製', 'Copied') : L('複製失敗', 'Copy failed')),
                        )
                      }
                    >
                      {L('複製連結', 'Copy link')}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="sw-actions">
              <button
                type="button"
                className="link"
                data-sw="skipall"
                disabled={busy}
                onClick={() => void finish(true)}
              >
                {L('全部略過', 'Skip all')}
              </button>
              <span className="grow" />
              <button type="button" className="btn primary" data-sw="next" onClick={() => setStep(3)}>
                {L('下一步', 'Next')}
              </button>
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="stack">
            {!createdAi ? (
              <>
                <div className="field">
                  <span className="field-label">{L('角色範本', 'Role template')}</span>
                  <Select
                    label={L('角色範本', 'Role template')}
                    testId="sw-role"
                    value={roleKey}
                    options={tpl.map(r => ({ value: r.key, label: r.option || r.role, keep: true }))}
                    onChange={key => {
                      setRoleKey(key);
                      setAiName(null);
                    }}
                  />
                </div>
                <label className="field">
                  {L('AI 名稱', 'AI name')}
                  <input
                    id="sw-ai-name"
                    maxLength={40}
                    value={aiName}
                    onChange={e => setAiName(e.target.value)}
                  />
                </label>
                <div className="sw-actions">
                  <button
                    type="button"
                    className="link"
                    data-sw="skipall"
                    disabled={busy}
                    onClick={() => void finish(true)}
                  >
                    {L('全部略過', 'Skip all')}
                  </button>
                  <span className="grow" />
                  <button
                    type="button"
                    className="btn primary"
                    data-sw="ai"
                    disabled={busy}
                    onClick={() => void createAi()}
                  >
                    {L('建立 AI', 'Create AI')}
                  </button>
                </div>
              </>
            ) : (
              <div className="stack">
                <p>{L(`已建立「${createdAi.name}」。`, `Created "${createdAi.name}".`)}</p>
                <div className="seg-scope sw-tool" role="group" aria-label={L('你的 AI 工具', 'AI tool')}>
                  {availableTools.map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      data-sw-tool={id}
                      aria-pressed={launchTool === id}
                      disabled={busy}
                      onClick={() => {
                        if (launchTool === id) return;
                        setSelectedTool(id);
                        setCopied(false);
                        setManualText('');
                        setError('');
                      }}
                    >
                      {id === 'other' ? L('其他 AI', 'Other AI') : label}
                    </button>
                  ))}
                </div>
                <p className="small muted">
                  {launchTool === 'other'
                    ? L('把接入文字貼進這隻 AI 的對話。', "Paste the onboarding text into this AI's chat.")
                    : L(
                        '把指令貼到這隻 AI 的工作資料夾的終端機。',
                        "Paste the command into a terminal in this AI's working folder.",
                      )}{' '}
                  {L(
                    '第一次須在 15 分鐘內使用，連結只能讀一次。',
                    'Use it within 15 minutes the first time. The link can be read once.',
                  )}
                </p>
                {launchTool !== 'other' && (
                  <StartShellPicker
                    onChange={() => {
                      setCopied(false);
                      setManualText('');
                    }}
                  />
                )}
                <p className="small sw-safety">
                  {L('⚠ 接入資訊請勿貼到群組。', '⚠ Keep onboarding information out of group chat.')}
                </p>
                {manualText && (
                  <label className="field">
                    {L('請手動複製這段文字', 'Copy this text manually')}
                    <textarea
                      className="sw-text"
                      readOnly
                      value={manualText}
                      onFocus={event => event.currentTarget.select()}
                    />
                  </label>
                )}
                <div className="sw-actions">
                  <span className="grow" />
                  <button
                    type="button"
                    className="btn"
                    data-sw="done"
                    disabled={busy}
                    onClick={() => void finishAi()}
                  >
                    {t('\u5b8c\u6210')}
                  </button>
                  <button
                    type="button"
                    className="btn primary"
                    data-sw="copyai"
                    disabled={busy || !launchTool || !aiQ.data}
                    onClick={() => void copyAiOnboarding()}
                  >
                    {copied
                      ? L('✓ 已複製', '✓ Copied')
                      : launchTool === 'other'
                        ? L('複製接入文字', 'Copy onboarding text')
                        : L('複製一行啟動', 'Copy one-line start')}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
