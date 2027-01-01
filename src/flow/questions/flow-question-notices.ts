// 先問問題、收件整理共用的：通知（只寫平台固定的句子，不帶題目和答案）、鎖版、時間到了找負責人
import { and, eq, gt, ilike, max, not, sql, type SQL } from "drizzle-orm";
import type { Db, People, Person } from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import { asStatement, type Orm, failureOf } from "../../db/client.ts";
import { card_msgs, card_step_events } from "../../db/schema.ts";
import type { StepEvent } from "../flow-card-types.ts";
import {
  addEventIf,
  addLogIf,
  hasEvent,
  isWritten,
  personLog,
  systemLog,
} from "../cards/flow-card-writes.ts";
import type { CardPeople, Scope } from "../flow-loaded-types.ts";
import { parseValue } from "../state/flow-progress.ts";
import type { FlowStepOpen } from "../cards/flow-step-open.ts";
import type { Step } from "../flow-types.ts";
import type { SendMessage, Sent } from "../../messages/message-send.ts";

const MAX_LINKED = 50;
const REASONS = {
  noAnswer: "問題 2 天沒人回答",
  noConfirm: "整理好的內容 2 天沒人確認",
  rounds: "說不對的次數用完了",
};
/** 哪張卡、哪一步、哪個做法 */
export interface QuestionPlace {
  card: Card;
  step: Pick<Step, "id" | "name">;
  actionId: string;
}

interface Deps extends Pick<CardPeople, "projectsOf"> {
  orm: Orm;
  db: Db;
  nowIso(): string;
  cardKey(card: Card): string;
  createMessage: SendMessage;
  leadsOf: FlowStepOpen["leadsOf"];
}
/** 人寫的字只取前面一小段、壓成一行，拿掉會被當成連結或標籤的寫法 */
const oneLine = (text: string, length: number) =>
  text
    .replace(/\/ask\/q_\d+/g, "")
    .replace(/[[\]「」]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, length);

export function flowQuestionNotices({
  orm,
  db,
  nowIso,
  cardKey,
  createMessage,
  leadsOf,
  projectsOf,
}: Deps) {
  /** 哪張卡、要看什麼、一句摘要，和回答頁的連結 */
  function askNote(
    card: Card,
    lead: string,
    summary: string,
    id: string | null,
    tail = "請開：",
  ) {
    const about = oneLine(summary, 50);
    return `[通知] ${cardKey(card)}「${oneLine(card.title, 30)}」${lead}${about ? `（${about}）` : ""}。${tail}/ask/${id}`;
  }
  /** 掛到那張卡上，卡片的訊息區看得到；滿了就略過 */
  async function linkToCard({ seq }: Card, { message }: Sent) {
    const id = message?.messageId;
    if (!id) return;
    const linked = await orm.$count(card_msgs, eq(card_msgs.card_seq, seq));
    if (linked < MAX_LINKED)
      await orm
        .insert(card_msgs)
        .values({ card_seq: seq, message_id: id })
        .onConflictDoNothing();
  }
  /** 沒送到不影響已經存好的。needsWork：要 AI 接著做，標成要回覆 */
  async function send(
    ctx: Scope,
    author: Person,
    card: Card,
    to: string[],
    text: string,
    requestId: string,
    needsWork: boolean,
  ) {
    await createMessage(
      ctx,
      author,
      {
        project: card.project,
        text,
        recipientIds: to,
        replyFrom: needsWork ? [to[0]] : [],
        requestId,
      },
      { systemNotice: true },
    ).then(
      (sent) => linkToCard(card, sent),
      (error: Error) =>
        console.error("flow qa notice failed:", failureOf(error)),
    );
  }
  async function tell(
    ctx: Scope,
    me: Person,
    card: Card,
    ids: (string | null)[],
    text: string,
    requestId: string,
    needsWork = false,
  ) {
    const to = [...new Set(ids)].filter(
      (id): id is string => !!id && id !== me.id,
    );
    if (to.length) await send(ctx, me, card, to, text, requestId, needsWork);
  }
  /** 平台自動發的：借卡片負責人的名義，不能是收件人自己；沒有合適的人就只記在卡上 */
  async function tellAsPlatform(
    ctx: Scope,
    people: People,
    card: Card,
    to: string[],
    text: string,
    requestId: string,
    needsWork = false,
  ) {
    const author = [card.owner_id, ...people.keys()]
      .map((id) => people.get(id ?? ""))
      .find(
        (person) =>
          person?.status === "active" &&
          person.kind !== "system" &&
          projectsOf(person).includes(card.project) &&
          !to.includes(person.id),
      );
    if (to.length && author)
      await send(
        ctx,
        author,
        card,
        to,
        `${text}\n（平台自動提醒）`,
        requestId,
        needsWork,
      );
  }
  /** 接著做的人：出題的 AI，不在了就卡片負責人 */
  function doerOf(people: People, card: Card, askedBy: string | undefined) {
    const asker = people.get(askedBy ?? "");
    return asker?.status === "active" && asker.kind === "ai"
      ? asker.id
      : card.owner_id;
  }

  // ---------- 鎖版 ----------
  /** 版本號照這張卡鎖過的次數往上加 */
  const nextVersion = async (seq: number) =>
    (await orm.$count(
      card_step_events,
      and(
        eq(card_step_events.card_seq, seq),
        eq(card_step_events.ev, "lock"),
        ilike(card_step_events.value, '%"version":%'),
      ),
    )) + 1;
  /** 鎖的是哪一則：收件草稿的文字，或整理的重點 */
  function lockedText({ ev, value }: Pick<StepEvent, "ev" | "value">) {
    const { text, points } = parseValue<{ text: string; points: object[] }>(
      value,
    );
    return ev === "draft" ? { text } : { points };
  }
  /** 這個做法、這一則已經有這幾種事件 */
  const hasAnswered = (
    { card, step, actionId }: QuestionPlace,
    about: number,
    ...conditions: (SQL | undefined)[]
  ) =>
    hasEvent(
      orm,
      card.seq,
      eq(card_step_events.step_id, step.id),
      eq(card_step_events.condition_id, actionId),
      eq(card_step_events.round, about),
      ...conditions,
    );

  /** 沒人答、沒人確認、次數用完：停在這一步，請負責人決定。me 沒有就是排程 */
  async function escalate(
    ctx: Scope,
    me: Person | null,
    place: QuestionPlace,
    people: People,
    about: number,
    why: keyof typeof REASONS,
  ) {
    const { card, step, actionId } = place;
    const at = nowIso();
    const event = {
      stepId: step.id,
      conditionId: actionId,
      ev: "escalate",
      by: me?.id ?? "system",
      at,
    };
    const lastRetry = orm
      .select({ seq: max(card_step_events.seq) })
      .from(card_step_events)
      .where(
        and(
          eq(card_step_events.card_seq, card.seq),
          eq(card_step_events.step_id, step.id),
          eq(card_step_events.condition_id, actionId),
          eq(card_step_events.ev, "retry"),
        ),
      );
    const text = `流程「${step.name}」${REASONS[why]}，找專案負責人決定`;
    const [saved] = await db.batch([
      asStatement(
        addEventIf(
          orm,
          card.seq,
          {
            ...event,
            round: about,
            value: { why, to: about },
            reason: REASONS[why],
          },
          not(
            hasAnswered(
              place,
              about,
              eq(card_step_events.ev, "escalate"),
              gt(card_step_events.seq, sql`coalesce((${lastRetry}), 0)`),
            ),
          ),
        ),
      ),
      asStatement(
        addLogIf(
          orm,
          me
            ? { ...personLog(card.seq, at, me, text), via: "網頁" }
            : systemLog(card.seq, at, text),
          isWritten(orm, card.seq, event),
        ),
      ),
    ]);
    if (!saved) return 0;
    await tellAsPlatform(
      ctx,
      people,
      card,
      await leadsOf(ctx, card.project),
      `[通知] ${cardKey(card)}「${step.name}」${REASONS[why]}，停在這一步，請打開卡片決定：再給一次、放行，或整張停掉。`,
      `flowqa_escalate_${card.seq}_${step.id}_${about}_${why}_${at}`,
    );
    return 1;
  }
  return {
    askNote,
    tell,
    tellAsPlatform,
    doerOf,
    nextVersion,
    lockedText,
    hasAnswered,
    escalate,
  };
}
export type FlowQuestionNotices = ReturnType<typeof flowQuestionNotices>;
