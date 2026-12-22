import type { Participant, Project } from '../../shared/api/types';

export interface AdminProject extends Project {
  code?: string;
  description?: string;
  memberCount?: number;
  openCards?: number;
  visibility?: 'open' | 'review' | 'private';
  canManage?: boolean;
  repo?: { url: string; branch?: string; name?: string; primary?: boolean; hasReadKey?: boolean } | null;
  repositories?: { url: string; branch?: string; name?: string; primary?: boolean; hasReadKey?: boolean }[];
  dm?: { on?: boolean; at?: string; byName?: string };
}

export interface AdminParticipant extends Participant {
  status?: string;
  shortCode?: string;
  projects?: string[];
  readOnlyIn?: string[];
  projectRoles?: Record<string, string>;
  ownerParticipantId?: string;
  canResetLogin?: boolean;
  needsLogin?: boolean;
  lastSeenAt?: string | null;
}

export interface InviteItem {
  id: string;
  name: string;
  kind?: string;
  role?: string;
  roles?: Record<string, string>;
  presets?: { project: string; role: string; title?: string }[];
  projects: string[];
  readOnly?: string[];
  ttl?: string;
  status: string;
  expiresAt: string;
  usedAt?: string;
  usedByName?: string;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  role: string;
  /** false＝平台管理員沒加入這個工作區 */
  joined?: boolean;
}

export interface WorkspacesRes {
  items: WorkspaceSummary[];
  currentWorkspaceId: string;
  canCreate?: boolean;
}
