// 誰可以審：每隻 AI 的工具與模型、可審名單、手上還有幾件。規則的設定在 review-rules.ts
import { asc, gte, sql } from "drizzle-orm";
import type { People, Person } from "../api.ts";
import { toolDef } from "../ai/agent-tools.ts";
import { anyOf, type Orm } from "../db/client.ts";
import { ai_models, card_reviews, skill_syncs } from "../db/schema.ts";
import {
  roundOf,
  sameModel,
  type ReviewConfig,
  type ReviewEvent,
} from "./review-rules.ts";

const LOAD_MS = 30 * 86400_000;
/** 審查事件，舊的在前 */
export const oldestFirst = [
  asc(card_reviews.at),
  asc(sql`${card_reviews}.rowid`),
];

/** 每隻 AI 的工具與模型；不明是 null */
export interface AiInfo {
  tools: Map<string, string | null>;
  models: Map<string, string | null>;
}

export const kindOf = (person: Person) =>
  person.kind === "ai" ? "ai" : "human";
const ownerOf = (person: Person) =>
  person.kind === "ai" ? person.owner_id : person.id;
/** 指定語系：伺服器預設語系不同（例如 CI 是 en），中文排序才不會跟著變 */
export const byName = (a: { name: string }, b: { name: string }) =>
  a.name.localeCompare(b.name, "zh-Hant");
/** AI 帶工具與模型：at 有給＝那一刻記下的（送審、通過、要改），沒給＝現在的 */
export function personView(
  people: People,
  id: string,
  info: AiInfo,
  at?: Pick<ReviewEvent, "tool" | "model"> | null,
) {
  const person = people.get(id);
  if (!person) return { participantId: id, name: "?", kind: "ai" };
  return {
    participantId: person.id,
    name: person.name,
    kind: kindOf(person),
    ...(person.kind === "ai"
      ? {
          tool: (at ? at.tool : info.tools.get(id)) || null,
          model: (at ? at.model : info.models.get(id)) || null,
        }
      : {}),
  };
}

interface Deps {
  orm: Orm;
  nowIso(): string;
  /** 是專案成員而且不是唯讀 */
  canWrite(person: Person, project: string): boolean;
  /** 這個人在專案裡的角色；用的是快取，先 loadRoles */
  roleNamesIn(person: Person, project: string): string[];
  loadRoles(): Promise<unknown>;
}

export function reviewPeople({
  orm,
  nowIso,
  canWrite,
  roleNamesIn,
  loadRoles,
}: Deps) {
  // ---------- 工具與模型 ----------
  /** 每隻 AI 現在的工具（接入檢查回報的）與最近一次回報的模型。only：只要這幾隻 */
  async function aiInfo(only?: string[]) {
    const tools = await orm
      .select({ id: skill_syncs.ai_id, tool: skill_syncs.tool })
      .from(skill_syncs)
      .where(only && anyOf(skill_syncs.ai_id, only));
    const reported = await orm
      .select()
      .from(ai_models)
      .where(only && anyOf(ai_models.ai_id, only));
    return {
      tools: new Map(
        tools.map(({ id, tool }) => [
          id,
          tool !== "other" && toolDef(tool) ? tool : null,
        ]),
      ),
      models: new Map<string, string | null>(
        reported.map((row) => [row.ai_id, row.model]),
      ),
      reported: new Map(reported.map((row) => [row.ai_id, row])),
    };
  }
  /** 比對時作者用送審那一刻的工具與模型（之後才回報、換模型的不算，那時不明就是不明）；其他人用現在的 */
  function atRequest(info: AiInfo, events: ReviewEvent[]): AiInfo {
    const requests = events.filter(({ ev }) => ev === "request");
    return {
      tools: new Map([
        ...info.tools,
        ...requests.map((e) => [e.actor_id, e.tool || null] as const),
      ]),
      models: new Map([
        ...info.models,
        ...requests.map((e) => [e.actor_id, e.model || null] as const),
      ]),
    };
  }
  /** AI 回報模型：接上（checkin）、送審（request）、回覆審查（review）；被叫醒不回報 */
  async function reportModel(
    me: Person,
    model: string | null,
    via: "checkin" | "request" | "review",
  ) {
    if (me.kind !== "ai" || !model) return;
    const now = { model, via, at: nowIso() };
    await orm
      .insert(ai_models)
      .values({ ai_id: me.id, ...now })
      .onConflictDoUpdate({ target: ai_models.ai_id, set: now });
  }

  // ---------- 誰可以審 ----------
  interface Eligibility {
    project: string;
    rules: ReviewConfig;
    authors: Person[];
    info: AiInfo;
  }
  const authorsOf = (events: ReviewEvent[], people: People, extra?: Person) => [
    ...new Set(
      [
        ...events.flatMap(({ ev, actor_id }) =>
          ev === "request" ? [actor_id] : [],
        ),
        ...(extra ? [extra.id] : []),
      ].flatMap((id) => people.get(id) ?? []),
    ),
  ];
  /** 為什麼不能審；可以審回空字串。人一律算不一樣；工具或模型不明的 AI 也算不一樣（畫面標「模型不明」） */
  function whyNot(
    person: Person | undefined,
    { project, rules, authors, info }: Eligibility,
  ) {
    const notListed = "不在可審名單";
    if (
      !person ||
      person.status !== "active" ||
      person.kind === "system" ||
      !canWrite(person, project)
    )
      return notListed;
    if (authors.some(({ id }) => id === person.id)) return "是作者";
    const listed = {
      any: () => true,
      ai: () => person.kind === "ai",
      human: () => person.kind === "human",
      roles: () =>
        roleNamesIn(person, project).some((role) => rules.roles.includes(role)),
      members: () => rules.members.includes(person.id),
    }[rules.who];
    if (!listed()) return notListed;
    if (
      rules.notOwner &&
      authors.some(
        (author) => ownerOf(author) && ownerOf(author) === ownerOf(person),
      )
    )
      return "是作者的主人或同一位主人的 AI";
    if (rules.differ !== "any" && person.kind === "ai") {
      const ais = authors.filter(({ kind }) => kind === "ai");
      const tool = info.tools.get(person.id);
      const model = info.models.get(person.id);
      if (
        rules.differ === "vendor" &&
        tool &&
        ais.some(({ id }) => info.tools.get(id) === tool)
      )
        return "同一家";
      if (ais.some(({ id }) => sameModel(info.models.get(id), model)))
        return "同一個模型"; // 不同家一定也是不同模型
    }
    return "";
  }
  /** 每個人手上還沒審完的件數（最新一輪送給他、他還沒回）；只看最近 30 天 */
  async function workloads() {
    const rows = await orm
      .select({
        card_seq: card_reviews.card_seq,
        ev: card_reviews.ev,
        version: card_reviews.version,
        actor_id: card_reviews.actor_id,
        reviewer_id: card_reviews.reviewer_id,
        message_id: card_reviews.message_id,
      })
      .from(card_reviews)
      .where(gte(card_reviews.at, new Date(Date.now() - LOAD_MS).toISOString()))
      .orderBy(...oldestFirst);
    const loads = new Map<string, number>();
    for (const events of Map.groupBy(rows, (row) => row.card_seq).values())
      for (const id of roundOf(events).waiting)
        loads.set(id, (loads.get(id) ?? 0) + 1);
    return loads;
  }
  /** 可以審的人：AI 在前，手上少的在前 */
  async function eligible(people: People, eligibility: Eligibility) {
    await loadRoles();
    const loads = await workloads();
    return [...people.values()]
      .filter((person) => !whyNot(person, eligibility))
      .map((person) => ({
        ...personView(people, person.id, eligibility.info),
        load: loads.get(person.id) ?? 0,
      }))
      .sort(
        (a, b) =>
          (a.kind === b.kind ? 0 : a.kind === "ai" ? -1 : 1) ||
          a.load - b.load ||
          byName(a, b),
      );
  }

  return { aiInfo, atRequest, reportModel, authorsOf, whyNot, eligible };
}
