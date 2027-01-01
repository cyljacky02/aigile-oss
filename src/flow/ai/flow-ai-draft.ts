// AI 提的流程先整理成草稿：認出是原本的哪一步、有哪些答案、接在誰後面。認不得的拿掉並記下來
import { kindOf } from "./flow-ai-brief.ts";
import { listOf, oneLine } from "./flow-ai-prompt.ts";
import { isDecision, isV2 } from "../flow-rules.ts";
import { isInput, type Input } from "../settings/flow-step-input.ts";
import type { DecisionOption, Step } from "../flow-types.ts";

const MAX_STEPS = 30;
const MAX_ANSWERS = 10;

export interface Draft {
  id: string;
  name: string;
  /** AI 寫的內容 */
  input: Input;
  /** 原本流程裡的同一步 */
  previous: Step | null;
  /** 決策點才有 */
  options?: DecisionOption[];
}

function readOptions(
  input: Input,
  previous: Step | null,
  newId: () => string,
): DecisionOption[] {
  const answers = listOf(input.answers)
    .map((answer) => {
      const { label, end } = isInput(answer) ? answer : { label: answer };
      return { label: oneLine(label, 30), end: end === true };
    })
    .filter(({ label }) => label);
  const unique = answers.filter(
    ({ label }, i) => answers.findIndex((other) => other.label === label) === i,
  );
  const known = isDecision(previous) ? previous.decision.options : [];
  const idOf = (label: string, i: number) =>
    known.find((option) => option.label === label)?.id ||
    (previous ? newId() : `o${i + 1}`);
  return unique
    .slice(0, MAX_ANSWERS)
    .map((answer, i) => ({ id: idOf(answer.label, i), ...answer }));
}
/** 名稱和種類都一樣的，當成原本的同一步，沿用代號和設定 */
export function readDrafts(
  steps: unknown,
  original: readonly Step[],
  newId: () => string,
  dropped: string[],
): Draft[] {
  const remaining = [...original];
  const inputs = listOf(steps).slice(0, MAX_STEPS).filter(isInput);
  const matched = inputs.map((input) => {
    const at = remaining.findIndex(
      (step) =>
        step.name === input.name && kindOf(step) === (input.kind || "custom"),
    );
    return at < 0 ? null : remaining.splice(at, 1)[0];
  });
  const drafts = inputs.map((input, i): Draft => {
    const previous = matched[i];
    return {
      id: previous?.id || newId(),
      name: oneLine(input.name, 40) || `步驟 ${i + 1}`,
      input,
      previous,
      ...(input.kind === "decision"
        ? { options: readOptions(input, previous, newId) }
        : {}),
    };
  });
  return drafts.map(({ options, ...draft }) => {
    if (!options) return draft;
    if (options.length >= 2) return { ...draft, options };
    dropped.push(`決策點「${draft.name}」不到兩個答案，改成一般步驟`);
    return draft;
  });
}

/** 一條線：接在哪一步後面；接在決策點後面時，是哪個答案 */
interface Link {
  from: string;
  option?: string;
}
/** 沒寫答案，就是每個答案都接 */
function linksFrom({ id: from, options }: Draft, label?: string): Link[] {
  if (!options) return [{ from }];
  return options
    .filter((option) => label === undefined || option.label === label)
    .map(({ id: option }) => ({ from, option }));
}
/** after 寫前面步驟的名稱，或「問題=答案」 */
function readLink(text: string, earlier: Draft[]): Link[] {
  const step = earlier.find(({ name }) => name === text);
  if (step) return linksFrom(step);
  const cut = text.lastIndexOf("=");
  if (cut <= 0) return [];
  const decision = earlier.find(
    ({ name, options }) => options && name === text.slice(0, cut),
  );
  return decision ? linksFrom(decision, text.slice(cut + 1).trim()) : [];
}
export interface Place {
  dependsOn: string[];
  /** 決策點 id → 走哪幾個答案 */
  via?: Record<string, string[]>;
}
/** 接在哪幾步後面。沒寫、寫的都不認得，就接上一步；寫空的是不接 */
export function readPlace(
  { input, name, previous }: Draft,
  earlier: Draft[],
  dropped: string[],
): Place {
  const after = Array.isArray(input.after)
    ? input.after.map((text) => oneLine(text, 80)).filter(Boolean)
    : null;
  const found = (after ?? []).map((text) => ({
    text,
    links: readLink(text, earlier),
  }));
  const unknown = found.filter(({ links }) => !links.length);
  if (unknown.length)
    dropped.push(
      `「${name}」要接的「${unknown.map(({ text }) => text).join("、")}」不在前面，拿掉`,
    );
  const links = found.flatMap((item) => item.links);
  const last = earlier.at(-1);
  if (!links.length && last && after?.length !== 0)
    links.push(...linksFrom(last));

  const via: Record<string, string[]> = {};
  for (const { from, option } of links)
    if (option && !via[from]?.includes(option))
      via[from] = [...(via[from] ?? []), option];
  const hadVia = isV2(previous) && !!previous.via;
  return {
    dependsOn: [...new Set(links.map(({ from }) => from))],
    ...(Object.keys(via).length || hadVia ? { via } : {}),
  };
}
