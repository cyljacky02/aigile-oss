// 存流程時檢查一個步驟，回傳要存的樣子；不認得的欄位不存。新格式的條件在 flow-step-check.ts
import {
  type Eligibility,
  readAcceptance,
  readApproval,
  readOwners,
  readReview,
  type Roster,
  type StepInput,
} from "./flow-check-people.ts";
import {
  check,
  readId,
  readList,
  readObject,
  readOption,
  readString,
  readText,
  unique,
} from "./flow-check-values.ts";
import { isBatchAction, SYSTEM_ACTIONS, WRITTEN } from "../flow-select.ts";
import { type CatalogSkill, resolveFlowSkills } from "../flow-skills.ts";
import { validateV2Step } from "./flow-step-check.ts";
import type { StepRules } from "./flow-step-input.ts";
import type {
  Conditions,
  SkillRef,
  Step,
  StepReview,
  StepScope,
} from "../flow-types.ts";

const MAX_SKILLS = 30;
const MAX_SKILL_NAME = 64;
const MAX_CONDITION = 100;
const MAX_NOTES = 300;
const MAX_STEPS = 80;
const ACTIONS = [
  "develop",
  "commit",
  "pushBranch",
  "review",
  "ux",
  "integrate",
  "pushMain",
  "migrate",
  "deploy",
  "close",
  "custom",
] as const;
/** 有寫的要照這個順序 */
const ORDER = ["commit", "pushBranch", "pushMain", "migrate", "deploy"];
/** 關掉「要人同意」要打專案名稱確認，緊急流程不能關 */
const NEEDS_CONFIRM = ["commit", "pushMain", "migrate", "deploy"];
const COMPLETION = [
  "manual",
  "reviewPassed",
  "acceptancePassed",
  "testsPassed",
  "shaReported",
  "releaseVerified",
  "diffUploaded",
  "written",
] as const;
const SKIP = ["never", "noUiChanges", "noDbChanges", "written"] as const;

export interface CheckContext extends Roster {
  projectName: string;
  /** 打的專案名稱，確認要關掉「要人同意」 */
  confirmProjectName?: unknown;
  repositoryUrls: Set<string>;
  /** 用過、拿掉的步驟（流程/步驟） */
  retired: string[];
  /** 專案有的連線和腳本；null 是不檢查 */
  ext: StepRules["ext"];
  /** 沒給就不檢查技能 */
  skillCatalog?: CatalogSkill[] | null;
}
/** 步驟所在的流程 */
export interface StepPlace {
  flow: string;
  emergency: boolean;
  authors: Set<unknown>;
  /** 上一個有固定順序的動作排第幾 */
  lastOrder: number;
}

function readSkills(input: unknown, catalog: CheckContext["skillCatalog"]) {
  const skills = readList(input ?? [], MAX_SKILLS).map((item): SkillRef => {
    const skill = readObject(item);
    const name = readString(skill.name, MAX_SKILL_NAME);
    const version = skill.version ?? null;
    check(
      version === null ||
        (typeof version === "number" &&
          Number.isSafeInteger(version) &&
          version > 0),
      "Invalid workflow skill version",
    );
    return { name, version };
  });
  check(
    new Set(skills.map(({ name }) => name)).size === skills.length,
    "Duplicate workflow skill",
  );
  if (catalog)
    check(
      resolveFlowSkills(skills, catalog).every(({ available }) => available),
      "Only published workflow skills and their available versions can be used",
    );
  return skills;
}
function readScope(action: string, scope: unknown): StepScope {
  if (action === "custom")
    return readOption(scope ?? "card", ["card", "batch"]);
  return isBatchAction(action) ? "batch" : "card";
}
/** 開了審查，做完要過的裡面就要有審查：排在檢查後面、同意前面 */
function withReview(conditions: Conditions, review: StepReview | null) {
  const { pass } = conditions;
  if (!review || pass.some(({ type }) => type === "review")) return conditions;
  return {
    ...conditions,
    pass: [
      ...pass.filter(({ type }) => type === "check" || type === "judge"),
      { id: "review", type: "review" as const },
      ...pass.filter(({ type }) => type === "approve"),
    ],
  };
}

export function readStep(
  step: StepInput,
  place: StepPlace,
  context: CheckContext,
): Step {
  const id = readId(step.id);
  check(
    !context.retired.includes(`${place.flow}/${id}`),
    "Retired step ID cannot be reused",
  );
  const action = readOption(step.action, ACTIONS);
  check(
    action !== "review",
    'Review is now a step setting: turn on "Needs review" on the step to be reviewed',
  );
  const order = ORDER.indexOf(action);
  if (order >= 0) {
    check(order > place.lastOrder, "Invalid system step order");
    place.lastOrder = order;
  }
  const { onlyAuthor, isAllowed, ...approval } = readApproval(
    step,
    context,
    place.authors,
    (required) => {
      if (!required && NEEDS_CONFIRM.includes(action))
        check(
          !place.emergency &&
            context.confirmProjectName === context.projectName,
          "Human approval requires project-name confirmation and is mandatory in emergencies",
        );
    },
  );
  const eligibility: Eligibility = { onlyAuthor, isAllowed };
  const owners = readOwners(step, context);

  const isNew = step.version === 2;
  const settings = isNew
    ? validateV2Step(step, {
        ...context,
        check,
        // 還沒確認 scope 對不對，下面才檢查
        scope:
          action === "custom"
            ? (step.scope ?? "card")
            : readScope(action, null),
      })
    : null;
  const skills = isNew ? readSkills(step.skills, context.skillCatalog) : [];
  check(
    isNew || step.version === undefined || step.version === null,
    "Unknown step version",
  );
  // 新格式不用寫這兩個
  const completion = readOption(
    step.completion ?? (isNew ? "manual" : undefined),
    COMPLETION,
  );
  check(
    completion !== WRITTEN || !SYSTEM_ACTIONS.has(action),
    "System steps cannot use a written completion condition",
  );
  const skipWhen = readOption(
    step.skipWhen ?? (isNew ? "never" : undefined),
    SKIP,
  );
  const completionText =
    completion === WRITTEN
      ? readText(
          step.completionText,
          MAX_CONDITION,
          "Written completion condition is required (up to 100 characters)",
        )
      : null;
  const skipText =
    skipWhen === WRITTEN
      ? readText(
          step.skipText,
          MAX_CONDITION,
          "Written skip condition is required (up to 100 characters)",
        )
      : null;
  const hasNotes =
    step.notes !== undefined && step.notes !== null && step.notes !== "";
  const notes = hasNotes
    ? readText(step.notes, MAX_NOTES, "Step notes must be up to 300 characters")
    : null;
  const scope = readScope(action, step.scope);
  const review = readReview(settings?.reviewRaw ?? step.review, context, scope);
  const pass =
    action === "ux" ? readAcceptance(step.pass, context, eligibility) : null;
  const base = {
    ...(pass ? { pass } : {}),
    id,
    name: readString(step.name),
    action,
    scope,
    dependsOn: unique(readList(step.dependsOn, MAX_STEPS).map(readId)),
    assignee: owners[0],
    ...(owners.length > 1 ? { assignees: owners } : {}),
    completion,
    ...(completionText ? { completionText } : {}),
    skipWhen,
    ...(skipText ? { skipText } : {}),
    ...(notes ? { notes } : {}),
    ...(review ? { review } : {}),
    approval,
  };
  if (!settings) return base;
  const { more, text, when, actions, conditions } = settings;
  return {
    ...base,
    version: 2,
    ...more,
    ...(skills.length ? { skills } : {}),
    ...(text ? { text } : {}),
    when,
    ...(actions.length ? { actions } : {}),
    conditions: withReview(conditions, review),
  };
}
