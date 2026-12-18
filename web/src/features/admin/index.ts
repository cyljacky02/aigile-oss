// 管理功能的對外介面：這個檔只放輕的東西（邏輯、型別）；頁面、彈窗一律用 lazyPage／lazyModal 匯出，用到才下載
import { lazyModal, lazyPage } from '../../shared/lazy';

export const AdminPage = lazyPage(() => import('./admin-page').then(m => m.AdminPage));
export const NewProjectModal = lazyModal(() =>
  import('./components/project-modals').then(m => m.NewProjectModal),
);
export const ProjAdminModal = lazyModal(() =>
  import('./components/project-modals').then(m => m.ProjAdminModal),
);
export const RecoveryModal = lazyModal(() =>
  import('./components/recovery-modals').then(m => m.RecoveryModal),
);
export const SetupWizardModal = lazyModal(() =>
  import('./components/setup-wizard-modal').then(m => m.SetupWizardModal),
);
export const ProjectRequestsModal = lazyModal(() =>
  import('./components/workspaces-modal').then(m => m.ProjectRequestsModal),
);
export const WorkspacesModal = lazyModal(() =>
  import('./components/workspaces-modal').then(m => m.WorkspacesModal),
);
export { canOpenAdminSection, formatRemainingTime, resolveAdminSection, validateProjectSlug } from './logic';
