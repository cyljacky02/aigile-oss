// 審核單：同一個人在這一步要勾的檢查項目和要按的同意，合成一張一次送
import type { PersonRef } from "../flow-card-types.ts";
import type { ConditionState, JudgeState } from "../flow-condition-types.ts";

const includes = (people: PersonRef[] | undefined, id: string) =>
  !!people?.some(({ participantId }) => participantId === id);
const hasPassed = ({ state }: ConditionState) =>
  state === "passed" || state === "released";

function isMyCheck(condition: JudgeState, meId: string) {
  if (condition.canJudge)
    return condition.turn !== "ai" && condition.mode !== "self";
  return (
    condition.turn === "human" &&
    condition.open &&
    includes(condition.judges?.human, meId)
  );
}

export interface Sheet {
  /** 要勾的檢查項目 */
  checks: string[];
  /** 要按的同意 */
  approve: string | null;
  /** 別人的檢查或前面的關卡還沒完 */
  waitOthers: boolean;
}
export function sheetOf(
  conditions: ConditionState[] | null | undefined,
  meId: string,
): Sheet {
  const all = conditions || [];
  const pass = all.filter(
    ({ type }) => type !== "require" && type !== "protect",
  );
  const checks = pass
    .filter(
      (condition) =>
        condition.type === "judge" &&
        !hasPassed(condition) &&
        isMyCheck(condition, meId),
    )
    .map(({ id }) => id);
  const approveAt = pass.findIndex(
    (condition) =>
      condition.type === "approve" &&
      condition.state === "waiting" &&
      includes(condition.eligible, meId) &&
      !includes(condition.by, meId),
  );
  const before = approveAt < 0 ? pass : pass.slice(0, approveAt);
  return {
    checks,
    approve: pass[approveAt]?.id ?? null,
    waitOthers:
      before.some(
        (condition) => !hasPassed(condition) && !checks.includes(condition.id),
      ) ||
      all.some(({ type, state }) => type === "require" && state === "missing"),
  };
}
