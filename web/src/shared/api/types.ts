export interface CustomStyle {
  id: string;
  name: string;
  description?: string;
  light: Record<string, string>;
  dark: Record<string, string>;
  radius?: string;
}
export interface Me {
  participantId: string;
  name: string;
  loginProvider?: string;
  memberType: 'human' | 'ai' | 'system';
  role?: string;
  projectRoles?: Record<string, string>;
  authKind?: string;
  mustChangeCredentials?: boolean;
  setupWizard?: boolean;
  projects?: string[];
  readOnlyIn?: string[];
  prefs?: {
    style?: string;
    customStyles?: CustomStyle[];
    aiThemeReady?: boolean;
    hasOwnAi?: boolean;
    hasCloudAi?: boolean;
    lastThemeAiId?: string | null;
  };
  fileTtlHours?: number;
  boardLimit?: number;
  onboard?: Onboard;
}
export interface Onboard {
  show?: boolean;
  collapsed?: boolean;
  steps?: Partial<Record<'ai' | 'walk' | 'todo', boolean>>;
}
export interface Health {
  ok: boolean;
  setup: boolean;
  defaultCredentials?: boolean;
  openJoin?: boolean;
  roomCodeRequired?: boolean;
  turnstileSiteKey?: string;
  directorySignIn?: boolean;
  /** 公司帳號首登即建立平台帳號，不用邀請 */
  directoryAutoJoin?: boolean;
}
export interface DeviceToken {
  token: string;
  workspace?: { id?: string };
}
export interface Project {
  id: string;
  name: string;
  slug?: string;
  archived?: boolean;
  /** false＝沒加入，因為是工作區或平台管理員才看得到 */
  joined?: boolean;
  code?: string;
  description?: string;
  starred?: boolean;
  visitedAt?: string;
  /** 專案看板欄位等設定 */
  visibility?: string;
  /** 本專案自訂角色 */
  roles?: ProjectRole[];
  /** 私訊自己的 AI 有沒有開 */
  dm?: { on?: boolean };
}
export interface ProjectRole {
  key: string;
  role: string;
  option: string;
  status?: string;
}
export interface ProjectList {
  items: Project[];
  adminId: string | null;
  /** 全部管理員（可以有好幾位）；舊伺服器沒帶就只有 adminId */
  adminIds?: string[];
  /** 這次登入的人有這個工作區的管理權（平台管理員不一定在 adminIds） */
  viewerAdminId?: string;
  adminName?: string;
  crossRoleIds?: string[];
  leaders?: Record<string, string[]>;
  /** 專案 → 唯讀的人 */
  readOnly?: Record<string, string[]>;
  join?: Record<string, { open: boolean; note: string }>;
}
export interface Participant {
  participantId: string;
  name: string;
  memberType: 'human' | 'ai' | 'system';
  ownerParticipantId?: string;
  isOnline?: boolean;
  avatar?: string;
  imgUrl?: string;
  role?: string;
  roleKey?: string;
  status?: string;
  /** AI 的 Token 到期時間 */
  expiresAt?: string;
  cloud?: unknown;
  projects?: string[];
  /** 次工作區的名單（/api/roster）用這個代替 projects */
  memberships?: { project: string }[];
  projectRoles?: Record<string, string>;
  /** 同名時分辨用 */
  shortCode?: string;
  builtinRoleEn?: string;
  needsLogin?: boolean;
}
