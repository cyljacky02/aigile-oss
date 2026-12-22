// 個人設定（openSettings）與邀請（openInvite）；各分頁在 personal/
export { DevicesModal };
import { useCallback, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import type { CustomStyle, Me, Project } from '../../../shared/api/types';
import { logout } from '../../../shared/auth/session';
import { applyTheme, rememberStyle, store, STYLE_KEY, THEME_KEY } from '../../../shared/auth/store';
import { L, t } from '../../../shared/i18n';
import { confirmDialog } from '../../../shared/ui/confirm';
import { copyText } from '../../../shared/ui/copy';
import { Modal } from '../../../shared/ui/modal';
import { Select } from '../../../shared/ui/select';
import { toast } from '../../../shared/ui/toast';
import { DirectoryLink } from './directory-link';
import { PasswordSettings } from './password-form';
import { AskAiStyleModal } from './ai-style-modal';
import { useCreateInvite } from '../queries';
import { MyAvatarRow } from './my-avatar-row';
import { ApiInfoModal } from './personal/api-info';
import { DelegationSection } from './personal/delegation-section';
import { DevicesModal } from './personal/devices-modal';
import { IntroSection } from './personal/intro-section';
import { MyProjectsPane } from './personal/my-projects';
import { NotifySection } from './personal/notify-section';
import type { InviteResult } from '../types';

type SettingsTab = 'look' | 'messages' | 'notify' | 'me' | 'delegation' | 'proj' | 'acct';
const TAB_KEY = 'aigile-switch-set-tab';
const ONLY_MINE_KEY = 'aigile-switch-only-mine';

const ICONS: Record<SettingsTab, ReactNode> = {
  look: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 4v16M12 4a8 8 0 0 1 0 16" />
    </>
  ),
  messages: <path d="M4 5h16v11H8l-4 3z" />,
  notify: <path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4zM10 21h4" />,
  me: (
    <>
      <circle cx="12" cy="8" r="3.5" />
      <path d="M5 20a7 7 0 0 1 14 0" />
    </>
  ),
  delegation: <path d="M4 7h16m-4-4 4 4-4 4M20 17H4m4-4-4 4 4 4" />,
  proj: <path d="M3 6h6l2 2h10v11H3z" />,
  acct: (
    <>
      <rect x="5" y="11" width="14" height="9" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </>
  ),
};

const tabNames = (): Array<[SettingsTab, string]> => [
  ['look', L('外觀', 'Appearance')],
  ['messages', L('訊息', 'Messages')],
  ['notify', L('通知', 'Notifications')],
  ['me', L('個人資料', 'Profile')],
  ['delegation', L('代理同意', 'Delegate approvals')],
  ['proj', L('我的專案', 'My projects')],
  ['acct', L('帳號與登入', 'Account & sign-in')],
];

const styleOptions = (): Array<[string, string, string]> => [
  ['a', L('清爽', 'Crisp'), L('白底藍色（預設）', 'White with blue (default)')],
  ['b', L('深色側欄', 'Dark sidebar'), L('側欄深色、內容白底', 'Dark sidebar, white content')],
  ['c', L('溫暖柔和', 'Warm'), L('米色暖調、圓角大一點', 'Warm beige, rounder corners')],
];

export function PersonalSettingsModal({
  me,
  focusProject,
  initialTab,
  onClose,
  onAskAvatar,
  onAskRole,
}: {
  /** 「請我的 AI 幫我做」頭像、「跟 AI 討論新角色」：關掉設定後打開私訊 */
  onAskAvatar?: () => void;
  onAskRole?: (projectId: string) => void;
  me: Me;
  projects: Project[];
  focusProject?: string;
  initialTab?: SettingsTab;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const goToMyAi = useCallback(() => {
    onClose();
    void navigate('/my-ai');
  }, [navigate, onClose]);
  const viewOnly =
    me.memberType === 'human' &&
    !!me.projects?.length &&
    me.projects.every(id => me.readOnlyIn?.includes(id));
  const tabs = tabNames().filter(
    ([k]) => (k !== 'delegation' && k !== 'notify') || me.memberType === 'human',
  );
  const [tab, setTab] = useState<SettingsTab>(
    () => initialTab ?? tabs.find(([k]) => k === store.get(TAB_KEY))?.[0] ?? 'look',
  );
  const [theme, setTheme] = useState(() => store.get(THEME_KEY) || 'system');
  const [style, setStyle] = useState(() => me.prefs?.style || store.get(STYLE_KEY) || 'a');
  const [customStyles, setCustomStyles] = useState<CustomStyle[]>(() => me.prefs?.customStyles || []);
  const [aiModalOpen, setAiModalOpen] = useState(false);
  const [onlyMine, setOnlyMine] = useState(() => store.get(ONLY_MINE_KEY) === '1');
  const [sub, setSub] = useState<'devices' | 'api' | null>(null);
  const dirty = useRef({ proj: false, acct: false });
  const setRolesDirty = useCallback((v: boolean) => {
    dirty.current.proj = v;
  }, []);
  const setPasswordDirty = useCallback((v: boolean) => {
    dirty.current.acct = v;
  }, []);

  async function show(next: SettingsTab, focus = false) {
    if (next === tab) return;
    if ((tab === 'proj' || tab === 'acct') && dirty.current[tab]) {
      const what = tab === 'proj' ? L('我的角色', 'My roles') : L('帳號密碼', 'Username and password');
      const discard = await confirmDialog({
        title: L('要先儲存嗎？', 'Save first?'),
        message: L(
          `「${what}」有還沒儲存的修改，換頁就不會保留。`,
          `"${what}" has unsaved changes that will be lost if you switch.`,
        ),
        confirmText: L('不儲存，換頁', 'Switch without saving'),
      });
      if (!discard) return;
      dirty.current[tab] = false;
    }
    setTab(next);
    store.set(TAB_KEY, next);
    if (focus) document.getElementById(`st-${next}`)?.focus();
  }

  function onKey(e: KeyboardEvent) {
    const step: Record<string, number | 'first' | 'last'> = {
      ArrowDown: 1,
      ArrowRight: 1,
      ArrowUp: -1,
      ArrowLeft: -1,
      Home: 'first',
      End: 'last',
    };
    const d = step[e.key];
    if (d === undefined) return;
    e.preventDefault();
    const i = tabs.findIndex(([k]) => k === tab);
    const j = d === 'first' ? 0 : d === 'last' ? tabs.length - 1 : (i + d + tabs.length) % tabs.length;
    void show(tabs[j]![0], true);
  }

  function chooseTheme(next: string) {
    setTheme(next);
    store.set(THEME_KEY, next);
    applyTheme(next);
  }

  async function chooseStyle(next: string) {
    const previous = style;
    if (next === previous) return;
    const remember = (value: string) => {
      setStyle(value);
      rememberStyle(value, customStyles);
    };
    remember(next);
    try {
      await api('/api/me/prefs', { method: 'PUT', body: { style: next } });
      await queryClient.invalidateQueries({ queryKey: keys.me(null) });
      const builtin = styleOptions().find(([k]) => k === next)?.[1];
      const custom = customStyles.find(c => c.id === next)?.name;
      const name = builtin || custom || next;
      toast(L(`已換成「${name}」風格`, `Style changed to "${name}"`));
    } catch (err) {
      remember(previous);
      toast((err as Error).message);
    }
  }

  async function deleteCustomStyle(cs: CustomStyle) {
    if (viewOnly) return;
    const ok = await confirmDialog({
      title: L(`刪掉「${cs.name}」風格？`, `Delete "${cs.name}"?`),
      message: L(
        '刪掉後就無法復原；如果正在使用這套風格，會換回預設的「清爽」。',
        'This cannot be undone. If currently active, your style will reset to Crisp.',
      ),
      confirmText: L('刪掉', 'Delete'),
      danger: true,
    });
    if (!ok) return;
    try {
      const res = await api<{ prefs: { style?: string; customStyles?: CustomStyle[] } }>(
        `/api/me/custom-styles/${encodeURIComponent(cs.id)}`,
        { method: 'DELETE' },
      );
      const nextList = res.prefs?.customStyles || [];
      const nextStyle = res.prefs?.style || 'a';
      setCustomStyles(nextList);
      setStyle(nextStyle);
      rememberStyle(nextStyle, nextList);
      await queryClient.invalidateQueries({ queryKey: keys.me(null) });
      toast(L(`已刪掉「${cs.name}」`, `Deleted "${cs.name}"`));
    } catch (err) {
      toast((err as Error).message);
    }
  }

  function toggleOnlyMine() {
    store.set(ONLY_MINE_KEY, onlyMine ? '0' : '1');
    setOnlyMine(!onlyMine);
    window.dispatchEvent(new Event('aigile:only-mine'));
  }

  async function leaveGroup() {
    const ok = await confirmDialog({
      title: L('離開群組？', 'Leave group?'),
      confirmText: L('離開群組', 'Leave group'),
      danger: true,
      message: L(
        '你和名下所有 AI 的 Token 都會立即失效，你的裝置全部登出，其他成員將看不到你們。不能自己復原，要再進來得請管理員重新邀請。',
        'Your tokens and those of all your AI stop working at once, all your devices sign out and other members no longer see you. You cannot undo this; an admin has to invite you again.',
      ),
    });
    if (!ok) return;
    try {
      await api('/api/leave', { method: 'POST', body: {} });
    } catch (err) {
      return toast((err as Error).message);
    }
    await logout(false);
  }

  return (
    <Modal
      title={t('個人設定')}
      size="set-modal"
      onClose={onClose}
      onBody={el => {
        bodyRef.current = el;
      }}
      onOpenAutoFocus={event => {
        event.preventDefault();
        (
          bodyRef.current?.querySelector<HTMLElement>(
            '.set-pane input:not([disabled]), .set-pane select:not([disabled]), .set-pane textarea:not([disabled]), .set-pane [role="switch"], .set-pane button:not([disabled])',
          ) ?? bodyRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
        )?.focus();
      }}
    >
      <div className="set-tabs-wrap" data-testid="personal-settings-modal">
        <div
          className="set-tabs"
          role="tablist"
          aria-label={L('個人設定分頁', 'Personal settings tabs')}
          aria-orientation="vertical"
          onKeyDown={onKey}
        >
          {tabs.map(([k, name]) => (
            <button
              key={k}
              id={`st-${k}`}
              data-set-tab={k}
              type="button"
              role="tab"
              aria-selected={tab === k}
              aria-controls={`sp-${k}`}
              tabIndex={tab === k ? 0 : -1}
              onClick={() => void show(k)}
            >
              <span className="set-tab-ico" aria-hidden="true">
                <svg
                  className="ui-ico"
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  focusable="false"
                >
                  {ICONS[k]}
                </svg>
              </span>
              {name}
            </button>
          ))}
        </div>

        <div className="set-panes">
          <section className="set-pane" role="tabpanel" id={`sp-${tab}`} aria-labelledby={`st-${tab}`}>
            {tab === 'look' && (
              <>
                <div className="field">
                  <span className="field-label" id="theme-label">
                    {L('外觀', 'Theme')}
                  </span>
                  <div className="seg-scope full" role="group" aria-labelledby="theme-label">
                    {[
                      ['system', L('跟隨系統', 'System')],
                      ['light', L('淺色', 'Light')],
                      ['dark', L('深色', 'Dark')],
                    ].map(([k, lbl]) => (
                      <button
                        key={k}
                        type="button"
                        data-theme-opt={k}
                        aria-pressed={theme === k}
                        onClick={() => chooseTheme(k!)}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="field">
                  <span className="field-label" id="style-label">
                    {L('風格', 'Style')}
                  </span>
                  <div className="style-opts" role="group" aria-labelledby="style-label">
                    {styleOptions().map(([k, name, desc]) => (
                      <button
                        key={k}
                        type="button"
                        className="style-opt"
                        data-style-opt={k}
                        disabled={viewOnly}
                        aria-pressed={style === k}
                        onClick={() => void chooseStyle(k)}
                      >
                        <span className={`style-sw sw-${k}`} aria-hidden="true">
                          <i />
                          <i />
                          <i />
                        </span>
                        <b>{name}</b>
                        <span className="muted small">{desc}</span>
                      </button>
                    ))}
                  </div>
                  <div className="custom-style-head">
                    <span className="field-label" id="custom-style-label">
                      {L(`我的風格 ${customStyles.length} / 3`, `My styles ${customStyles.length} / 3`)}
                    </span>
                  </div>
                  <div
                    className="style-opts custom-style-opts"
                    role="group"
                    aria-labelledby="custom-style-label"
                  >
                    {customStyles.map(cs => (
                      <div
                        key={cs.id}
                        className="style-opt custom-style-card"
                        data-active={style === cs.id ? 'true' : 'false'}
                      >
                        <button
                          type="button"
                          className="custom-style-pick"
                          data-style-opt={cs.id}
                          disabled={viewOnly}
                          aria-pressed={style === cs.id}
                          onClick={() => void chooseStyle(cs.id)}
                        >
                          <span className="style-sw" aria-hidden="true">
                            <i style={{ background: cs.light['--bg'] }} />
                            <i style={{ background: cs.light['--sb-bg'] }} />
                            <i style={{ background: cs.light['--primary'] }} />
                          </span>
                          <b>{cs.name}</b>
                          <span className="muted small custom-style-desc">
                            {cs.description || L('AI 設計風格', 'AI custom style')}
                          </span>
                        </button>
                        {!viewOnly && (
                          <button
                            type="button"
                            className="style-del"
                            aria-label={L(`刪除「${cs.name}」`, `Delete "${cs.name}"`)}
                            title={L('刪除', 'Delete')}
                            onClick={() => void deleteCustomStyle(cs)}
                          >
                            ✕
                          </button>
                        )}
                      </div>
                    ))}
                    {!viewOnly && customStyles.length < 3 && (
                      <button
                        type="button"
                        className="style-opt style-add-opt"
                        data-testid="ask-ai-style-btn"
                        disabled={!me.prefs?.aiThemeReady}
                        onClick={() => setAiModalOpen(true)}
                      >
                        <span className="style-add-plus" aria-hidden="true">
                          ＋
                        </span>
                        <b>{L('請 AI 設計', 'Ask AI')}</b>
                        <span className="muted small">
                          {me.prefs?.aiThemeReady
                            ? L('打一句話，AI 幫你配色', 'Describe it; AI picks the colors')
                            : L('先接一隻 AI 就能用', 'Connect an AI first')}
                        </span>
                      </button>
                    )}
                  </div>
                  {!viewOnly && !me.prefs?.aiThemeReady && customStyles.length < 3 && (
                    <p className="muted small custom-style-note">
                      {L(
                        '你還沒有接上任何 AI。到「我的 AI」接一隻就能用。',
                        'You have not connected an AI yet. Connect one in "My AI" to get started.',
                      )}{' '}
                      <button
                        type="button"
                        className="link small"
                        data-testid="go-myai-from-style"
                        onClick={goToMyAi}
                      >
                        {L('前往我的 AI ›', 'Go to My AI ›')}
                      </button>
                    </p>
                  )}
                  {customStyles.length >= 3 && (
                    <p className="muted small custom-style-note">
                      {L(
                        '已存 3 套，是上限。刪掉一套才能再請 AI 設計。',
                        '3 custom styles saved (limit reached). Delete one to ask AI for another.',
                      )}
                    </p>
                  )}
                  <span className="muted small">
                    {L(
                      '記在你的帳號，換裝置也一樣；淺色、深色都能用。',
                      'Saved to your account and follows you across devices; works in light and dark.',
                    )}
                  </span>
                </div>
              </>
            )}
            {tab === 'messages' && (
              <div className="switch-row">
                <div>
                  <b>{L('只顯示與我相關的訊息', 'Only messages related to me')}</b>
                  <span className="muted small">
                    {L('包含我和我名下 AI 發出或收到的訊息', 'Messages sent or received by me and my AI')}
                  </span>
                </div>
                <button
                  type="button"
                  className="switch"
                  role="switch"
                  id="set-mine"
                  aria-checked={onlyMine}
                  aria-label={L('只顯示與我相關的訊息', 'Only messages related to me')}
                  onClick={toggleOnlyMine}
                >
                  <span />
                </button>
              </div>
            )}
            {tab === 'notify' && <NotifySection />}
            {tab === 'me' && (
              <>
                <MyAvatarRow
                  me={me}
                  onAsk={
                    onAskAvatar &&
                    (() => {
                      onClose();
                      onAskAvatar();
                    })
                  }
                />
                {me.memberType === 'human' && <IntroSection onLeave={onClose} />}
              </>
            )}
            {tab === 'delegation' && <DelegationSection />}
            {tab === 'proj' && (
              <MyProjectsPane
                me={me}
                focusProject={focusProject}
                onDirtyChange={setRolesDirty}
                onAskRole={
                  onAskRole &&
                  (projectId => {
                    onClose();
                    onAskRole(projectId);
                  })
                }
              />
            )}
            {tab === 'acct' && (
              <>
                {!viewOnly && <PasswordSettings me={me} onDirtyChange={setPasswordDirty} />}
                {!viewOnly && <DirectoryLink />}
                <div className="field set-links">
                  <span className="field-label">{L('登入與裝置', 'Sign-in and devices')}</span>
                  <div className="row">
                    <button
                      type="button"
                      className="btn small"
                      data-set-open="devices"
                      onClick={() => setSub('devices')}
                    >
                      {L('我的裝置…', 'My devices…')}
                    </button>
                    {!viewOnly && (
                      <button
                        type="button"
                        className="btn small"
                        data-set-open="api"
                        onClick={() => setSub('api')}
                      >
                        {L('API 資訊與登入碼…', 'API info & login code…')}
                      </button>
                    )}
                  </div>
                </div>
                {!viewOnly && (
                  <div className="danger-zone">
                    <b>{L('離開群組', 'Leave group')}</b>
                    <p className="muted small">
                      {L(
                        '會停用你和你名下的所有 AI，其他成員將看不到你們，Token 全部失效。',
                        'This disables you and all your AI; other members no longer see you and all tokens stop working.',
                      )}
                    </p>
                    <button
                      type="button"
                      className="btn small danger-outline"
                      id="set-leave"
                      onClick={() => void leaveGroup()}
                    >
                      {L('離開群組', 'Leave group')}
                    </button>
                  </div>
                )}
              </>
            )}
          </section>
        </div>
      </div>

      {sub === 'devices' && (
        <DevicesModal meName={me.name} viewOnly={viewOnly} onClose={() => setSub(null)} />
      )}
      {sub === 'api' && !viewOnly && <ApiInfoModal me={me} onClose={() => setSub(null)} />}
      {aiModalOpen && (
        <AskAiStyleModal
          onClose={() => setAiModalOpen(false)}
          onGoMyAi={goToMyAi}
          onSaved={prefs => {
            setCustomStyles(prefs.customStyles || []);
            if (prefs.style) setStyle(prefs.style);
            void queryClient.invalidateQueries({ queryKey: keys.me(null) });
          }}
        />
      )}
    </Modal>
  );
}

export function InviteModal({ projects, onClose }: { projects: Project[]; onClose: () => void }) {
  const createInvite = useCreateInvite();
  const [name, setName] = useState('');
  const [selectedProjects, setSelectedProjects] = useState<string[]>([]);
  const [ttl, setTtl] = useState('24h');
  const [result, setResult] = useState<InviteResult | null>(null);

  if (result) {
    return (
      <Modal
        title={L('邀請連結', 'Invite link')}
        size="narrow"
        onClose={onClose}
        foot={
          <button type="button" className="btn" onClick={onClose}>
            {t('關閉')}
          </button>
        }
      >
        <div className="stack" data-testid="invite-link-modal">
          <p>{L(`把連結傳給 ${result.invite.name}`, `Share this link with ${result.invite.name}`)}</p>
          <div className="copy-row">
            <code className="val inv-url">{result.url}</code>
            <button
              type="button"
              className="btn small"
              onClick={async e => {
                const field = e.currentTarget.parentElement?.querySelector('code') ?? null;
                if (await copyText(result.url)) {
                  toast(L('已複製邀請連結', 'Invite link copied'));
                  return;
                }
                toast(
                  L(
                    '無法自動複製，請手動複製下面的連結',
                    'Could not copy automatically. Copy the link below by hand.',
                  ),
                  6000,
                );
                if (!field) return;
                const range = document.createRange();
                range.selectNodeContents(field);
                const selection = getSelection();
                selection?.removeAllRanges();
                selection?.addRange(range);
              }}
            >
              {L('複製', 'Copy')}
            </button>
          </div>
        </div>
      </Modal>
    );
  }

  function toggleProject(id: string) {
    setSelectedProjects(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const presets = selectedProjects.map(project => ({ project, role: 'member', title: '' }));
    const res = await createInvite.mutateAsync({
      name: name.trim(),
      projects: presets,
      ttl,
    });
    setResult(res);
  }

  return (
    <Modal
      title={L('＋ 邀請', '+ Invite')}
      size="narrow"
      onClose={onClose}
      foot={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t('取消')}
          </button>
          <button type="submit" form="inv-new" className="btn primary" disabled={createInvite.isPending}>
            {L('產生邀請連結', 'Create invite link')}
          </button>
        </>
      }
    >
      <form id="inv-new" className="stack" onSubmit={e => void handleSubmit(e)}>
        <label className="field">
          {L('名字', 'Name')}
          <input
            required
            maxLength={40}
            placeholder={L('例如：王小明', 'e.g. Alex Chen')}
            value={name}
            onChange={e => setName(e.target.value)}
          />
        </label>
        <fieldset className="field stack">
          <legend className="field-label">{L('專案', 'Projects')}</legend>
          {projects.map(p => (
            <label key={p.id} className="chk small">
              <input
                type="checkbox"
                checked={selectedProjects.includes(p.id)}
                onChange={() => toggleProject(p.id)}
              />{' '}
              {p.name}
            </label>
          ))}
        </fieldset>
        <label>
          {L('有效時間', 'Expires in')}
          <Select
            label={L('有效時間', 'Expires in')}
            value={ttl}
            options={[
              { value: '1h', label: L('1 小時', '1 hour'), keep: true },
              { value: '24h', label: L('24 小時（預設）', '24 hours (default)'), keep: true },
              { value: '7d', label: L('7 天', '7 days'), keep: true },
            ]}
            onChange={setTtl}
          />
        </label>
      </form>
    </Modal>
  );
}
