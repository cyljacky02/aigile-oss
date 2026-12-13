import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { t } from '../../../shared/i18n';
import type { MyProjects } from '../../../shared/permissions/projects';
import { Modal } from '../../../shared/ui/modal';
import type { MyAiItem } from '../types';
import type { SavedAi } from '../use-ai-form';
import { ExternalSharing } from './external-sharing';
import { useAiWrite, useMyAis } from '../queries';
import { SecretaryPermissions } from './secretary-permissions';
import { SecretaryActivity } from './secretary-activity';
import { SecretaryTracking } from './secretary-tracking';
import { SecretaryRules } from './secretary-rules';
import { SecretaryMonitors } from './secretary-monitors';
import { SecretaryCoordination } from './secretary-coordination';

export function Workspace({ id }: { id?: string }) {
  const { data, error } = useQuery({
    queryKey: keys.externalAgentWorkspaces(),
    queryFn: () =>
      api<{ currentWorkspaceId: string; items: { id: string; name: string }[] }>('/api/workspaces'),
  });
  const current = data?.items.find(w => w.id === (id ?? data.currentWorkspaceId));
  if (error) return <span role="alert">{error.message}</span>;
  return (
    <span>
      {t('目前工作區')}：
      {current?.name === '預設工作區' ? t('預設工作區') : (current?.name ?? id ?? t('載入中…'))}
    </span>
  );
}

interface FormProps {
  owner: string;
  projects: MyProjects;
  readOnlyIn: string[];
  here: string | null;
  onClose: () => void;
  onSaved: (saved: SavedAi) => void | Promise<void>;
  children: ReactNode;
}

export function ExternalAgentForm({
  owner,
  projects,
  readOnlyIn,
  here,
  onClose,
  onSaved,
  children,
}: FormProps) {
  const eligible = projects.mine.filter(id => !readOnlyIn.includes(id));
  const [selected, setSelected] = useState(() => eligible.filter(id => id === here || eligible.length === 1));
  const scope = eligible.filter(id => selected.includes(id));
  const save = useMutation({
    mutationFn: (name: string) =>
      api<SavedAi>('/api/my-ais', { method: 'POST', body: { runtime: 'external', name, projects: scope } }),
    onSuccess: onSaved,
  });
  return (
    <Modal
      title={t('新增 AI')}
      size="form"
      onClose={onClose}
      foot={
        <>
          <button className="btn" type="button" onClick={onClose}>
            {t('取消')}
          </button>
          <button
            className="btn primary"
            type="submit"
            form="ai-form"
            data-testid="ai-save"
            disabled={save.isPending || !scope.length}
          >
            {t('建立 AI')}
          </button>
        </>
      }
    >
      <form
        id="ai-form"
        className="stack"
        onSubmit={event => {
          event.preventDefault();
          save.mutate(String(new FormData(event.currentTarget).get('name')).trim());
        }}
      >
        {children}
        <div className="group-title flush">{t('個人專案管理祕書')}</div>
        <div>
          {t('所屬人類')}：{owner} · <Workspace />
        </div>
        <label>
          {t('代理名稱')}
          <input name="name" required maxLength={40} />
        </label>
        <fieldset className="field">
          <legend className="field-label">{t('所屬專案（至少選一個）')}</legend>
          <div className="proj-row new-ai-proj">
            {eligible.map(id => (
              <label className="chk" key={id}>
                <input
                  type="checkbox"
                  checked={scope.includes(id)}
                  onChange={e => setSelected(e.target.checked ? [...scope, id] : scope.filter(p => p !== id))}
                />{' '}
                {projects.name(id)}
              </label>
            ))}
            {!eligible.length && <span className="muted small">{t('沒有可建立代理的專案')}</span>}
          </div>
        </fieldset>
        {save.error && (
          <p className="error" role="alert">
            {save.error.message}
          </p>
        )}
      </form>
    </Modal>
  );
}

interface RowProps {
  ai: MyAiItem;
  projects: MyProjects;
  open: boolean;
  onToggle: () => void;
  onAct: (ai: MyAiItem, action: string) => void;
}

export function ExternalAgentRow({ ai, projects, open, onToggle, onAct }: RowProps) {
  const disabled = ai.status === 'disabled';
  const connection = ai.external?.connection;
  const status = {
    connected: t('已連接'),
    disconnected: t('未連接'),
    unavailable: t('連線異常'),
    unverified: t('連線待檢查'),
  };
  return (
    <div className={open ? 'ma-item open' : 'ma-item'} data-testid="ai-row" data-id={ai.participantId}>
      <button type="button" className="ma-row external-row" onClick={onToggle} aria-expanded={open}>
        <span className="ma-main">
          <span className="ma-nm">
            <b>{ai.name}</b> {t('外部代理')}
          </span>
          <span className="ma-meta">
            {t('所屬人類')}：{ai.ownerName}
          </span>
        </span>
        <span>{disabled ? t('已停用') : status[connection ?? 'disconnected']}</span>
      </button>
      {open && (
        <div className="external-details stack">
          <div>
            {t('個人專案管理祕書')} · <Workspace id={ai.workspaceId} />
          </div>
          <div>
            {t('專案')}：{ai.projects?.map(projects.name).join('、') || '—'}
          </div>
          {!disabled && <ChatGPTConnection ai={ai} projects={projects} />}
          {!disabled && <SecretaryCoordination id={ai.participantId} projects={projects} />}
          <div>
            <ExternalSharing id={ai.participantId} projects={projects} />{' '}
            <SecretaryPermissions id={ai.participantId} /> <SecretaryActivity ai={ai} projects={projects} />{' '}
            <SecretaryRules ai={ai} projects={projects} /> <SecretaryMonitors id={ai.participantId} />{' '}
            <button
              className="btn small"
              type="button"
              onClick={() => onAct(ai, disabled ? 'enable' : 'disable')}
            >
              {disabled ? t('重新啟用') : t('停用')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// Without a tunnel there is no diagnostic check: readiness comes from the last real
// callback verification or delivery. Lookups keep working whatever it says.
const notReady = {
  never_verified: '事件追蹤：未就緒（尚未驗證回呼）',
  verification_failed: '事件追蹤：未就緒（回呼驗證失敗）',
  outbound_refused: '事件追蹤：未就緒（對外回呼遭拒）',
  restoring: '事件追蹤：未就緒（資料還原中）',
} as const;
function CallbackReadiness({ readiness }: { readiness: NonNullable<MyAiItem['external']>['eventTracking'] }) {
  // A missing scope is already shown by the tracking capability line.
  if (!readiness || readiness.reason === 'scope_missing') return null;
  if (readiness.ready) return <> · {t('事件追蹤：回呼已就緒')}</>;
  const text = readiness.reason ? notReady[readiness.reason] : notReady.never_verified;
  return (
    <span data-testid="callback-readiness">
      {' '}
      · {t(text)}
      {typeof readiness.detail === 'number' && readiness.detail > 0 && ` · HTTP ${readiness.detail}`}
      {readiness.checkedAt && ` · ${new Date(readiness.checkedAt).toLocaleString()}`}
    </span>
  );
}

function ChatGPTConnection({ ai, projects }: { ai: MyAiItem; projects: MyProjects }) {
  const write = useAiWrite();
  const { reload } = useMyAis();
  const info = ai.external;
  if (!info?.serverUrl) return <p>{t('請先設定公開 HTTPS 的 APP_URL。')}</p>;
  const hasGrant = info.connection !== 'disconnected';
  const report = info.diagnostics;
  return (
    <>
      <div>
        <b>ChatGPT · OAuth</b> ·{' '}
        {hasGrant && info.projects?.length ? (
          <span data-testid="connection-projects">
            {t('服務的專案')}：{info.projects.map(id => projects.name(id)).join('、')}
          </span>
        ) : (
          t('未連接')
        )}
      </div>
      <div>
        {t('唯讀查詢')}：{info.verifiedAt ? new Date(info.verifiedAt).toLocaleString() : t('尚未驗證')} ·{' '}
        {t('寫入：未驗證')}
        {report?.eventTracking === 'not_ready' && <> · {t('事件追蹤：未就緒')}</>}
        {!info.tunnelId && <CallbackReadiness readiness={info.eventTracking} />}
      </div>
      {hasGrant && <SecretaryTracking id={ai.participantId} projects={projects} />}
      {info.tunnelId && (
        <div>
          <button
            className="btn small"
            disabled={write.isPending}
            onClick={() => write.mutate({ id: ai.participantId, path: 'tunnel-check' })}
          >
            {t('檢查隧道連線')}
          </button>
          <div role="status">
            {report && (
              <>
                <div>{new Date(report.checkedAt).toLocaleString()}</div>
                <div>{report.tunnel === 'polling' ? t('隧道：輪詢正常') : t('隧道：未偵測到輪詢')}</div>
                <div>
                  {report.oauth === 'reachable' ? t('OAuth：授權服務可達') : t('OAuth：無法驗證授權服務')}
                </div>
                <div>
                  {
                    {
                      verified: t('對外 HTTPS 回呼：驗證成功，不代表 dots 已執行'),
                      refused: t('對外 HTTPS 回呼：遭拒或驗證失敗'),
                      unreachable: t('對外 HTTPS 回呼：無法連線'),
                      not_configured: t('對外 HTTPS 回呼：未設定診斷端點'),
                    }[report.callback]
                  }
                </div>
              </>
            )}
          </div>
        </div>
      )}
      <details open={!hasGrant}>
        <summary>{t('私人 Plugin 設定')}</summary>
        {info.tunnelId && (
          <>
            <p>
              Tunnel ID: <code>{info.tunnelId}</code>
            </p>
            <p>
              {t(
                '選擇 Tunnel。請維運者確認 Platform 組織已關聯此 ChatGPT 工作區。隧道執行金鑰只供 tunnel-client 使用，不是模型金鑰。',
              )}
            </p>
          </>
        )}
        <p>
          {info.tunnelId ? 'Resource' : 'Server URL'}: <code>{info.serverUrl}</code>
        </p>
        <p>{t('新增自訂 MCP 伺服器，選 OAuth 和 ChatGPT 用戶端中繼資料。Base scopes 每行一項：')}</p>
        <pre>
          cards.read{'\n'}cards.write{'\n'}events.subscribe
        </pre>
        <p>{t('cards.write 讓祕書在權限內建卡、改卡及留言。建立後無法修改 Base scopes，請一次填齊。')}</p>
        <p>{t('保留預設範圍。只連接自己的私人 Plugin，請勿分享或在對話中貼入憑證。')}</p>
      </details>
      <div className="row">
        <a className="btn small" href="https://chatgpt.com/plugins" target="_blank" rel="noreferrer">
          {t('連接 ChatGPT')}
        </a>
        <a
          className="btn small"
          href="https://chatgpt.com/settings/plugins-settings"
          target="_blank"
          rel="noreferrer"
        >
          {t('重連或更新工具')}
        </a>
        <button className="btn small" onClick={() => void reload()}>
          {t('重新整理')}
        </button>
        {hasGrant && (
          <button
            className="btn small"
            disabled={write.isPending}
            onClick={() => write.mutate({ id: ai.participantId, path: 'disconnect' })}
          >
            {t('解除連接')}
          </button>
        )}
      </div>
    </>
  );
}
