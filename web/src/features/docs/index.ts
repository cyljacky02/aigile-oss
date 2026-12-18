// 文件功能的對外介面：頁面用 lazyPage 匯出，用到才下載；其餘是輕的邏輯
import { lazyPage } from '../../shared/lazy';

export const FilesPage = lazyPage(() => import('./files-page').then(m => m.FilesPage));
export { docFolderPath, fmtBytes, folderChildCount, validateDocFile } from './logic';
