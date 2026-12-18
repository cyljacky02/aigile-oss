// 延後載入的畫面、彈窗出錯時的接手處（React 錯誤邊界只能用 class 寫）
// - page：整頁區。程式檔抓不到（多半是部署了新版、這個分頁還是舊的）就自動重新整理一次；
//   30 秒內又失敗、或瀏覽器記不住剛剛重整過（reload-guard.ts），就不再重整，改顯示「載入失敗」與重新整理按鈕，避免一直重整
// - overlay：彈窗、抽屜。不自動重整（訊息草稿沒有存起來，重整會不見），用提示附「重新整理」讓使用者自己按
import { Component, type ReactNode } from 'react';
import { sessionStore } from '../auth/store';
import { L, t } from '../i18n';
import { shouldAutoReload } from './reload-guard';
import { toast } from './toast';

/** 動態 import 抓不到程式檔（Chrome／Firefox／Safari 的訊息各不相同） */
export function isChunkLoadError(error: unknown): boolean {
  const text = String((error as Error)?.message ?? error);
  return /dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS/i.test(
    text,
  );
}

/** 30 秒內第一次失敗、而且記得住這次重整才自動重整；回 true 表示已經在重整 */
export function reloadOnceForNewVersion(now = Date.now()): boolean {
  // 離線時重整會離開應用程式，也會耗掉恢復連線後的重試機會。
  if (navigator.onLine === false || !shouldAutoReload(sessionStore, now)) return false;
  location.reload();
  return true;
}

interface Props {
  kind: 'page' | 'overlay' | 'section';
  drawer?: { open: boolean; onClose: () => void };
  /** page：換頁時清掉錯誤，別的頁還能開 */
  resetKey?: string;
  children: ReactNode;
}

export class LoadBoundary extends Component<Props, { error: unknown; reloading: boolean }> {
  state = { error: null as unknown, reloading: false };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  componentDidCatch(error: unknown) {
    console.error('load failed', error);
    if (this.props.kind === 'section' || this.props.drawer) return;
    if (this.props.kind === 'overlay') {
      toast(L('這個視窗載入失敗，請重新整理', 'This window failed to load. Refresh the page.'), 8000, {
        label: t('重新整理'),
        run: () => location.reload(),
      });
      return;
    }
    if (isChunkLoadError(error) && reloadOnceForNewVersion()) this.setState({ reloading: true });
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error && prev.resetKey !== this.props.resetKey)
      this.setState({ error: null, reloading: false });
  }

  render() {
    const { error, reloading } = this.state;
    if (!error) return this.props.children;
    const { drawer, kind } = this.props;
    // 舊分頁缺檔時保留操作入口。抽屜關閉後仍掛載，重新開啟同一張卡也要能復原。
    if (kind === 'section' || drawer) {
      if (drawer && !drawer.open) return null;
      return (
        <div
          role="alert"
          className={drawer ? 'toast' : 'muted'}
          data-testid={drawer ? 'drawer-load-failed' : 'section-load-failed'}
        >
          <span>
            {L(
              '載入失敗，請先保留未儲存的內容，再重新整理。',
              'Failed to load. Save any unsaved work before refreshing.',
            )}
          </span>
          <button
            type="button"
            className={drawer ? 'link toast-undo' : 'btn small'}
            onClick={() => location.reload()}
          >
            {t('重新整理')}
          </button>
          {drawer && (
            <button type="button" className="toast-close" aria-label={t('關閉')} onClick={drawer.onClose}>
              ×
            </button>
          )}
        </div>
      );
    }
    if (kind === 'overlay') return null;
    if (reloading)
      return (
        <p className="muted" role="status">
          {t('載入中…')}
        </p>
      );
    return (
      <p className="muted" role="alert" data-testid="page-load-failed">
        <span>{t('載入失敗：')}</span>
        <code>{String((error as Error)?.message ?? error)}</code>{' '}
        <button type="button" className="btn small" onClick={() => location.reload()}>
          {t('重新整理')}
        </button>
      </p>
    );
  }
}
