// 卡片功能的對外介面：這個檔只放輕的東西（邏輯、查詢、型別）；抽屜、彈窗、區塊一律用 lazyModal 匯出，用到才下載
import { lazyModal } from '../../shared/lazy';

export const CardDrawer = lazyModal(
  () => import('./components/card-drawer').then(m => m.CardDrawer),
  ({ cardId, onClose }) => ({ open: cardId !== null, onClose }),
);
export const CardFamilySection = lazyModal(() =>
  import('./components/card-family-section').then(m => m.CardFamilySection),
);
export const ChooseFamilyModal = lazyModal(() =>
  import('./components/card-family-section').then(m => m.ChooseFamilyModal),
);
export const CardTemplatesModal = lazyModal(() =>
  import('./components/card-templates-modal').then(m => m.CardTemplatesModal),
);
export const CardTimingSection = lazyModal(() =>
  import('./components/card-timing-section').then(m => m.CardTimingSection),
);
export const ProjectTimingReport = lazyModal(
  () => import('./components/card-timing-section').then(m => m.ProjectTimingReport),
  'section',
);
export const NewCardModal = lazyModal(() => import('./components/new-card-modal').then(m => m.NewCardModal));
export const ReviewChangesModal = lazyModal(() =>
  import('./components/card-review-section').then(m => m.ReviewChangesModal),
);
export type { CardDrawerProps } from './components/card-drawer';
export type { NewCardModalProps } from './components/new-card-modal';
export {
  buildNewCardBody,
  canVerifyDone,
  cardDisplayStatus,
  evalTemplateChecks,
  groupFlowColumns,
  plainName,
  shortSha,
} from './logic';
export {
  useCardAction,
  useCardDetail,
  useCreateCard,
  usePatchCard,
  useProjectCardTemplates,
  useProjectWorkflow,
} from './queries';
export type { CardDetail, CardReview, CardTemplate, CardWorkflow, ChangeManifest, FlowStep } from './types';
