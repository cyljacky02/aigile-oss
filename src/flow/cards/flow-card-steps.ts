// 卡片內容的每一步（workflow.steps）：流程的設定、誰做、標過的結果、審查。新格式的步驟再由 flow-card-state.ts 補上狀態
import type { People } from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import { personRef } from "./flow-approvers.ts";
import { diffUploaded, type DiffProgress } from "./flow-card-diff.ts";
import type { AssigneeView, CardStep, StepMark } from "../flow-card-types.ts";
import type {
  CardPeople,
  CardReview,
  LoadedFlow,
  ReleaseBatches,
} from "../flow-loaded-types.ts";
import { isNoReview, NO_REVIEW } from "./flow-review-step.ts";
import { isV2 } from "../flow-rules.ts";
import { ownersOf, WRITTEN } from "../flow-select.ts";
import type { Owner, Step, StepReview } from "../flow-types.ts";

export type Metadata = Awaited<ReturnType<ReleaseBatches["workflowMetadata"]>>;
/** 這一步的審查 */
export interface ReviewInfo extends Pick<
  StepReview,
  "need" | "needHuman" | "who" | "roles" | "skipWhen" | "differ"
> {
  /** notNeeded：不用審；none：還沒送審 */
  state: string;
  reason?: string;
  passes: number;
  reviewers?: {
    participantId: string;
    name: string;
    result: string | null;
  }[];
  sentBack?: { by: string; comment: string };
}
export interface WorkflowStep extends CardStep {
  scope: Step["scope"];
  completion: Step["completion"];
  skipWhen: Step["skipWhen"];
  dependsOn: string[];
  /** 好幾位負責人，其中一位做完就算 */
  anyOne?: true;
  review?: ReviewInfo;
  builtin?: DiffProgress;
  revision?: number;
  reason?: string;
  sha?: string;
  /** 看的人能標完成 */
  canMark?: boolean;
  skillsUsed?: object[];
}

export function reviewInfo(
  { review: setting }: Step,
  mark: StepMark | undefined,
  review: CardReview,
): ReviewInfo | null {
  if (!setting) return null;
  const isSkipped = isNoReview(mark);
  const reviewers = review?.reviewers ?? [];
  const changes = review?.state === "changes" ? review.changes : undefined;
  return {
    need: setting.need,
    needHuman: !!setting.needHuman,
    who: setting.who,
    ...(setting.roles ? { roles: setting.roles } : {}),
    skipWhen: setting.skipWhen,
    differ: setting.differ,
    state:
      isSkipped || !review || review.required === false
        ? "notNeeded"
        : review.state || "none",
    ...(isSkipped ? { reason: mark?.reason?.slice(NO_REVIEW.length) } : {}),
    passes: reviewers.filter(({ result }) => result === "pass").length,
    ...(reviewers.length
      ? {
          reviewers: reviewers.map(({ participantId, name, result }) => ({
            participantId,
            name,
            result,
          })),
        }
      : {}),
    ...(changes
      ? {
          sentBack: {
            by: changes.by?.name || "?",
            comment: changes.comment || "",
          },
        }
      : {}),
  };
}
/** 說明和條件是人寫的，只當參考 */
const textsOf = (step: Step) => ({
  ...(step.notes ? { notes: step.notes } : {}),
  ...(step.completion === WRITTEN
    ? { completionText: step.completionText }
    : {}),
  skipWhen: step.skipWhen,
  ...(step.skipWhen === WRITTEN ? { skipText: step.skipText } : {}),
});

type Deps = Pick<CardPeople, "projectsOf" | "roIn" | "roleNamesIn">;
export function flowCardSteps({ projectsOf, roIn, roleNamesIn }: Deps) {
  /** 指定角色就列專案裡擔任的成員 */
  function assigneeView(
    { kind, id }: Owner,
    people: People,
    project: string,
  ): AssigneeView {
    if (kind === "person") return personRef(people, id);
    const names = [...people.values()]
      .filter(
        (person) =>
          person.status === "active" &&
          projectsOf(person).includes(project) &&
          !roIn(person, project) &&
          roleNamesIn(person, project).includes(id),
      )
      .map(({ name }) => name);
    return { role: id, names };
  }
  /** steps 和 next 都有的 */
  function settingsOf(card: Card, { people }: LoadedFlow, step: Step) {
    const views = ownersOf(step).map((owner) =>
      assigneeView(owner, people, card.project),
    );
    return {
      stepId: step.id,
      name: step.name,
      action: step.action,
      scope: step.scope,
      assignee: views[0],
      ...(views.length > 1 ? { assignees: views, anyOne: true as const } : {}),
      completion: step.completion,
      ...textsOf(step),
    };
  }
  /** 還沒算新格式的條件；前面做完沒也還沒看 */
  function basicSteps(
    card: Card,
    loaded: LoadedFlow,
    { batch }: Metadata,
  ): WorkflowStep[] {
    const { flow, marks, people, review, v2 } = loaded;
    const isReviewed =
      review?.state === "passed" &&
      (!batch || batch.reviewChecks.every(({ state }) => state === "passed"));
    return flow.steps.map((step) => {
      const mark = marks.findLast(({ step_id }) => step_id === step.id);
      const isOld = !(v2 && isV2(step));
      const { completion } = step;
      const builtin =
        isOld && completion === "diffUploaded"
          ? diffUploaded(step, loaded)
          : undefined;
      // 舊格式：平台看結果就知道做完了
      const isAutoDone =
        isOld &&
        ((completion === "reviewPassed" && isReviewed) ||
          (completion === "acceptancePassed" && !!card.verified_at) ||
          builtin?.state === "done");
      const isDone = mark ? mark.status === "done" : isAutoDone;
      // 標完成之後要審過才算；沒有審查資料是這張卡不用審
      const isUnreviewed =
        !!step.review &&
        !isNoReview(mark) &&
        !!review &&
        review.required !== false &&
        review.state !== "passed";
      const statusOf = (): CardStep["status"] => {
        if (isDone && isUnreviewed)
          return review.state === "changes" ? "ready" : "review";
        if (mark) return mark.status as CardStep["status"];
        return isDone ? "done" : "pending";
      };
      const info = reviewInfo(step, mark, review);
      return {
        ...settingsOf(card, loaded, step),
        dependsOn: step.dependsOn,
        status: statusOf(),
        ...(info ? { review: info } : {}),
        ...(builtin ? { builtin } : {}),
        ...(mark
          ? {
              revision: mark.revision,
              at: mark.at,
              by: personRef(people, mark.by_id),
              ...(mark.reason ? { reason: mark.reason } : {}),
              ...(mark.sha ? { sha: mark.sha } : {}),
            }
          : {}),
      };
    });
  }
  return { settingsOf, basicSteps };
}
export type FlowCardSteps = ReturnType<typeof flowCardSteps>;

/** 前面都過了、可以做的步驟。這張卡不走的，等它前面都過了才算過，後面的不會提早開始 */
export function readySteps(flowSteps: Step[], steps: WorkflowStep[]) {
  const closed = new Set(
    steps
      .filter(({ status }) => status === "done" || status === "skipped")
      .map(({ stepId }) => stepId),
  );
  const isAfterClosed = (dependsOn: string[]) =>
    dependsOn.every((id) => closed.has(id));
  for (let isGrowing = true; isGrowing;) {
    isGrowing = false;
    for (const { stepId, status, branch, dependsOn } of steps) {
      if (status !== "notRun" || closed.has(stepId)) continue;
      if (!branch && !isAfterClosed(dependsOn)) continue;
      closed.add(stepId);
      isGrowing = true;
    }
  }
  return flowSteps.filter(
    ({ id, dependsOn }) => !closed.has(id) && isAfterClosed(dependsOn),
  );
}
