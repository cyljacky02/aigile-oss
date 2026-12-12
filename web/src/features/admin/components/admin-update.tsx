// 有新版本（舊版 updBanner／updCardHtml）：管理員打開管理頁時查一次，伺服器一天最多問 GitHub 一次
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { store } from '../../../shared/auth/store';
import { formatShortTime, L } from '../../../shared/i18n';
import { version } from '../../../../../package.json';

interface UpdateStatus {
  enabled: boolean;
  current?: string;
  failed?: boolean;
  checkedAt?: string;
  newer?: { version: string; url: string } | null;
}

const HIDE_KEY = 'aigile.updHidden';

function useUpdateCheck() {
  return useQuery({
    queryKey: ['admin', 'update-check'],
    queryFn: () =>
      api<UpdateStatus>('/api/admin/update-check').catch((): UpdateStatus => ({ enabled: false })),
    staleTime: Infinity,
  }).data;
}

export function UpdateBanner() {
  const data = useUpdateCheck();
  const [hidden, setHidden] = useState(() => store.get(HIDE_KEY));
  const newer = data?.newer;
  if (!newer || hidden === newer.version) return null;
  return (
    <div className="upd-banner" role="status">
      <span>
        {L('有新版本', 'New version')} <b>v{newer.version}</b>
        {L(`（目前 v${data.current}）`, ` (current v${data.current})`)}
      </span>
      <a href={newer.url} target="_blank" rel="noopener noreferrer">
        {L('版本說明', 'Release notes')}
      </a>
      <span className="grow" />
      <button
        type="button"
        className="alert-close"
        data-upd-hide={newer.version}
        aria-label={L('先不提醒這一版', 'Don’t remind me about this version')}
        onClick={() => {
          store.set(HIDE_KEY, newer.version);
          setHidden(newer.version);
        }}
      >
        ×
      </button>
    </div>
  );
}

function checkedText(iso: string) {
  return formatShortTime(iso);
}

function statusLine(data: UpdateStatus | undefined) {
  if (!data) return L('檢查中…', 'Checking…');
  if (!data.enabled) return L('檢查新版本：已關閉（UPDATE_CHECK=0）', 'Update check is off (UPDATE_CHECK=0)');
  if (data.failed) {
    return L(
      '查不到最新版本（連不上 GitHub 或還沒有發行版），明天再查',
      'Couldn’t find the latest version (GitHub unreachable or no release yet); will retry tomorrow',
    );
  }
  if (!data.newer) return L('已經是最新版', 'Up to date');
  return (
    <>
      {L(`有新版本 v${data.newer.version}，`, `New version v${data.newer.version}: `)}
      <a href={data.newer.url} target="_blank" rel="noopener noreferrer">
        {L('看版本說明', 'see the release notes')}
      </a>
    </>
  );
}

export function UpdateCard() {
  const data = useUpdateCheck();
  return (
    <div className="pm-card">
      <div className="pm-card-head">
        <strong>{L('版本', 'Version')}</strong>
        <span className="muted small">
          {L('目前', 'Current')} v{data?.current || version} · {statusLine(data)}
          {data?.checkedAt && ` · ${L('上次檢查', 'last checked')} ${checkedText(data.checkedAt)}`}
        </span>
      </div>
    </div>
  );
}
