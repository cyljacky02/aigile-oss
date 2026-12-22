// 管理員看得到、管得了所有專案，但在沒有專案角色的專案不算成員（舊版 memberIn／ghostAdmin）
import type { Participant } from '../api/types';

type Admins = string | readonly string[] | null | undefined;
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
const hasAdmin = (admins: Admins, id: string) =>
  typeof admins === 'string' ? admins === id : !!admins?.includes(id);

export function memberIn(p: Participant, projectId: string, admins: Admins) {
  const ghost = p.memberType === 'human' && hasAdmin(admins, p.participantId) && !p.projectRoles?.[projectId];
  return !!p.projects?.includes(projectId) && !ghost;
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
  list:
    | {
        adminId?: string | null;
        adminIds?: readonly string[];
        crossRoleIds?: readonly string[];
        readOnly?: Record<string, string[]>;
      }
    | undefined,
  humanOnly = false,
) {
  return (
    !!projectId &&
    p.status !== 'disabled' &&
    p.status !== 'deleted' &&
    p.memberType !== 'system' &&
    (!humanOnly || p.memberType === 'human') &&
    (!!list?.crossRoleIds?.includes(p.participantId) || memberIn(p, projectId, adminIdsOf(list))) &&
    !isReadOnly(list?.readOnly, p, projectId)
  );
}
