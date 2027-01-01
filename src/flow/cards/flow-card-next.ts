// 新格式的步驟接下來要做什麼（workflow.next）：卡在哪一關、要交什麼、等誰。只用平台固定的句子和代號，不放人寫的字
import type {
  CardStep,
  DecisionState,
  Handoff,
  PersonRef,
} from "../flow-card-types.ts";
import type {
  CheckState,
  ConditionState,
  JudgeState,
  ProtectState,
} from "../flow-condition-types.ts";
import { conditionsOf, isPassed } from "../state/flow-conditions.ts";
import { afterSteps, askFirst, byProtect } from "../state/flow-guide-todo.ts";
import { actionNext } from "../questions/flow-questions-state.ts";

const LEADS = "專案負責人";
const ESCALATED = "退回超過上限，等升級處理";
const names = (people: PersonRef[] | undefined) =>
  (people ?? []).map(({ name }) => name).join("、");
export const shortSha = (sha: string) => sha.slice(0, 7);

function handoffText({ why, reason }: Handoff) {
  switch (why) {
    case "none":
      return "沒有可選的 AI";
    case "gone":
      return "AI 不在專案";
    case "token":
      return "AI 的登入碼過期";
    case "declined":
      return `AI 說不確定${reason ? `：${reason.slice(0, 60)}` : ""}`;
    case "late":
      return "時間到了還沒選";
  }
}
function decisionNote({
  who,
  ai,
  rules,
  canChoose,
  canSuggest,
  suggestion,
}: DecisionState) {
  const people = names(who) || LEADS;
  if (ai?.turn)
    return canChoose
      ? `這個決策點設定由你直接選：aigile_step_decide 帶 optionId 與 reason（必填），哪個答案都能選；不確定就帶 result=decline 與 reason 交給人。${ai.waitMin} 分鐘沒選會改請人`
      : `等 ${ai.who?.name || "AI"} 選（設定由它直接選，你不能代選）`;
  if (rules?.unmatched) return `平台的規則都不符合，等人選：${people}`;
  if (ai?.handoff)
    return `AI 沒選（${handoffText(ai.handoff)}），等人選：${people}`;
  return canSuggest && !suggestion
    ? "請你先建議選哪個（aigile_step_decide 帶 optionId 與 reason），人按了才算"
    : `等人選：${people}`;
}

// ---------- 每種條件在等什麼 ----------
function checkText({ id, items, missing, diffMismatch }: CheckState) {
  const diffs = new Set(
    items.filter(({ key }) => key === "diff").map(({ ref }) => ref),
  );
  const isDiff = (ref: string) => ref === "diff" || diffs.has(ref);
  const others = missing.filter((ref) => !isDiff(ref));
  const parts: string[] = [];
  if (others.length)
    parts.push(
      `要交：${others.join("、")}（aigile_step_report，或 POST /api/cards/:id/steps/:stepId/report；conditionId=${id}）`,
    );
  if (others.length < missing.length)
    parts.push(
      diffMismatch
        ? `已上傳的程式比較（${diffMismatch.uploaded.map(shortSha).join("、")}）跟交的 SHA（${shortSha(diffMismatch.expected)}）不符，請重傳`
        : "程式比較：有轉接的用 aigile_change_upload，沒轉接的在程式庫跑 aigile-review.mjs --upload-only（帶 cardId），版本要跟交的 SHA 一樣",
    );
  return parts.join("；");
}
function judgeText({ id, state, turn, judges }: JudgeState) {
  if (state === "escalated") return ESCALATED;
  switch (turn) {
    case "ai":
      return `檢查項目等 AI 判（不能是做的那隻；aigile_step_decide，conditionId=${id}，理由必填）：${names(judges.ai)}`;
    case "human":
      return `檢查項目等人勾：${names(judges.human)}`;
    case "self":
      return `檢查項目要做的人自己確認（aigile_step_decide，conditionId=${id}）`;
    case "lead":
      return "沒有別的 AI 可判，等專案負責人勾";
    default:
      return "檢查項目還沒輪到判：先交齊、標完成";
  }
}
function protectText(
  step: CardStep,
  { canReportSha, sha, held, approval }: ProtectState,
) {
  const first =
    canReportSha && !sha
      ? '先交要上的版本（aigile_step_report，conditionId=sys，items [{key:"sha", value:40 碼}]），人才能按同意；'
      : "";
  const waiting = () => {
    if (held) return "有人先擋著，要專案負責人解除";
    if (approval?.asked === false) return `平台保護：${askFirst(step)}`;
    if (approval?.shaMismatch)
      return `平台保護：同意的版本跟這一步交的 SHA（${shortSha(approval.shaMismatch.reported)}）不一樣，不算；用交的 SHA 重新發請示，人同意後再動手`;
    return `平台保護：等 ${names(approval?.missing) || "有權限的人"} 同意，同意前不要動手`;
  };
  const after = step.phase === "doing" ? `；同意後${afterSteps(step)}` : "";
  return first + waiting() + after;
}
/** later：標完成後還要過的 */
function waitText(step: CardStep, condition: ConditionState, later: string) {
  switch (condition.type) {
    case "require":
      return `開始前要有的東西還沒交齊：${condition.missing.join("、")}（要前面的步驟交）`;
    case "check":
      return `${checkText(condition)}，交齊再標完成${step.phase === "doing" ? later : ""}`;
    case "judge":
      return judgeText(condition);
    case "review":
      return "等審查（aigile_review_request）";
    case "approve":
      return condition.state === "escalated"
        ? ESCALATED
        : `等人點頭（只有人能按）：${names(condition.eligible)}`;
    case "protect":
      return protectText(step, condition);
    case "gate":
      return "";
  }
}
/** 標完成後還要過的 */
function laterText(step: CardStep) {
  const later = conditionsOf(step, "judge", "review", "approve").filter(
    (condition) => !isPassed(condition) && !byProtect(step, condition),
  );
  const nameOf = (condition: (typeof later)[number]) => {
    if (condition.type === "review") return "審查通過";
    if (condition.type === "judge") return "檢查項目判過";
    return `${names(condition.eligible)} 同意`;
  };
  return later.length ? `；標完成後還要：${later.map(nameOf).join(" → ")}` : "";
}

export function newStepNext(step: CardStep) {
  const { decision, auto, actions } = step;
  const conditions = step.conditions ?? [];
  if (decision)
    return {
      version: 2,
      kind: "decision",
      phase: step.phase || "choose",
      decision,
      note: decisionNote(decision),
    };
  if (auto) {
    const note = () => {
      if (auto.state === "failed") return "自動步驟失敗，等人決定";
      return step.phase === "before"
        ? "開始前要有的東西還沒交齊"
        : "自動步驟，平台會跑，不用人做";
    };
    return { version: 2, auto, note: note() };
  }
  // 順序：開始前要有的、做法、做完要過的
  const isMissing = conditions.some(
    ({ type, state }) => type === "require" && state === "missing",
  );
  const action = isMissing ? null : actionNext(actions);
  const isOpen = (condition: ConditionState) => !isPassed(condition);
  // 還沒標完成時，同意、檢查、審查都還沒輪到
  const waiting = () => {
    if (action) return undefined;
    if (step.phase !== "doing") return conditions.find(isOpen);
    return (["require", "protect", "check"] as const)
      .map((type) =>
        conditions.find(
          (condition) => condition.type === type && isOpen(condition),
        ),
      )
      .find(Boolean);
  };
  const waitsOn = waiting();
  const later = laterText(step);
  const noteOf = () => {
    if (action) return action.note;
    if (waitsOn) return waitText(step, waitsOn, later);
    return step.phase === "doing"
      ? `做完標完成（POST /api/cards/:id/steps）${later}`
      : "";
  };
  const note = noteOf();
  return {
    version: 2,
    phase: step.phase,
    conditions: step.conditions,
    ...(actions ? { actions } : {}),
    ...(action
      ? { waitingAction: { actionId: action.actionId, state: action.state } }
      : {}),
    ...(waitsOn
      ? {
          waitingOn: {
            conditionId: waitsOn.id,
            type: waitsOn.type,
            state: waitsOn.state,
          },
        }
      : {}),
    ...(note ? { v2Note: note } : {}),
  };
}
