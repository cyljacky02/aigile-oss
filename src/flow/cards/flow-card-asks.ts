// 一張卡的請示、同意紀錄，和送審、上傳的程式比較
import { and, desc, eq, ilike, isNotNull, or } from "drizzle-orm";
import { mentionsCard } from "./approval-asks.ts";
import type { Card } from "../../cards/card-view.ts";
import type { Orm } from "../../db/client.ts";
import {
  approvals,
  card_msgs,
  card_reviews,
  messages,
  review_change_sets,
} from "../../db/schema.ts";

const MAX_ASKS = 30;

/** 掛在這張卡上的，或寫了這張卡號的請示 */
function askQueries(orm: Orm, card: Card, key: string) {
  const isLinked = isNotNull(card_msgs.card_seq);
  const mentions = (text: string) => ilike(messages.text, `%${text}%`);
  const isAbout = or(
    isLinked,
    and(
      eq(messages.project, card.project),
      mentions("[需確認]"),
      mentions(key),
    ),
  );
  const onCard = and(
    eq(card_msgs.message_id, messages.id),
    eq(card_msgs.card_seq, card.seq),
  );
  return [
    orm
      .selectDistinct({
        message_id: approvals.message_id,
        action: approvals.action,
        repo: approvals.repo,
        target: approvals.target,
        participant_id: approvals.participant_id,
        at: approvals.at,
        text: messages.text,
        linked: card_msgs.card_seq,
      })
      .from(approvals)
      .innerJoin(messages, eq(messages.id, approvals.message_id))
      .leftJoin(card_msgs, onCard)
      .where(isAbout),
    orm
      .selectDistinct({
        id: messages.id,
        text: messages.text,
        author_id: messages.author_id,
        created_at: messages.created_at,
        seq: messages.seq,
        linked: card_msgs.card_seq,
      })
      .from(messages)
      .leftJoin(card_msgs, onCard)
      .where(and(mentions("[需確認]"), isAbout))
      .orderBy(desc(messages.seq))
      .limit(50),
  ] as const;
}
export async function readAsks(orm: Orm, card: Card, key: string) {
  const [recs, asks] = await Promise.all(askQueries(orm, card, key));
  const isMine = (row: { linked: number | null; text: string }) =>
    row.linked !== null || mentionsCard(key, row.text);
  return {
    recs: recs.filter(isMine),
    asks: asks.filter(isMine).slice(0, MAX_ASKS),
  };
}
/** 上傳過的程式比較，和送審紀錄（新的在前） */
export async function readUploads(orm: Orm, { seq }: Card) {
  const [sets, requests] = await Promise.all([
    orm
      .select({
        round_id: review_change_sets.round_id,
        version: review_change_sets.version,
        manifest: review_change_sets.manifest,
      })
      .from(review_change_sets)
      .where(eq(review_change_sets.card_seq, seq)),
    orm
      .selectDistinct({
        message_id: card_reviews.message_id,
        version: card_reviews.version,
        actor_id: card_reviews.actor_id,
        at: card_reviews.at,
      })
      .from(card_reviews)
      .where(
        and(eq(card_reviews.card_seq, seq), eq(card_reviews.ev, "request")),
      )
      .orderBy(desc(card_reviews.at)),
  ]);
  return { sets, requests };
}
