// 卡片在畫面和 API 上的樣子：欄位、看板的欄、最近的動靜、誰在做。讀清單和單張都用
import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  like,
  lt,
  notIlike,
  or,
  ilike,
  type SQL,
} from "drizzle-orm";
import type { People } from "./api.ts";
import { isDeferred, optionsOf } from "./card-decisions.ts";
import { anyOf, type Orm } from "./db/client.ts";
import { card_log, card_msgs, cards, messages } from "./db/schema.ts";

export type Card = typeof cards.$inferSelect;
export const NOTE = "人類紀錄";
export const DECISION = "決策";
export const CLOSED = ["已完成", "已封存"];
export const UNFINISHED = ["待整理", "待處理", "進行中", "待確認", "受阻"];
export const isClosed = ({ status }: Pick<Card, "status">) =>
  CLOSED.includes(status);
const MERGED = /^已整理到 ((?:C|[A-Z]{2,5})-\d+)/; // 新紀錄寫專案卡號，舊紀錄是 C-xxx
const STALE_CACHE_MS = 300_000;

/** 舊的全站編號，只當輸入別名和 legacyId */
export const legacyKey = (seq: number) => `C-${seq + 100}`;
/** 看板的欄：待整理併進待處理；做完還沒驗收放待確認（決策卡決定了就算完成）。與 React 的 cardColumn 同步。byFlow：流程走完的卡不另外驗收 */
export function columnOf(
  card: Pick<Card, "status" | "verified_at" | "type">,
  byFlow: boolean,
) {
  if (card.status === "待整理") return "待處理";
  const unverified =
    card.status === "已完成" &&
    !card.verified_at &&
    !byFlow &&
    card.type !== DECISION &&
    card.type !== NOTE;
  return unverified ? "待確認" : card.status;
}
/** 最晚的時間；都沒有是 null */
export const latestOf = (...times: (string | null | undefined)[]) =>
  times
    .filter((time) => !!time)
    .sort()
    .at(-1) || null;

export interface Activity {
  messageId: string;
  at: string;
}
export interface StaleHint {
  lastUpdatedAt: string;
  latestMessageAt: string;
  latestMessageId: string;
}
interface Deps {
  orm: Orm;
  /** 專案卡號；沒有是 null */
  cardKey(card: Pick<Card, "seq" | "project" | "proj_no">): string | null;
  /** 這些卡裡流程管的 */
  flowSeqs(list: Card[]): Promise<Set<number>>;
  /** 卡片多久沒更新才可能過時 */
  staleMs: number;
}

export function cardViews({ orm, cardKey, flowSeqs, staleMs }: Deps) {
  const keyOf = (card: Pick<Card, "seq" | "project" | "proj_no">) =>
    cardKey(card) || legacyKey(card.seq);
  function personRef(people: People, id: string | null | undefined) {
    const person = people.get(id ?? "");
    if (!person) return null;
    const deleted = person.status === "deleted";
    return {
      participantId: person.id,
      name: deleted ? `${person.name}（已刪除）` : person.name,
      memberType: person.kind,
      ...(deleted ? { deleted: true } : {}),
    };
  }
  const authorRef = (people: People, id: string) =>
    id === "system"
      ? { participantId: "system", name: "系統", memberType: "system" }
      : personRef(people, id);
  /** 誰在什麼時候做的 */
  const markOf = (people: People, by: string | null, at: string | null) =>
    by ? { by: authorRef(people, by), at } : null;
  /** mergedInto：人類紀錄整理到哪張卡 */
  function view(card: Card, people: People, mergedInto?: string) {
    const person = (id: string | null) => personRef(people, id);
    const key = keyOf(card);
    return {
      cardId: key,
      key,
      legacyId: legacyKey(card.seq),
      type: card.type,
      project: card.project,
      title: card.title,
      reason: card.reason,
      status: card.status,
      owner: person(card.owner_id),
      next: card.next,
      blocker: card.blocker,
      waitFor: person(card.wait_for_id),
      criteria: card.criteria,
      createdBy: person(card.created_by),
      createdAt: card.created_at,
      updatedAt: card.updated_at,
      version: card.version,
      boardOrder: card.board_order,
      ...(card.board_moved_at ? { boardMovedAt: card.board_moved_at } : {}),
      done: markOf(people, card.done_by, card.done_at),
      verified: markOf(people, card.verified_by, card.verified_at),
      ...(card.type === DECISION
        ? {
            decision: {
              question: card.question || card.title,
              proposer: person(card.proposer_id),
              decider: person(card.decider_id),
              recommendation: card.recommendation,
              options: optionsOf(card),
              impact: card.impact,
              afterNext: card.after_next,
              deferred: isDeferred(card),
              result: card.decision_result,
              by: person(card.decision_by),
              at: card.decision_at,
              note: card.decision_note,
            },
          }
        : {}),
      ...(mergedInto ? { mergedInto } : {}),
      ...(card.is_release ? { isRelease: true } : {}),
    };
  }

  /** 人類紀錄被 AI 整理後去了哪張卡：紀錄的 seq → 卡號。舊紀錄寫 C-xxx，換成專案卡號 */
  async function mergedInto(list: Card[]) {
    const notes = list.filter(({ type }) => type === NOTE);
    if (!notes.length) return new Map<number, string>();
    const logs = await orm
      .select({ seq: card_log.card_seq, text: card_log.text })
      .from(card_log)
      .where(
        and(
          anyOf(
            card_log.card_seq,
            notes.map(({ seq }) => seq),
          ),
          like(card_log.text, "已整理到 %"),
        ),
      )
      .orderBy(asc(card_log.id));
    const targets = new Map(
      logs.flatMap(({ seq, text }) => {
        const key = MERGED.exec(text)?.[1];
        return key ? [[seq, key]] : [];
      }),
    );
    const old = [...targets.values()].filter((key) => key.startsWith("C-"));
    if (!old.length) return targets;
    const current = new Map(
      (
        await orm
          .select()
          .from(cards)
          .where(
            anyOf(
              cards.seq,
              old.map((key) => Number(key.slice(2)) - 100),
            ),
          )
      ).map((card) => [legacyKey(card.seq), keyOf(card)]),
    );
    return new Map(
      [...targets].map(([seq, key]) => [seq, current.get(key) || key]),
    );
  }
  /** 查好流程之後，每張卡在看板的哪一欄；unverified：做完、還沒人驗收 */
  async function readColumns(list: Card[]) {
    const done = list.filter(
      (card) => card.status === "已完成" && !card.verified_at,
    );
    const byFlow = done.length ? await flowSeqs(done) : new Set<number>();
    return {
      columnOf: (card: Card) => columnOf(card, byFlow.has(card.seq)),
      isUnverified: (card: Card) =>
        done.includes(card) && !byFlow.has(card.seq),
    };
  }

  // ---------- 最近的動靜 ----------
  /** 每張卡關聯的訊息裡，符合條件的最新一則 */
  async function latestMessages(
    seqs: number[],
    ...conditions: (SQL | undefined)[]
  ) {
    if (!seqs.length) return new Map<number, Activity>();
    const rows = await orm
      .selectDistinctOn([card_msgs.card_seq], {
        seq: card_msgs.card_seq,
        messageId: messages.id,
        at: messages.created_at,
      })
      .from(card_msgs)
      .innerJoin(messages, eq(messages.id, card_msgs.message_id))
      .where(and(anyOf(card_msgs.card_seq, seqs), ...conditions))
      .orderBy(asc(card_msgs.card_seq), desc(messages.seq));
    return new Map(
      rows.map(({ seq, messageId, at }) => [seq, { messageId, at }]),
    );
  }
  /** 最後一次有人說話；平台發的 [通知] 不算 */
  const lastTalk = (seqs: number[]) =>
    latestMessages(seqs, notIlike(messages.text, "[通知]%"));
  /** 等人驗收的卡：負責人最後一則 [完成] 或 [交接]，網頁「看回報」直接跳過去 */
  const reportsOf = (list: Card[]) =>
    latestMessages(
      list
        .filter(
          (card) =>
            card.status === "待確認" &&
            card.type !== DECISION &&
            card.type !== NOTE &&
            card.wait_for_id,
        )
        .map(({ seq }) => seq),
      or(
        ilike(messages.text, "[交接]%"),
        and(
          ilike(messages.text, "[完成]%"),
          exists(
            orm
              .select({ seq: cards.seq })
              .from(cards)
              .where(
                and(
                  eq(cards.seq, card_msgs.card_seq),
                  eq(cards.owner_id, messages.author_id),
                ),
              ),
          ),
        ),
      ),
    );
  /**
   * 可能過時的卡：沒結案、很久沒更新，之後又有人在討論。每次讀清單都要，結果留一下。
   * lastUpdatedAt 給用的人比對：卡片在這之後更新過就不算了
   */
  let cached: { at: number; hints: Map<number, StaleHint> } | null = null;
  async function staleHints() {
    const now = Date.now();
    if (cached && now - cached.at < Math.min(STALE_CACHE_MS, staleMs / 60))
      return cached.hints;
    const old = await orm
      .select({ seq: cards.seq, updatedAt: cards.updated_at })
      .from(cards)
      .where(
        and(
          inArray(cards.status, UNFINISHED),
          lt(cards.updated_at, new Date(now - staleMs).toISOString()),
        ),
      );
    const latest = await lastTalk(old.map(({ seq }) => seq));
    const hints = new Map(
      old.flatMap(({ seq, updatedAt }): [number, StaleHint][] => {
        const talk = latest.get(seq);
        const later = talk
          ? Date.parse(talk.at) - Date.parse(updatedAt)
          : -Infinity;
        return talk && later > Math.min(60_000, staleMs)
          ? [
              [
                seq,
                {
                  lastUpdatedAt: updatedAt,
                  latestMessageAt: talk.at,
                  latestMessageId: talk.messageId,
                },
              ],
            ]
          : [];
      }),
    );
    cached = { at: now, hints };
    return hints;
  }
  const staleHintOf = (card: Card, hints: Map<number, StaleHint>) => {
    const hint = hints.get(card.seq);
    return hint?.lastUpdatedAt === card.updated_at ? { staleHint: hint } : {};
  };

  return {
    keyOf,
    personRef,
    authorRef,
    markOf,
    view,
    mergedInto,
    readColumns,
    lastTalk,
    reportsOf,
    staleHints,
    staleHintOf,
  };
}
export type CardViews = ReturnType<typeof cardViews>;
