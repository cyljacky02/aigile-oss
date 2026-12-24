// 誰是管理員、誰是專案成員、誰能被指派。有管理權不等於加入專案
import type { Participant } from '../api/types';

/** 這個人是不是任一位管理員（adminIds 優先，舊伺服器只有 adminId） */
export function isAdminOf(
  list: { adminId?: string | null; adminIds?: readonly string[]; viewerAdminId?: string } | null | undefined,
  id: string | null | undefined,
) {
  if (!list || !id) return false;
  if (list.viewerAdminId === id) return true;
  return list.adminIds ? list.adminIds.includes(id) : list.adminId === id;
}
export function adminIdsOf(
  list: { adminId?: string | null; adminIds?: readonly string[] } | null | undefined,
): string[] {
  return list?.adminIds ? [...list.adminIds] : list?.adminId ? [list.adminId] : [];
}

/**
 * 是不是這個專案的成員：實際加入就是，跟有沒有專案角色、是不是管理員無關。名單、人數、提及、指派都用這一個。
 * 跨專案角色不會自動加入私人專案，所以不看 crossRoleIds。次工作區的名單（/api/roster）給的是 memberships
 */
export function memberIn(p: Participant, projectId: string) {
  return !!p.projects?.includes(projectId) || !!p.memberships?.some(m => m.project === projectId);
}

/** 唯讀：人類看名單，AI 跟著主人（舊版 roOf） */
export function isReadOnly(
  readOnly: Record<string, string[]> | undefined,
  person: Pick<Participant, 'participantId' | 'memberType' | 'ownerParticipantId'> | undefined,
  projectId: string,
) {
  const human = person?.memberType === 'ai' ? person.ownerParticipantId : person?.participantId;
  return !!human && !!readOnly?.[projectId]?.includes(human);
}

/** 能不能當這個專案卡片的負責人、等誰（新增與編輯卡片共用）。humanOnly：人的紀錄只能給人 */
export function canAssignIn(
  p: Participant,
  projectId: string,
  list: { readOnly?: Record<string, string[]> } | undefined,
  humanOnly = false,
) {
  return (
    !!projectId &&
    p.status !== 'disabled' &&
    p.status !== 'deleted' &&
    p.memberType !== 'system' &&
    (!humanOnly || p.memberType === 'human') &&
    memberIn(p, projectId) &&
    !isReadOnly(list?.readOnly, p, projectId)
  );
}
