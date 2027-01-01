// 認出流程文字裡的 @ 是誰，和這些人、角色現在是人還是 AI
import type { StepAction, TextLine, Who } from "../flow-types.ts";

export interface TextPerson {
  id: string;
  name: string;
  kind?: string;
}
export interface TextRole {
  id: string;
  name?: string;
  /** 擔任的人類、AI 各幾位 */
  humans?: number;
  ais?: number;
}
export interface TextSkill {
  name: string;
  status: string;
  versions: number[];
}
/** 解析流程文字時要對照的名單 */
export interface TextContext {
  people?: readonly TextPerson[];
  roles?: readonly TextRole[];
  /** 沒給就不檢查技能在不在 */
  skills?: readonly TextSkill[];
  /** 同一條流程的步驟，照順序 */
  steps?: readonly { id: string; name: string }[];
  /** 正在解析的這一步 */
  stepId?: string;
  action?: StepAction;
}

// ---------- 查人 ----------
const personOf = (who: Who, { people = [] }: TextContext) =>
  people.find((person) => person.id === who.id);
const roleOf = (who: Who, { roles = [] }: TextContext) =>
  roles.find((role) => role.id === who.id);

/** 專案負責人、提出的人一定是人類，也沒有 id */
const isSpecial = (who: Who) => who.kind === "lead" || who.kind === "requester";

export function isAi(who: Who, context: TextContext): boolean {
  if (who.kind === "person") return personOf(who, context)?.kind === "ai";
  return who.kind === "role" && (roleOf(who, context)?.ais ?? 0) > 0;
}

export function hasHuman(who: Who, context: TextContext): boolean {
  if (isSpecial(who)) return true;
  if (who.kind === "person") return personOf(who, context)?.kind === "human";
  return (roleOf(who, context)?.humans ?? 0) > 0;
}

/** 角色裡一隻 AI 都沒有。用在已經知道沒有人類的時候，等於沒有人擔任 */
export const isEmptyRole = (who: Who, context: TextContext) =>
  who.kind === "role" && !((roleOf(who, context)?.ais ?? 0) > 0);

/** 顯示用的名字；沒有指定就是專案負責人 */
export function nameOf(who: Who | null | undefined, context: TextContext) {
  if (!who || who.kind === "lead") return "專案負責人";
  if (who.kind === "requester") return "提出的人";
  if (who.kind === "role") return roleOf(who, context)?.name || who.id;
  return personOf(who, context)?.name || "（已不在專案）";
}

/** 為什麼這幾個不能同意：沒人擔任、角色裡只有 AI、本身是 AI，分開說 */
export function whyNotHuman(list: readonly Who[], context: TextContext) {
  const names = (group: Who[]) =>
    group.map((who) => nameOf(who, context)).join("、");
  const empty = list.filter((who) => isEmptyRole(who, context));
  const onlyAi = list.filter(
    (who) => who.kind === "role" && !isEmptyRole(who, context),
  );
  const ai = list.filter((who) => who.kind !== "role");
  const reasons: string[] = [];
  if (empty.length) reasons.push(`專案裡沒有人是 ${names(empty)}`);
  if (onlyAi.length)
    reasons.push(
      `專案裡沒有人類設成 ${names(onlyAi)} 角色（只有 AI；到專案成員替人加上這個角色）`,
    );
  if (ai.length) reasons.push(`${names(ai)} 是 AI`);
  return reasons.join("；");
}

export const uniqueWho = (list: readonly Who[]): Who[] => [
  ...new Map(list.map((who) => [`${who.kind}/${who.id || ""}`, who])).values(),
];

// ---------- 認 @ ----------
/** 文字裡的一個 @：找得到是 who，找不到或不只一位是 problem */
export type Mention = { from: number; to: number; label: string } & (
  | { who: Who; problem?: undefined }
  | { who?: undefined; problem: "unknownWho" | "ambiguousWho" }
);

interface KnownName {
  name: string;
  who: Who;
}
const knownNames = ({ roles = [], people = [] }: TextContext): KnownName[] => [
  { name: "專案負責人", who: { kind: "lead" } },
  { name: "提出的人", who: { kind: "requester" } },
  ...roles.flatMap(({ id, name }) =>
    [...new Set([name, id])].flatMap((known): KnownName[] =>
      known ? [{ name: known, who: { kind: "role", id } }] : [],
    ),
  ),
  ...people.flatMap(({ id, name }): KnownName[] =>
    name ? [{ name, who: { kind: "person", id } }] : [],
  ),
];

/** 同名的角色和人，當成角色；其他同名的不只一位就不知道是誰 */
function onlyOne(found: Who[]): Who | null {
  const all = uniqueWho(found);
  const roles = all.filter((who) => who.kind === "role");
  const candidates = roles.length === 1 && !all.some(isSpecial) ? roles : all;
  return candidates.length === 1 ? candidates[0] : null;
}

const isKnown = (who: Who, context: TextContext) => {
  if (isSpecial(who)) return true;
  return !!(who.kind === "role"
    ? roleOf(who, context)
    : personOf(who, context));
};

/** 一行裡的每個 @。先認挑人時記下的（refs），再照名單認最長的名字 */
export function mentions(
  line: Pick<TextLine, "text" | "refs">,
  context: TextContext,
): Mention[] {
  const text = line.text || "";
  const names = knownNames(context);
  const refs = (line.refs ?? []).filter(
    ({ label }) => label.startsWith("@") && label.length > 1,
  );

  const mentionAt = (from: number): Mention => {
    const rest = text.slice(from);
    const ref = refs
      .filter(({ label }) => rest.startsWith(label))
      .sort((left, right) => right.label.length - left.label.length)[0];
    const hits = names.filter(({ name }) =>
      rest.toLowerCase().startsWith(`@${name.toLowerCase()}`),
    );
    const longest = Math.max(0, ...hits.map(({ name }) => name.length));
    if (ref && ref.label.length > longest) {
      const { label, ...who } = ref;
      const at = { from, to: from + label.length, label };
      return isKnown(who, context)
        ? { ...at, who }
        : { ...at, problem: "unknownWho" };
    }
    if (hits.length) {
      const to = from + 1 + longest;
      const at = { from, to, label: text.slice(from, to) };
      const best = hits.filter(({ name }) => name.length === longest);
      const who = onlyOne(best.map((hit) => hit.who));
      return who ? { ...at, who } : { ...at, problem: "ambiguousWho" };
    }
    const label = /^@[^\s，,、。；;：:@]*/.exec(rest)?.[0] ?? "@";
    const to = from + label.length;
    return { from, to, label, problem: "unknownWho" };
  };

  const found: Mention[] = [];
  let from = text.indexOf("@");
  while (from >= 0) {
    const mention = mentionAt(from);
    found.push(mention);
    from = text.indexOf("@", mention.to);
  }
  return found;
}
