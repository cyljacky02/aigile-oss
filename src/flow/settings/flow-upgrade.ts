// 舊的審查設定換成現在的：單獨的「審查」步驟變成前一步的「要審查」，專案的審查設定搬到寫程式那一步。不碰資料庫
import { isBatchAction } from "../flow-select.ts";
import type {
  Flow,
  FlowDefinition,
  Step,
  StepAction,
  StepReview,
} from "../flow-types.ts";

const MAX_REVIEWERS = 30;
export const REVIEW_WHO = ["any", "ai", "human", "roles", "members"] as const;
export const REVIEW_DIFFER = ["any", "model", "vendor"] as const;

/** app_settings 的 review：專案的審查設定，流程還沒管審查之前用的 */
export interface LegacyReview {
  /** 哪些卡要審：只有程式、全部；其他是不審 */
  cards?: string;
  who?: string;
  differ?: string;
  /** 比 differ 更舊的寫法 */
  diffTool?: boolean;
  need?: number;
  needHuman?: boolean;
  roles?: string[];
  members?: string[];
}
/** 舊的審查步驟，現在不能再存 */
type LegacyStep = Omit<Step, "action"> & { action: StepAction | "review" };

/** 一個人都沒指定時照專案的設定 */
function reviewFrom(
  legacy: LegacyReview,
  needed: number | undefined,
  needHuman: boolean,
  reviewers: string[] = [],
): StepReview {
  const need = needed === 2 ? 2 : 1;
  const who = REVIEW_WHO.find((item) => item === legacy.who) ?? "any";
  const differ =
    REVIEW_DIFFER.find((item) => item === legacy.differ) ??
    (legacy.diffTool === true ? "vendor" : "any");
  const pickReviewers = (): Pick<StepReview, "who" | "roles" | "members"> => {
    if (reviewers.length)
      return { who: "members", members: reviewers.slice(0, MAX_REVIEWERS) };
    if (who === "roles" && legacy.roles?.length)
      return { who, roles: legacy.roles.slice(0, MAX_REVIEWERS) };
    if (who === "members" && legacy.members && legacy.members.length >= need)
      return { who, members: legacy.members.slice(0, MAX_REVIEWERS) };
    return { who: who === "roles" || who === "members" ? "any" : who };
  };
  const picked = pickReviewers();
  return {
    skipWhen: legacy.cards === "code" ? "notCode" : "never",
    ...picked,
    need,
    needHuman: need === 2 && picked.who !== "ai" && needHuman,
    differ,
  };
}
const noteOf = ({ name }: LegacyStep, { need, needHuman }: StepReview) =>
  `${name} 開審查 · ${need} 位${needHuman ? "，至少 1 位是人" : ""}`;
/** 每張卡各做的，才能開審查 */
const canReview = ({ action, scope }: LegacyStep) =>
  action !== "review" &&
  (scope || (isBatchAction(action) ? "batch" : "card")) === "card";

/** 拿掉一個審查步驟，回傳寫進紀錄的字 */
function mergeReviewStep(
  steps: LegacyStep[],
  old: LegacyStep,
  legacy: LegacyReview,
) {
  const notes: string[] = [];
  const index = steps.findIndex(({ id }) => id === old.id);
  // 先找它接在哪一步後面，沒有接就用排在它前面的那一步
  const target =
    old.dependsOn
      .map((id) => steps.find((step) => step.id === id))
      .find((step) => step && canReview(step)) ??
    steps.slice(0, index).reverse().find(canReview);
  if (target && !target.review) {
    const { eligibleIds, count, minHumans } = old.pass ?? {};
    const reviewers = Array.isArray(eligibleIds) ? eligibleIds : [];
    const need = Math.min(
      2,
      Math.max(legacy.need === 2 ? 2 : 1, Number(count) || 1),
    );
    target.review = reviewFrom(
      legacy,
      need,
      (Number(minHumans) || 0) > 0 || !!legacy.needHuman,
      reviewers.length >= need ? reviewers : [],
    );
    notes.push(noteOf(target, target.review));
  }
  steps.splice(index, 1);
  for (const step of steps)
    if (step.dependsOn.includes(old.id))
      step.dependsOn = [
        ...new Set([
          ...step.dependsOn.filter((id) => id !== old.id),
          ...old.dependsOn,
        ]),
      ];
  if (!target) notes.push(`拿掉審查步驟「${old.name}」`);
  return notes;
}

/** null：不用換。notes 寫進流程的版本紀錄，空的是沒有換任何東西 */
export function upgradeReview<
  Definition extends Omit<FlowDefinition, "project" | "revision">,
>(
  definition: Definition | null | undefined,
  legacy: LegacyReview = {},
): { definition: Definition; notes: string[] } | null {
  if (
    !definition ||
    definition.mode !== "configured" ||
    definition.reviewUpgraded
  )
    return null;
  const notes: string[] = [];
  const flows = definition.flows.map((flow) => {
    const saved = flow.steps as LegacyStep[];
    const steps = saved.map((step) => ({
      ...step,
      dependsOn: [...step.dependsOn],
    }));
    for (const old of saved.filter(({ action }) => action === "review"))
      notes.push(...mergeReviewStep(steps, old, legacy));
    const mustReview = legacy.cards === "code" || legacy.cards === "all";
    const develop = steps.find(({ action }) => action === "develop");
    if (mustReview && develop && !steps.some(({ review }) => review)) {
      develop.review = reviewFrom(legacy, legacy.need, !!legacy.needHuman);
      notes.push(noteOf(develop, develop.review));
    }
    return { ...flow, steps } as Flow;
  });
  return {
    definition: { ...definition, flows, reviewUpgraded: true },
    notes: [...new Set(notes)],
  };
}
