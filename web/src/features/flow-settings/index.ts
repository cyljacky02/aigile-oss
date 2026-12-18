// 流程設定的對外介面：這個檔只放輕的東西（邏輯、查詢、型別）；分頁、彈窗、區塊一律用 lazyModal 匯出，用到才下載
import { lazyModal } from '../../shared/lazy';

export const FlowAutomationPanel = lazyModal(
  () => import('./components/flow-automation-panel').then(m => m.FlowAutomationPanel),
  'section',
);
export const FlowTemplatesTab = lazyModal(() =>
  import('./components/flow-templates-tab').then(m => m.FlowTemplatesTab),
);
export const RepoEditorModal = lazyModal(() =>
  import('./components/repo-editor-modal').then(m => m.RepoEditorModal),
);
export const WorkflowEditorModal = lazyModal(() =>
  import('./components/workflow-editor-modal').then(m => m.WorkflowEditorModal),
);
export const WorkflowMapView = lazyModal(() =>
  import('./components/workflow-map-view').then(m => m.WorkflowMapView),
);
export const WorkflowSettingsTab = lazyModal(
  () => import('./components/workflow-settings-tab').then(m => m.WorkflowSettingsTab),
  'section',
);
export const WorkflowTryRun = lazyModal(() =>
  import('./components/workflow-try-run').then(m => m.WorkflowTryRun),
);
export const WorkflowTypesModal = lazyModal(() =>
  import('./components/workflow-types-modal').then(m => m.WorkflowTypesModal),
);
export { BATCH_ACTIONS, SYSTEM_ACTIONS, groupParallelSteps, stepScopeOf, validateFlowsDraft } from './logic';
export { useSaveWorkflowConfig, useSaveWorkflowRepos, useWorkflowConfig } from './queries';
export type {
  FlowAutomationResponse,
  FlowConnection,
  FlowOwnerRef,
  FlowReviewConfig,
  FlowScript,
  FlowTemplate,
  ProjectWorkflowConfig,
  WorkflowFlowConfig,
  WorkflowRepoConfig,
  WorkflowStepConfig,
} from './types';
