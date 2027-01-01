// AI 提的流程變成編輯器的步驟。每一項都要在專案的名單裡：不能用的拿掉（dropped），要人再選的列出來（reselect），人在畫面上改
import { kindOf, linesOf, type StepKind } from "./flow-ai-brief.ts";
import {
  isOwner,
  readDecision,
  type Building,
  type Member,
  type Notes,
  type Part,
} from "./flow-ai-decision.ts";
import { readDrafts, readPlace, type Draft } from "./flow-ai-draft.ts";
import { listOf, oneLine, STEP_KINDS } from "./flow-ai-prompt.ts";
import type { AfterStage, NextFlow } from "./flow-ai-session.ts";
import {
  mentions,
  type TextContext,
  type TextSkill,
} from "../text/flow-mentions.ts";
import { PROTECT_ACTIONS } from "../flow-rules.ts";
import { isInput, isOneOf } from "../settings/flow-step-input.ts";
import { TEXT_LIMITS } from "../text/flow-text-items.ts";
import { parse } from "../text/flow-text-parse.ts";
import type {
  DecisionOption,
  NewStep,
  Owner,
  Step,
  TextLine,
} from "../flow-types.ts";

/** 平台的動作只能照這個順序，各一次 */
const ORDER: StepKind[] = ["commit", "pushMain", "migrate", "deploy"];
const NOBODY: Owner = { kind: "role", id: "PO" };

/** 還沒存的步驟：條件等存檔時再從打的字算 */
type Unsaved = "scope" | "when" | "conditions" | "version";
export type ProposedStep = Omit<NewStep, Unsaved> &
  Partial<Pick<NewStep, Unsaved>>;
export interface BuiltProposal extends Notes {
  steps: ProposedStep[];
}
export interface ProposalContext<Someone extends Member = Member> {
  people: Someone[];
  /** 人類成員的 id */
  humans: ReadonlySet<string>;
  /** 專案能用的角色 */
  roles: Iterable<string>;
  skills?: readonly TextSkill[];
  roleNamesIn(person: Someone): string[];
  newId(): string;
  /** 正在討論的流程；同一步沿用原本的設定 */
  original?: readonly Step[];
}
const defaults = (
  required: boolean,
): Pick<NewStep, "completion" | "skipWhen" | "approval" | "version"> => ({
  completion: "manual",
  skipWhen: "never",
  approval: { required, count: 1, allowAuthor: false, eligibleIds: [] },
  version: 2,
});

/** AI 帶的 next 對到畫面上的流程；對不到就提醒、不套用 */
export function resolveNext(
  input: unknown,
  stage: AfterStage | null,
): { next?: NextFlow; warning?: string } {
  if (input === undefined || input === null) return {};
  const { flow, how, title: wanted } = isInput(input) ? input : {};
  const name = oneLine(flow, 100);
  if (!name) return { warning: "結束之後：沒寫接哪條流程，沒套用" };
  const flows = stage?.flows ?? [];
  const found = flows.filter((item) => item.name === name);
  if (!found.length) {
    const names = flows.map((item) => item.name).join("、") || "沒有別條";
    return {
      warning: `結束之後：沒有叫「${name}」的流程（有：${names}），沒套用`,
    };
  }
  if (found.length > 1)
    return { warning: `結束之後：叫「${name}」的流程不只一條，沒套用` };
  if (how !== undefined && !isOneOf(how, ["pick", "join"]))
    return { warning: "結束後可請人選母卡；無法套用這個動作" };
  const title = oneLine(wanted, 100);
  return {
    next: {
      flowId: found[0].id,
      flow: name,
      how: "pick",
      ...(title ? { title } : {}),
    },
  };
}

/** 種類不認得、順序不對的，改成一般步驟 */
function actionReader({ dropped }: Notes) {
  let last = -1;
  return ({ input, name }: Draft): StepKind => {
    const { kind } = input;
    if (kind === undefined || kind === "decision") return "custom";
    if (!isOneOf(kind, STEP_KINDS)) {
      dropped.push(
        `「${name}」的種類「${oneLine(kind, 20)}」不認得，改成一般步驟`,
      );
      return "custom";
    }
    const rank = ORDER.indexOf(kind);
    if (rank < 0) return kind;
    if (rank > last) {
      last = rank;
      return kind;
    }
    dropped.push(
      `「${name}」的順序不能排在這裡（提交 → 推主分支 → 遷移 → 部署），改成一般步驟`,
    );
    return "custom";
  };
}
/** 跟原本一樣的那幾行直接沿用，誰判、挑過的人才不會不見 */
function readLines(
  texts: string[],
  previous: Step | null,
  i: number,
  newId: () => string,
): TextLine[] {
  const remaining = [...linesOf(previous)];
  return texts.slice(0, TEXT_LIMITS.lines).map((text, n) => {
    const at = remaining.findIndex((line) => oneLine(line.text, 200) === text);
    return at < 0
      ? { id: previous ? newId() : `a${i}_${n}`, text }
      : remaining.splice(at, 1)[0];
  });
}

// ---------- 決策點 ----------
function decisionStep(
  building: Building,
  part: Part,
  options: DecisionOption[],
): ProposedStep {
  const { draft, previous, place } = part;
  const decision = readDecision(building, part, options);
  return {
    id: draft.id,
    name: draft.name,
    action: "custom",
    scope: "card",
    kind: "decision",
    when: "always",
    completion: "manual",
    skipWhen: "never",
    conditions: { before: [], pass: [] },
    approval: defaults(false).approval,
    version: 2,
    ...previous,
    ...place,
    assignee: decision.who.find(isOwner) ?? NOBODY,
    decision,
  };
}

// ---------- 一般步驟 ----------
/** 記住 @ 的是誰，之後有人改名、加了同名角色也不會變 */
function rememberWho(line: TextLine, context: TextContext) {
  const refs = mentions(line, context).flatMap(({ label, who }) =>
    who ? [{ label, ...who }] : [],
  );
  if (refs.length)
    line.refs = [...new Map(refs.map((ref) => [ref.label, ref])).values()];
}
function plainStep(
  { context, reselect, warnings }: Building,
  { draft, previous, lines, place }: Part,
  action: StepKind,
): ProposedStep {
  const { id, name } = draft;
  const before = linesOf(previous);
  const isSame =
    lines.length === before.length &&
    lines.every((line, i) => line === before[i]);
  if (previous && isSame) return { ...previous, ...place };
  for (const line of lines)
    if (!before.includes(line)) rememberWho(line, context);
  const parsed = parse(lines, { ...context, stepId: id, action });
  if (
    !parsed.assignees.length &&
    !parsed.spans.some(({ kind }) => kind === "who")
  )
    reselect.push(`「${name}」還沒寫誰做`);
  const about = ({ message }: { message: string }) => `「${name}」${message}`;
  reselect.push(...parsed.problems.map(about));
  warnings.push(...parsed.warnings.map(about));
  const text = previous && "text" in previous ? previous.text : undefined;
  return {
    id,
    name,
    action,
    ...(action === "custom" ? { scope: "card" } : {}),
    ...defaults(PROTECT_ACTIONS.has(action)),
    ...previous,
    ...place,
    assignee: parsed.assignees.find(isOwner) ?? previous?.assignee ?? NOBODY,
    text: { ...text, v: 1, lines },
  };
}

export function buildProposal<Someone extends Member>(
  input: unknown,
  {
    people,
    humans,
    roles,
    skills,
    roleNamesIn,
    newId,
    original = [],
  }: ProposalContext<Someone>,
): BuiltProposal {
  const notes: Notes = { dropped: [], reselect: [], warnings: [] };
  const { dropped } = notes;
  const steps = isInput(input) ? input.steps : undefined;
  const drafts = readDrafts(steps, original, newId, dropped);
  const roleOf = (id: string) => {
    const holders = people.filter((person) => roleNamesIn(person).includes(id));
    return {
      id,
      name: id,
      humans: holders.filter((person) => humans.has(person.id)).length,
      ais: holders.filter(({ kind }) => kind === "ai").length,
    };
  };
  const context: TextContext = {
    people: people.map(({ id, name, kind }) => ({ id, name, kind })),
    skills,
    steps: drafts.map(({ id, name }) => ({ id, name })),
    roles: [...roles].map(roleOf),
  };
  const building: Building = { ...notes, context, people, humans };
  const readAction = actionReader(notes);

  const built = drafts.map((draft, i) => {
    const { options, name } = draft;
    const action = readAction(draft);
    const texts = listOf(draft.input.lines)
      .map((text) => oneLine(text, 200))
      .filter(Boolean);
    if (texts.length > TEXT_LIMITS.lines)
      dropped.push(`「${name}」超過 ${TEXT_LIMITS.lines} 行，後面的拿掉`);
    const isKept = kindOf(draft.previous) === (options ? "decision" : action);
    const previous = isKept ? draft.previous : null;
    const lines = readLines(texts, previous, i, newId);
    const place = readPlace(
      { ...draft, previous },
      drafts.slice(0, i),
      dropped,
    );
    const part: Part = { draft, previous, texts, lines, place };
    return options
      ? decisionStep(building, part, options)
      : plainStep(building, part, action);
  });
  return { steps: built, ...notes };
}
