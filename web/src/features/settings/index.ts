// 設定功能的對外介面：這個檔只放輕的東西（邏輯、查詢、型別）；頁面、彈窗、區塊一律用 lazyPage／lazyModal 匯出，用到才下載
import { lazyModal, lazyPage } from '../../shared/lazy';

export const EditProjRoleModal = lazyModal(() =>
  import('./components/member-roles-panel').then(m => m.EditProjRoleModal),
);
export const JoinListModal = lazyModal(() =>
  import('./components/member-roles-panel').then(m => m.JoinListModal),
);
export const JoinReviewModal = lazyModal(() =>
  import('./components/member-roles-panel').then(m => m.JoinReviewModal),
);
export const MemberRolesPanel = lazyModal(() =>
  import('./components/member-roles-panel').then(m => m.MemberRolesPanel),
);
export const DevicesModal = lazyModal(() =>
  import('./components/personal-settings-modal').then(m => m.DevicesModal),
);
export const InviteModal = lazyModal(() =>
  import('./components/personal-settings-modal').then(m => m.InviteModal),
);
export const PersonalSettingsModal = lazyModal(() =>
  import('./components/personal-settings-modal').then(m => m.PersonalSettingsModal),
);
export const SkillsModal = lazyModal(() => import('./components/skills-view').then(m => m.SkillsModal));
export const SkillsView = lazyModal(() => import('./components/skills-view').then(m => m.SkillsView));
export const TeamPage = lazyPage(() => import('./components/team-page').then(m => m.TeamPage));
export const TeamStatusModal = lazyModal(() => import('./components/team-page').then(m => m.TeamStatusModal));
export const ProjectSettingsShell = lazyPage(() =>
  import('./project-settings-shell').then(m => m.ProjectSettingsShell),
);
export { fmtK } from './components/model-types';
export { presetSkillProject } from './skill-filter';
export { ageDays, filterSkills, formatCountdownMmSs, partitionTeamMembers, teamRank } from './logic';
export {
  useCloudModels,
  useCreateInvite,
  useDevices,
  useJoinRequests,
  useJoinableProjects,
  useMemberIntros,
  useRoleTemplates,
  useSkillSyncs,
  useSkillTemplates,
  useSkillsLibrary,
  useTeamStatus,
  useUpdateMemberIntro,
} from './queries';
export type {
  CloudModelConfig,
  DeviceItem,
  InviteResult,
  JoinRequestItem,
  JoinableProject,
  MemberIntro,
  RoleTemplateDef,
  SkillItem,
  SkillSyncItem,
  SkillTemplateItem,
  SkillsLibraryResponse,
  TeamMemberStatus,
  TeamStatusResponse,
} from './types';
