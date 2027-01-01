// 流程走完之後：負責人回到開卡的人，或請人選母卡
import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { People, Person } from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import type { Orm } from "../../db/client.ts";
import { card_msgs, card_step_events, cards } from "../../db/schema.ts";
import { addLog, FLOW_STEP, hasEvent, systemLog } from "./flow-card-writes.ts";
import type { CardPeople, LoadedNewFlow, Scope } from "../flow-loaded-types.ts";
import type { SendMessage } from "../../messages/message-send.ts";

interface Deps extends Pick<CardPeople, "projectsOf"> {
  orm: Orm;
  cardKey(card: Card): string;
  createMessage: SendMessage;
  /** 母卡已經選好了，把請人選的那則收掉 */
  resolveParentPrompt(card: Card): Promise<unknown>;
}
export function flowCardFinish({
  orm,
  cardKey,
  createMessage,
  resolveParentPrompt,
  projectsOf,
}: Deps) {
  /** 流程走完，負責人回到開卡的人 */
  async function returnToCreator(card: Card, people: People, at: string) {
    const { seq, project, created_by: creator, owner_id: owner } = card;
    const person = people.get(creator);
    if (!creator || creator === owner || person?.status !== "active") return;
    if (!projectsOf(person).includes(project)) return;
    const changed = await orm
      .update(cards)
      .set({ owner_id: creator })
      .where(
        and(
          eq(cards.seq, seq),
          sql`coalesce(${cards.owner_id}, '') = ${owner || ""}`,
        ),
      )
      .returning();
    if (!changed.length) return;
    const text = `流程走完，負責人回到 ${person.name || "?"}`;
    await addLog(orm, systemLog(seq, at, text));
    card.owner_id = creator;
  }
  /** 流程走完，請人選母卡或先不放 */
  async function askParent(
    ctx: Scope,
    me: Person | null,
    card: Card,
    { people, flow }: LoadedNewFlow,
    leads: string[],
  ) {
    const to = me?.kind === "human" ? me.id : leads[0];
    const actor =
      me ?? people.get(card.owner_id ?? "") ?? people.get(card.created_by);
    if (!to || !actor) return;
    const { message } = await createMessage(
      ctx,
      actor,
      {
        project: card.project,
        cardId: cardKey(card),
        text: `[需確認] ${cardKey(card)} 的流程走完，請在卡上選母卡或先不放。`,
        recipientIds: [to],
        replyFrom: [to],
        requestId: `flow_parent_${card.seq}_${flow.id}`,
      },
      { systemNotice: true, allowSelfRecipient: true },
    );
    if (!message?.messageId) return;
    await orm
      .insert(card_msgs)
      .values({ card_seq: card.seq, message_id: message.messageId })
      .onConflictDoNothing();
    // 發的時候剛好有人選好了
    const [picked] = await orm
      .select({ seq: cards.seq })
      .from(cards)
      .where(
        and(
          eq(cards.seq, card.seq),
          sql`(${isNotNull(cards.parent_seq)} or ${hasEvent(
            orm,
            card.seq,
            eq(card_step_events.step_id, FLOW_STEP),
            eq(card_step_events.ev, "parentPicked"),
          )})`,
        ),
      );
    if (picked) await resolveParentPrompt(card);
  }

  return { returnToCreator, askParent };
}
export type FlowCardFinish = ReturnType<typeof flowCardFinish>;
