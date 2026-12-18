// 我的 AI：一列一個 AI、只露一顆主按鈕、其他收進 ⋯；點一列展開
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useState, useEffect, useSyncExternalStore } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { createPortal } from 'react-dom';
import { keys } from '../../../shared/api/keys';
import { getToken } from '../../../shared/auth/session';
import { AiFormHost } from '../components/ai-form-host';
import type { Me } from '../../../shared/api/types';
import { L, t } from '../../../shared/i18n';
import { useMyProjects } from '../../../shared/permissions/projects';
import type { ConnectFocus } from '../components/connect-tab';
import { SkillSyncDialog } from '../../../shared/ui/skill-sync-dialog';
import { ComputersSection } from '../components/computers-section';
import { SyncBanner } from '../components/sync-banner';
import { GrantsDialog } from '../../../shared/ui/grants-dialog';
import { CloudLimitDialog } from '../components/cloud-panel';
import { AiDialogs } from '../components/ai-dialogs';
import { ExternalSharing } from '../components/external-sharing';
import { AiRow } from '../components/ai-row';
import type { Tab } from '../components/ai-panel';
import { TokenDialog } from '../components/token-dialog';
import { useMyAis } from '../queries';
import { useAiActions } from '../use-ai-actions';
import { useNow } from '../use-now';
import { findRoles, liveFilter, matches, readFilter, saveFilter } from '../find';
import { FindBar } from '../components/find-bar';
import { useTools } from '../use-tools';
import { rankOf, summaryOf } from '../summary';
import '../my-ai.css';

interface TopProps {
  onNew: () => void;
  onAll?: () => void;
  onSkills: () => void;
}
const topBar = () => document.getElementById('tb-act');
function subscribeTopBar(onChange: () => void) {
  if (topBar()) return () => {};
  const observer = new MutationObserver(() => {
    if (topBar()) {
      observer.disconnect();
      onChange();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return () => observer.disconnect();
}
function TopActions({ onNew, onAll, onSkills }: TopProps) {
  // 直接開這頁時外框可能與本頁同一輪才掛上 DOM：等 #tb-act 出現後重讀一次
  const host = useSyncExternalStore(subscribeTopBar, topBar);
  if (!host) return null;
  return createPortal(
    <>
      {onAll && (
        <button type="button" className="btn" onClick={onAll}>
          {t('看全部 AI ›')}
        </button>
      )}
      <button type="button" className="btn" onClick={onSkills}>
        {t('技能庫 ›')}
      </button>
      <button type="button" className="btn primary" data-testid="ai-new" onClick={onNew}>
        {t('＋ 新增 AI')}
      </button>
    </>,
    host,
  );
}

/** 技能同步清單開著沒；從上方那條或通知連結（?sync=1）進來的只列所在專案 */
function useSyncDialog() {
  const [params, setParams] = useSearchParams();
  const linked = params.get('sync') === '1';
  const [state, setState] = useState<{ run: string[]; scoped: boolean } | null>(() =>
    linked ? { run: [], scoped: true } : null,
  );
  useEffect(() => {
    if (!linked) return;
    const rest = new URLSearchParams(params);
    rest.delete('sync');
    setParams(rest, { replace: true });
  }, [linked, params, setParams]);
  return {
    state,
    open: (run: string[], scoped = false) => setState({ run, scoped }),
    close: () => setState(null),
  };
}

interface PageProps {
  me: Me;
  scope: string | null;
  /** 技能庫在別區，由外層決定開哪裡 */
  onSkillLibrary: (project: string | null) => void;
  /** 私訊在別區：請 AI 做頭像、討論新角色 */
  /** 專案的模型設定在別區 */
  onProjectModels: (project: string) => void;
  onAskAi: (request: { kind: 'avatar'; aiId: string } | { kind: 'role'; projects: string[] }) => void;
}
export function MyAiPage({ me, scope, onSkillLibrary, onProjectModels, onAskAi }: PageProps) {
  /** 開著的表單；id＝null 是新增 */
  const [form, setForm] = useState<{ id: string | null } | null>(null);
  const [extra, setExtra] = useState<{ kind: 'grants' | 'cloud-limit'; id: string } | null>(null);
  const sync = useSyncDialog();
  const client = useQueryClient();
  const closeForm = useCallback(() => setForm(null), []);
  const projects = useMyProjects(me);
  const ais = useMyAis();
  const tools = useTools(ais.toolsOff);
  const now = useNow(ais.busy ? 3000 : 30_000);
  const [open, setOpen] = useState<Record<string, Tab>>({});
  /** 每隻 AI 要看哪一張接法 */
  const [focus, setFocus] = useState<Record<string, ConnectFocus>>({});
  const actions = useAiActions({
    openTab: (id, tab) => setOpen(o => ({ ...o, [id]: tab })),
    reload: ais.reload,
    tools,
    owner: String(me.name || ''),
    showWay: (id, way) => {
      setOpen(o => ({ ...o, [id]: 'conn' }));
      setFocus(f => ({ ...f, [id]: { way, nonce: (f[id]?.nonce ?? 0) + 1 } }));
    },
  });

  const extraAi = ais.items.find(a => a.participantId === extra?.id);
  const items = ais.items.filter(a => !scope || a.projects?.includes(scope));
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [saved, setSaved] = useState(readFilter);
  // 6 隻以上才有搜尋篩選；專案檢視不顯示專案下拉
  const useFind = items.length >= 6;
  const roles = findRoles(items);
  const inUse = scope ? [] : projects.mine.filter(p => items.some(a => a.projects?.includes(p)));
  const findProjects = inUse.length > 1 ? inUse : null;
  const filter = liveFilter(saved, roles, findProjects);
  const found = useFind ? items.filter(a => matches(a, query, filter)) : items;
  const sorted = [...found].sort((a, b) => rankOf(a, now) - rankOf(b, now));
  const sum = summaryOf(items, now);
  const setTab = (id: string, tab: Tab | null) =>
    setOpen(o => {
      const next = { ...o };
      if (tab) next[id] = tab;
      else delete next[id];
      return next;
    });

  return (
    <div id="myai-pane" className="inline-pane myai-page">
      <TopActions
        onSkills={() => onSkillLibrary(scope)}
        onNew={() => setForm({ id: null })}
        onAll={scope ? () => void navigate('/my-ai') : undefined}
      />
      <div className="overlay">
        <div className="modal">
          <div className="modal-head">
            <div className="modal-titles">
              <h2>{t('我的 AI')}</h2>
              <p className="modal-sub">
                {scope
                  ? t(
                      `你在「${projects.name(scope)}」的 AI；新增和新角色都用這個專案。點一列看接入、技能、設定。`,
                    )
                  : t('你名下所有 AI，不分專案。點一列看接入、技能、設定。')}
              </p>
            </div>
          </div>
          <div className="modal-body">
            <div className="ma-head">
              <span className="ma-sum" id="ma-sum" data-testid="ai-summary">
                {!ais.loaded && t('載入中…')}
                {ais.loaded && (
                  <>
                    {scope && (
                      <>
                        <b>{projects.name(scope)}</b> {L('的 AI · ', 'AIs · ')}
                      </>
                    )}
                    {sum.loading ? t(`${sum.total} 隻`) : t(`${sum.total} 隻 · ${sum.online} 在線`)}
                    {sum.expired > 0 && (
                      <>
                        {' · '}
                        <span className="error">{t(`Token 已過期 ${sum.expired} 隻`)}</span>
                      </>
                    )}
                    {sum.soon > 0 && (
                      <>
                        {' · '}
                        <span className="warn-text">{t(`Token 快到期 ${sum.soon} 隻`)}</span>
                      </>
                    )}
                    {sum.skills > 0 && (
                      <>
                        {' · '}
                        <span className="warn-text">{t(`${sum.skills} 隻有技能等你允許`)}</span>
                      </>
                    )}
                  </>
                )}
              </span>
              <span className="grow" />
              {!scope && projects.isAdmin && <ExternalSharing projects={projects} />}
            </div>
            {ais.error && <p className="error">{ais.error.message}</p>}
            <SyncBanner
              shown={items.map(a => a.participantId)}
              scope={scope}
              onOpen={run => sync.open(run, true)}
            />
            {useFind && (
              <div id="ma-find">
                <FindBar
                  filter={filter}
                  roles={roles}
                  projects={findProjects}
                  projectName={projects.name}
                  shown={found.length}
                  total={items.length}
                  onQuery={setQuery}
                  onFilter={next => {
                    setSaved(next);
                    saveFilter(next);
                  }}
                />
              </div>
            )}
            <div id="ai-list" className="ma-list">
              {!!items.length && !found.length && <div className="fb-empty">{t('沒有符合的。')}</div>}
              {!ais.loaded && !ais.error && <p className="muted small">{t('載入中…')}</p>}
              {ais.loaded && !items.length && (
                <div className="empty-box" data-testid="ai-empty">
                  <p>{t('還沒有 AI。選一個角色範例，建一隻開始。')}</p>
                  <button type="button" className="btn" onClick={() => setForm({ id: null })}>
                    {t('＋ 新增 AI')}
                  </button>
                </div>
              )}
              {sorted.map(ai => (
                <AiRow
                  key={ai.participantId}
                  ai={ai}
                  now={now}
                  query={useFind ? query.trim().toLowerCase() : ''}
                  tab={open[ai.participantId]}
                  focus={focus[ai.participantId]}
                  tools={tools}
                  off={ais.toolsOff}
                  projects={projects}
                  onOpen={tab => setTab(ai.participantId, tab)}
                  onAct={(a, act) => {
                    const id = a.participantId;
                    if (act === 'edit') return setForm({ id });
                    if (act === 'grants' || act === 'cloud-limit') return setExtra({ kind: act, id });
                    if (act === 'models') return onProjectModels(a.projects?.[0] ?? '');
                    if (act === 'skill-sync') return sync.open([id]);
                    // 列上的「看雲端」按鈕
                    if (act === 'tab') return setTab(id, 'cloud');
                    void actions.run(a, act);
                  }}
                />
              ))}
            </div>
            <ComputersSection launchers={ais.launcher?.launchers ?? []} reload={ais.reload} />
          </div>
        </div>
      </div>
      <AiDialogs
        actions={actions}
        items={ais.items}
        launcher={ais.launcher}
        tools={tools}
        off={ais.toolsOff}
        now={now}
        reload={ais.reload}
      />
      {form && (
        <AiFormHost
          key={form.id ?? 'new'}
          me={me}
          token={getToken()!}
          ai={ais.items.find(a => a.participantId === form.id) ?? null}
          here={scope}
          projects={projects}
          onClose={closeForm}
          onProjectModels={project => {
            closeForm();
            onProjectModels(project);
          }}
          onReload={() => void ais.reload()}
          onAskAvatar={aiId => {
            closeForm();
            onAskAi({ kind: 'avatar', aiId });
          }}
          onAskRole={checked => {
            // 建在表單勾的專案；沒勾或勾的不能建就列出全部能建的
            const can = projects.mine.filter(id => projects.isAdmin || projects.leads.includes(id));
            const picked = checked.filter(id => can.includes(id));
            closeForm();
            onAskAi({ kind: 'role', projects: picked.length ? picked : can });
          }}
          onSaved={async (saved, where) => {
            closeForm();
            void client.invalidateQueries({ queryKey: keys.participants() });
            await ais.reload();
            // Token 只有現在看得到
            if (!form.id && where === 'local' && saved.token)
              actions.showToken({
                id: saved.participantId,
                name: saved.name,
                token: saved.token,
                expiresAt: saved.expiresAt,
                created: true,
              });
          }}
        />
      )}
      {extraAi && extra?.kind === 'grants' && (
        <GrantsDialog
          ai={extraAi}
          visibleProjects={projects.mine}
          onClose={() => setExtra(null)}
          onSaved={ais.reload}
        />
      )}
      {extraAi && extra?.kind === 'cloud-limit' && (
        <CloudLimitDialog
          ai={extraAi}
          onClose={saved => {
            setExtra(null);
            if (saved) void ais.reload();
          }}
        />
      )}
      {sync.state && (
        <SkillSyncDialog
          run={sync.state.run}
          scope={sync.state.scoped ? scope : null}
          projects={projects.mine}
          projectName={projects.name}
          onReissued={issued => actions.showToken({ ...issued, id: issued.participantId, created: false })}
          onClose={() => {
            sync.close();
            void client.invalidateQueries({ queryKey: ['ai-skills'] });
          }}
        />
      )}
      {actions.issued && (
        <TokenDialog
          issued={actions.issued}
          ai={ais.items.find(a => a.participantId === actions.issued!.id)}
          tools={tools}
          off={ais.toolsOff}
          owner={String(me.name || '')}
          onClose={actions.closeToken}
          onSetup={ai => void actions.run(ai, 'local-change')}
        />
      )}
    </div>
  );
}
