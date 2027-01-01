// 卡片流程給畫面和 AI 看的欄位：接下來能做的每一步（next），和流程本身（flowV2：暫停、版本、能跳去哪）
import type { Person } from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import { personRef } from "./flow-approvers.ts";
import type { FlowCardApproval } from "./flow-card-approval.ts";
import { diffInstruction } from "./flow-card-diff.ts";
import { newStepNext } from "./flow-card-next.ts";
import type { AppliedState } from "./flow-card-state.ts";
import type { FlowCardSteps, WorkflowStep } from "./flow-card-steps.ts";
import type { LoadedFlow, LoadedNewFlow } from "../flow-loaded-types.ts";
import { choicesOf } from "../state/flow-progress.ts";
import { isV2, routeTo } from "../flow-rules.ts";
import type { StateView } from "../state/flow-saved-state.ts";
import { closedByHand } from "../state/flow-status.ts";
import type { Step } from "../flow-types.ts";

const CLOSED = ["已完成", "已封存"];
export type NextStep = Record<string, unknown> & { stepId: string };

interface Deps {
  cardKey(card: Card): string;
  /** AI 工作資料夾的名稱 */
  folderOf(ai: Person): string;
  approval: FlowCardApproval;
  settingsOf: FlowCardSteps["settingsOf"];
}
function reviewNote({ status, review }: WorkflowStep) {
  if (!review) return {};
  const noteOf = () => {
    if (status === "review")
      return "這一步標完成了，要審過才算完成：還沒送審就送審（aigile_review_request），等審查者回覆";
    if (review.state === "changes")
      return "審查退回，改好再送審（aigile_review_request）";
    const skip =
      review.skipWhen !== "never"
        ? "；符合不用審條件就標完成時帶 noReview＋reason"
        : "";
    return `這一步要審查：做完送審（aigile_review_request），審過才算完成${skip}`;
  };
  return { review, reviewNote: noteOf() };
}
export function flowCardNext({
  cardKey,
  folderOf,
  approval: { waiverOf, stepApproval },
  settingsOf,
}: Deps) {
  function nextOf(
    card: Card,
    loaded: LoadedFlow,
    step: Step,
    current: WorkflowStep,
    isApplied: boolean,
    me: Person | null,
  ): NextStep {
    const approval = stepApproval(card, loaded, step);
    const { builtin } = current;
    const noteOf = () => {
      if (waiverOf(loaded, step))
        return "依專案設定不用先問，仍須交齊這一步要求的資料與檢查";
      if (step.action === "commit" && !step.approval?.required)
        return "這個流程的提交不用人同意：做完可以直接提交，不用先問";
      return step.scope === "batch"
        ? "專案層級批次步驟：由負責人整批處理"
        : null;
    };
    const note = noteOf();
    const folder = me?.kind === "ai" ? folderOf(me) : "";
    return {
      ...settingsOf(card, loaded, step),
      needsApproval: !!approval,
      ...(approval ? { approval } : {}),
      ...(note ? { note } : {}),
      ...reviewNote(current),
      ...(builtin
        ? {
            builtin,
            instruction: diffInstruction(
              loaded,
              builtin,
              cardKey(card),
              me,
              folder,
            ),
          }
        : {}),
      ...(isApplied ? newStepNext(current) : {}),
    };
  }

  return { nextOf };
}
export type FlowCardNext = ReturnType<typeof flowCardNext>;

export function flowFields(
  { status }: Card,
  { flow, people, definition, v2 }: LoadedNewFlow,
  applied: AppliedState,
  state: StateView | null,
  me: Person | null,
) {
  const { events, lock, newer, size } = v2;
  const ref = (id: string) => personRef(people, id);
  const last = events.findLast(({ ev }) => ev === "pause" || ev === "resume");
  const hand = closedByHand(events);
  const isLead = !!me && applied.leads.includes(me.id);
  const chosen = Object.fromEntries(
    [...choicesOf(flow, events)].map(([id, { optionId }]) => [id, optionId]),
  );
  // 跳步的選項照卡片鎖的那一版
  const jumpStep = (step: Step) => {
    const { id, name, dependsOn, action } = step;
    const more = isV2(step) ? step : null;
    const route = routeTo(flow, id, chosen, size);
    const isOther = Object.entries(route).some(
      ([key, option]) => chosen[key] && chosen[key] !== option,
    );
    return {
      id,
      name,
      dependsOn,
      action,
      ...(more?.kind ? { kind: more.kind } : {}),
      ...(more?.auto ? { auto: true } : {}),
      ...(more?.via ? { via: more.via } : {}),
      ...(more?.decision
        ? { decision: { options: more.decision.options } }
        : {}),
      ...(isOther ? { otherBranch: true } : {}),
    };
  };
  const isUpgraded =
    v2.upgradedFromCollection &&
    !CLOSED.includes(status) &&
    !events.some(({ ev }) => ev === "collectionUpgradeAck");
  const { versions } = applied;
  return {
    ...(state ? { state } : {}),
    ...(last?.ev === "pause"
      ? {
          paused: {
            by: ref(last.by_id),
            at: last.at,
            reason: last.reason || "",
          },
        }
      : {}),
    ...(hand ? { closedByHand: { ...hand, by: ref(hand.by) } } : {}),
    ...(isLead
      ? { canIntervene: true, jumpSteps: flow.steps.map(jumpStep) }
      : {}),
    ...(isUpgraded ? { upgradedFromCollection: true } : {}),
    revision: lock.revision,
    lockedAt: lock.at,
    lockedBy: lock.set_by === "system" ? null : ref(lock.set_by),
    ...(lock.from_step ? { fromStepId: lock.from_step } : {}),
    currentRevision: definition.revision,
    ...(newer
      ? {
          newer: true,
          ...(newer.gone ? { gone: true } : {}),
          ...(isLead ? { canSwitch: true } : {}),
        }
      : {}),
    ...(versions.length
      ? {
          requirement: versions.findLast((version) => !version.void) ?? null,
          versions,
        }
      : {}),
    size: {
      size: applied.size.size,
      touchesDb: applied.size.touchesDb,
      set: size.set,
      ...(size.basis ? { basis: size.basis } : {}),
      ...(size.by ? { by: ref(size.by), at: size.at } : {}),
    },
  };
}
