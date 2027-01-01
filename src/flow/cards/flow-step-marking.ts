// 標完成、跳過的內容對不對，和還不能標的原因。只看流程設定和算好的步驟，不碰資料庫
import { ApiError, invalid } from "../../api.ts";
import type { CardStep } from "../flow-card-types.ts";
import { conditionsOf } from "../state/flow-conditions.ts";
import { isSha } from "../state/flow-progress.ts";
import { isV2 } from "../flow-rules.ts";
import { BUILTIN_COMPLETION } from "../flow-select.ts";
import { readText } from "./flow-step-open.ts";
import type { Step } from "../flow-types.ts";

export const MAX_REASON = 300;
export const conflict = (code: string, message: string) =>
  new ApiError(409, code, message);

/** 送來的內容，檢查過了 */
interface Marking {
  isDone: boolean;
  sha: string | null;
  reason: string;
  /** 符合這一步設的不用審條件 */
  isReviewSkipped: boolean;
}

/** 只看送來的內容和流程設定，還沒看輪到了沒 */
export function readMarking(
  body: Record<string, unknown>,
  step: Step,
  isNew: boolean,
): Marking {
  const { status, noReview } = body;
  if (status !== "done" && status !== "skipped")
    throw invalid("status 只能是 done 或 skipped");
  const isDone = status === "done";
  const { completion, skipWhen, review } = step;
  if (!isNew && isDone) {
    if (["reviewPassed", "acceptancePassed"].includes(completion))
      throw invalid("這一步由平台依審查／驗收結果判斷，不能手動標完成");
    if (BUILTIN_COMPLETION.includes(completion))
      throw invalid(
        "這一步是內建動作，由平台收到腳本結果後自動完成，不能手動標完成",
      );
  }
  const given = body.sha;
  const sha =
    given === undefined || given === null || given === ""
      ? null
      : String(given).trim().toLowerCase();
  if (sha) {
    if (!isDone || (completion !== "shaReported" && !isNew))
      throw invalid("sha 只能在「回報 SHA」的步驟標完成時帶");
    if (!isSha(sha)) throw invalid("sha 要是 40 碼的 commit SHA");
  }
  const reason = readText(body.reason, MAX_REASON);
  if (!isDone) {
    const isLocked = skipWhen === "never";
    if (isLocked || !reason)
      throw invalid(isLocked ? "這一步設定為不能跳過" : "跳過要寫 reason");
    const hasGate =
      isV2(step) && step.conditions?.pass?.some(({ type }) => type === "gate");
    if (isNew && hasGate) throw invalid("這一步有「要先符合」的條件，不能跳過");
  }
  if (noReview !== undefined && typeof noReview !== "boolean")
    throw invalid("noReview 需為 true／false");
  if (noReview) {
    const isRequired = !review || review.skipWhen === "never";
    const problem = isDone ? "不用審要寫 reason" : "noReview 只能在標完成時帶";
    if (isRequired || !isDone || !reason)
      throw invalid(isRequired ? "這一步設定為一定要審查" : problem);
  }
  return { isDone, sha, reason, isReviewSkipped: !!noReview };
}

/** 新格式的步驟才有的：決策點、自動步驟、停掉的 */
export function assertMarkable(
  step: Step,
  current: CardStep,
  steps: CardStep[],
) {
  if (steps.some(({ stopped, stepId }) => stopped && stepId !== step.id))
    throw conflict("CARD_STOPPED", "這張卡已整張停掉，要專案負責人處理");
  if (current.status === "stuck")
    throw current.held
      ? conflict("STEP_HELD", "這一步有人先擋著，解除後才能繼續")
      : conflict("STEP_STOPPED", "這一步已整張停掉，要專案負責人處理");
}
const GATES = {
  review: "審查還沒通過",
  trigger: "外面還沒觸發過關",
  auto: "自動做完還沒成功",
};
export function assertGates(current: CardStep) {
  const gates = conditionsOf(current, "gate").filter(
    ({ state }) => state === "missing",
  );
  if (!gates.length) return;
  const list = gates
    .map(
      ({ stepName, notRun, kind, id }) =>
        `「${stepName}」${notRun ? "這張卡不走，" : ""}${GATES[kind]}（${id}）`,
    )
    .join("；");
  throw conflict(
    "GATE_NOT_MET",
    `要先符合的條件還沒過，不能標完成：${list}。等那一步過了再標；真的要先往下，請專案負責人或卡片負責人（人類）在卡片上寫原因放行`,
  );
}
