// 訊息功能的對外介面：外框常駐的私訊按鈕、面板與輕的邏輯直接匯出；訊息頁用 lazyPage 匯出，用到才下載
import { lazyPage } from '../../shared/lazy';

export { DmButton } from './components/dm-button';
export { useEnableDm } from './components/dm-enable';
export { DmPanel } from './components/dm-panel';
export {
  extractCardIds,
  filterMessages,
  MSG_TAGS,
  parseGitAuth,
  parseMessageTag,
  resolveMentionTargets,
} from './logic';
export const MessagesPage = lazyPage(() => import('./messages-page').then(m => m.MessagesPage));
export { useDmEntry } from './use-dm-entry';
