// 說明功能的對外介面：頁面、彈窗用 lazyPage／lazyModal 匯出，用到才下載；其餘是輕的邏輯
import { lazyModal, lazyPage } from '../../shared/lazy';

export const HelpPage = lazyPage(() => import('./help-page').then(m => m.HelpPage));
export const ReleasesPage = lazyPage(() => import('./releases-page').then(m => m.ReleasesPage));
export const IssueFeedbackModal = lazyModal(() =>
  import('./components/issue-feedback-modal').then(m => m.IssueFeedbackModal),
);
export { filterReleases, parseHelpChapter, parseHelpTextTokens, releaseTitle } from './logic';
