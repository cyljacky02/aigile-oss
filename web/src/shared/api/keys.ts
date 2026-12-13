// 查詢鍵集中在這裡，開頭固定帶工作區；各區不自己拼字串
import { workspaceId } from '../auth/store';

const ws = workspaceId || 'default';
export const keys = {
  health: () => [ws, 'health'] as const,
  me: (token: string | null) => [ws, 'me', token] as const,
  projects: () => [ws, 'projects'] as const,
  participants: () => [ws, 'participants'] as const,
  accountPermissions: () => [ws, 'account-permissions'] as const,
  myAis: () => [ws, 'my-ais'] as const,
  // 外部祕書的各項設定掛在 my-ais 底下：失效 myAis() 時一併重抓
  chatgptConsent: (aiId?: string) => [ws, 'my-ais', aiId, 'consent'] as const,
  // 沒有 aiId＝工作區的外部分享設定
  externalSharing: (aiId?: string) => [ws, 'my-ais', aiId || null, 'external-sharing'] as const,
  secretarySettings: (aiId: string) => [ws, 'my-ais', aiId, 'secretary'] as const,
  standingGrants: (aiId: string) => [ws, 'my-ais', aiId, 'standing-grants'] as const,
  standingGrantMembers: (aiId: string, projectId?: string) =>
    [ws, 'my-ais', aiId, 'standing-grants', projectId] as const,
  secretaryBackup: (aiId: string) => [ws, 'my-ais', aiId, 'backup'] as const,
  secretaryActivity: (aiId: string, result: string) => [ws, 'my-ais', aiId, 'activity', result] as const,
  secretaryCoordination: (aiId: string) => [ws, 'my-ais', aiId, 'coordination'] as const,
  secretaryMonitors: (aiId: string) => [ws, 'my-ais', aiId, 'improvement-monitors'] as const,
  secretaryRules: (aiId: string) => [ws, 'my-ais', aiId, 'rules'] as const,
  secretaryRecovery: (aiId: string) => [ws, 'my-ais', aiId, 'recovery'] as const,
  secretaryTracking: (aiId: string) => [ws, 'my-ais', aiId, 'tracking'] as const,
  // 不隨 myAis() 失效：規則執行紀錄、核准連結打開的計畫、外部祕書頁的工作區
  secretaryRuleRuns: (aiId: string, ruleId: string) => [ws, 'secretary-rule-runs', aiId, ruleId] as const,
  secretaryApproval: (approvalId: string) => [ws, 'secretary-approval', approvalId] as const,
  externalAgentWorkspaces: () => [ws, 'workspaces', 'external-agent'] as const,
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
