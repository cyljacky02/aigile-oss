// 誰正在做什麼：認領紀錄，和團隊狀態用的每人目前工作
import { and, asc, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { DECISION, NOTE, type Card } from "./card-view.ts";
import { anyOf, type Orm } from "../db/client.ts";
import { card_log, cards, projects } from "../db/schema.ts";

/** card_log.via。最新的一筆是認領＝那個人正在做；是交接＝交出去了，等接手的人接單 */
export const CLAIM_LOG = "認領";
const HANDOVER_LOG = "交接";
const MAX_DECISIONS = 30;
/** 能算「目前工作」的狀態，最急的在前面 */
const WORK: [status: string, state: string][] = [
  ["受阻", "blocked"],
  ["待確認", "waiting"],
  ["進行中", "working"],
  ["待處理", "todo"],
];
const STATUSES = WORK.map(([status]) => status);

const readClaims = (orm: Orm, seqs: number[]) =>
  orm
    .select()
    .from(card_log)
    .where(
      and(
        inArray(card_log.via, [CLAIM_LOG, HANDOVER_LOG]), // 跟 idx_card_log_claims 的條件一樣才用得到那個索引
        anyOf(card_log.card_seq, seqs),
      ),
    )
    .orderBy(asc(card_log.id));
/** 每張卡現在是誰在做；沒有人接過的不在裡面，交出去了是 null */
export async function claimsOf(orm: Orm, seqs: number[]) {
  const rows = seqs.length ? await readClaims(orm, seqs) : [];
  return new Map(
    rows.map(({ card_seq, via, by_id: by, at }) => [
      card_seq,
      via === CLAIM_LOG ? { by, at } : null,
    ]),
  );
}
/** 這張卡有沒有人接過單；後來交接出去也算開始了 */
export const everClaimed = async (orm: Orm, seq: number) =>
  (await readClaims(orm, [seq])).some(({ via }) => via === CLAIM_LOG);

type OpenCard = Pick<
  Card,
  "seq" | "owner_id" | "status" | "title" | "updated_at" | "project" | "proj_no"
>;
type KeyOf = (card: Pick<Card, "seq" | "project" | "proj_no">) => string;

/** 每位負責人的「目前工作」：最急的那張，和手上幾張。allow：只算看得到的 */
export function workFrom(
  open: OpenCard[],
  allow: (card: OpenCard) => boolean,
  keyOf: KeyOf,
) {
  const byOwner = Map.groupBy(open.filter(allow), ({ owner_id }) => owner_id);
  return new Map(
    [...byOwner].map(([owner, list]) => {
      const rank = (card: OpenCard) => STATUSES.indexOf(card.status);
      const best = list.reduce((a, b) => (rank(b) < rank(a) ? b : a));
      return [
        owner,
        {
          state: WORK[rank(best)][1],
          title: best.title,
          cardId: keyOf(best),
          at: best.updated_at,
          cardCount: list.length,
          source: "card",
        },
      ];
    }),
  );
}
const newestFirst = (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0);
/** 工作區裡沒結案的卡：每個人的目前工作，和在等決策者的決策卡 */
export async function teamCards(orm: Orm, keyOf: KeyOf, workspace = "default") {
  const rows = await orm
    .select()
    .from(cards)
    .where(
      and(
        ne(cards.type, NOTE),
        inArray(cards.status, STATUSES),
        or(
          inArray(
            cards.project,
            orm
              .select({ id: projects.id })
              .from(projects)
              .where(
                and(
                  eq(projects.workspace_id, workspace),
                  isNull(projects.deleted_at),
                ),
              ),
          ),
          workspace === "default" ? eq(cards.project, "") : undefined,
        ),
      ),
    );
  const open = rows
    .filter(({ owner_id }) => owner_id !== null)
    .sort((a, b) => newestFirst(a.updated_at, b.updated_at))
    .map(({ seq, owner_id, status, title, updated_at, project, proj_no }) => ({
      seq,
      owner_id,
      status,
      title,
      updated_at,
      project,
      proj_no,
    }));
  const decisions = rows
    .filter(
      (card) =>
        card.type === DECISION &&
        card.status === "待確認" &&
        card.decision_result === null &&
        (card.wait_for_id === null || card.wait_for_id === card.decider_id),
    )
    .sort((a, b) => newestFirst(a.created_at, b.created_at))
    .slice(0, MAX_DECISIONS)
    .map((card) => ({
      cardId: keyOf(card),
      title: card.question || card.title,
      createdAt: card.created_at,
      proposerId: card.proposer_id,
      deciderId: card.decider_id,
      project: card.project,
    }));
  return { work: workFrom(open, () => true, keyOf), open, decisions };
}
