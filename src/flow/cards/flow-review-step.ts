// 卡片的審查規則照流程的哪一步：提交之前的先審，標了不用審、負責人放行的換下一個
import type { Card } from "../../cards/card-view.ts";
import type { FlowCardLoad } from "./flow-card-load.ts";
import type { StepEvent, StepMark } from "../flow-card-types.ts";
import type { ReleaseBatches, Scope } from "../flow-loaded-types.ts";
import { lastEscalation, resetsOf } from "../state/flow-progress.ts";
import { ancestors, hasV2, isV2 } from "../flow-rules.ts";
import type { Flow, FlowDefinition, Step } from "../flow-types.ts";

/** 標了「不用審」：card_steps.reason 用這個開頭 */
export const NO_REVIEW = "不用審：";
export const isNoReview = (
  mark: Pick<StepMark, "status" | "reason"> | undefined,
) => mark?.status === "done" && !!mark.reason?.startsWith(NO_REVIEW);

type ReviewedStep = Step & { review: NonNullable<Step["review"]> };
/** 提交之前的先審；標了不用審、負責人放行的換下一個，都不用審就帶 skipped */
function reviewStep(
  flow: Pick<Flow, "steps">,
  events: StepEvent[],
  marks: StepMark[],
) {
  const commit = flow.steps.find(({ action }) => action === "commit");
  const before = commit ? ancestors(flow, commit.id) : new Set<string>();
  const steps = flow.steps
    .filter((step): step is ReviewedStep => !!step.review)
    .sort(
      (one, other) => Number(before.has(other.id)) - Number(before.has(one.id)),
    );
  const resets = resetsOf(events);
  const isReleased = (step: Step) =>
    isV2(step) &&
    step.conditions.pass.some(
      ({ type, id }) =>
        type === "review" &&
        lastEscalation(events, step.id, id, resets)?.ev === "release",
    );
  // 退回之前標的「不用審」要重標
  const isSkipped = ({ id }: Step) => {
    const resetAt = resets.at.get(id);
    return isNoReview(
      marks.find(
        ({ step_id, at }) =>
          step_id === id && (resetAt === undefined || at > resetAt),
      ),
    );
  };
  const open = steps.find((step) => !isSkipped(step) && !isReleased(step));
  const { id, name, review } = open ?? steps[0];
  return {
    id,
    name,
    review,
    beforeCommit: before.has(id),
    ...(open ? {} : { skipped: true }),
  };
}

interface Deps extends Pick<
  FlowCardLoad,
  "readLock" | "readEvents" | "readMarks"
> {
  releaseBatches: Pick<ReleaseBatches, "flowFor" | "except">;
  workflowOf(
    projects: string[],
    ctx?: Scope,
  ): Promise<Record<string, FlowDefinition>>;
  v2On(project: string): Promise<boolean>;
}
export function flowReviewStep({
  releaseBatches: { flowFor, except },
  workflowOf,
  v2On,
  readLock,
  readEvents,
  readMarks,
}: Deps) {
  /** undefined：沒套流程，照審查頁的設定；null：流程沒有步驟要審 */
  async function reviewStepOf(card: Card, ctx?: Scope) {
    const definition = (await workflowOf([card.project], ctx))[card.project];
    if (definition?.mode !== "configured") return undefined;
    const byType = flowFor(definition, card, await except(card.seq));
    if (!byType) return undefined;
    let flow: Pick<Flow, "id" | "steps"> = byType;
    let events: StepEvent[] = [];
    if (await v2On(card.project)) {
      const lock = await readLock(card.seq);
      if (lock?.flow_id === "") return null;
      const saved = lock ? (JSON.parse(lock.snapshot) as Flow | null) : null;
      if (saved && hasV2(saved)) {
        flow = saved;
        events = await readEvents(card.seq);
      }
    }
    if (!flow.steps.some(({ review }) => review)) return null;
    return reviewStep(flow, events, await readMarks(card.seq, flow.id));
  }
  return { reviewStepOf };
}
