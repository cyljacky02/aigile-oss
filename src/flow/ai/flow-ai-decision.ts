// AI 提的決策點：誰選、AI 先建議還是直接選，照打的字認；跟原本一樣就沿用原本的設定
import type { Person } from "../../api.ts";
import { decisionBrief } from "./flow-ai-brief.ts";
import type { Draft, Place } from "./flow-ai-draft.ts";
import { oneLine } from "./flow-ai-prompt.ts";
import { mentions, type TextContext } from "../text/flow-mentions.ts";
import { isDecision } from "../flow-rules.ts";
import type {
  Decision,
  DecisionOption,
  Owner,
  Step,
  TextLine,
  Who,
} from "../flow-types.ts";

const CHOOSES = "直接選";

export interface Notes {
  dropped: string[];
  reselect: string[];
  warnings: string[];
}
export type Member = Pick<Person, "id" | "name" | "kind">;
/** 整份提案共用的 */
export interface Building extends Notes {
  context: TextContext;
  people: Member[];
  humans: ReadonlySet<string>;
}

/** 提案裡的一步 */
export interface Part {
  draft: Draft;
  /** 原本的同一步，種類也沒變 */
  previous: Step | null;
  texts: string[];
  lines: TextLine[];
  place: Place;
}

export const isOwner = (who: Who): who is Owner =>
  who.kind === "person" || who.kind === "role";
const whoIn = (line: Pick<TextLine, "text">, context: TextContext) =>
  mentions(line, context).flatMap(({ who }) => (who ? [who] : []));
/** 誰選、AI 建議還是直接選。跟原本寫的一樣就沿用原本的設定 */
export function readDecision(
  building: Building,
  { draft, previous, texts, lines }: Part,
  options: DecisionOption[],
): Decision {
  const { context, humans, people, dropped, reselect } = building;
  const { name, input } = draft;
  const { suggest } = input;
  const old = isDecision(previous) ? previous.decision : null;
  const before = old && decisionBrief(old, people);
  const isSame =
    !!before &&
    (!lines.length || JSON.stringify(texts) === JSON.stringify(before.lines)) &&
    (!suggest || suggest === before.suggest);

  const humanLine = lines.find(({ text }) => !text.endsWith(CHOOSES));
  const directLine = lines.find(({ text }) => text.endsWith(CHOOSES));
  const isHumanPerson = (who: Who) =>
    who.kind === "person" && humans.has(who.id);
  const hasAi = ({ id }: Owner) =>
    context.roles?.some((role) => role.id === id && role.ais);
  const direct =
    directLine &&
    whoIn(directLine, context)
      .filter(isOwner)
      .find((who) =>
        who.kind === "person" ? !isHumanPerson(who) : hasAi(who),
      );
  const suggester = suggest
    ? whoIn({ text: oneLine(suggest, 60) }, context)
        .filter(isOwner)
        .find((who) => !isHumanPerson(who))
    : undefined;

  let who = (humanLine ? whoIn(humanLine, context) : []).filter(
    (item) => item.kind !== "person" || isHumanPerson(item),
  );
  if (old && (isSame || !humanLine)) who = old.who;
  if (!humanLine && direct && !who.length) who = [{ kind: "lead" }];
  if (directLine && !direct && !isSame)
    reselect.push(`決策點「${name}」請選專案裡的 AI 直接選`);
  if (!who.length) reselect.push(`決策點「${name}」還沒選誰來選（只能選人）`);
  if (suggest && !suggester)
    dropped.push(
      `決策點「${name}」先建議的「${oneLine(suggest, 40)}」不是專案裡的 AI，拿掉`,
    );
  if (old && isSame) return { ...old, who, options };
  if (direct)
    return {
      ai: { who: direct, waitMin: old?.ai?.waitMin || 10 },
      who,
      options,
    };
  return { ...(suggester ? { suggest: suggester } : {}), who, options };
}
