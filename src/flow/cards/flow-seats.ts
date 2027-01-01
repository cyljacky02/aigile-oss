// 誰能按同意：本人、代理人、轉交的對象，和扣掉按過的之後還差誰。純函式，不碰資料庫
import type {
  CardViewer,
  Delegations,
  NameOf,
  Seat,
  Seats,
  StepEvent,
  Vote,
} from "../flow-card-types.ts";
import { isSha } from "../state/flow-progress.ts";

/** 同意事件的內容：只有版本，或代理誰、從哪則訊息按的 */
export interface ApprovalFields {
  sha?: string;
  onBehalf?: string;
  delegationId?: string;
}
export function approvalEvent(value: unknown): ApprovalFields {
  if (typeof value !== "string") return {};
  if (isSha(value)) return { sha: value };
  try {
    return (JSON.parse(value) as ApprovalFields | null) || {};
  } catch {
    return {};
  }
}

/** 每個名額誰能按。轉交了只有接手的人；有代理的本人和代理人都可以 */
export function approvalActors(
  ownerIds: string[],
  transfers: Pick<StepEvent, "value">[],
  delegations: Delegations,
  { protectedStep = false }: { protectedStep?: boolean } = {},
): Seat[] {
  const transferred = new Map<string, string>();
  for (const { value } of transfers) {
    try {
      const { fromId, toId } = JSON.parse(String(value)) as {
        fromId?: string;
        toId?: string;
      };
      if (fromId && toId) transferred.set(fromId, toId);
    } catch {
      // 格式不對的轉交不算
    }
  }
  return ownerIds.flatMap((ownerId): Seat[] => {
    const toId = transferred.get(ownerId);
    if (toId) return [{ ownerId, actorId: toId, transfer: true }];
    const own = { ownerId, actorId: ownerId };
    const row = delegations[ownerId];
    if (!row || (protectedStep && row.scope !== "all")) return [own];
    return [
      own,
      {
        ownerId,
        actorId: row.toId,
        delegationId: row.id,
        from: row.from,
        until: row.until,
      },
    ];
  });
}

export function approvalSeats(
  actors: Seat[],
  by: Pick<Vote, "participantId" | "onBehalf">[],
  me: CardViewer,
  nameOf: NameOf,
): Seats {
  const occupied = new Set(
    by.map(({ onBehalf, participantId }) => onBehalf || participantId),
  );
  const pending = actors.filter(({ ownerId }) => !occupied.has(ownerId));
  const isMine = ({ ownerId }: Seat) => Number(ownerId === me?.id);
  const delegates = pending.filter(
    ({ ownerId, actorId }) => ownerId !== actorId,
  );
  const namesOf = (seats: Seat[]) =>
    [...new Set(seats.map(({ actorId }) => actorId))].map((id) => nameOf(id));
  return {
    eligible: namesOf(actors),
    // 自己的排在代理別人的前面
    choices: pending
      .filter(({ actorId }) => actorId === me?.id)
      .sort((one, other) => isMine(other) - isMine(one)),
    pending: namesOf(pending),
    ...(delegates.length ? { delegates } : {}),
  };
}
