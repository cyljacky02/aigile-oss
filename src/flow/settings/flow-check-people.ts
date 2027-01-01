// 存流程時檢查跟人有關的設定：誰做、要誰同意、誰驗收、誰審查，人都要在專案裡、夠多
import {
  check,
  fieldsOf,
  readBoolean,
  readList,
  readObject,
  readOption,
  readString,
  readStrings,
  unique,
} from "./flow-check-values.ts";
import type {
  NewStep,
  Owner,
  StepApproval,
  StepReview,
  StepScope,
} from "../flow-types.ts";
import { REVIEW_DIFFER, REVIEW_WHO } from "./flow-upgrade.ts";

const MAX_PEOPLE = 500;
const MAX_OWNERS = 10;
const MAX_REVIEWERS = 30;
const MAX_ROLE = 40;
const REVIEW_SKIP = ["never", "notCode", "noUiChanges", "noDbChanges"] as const;

/** 專案現在有的人和角色，不含唯讀的 */
export interface Roster {
  members: Set<string>;
  humans: Set<string>;
  roles: Set<string>;
  /** 成員 → 用的工具：同一種工具的 AI 算同一位審查者 */
  families: Map<string, string>;
}
/** 送來的步驟，還沒檢查 */
export type StepInput = Record<string, unknown>;

export const ownerInputs = ({ assignee, assignees }: StepInput): unknown[] => {
  if (Array.isArray(assignees) && assignees.length) return assignees;
  return assignee ? [assignee] : [];
};
/** 寫程式的人，預設不能同意、驗收自己做的 */
export const authorsOf = (steps: StepInput[]) =>
  new Set(
    steps
      .filter(({ action }) => action === "develop")
      .flatMap(ownerInputs)
      .map(fieldsOf)
      .filter(({ kind }) => kind === "person")
      .map(({ id }) => id),
  );

export function readOwners(step: StepInput, { members, roles }: Roster) {
  const owners = readList(ownerInputs(step), MAX_OWNERS).map((input): Owner => {
    const { kind, id } = readObject(input);
    const owner = {
      kind: readOption(kind, ["role", "person"]),
      id: readString(id),
    };
    check(
      (owner.kind === "person" ? members : roles).has(owner.id),
      "Unknown project assignee",
    );
    return owner;
  });
  unique(owners.map(({ kind, id }) => `${kind}/${id}`));
  return owners;
}

/** 這一步可以找誰同意、驗收 */
export interface Eligibility {
  /** 專案只有他一個，又不能同意自己做的：沒有人可以找 */
  onlyAuthor: boolean;
  isAllowed(id: string): boolean;
}
export function readApproval(
  step: StepInput,
  { members, humans }: Roster,
  authors: Set<unknown>,
  /** 確認能不能關掉「要人同意」 */
  checkRequired: (required: boolean) => void,
): StepApproval & Eligibility {
  check(
    step.approval && ownerInputs(step).length,
    "Missing approval or assignee",
  );
  const input = fieldsOf(step.approval);
  const required = readBoolean(input.required);
  checkRequired(required);
  const eligibleIds = readStrings(input.eligibleIds, MAX_PEOPLE);
  check(
    eligibleIds.every((id) => humans.has(id)),
    "Approval requires active human project members",
  );
  const allowAuthor = readBoolean(input.allowAuthor);
  const onlyAuthor = members.size === 1 && !allowAuthor;
  const isAllowed = (id: string) => allowAuthor || !authors.has(id);
  const people = eligibleIds.length ? eligibleIds : [...humans];
  const available = onlyAuthor ? 0 : people.filter(isAllowed).length;
  const count = readCount(
    input.count,
    1,
    required ? available : Infinity,
    "Insufficient eligible human approvers",
  );
  return { required, count, allowAuthor, eligibleIds, onlyAuthor, isAllowed };
}
function readCount(value: unknown, min: number, max: number, message: string) {
  check(
    typeof value === "number" &&
      Number.isInteger(value) &&
      value >= min &&
      value <= max,
    message,
  );
  return value;
}

/** 使用體驗驗收：同一種工具的 AI 只算一位 */
export function readAcceptance(
  input: unknown,
  { members, humans, families }: Roster,
  { onlyAuthor, isAllowed }: Eligibility,
) {
  const asked = fieldsOf(input || { count: 1, minHumans: 0, eligibleIds: [] });
  const eligibleIds = readStrings(asked.eligibleIds, MAX_PEOPLE);
  check(
    eligibleIds.every((id) => members.has(id)),
    "Unknown reviewer",
  );
  const people = eligibleIds.length ? eligibleIds : [...members];
  const available = onlyAuthor ? [] : people.filter(isAllowed);
  const count = readCount(
    asked.count,
    1,
    new Set(available.map((id) => families.get(id) || id)).size,
    "Insufficient eligible reviewers",
  );
  const minHumans = readCount(
    asked.minHumans,
    0,
    Math.min(count, available.filter((id) => humans.has(id)).length),
    "Insufficient human reviewers",
  );
  return { count, minHumans, eligibleIds } satisfies NewStep["pass"];
}

export function readReview(
  input: unknown,
  { members, roles }: Roster,
  scope: StepScope,
): StepReview | null {
  if (input === undefined || input === null) return null;
  const review = readObject(input);
  check(scope === "card", "Only per-card steps can require review");
  const who = readOption(review.who ?? "any", REVIEW_WHO);
  const need = review.need ?? 1;
  check(need === 1 || need === 2, "Review needs 1 or 2 passes");
  if (review.needHuman !== undefined) readBoolean(review.needHuman);
  const pickedRoles =
    who === "roles"
      ? readStrings(review.roles ?? [], MAX_REVIEWERS, MAX_ROLE)
      : [];
  check(
    who !== "roles" ||
      (pickedRoles.length && pickedRoles.every((role) => roles.has(role))),
    "Pick reviewer roles from this project",
  );
  const pickedMembers =
    who === "members" ? readStrings(review.members ?? [], MAX_REVIEWERS) : [];
  check(
    pickedMembers.every((id) => members.has(id)),
    "Unknown reviewer",
  );
  check(
    who !== "members" || pickedMembers.length >= Number(need),
    "Insufficient eligible reviewers",
  );
  return {
    skipWhen: readOption(review.skipWhen ?? "never", REVIEW_SKIP),
    who,
    ...(pickedRoles.length ? { roles: pickedRoles } : {}),
    ...(pickedMembers.length ? { members: pickedMembers } : {}),
    need: Number(need),
    needHuman: need === 2 && who !== "ai" && review.needHuman === true,
    differ: readOption(review.differ ?? "any", REVIEW_DIFFER),
  };
}
