// 查詢鍵集中在這裡，開頭固定帶工作區；各區不自己拼字串
import { workspaceId } from '../auth/store';

const ws = workspaceId || 'default';
export const keys = {
  health: () => [ws, 'health'] as const,
  me: (token: string | null) => [ws, 'me', token] as const,
  /** 失效用：不管登入碼是哪個都比對得到（me(null) 比對不到帶登入碼的快取） */
  anyMe: () => [ws, 'me'] as const,
  projects: () => [ws, 'projects'] as const,
  participants: () => [ws, 'participants'] as const,
  accountPermissions: () => [ws, 'account-permissions'] as const,
  myAis: () => [ws, 'my-ais'] as const,
  launcher: () => [ws, 'launcher'] as const,
  roles: () => [ws, 'roles'] as const,
  cloudOptions: () => [ws, 'cloud-ai-options'] as const,
  invite: (token: string) => [ws, 'invite', token] as const,
  // 卡片與建議（全站共用快取）
  cards: () => [ws, 'cards'] as const,
  cardDetail: (cardId: string) => [ws, 'card', cardId] as const,
  suggestions: () => [ws, 'suggestions'] as const,
  boardColumns: (projectId: string) => [ws, 'board-columns', projectId] as const,
  // 訊息、通知、私訊、團隊、申請（由 shared/live 增量寫入或失效）
  messages: () => [ws, 'messages'] as const,
  notifications: () => [ws, 'notifications'] as const,
  accountNotices: () => [ws, 'notifications', 'account'] as const,
  dmSummary: () => [ws, 'dm-summary'] as const,
  team: () => [ws, 'team'] as const,
  projectCreationPolicy: () => [ws, 'projects', 'policy'] as const,
  projectRequests: () => [ws, 'project-requests'] as const,
  joinRequests: () => [ws, 'join-requests'] as const,
};
