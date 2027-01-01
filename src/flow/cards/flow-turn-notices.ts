// 流程叫人的通知：每一輪、每件事、每個人只發一次，發過的記在步驟事件（ask）
import { eq, gt, not } from "drizzle-orm";
import type { Card } from "../../cards/card-view.ts";
import type { Orm } from "../../db/client.ts";
import { card_step_events } from "../../db/schema.ts";
import type { FlowCardApproval } from "./flow-card-approval.ts";
import type { FlowCardLoad } from "./flow-card-load.ts";
import type { CardStep, CardViewer } from "../flow-card-types.ts";
import { addEventIf, hasEvent, requestIdOf } from "./flow-card-writes.ts";
import { conditionsOf } from "../state/flow-conditions.ts";
import { clean } from "../state/flow-guide-text.ts";
import { afterSteps } from "../state/flow-guide-todo.ts";
import type { CardPeople, LoadedNewFlow } from "../flow-loaded-types.ts";
import { resetsOf } from "../state/flow-progress.ts";
import type { NewStep, Step } from "../flow-types.ts";
import type { SendMessage } from "../../messages/message-send.ts";

/** 這一次重算共用的 */
export interface Turn {
  card: Card;
  loaded: LoadedNewFlow;
  /** 動手的人，不用通知他自己 */
  actor: CardViewer;
}
interface Notice {
  /** 同一輪同一種只發一次 */
  kind: string;
  ids: string[];
  /** 這一輪從哪個事件開始 */
  since: number;
  text(): string;
  /** 用誰的名義發 */
  by?: string | null;
}

/** 這一輪從哪個事件開始：上次退回、換版作廢 */
export const sinceOf = ({ v2 }: LoadedNewFlow, step: Step) =>
  resetsOf(v2.events).seq.get(step.id) || 0;

interface Deps extends Pick<CardPeople, "projectsOf" | "roIn"> {
  orm: Orm;
  nowIso(): string;
  cardKey(card: Card): string;
  createMessage: SendMessage;
  readEvents: FlowCardLoad["readEvents"];
  stepApproval: FlowCardApproval["stepApproval"];
}
export function flowTurnNotices({
  orm,
  nowIso,
  cardKey,
  createMessage,
  readEvents,
  stepApproval,
  projectsOf,
  roIn,
}: Deps) {
  const reload = async ({ card, loaded }: Turn) => {
    loaded.v2.events = await readEvents(card.seq);
  };
  /** 這一輪已經問過他這件事 */
  const isAsked = (
    { card }: Turn,
    step: Step,
    kind: string,
    value: string,
    since: number,
  ) =>
    hasEvent(
      orm,
      card.seq,
      eq(card_step_events.step_id, step.id),
      eq(card_step_events.condition_id, kind),
      eq(card_step_events.ev, "ask"),
      eq(card_step_events.value, value),
      gt(card_step_events.seq, since),
    );

  /** 訊息發成功才記「已通知」；中途斷掉下次再發，requestId 固定所以不會有兩則 */
  async function notifyOnce(turn: Turn, step: Step, notice: Notice) {
    const { card, loaded, actor } = turn;
    const { kind, ids, since, text, by } = notice;
    const { events } = loaded.v2;
    const valueOf = (id: string) => JSON.stringify({ to: id });
    const waiting = ids.filter(
      (id) =>
        !events.some(
          (event) =>
            event.step_id === step.id &&
            event.condition_id === kind &&
            event.ev === "ask" &&
            event.value === valueOf(id) &&
            event.seq > since,
        ),
    );
    if (!waiting.length) return;
    const recipients = waiting.filter((id) => id !== actor?.id);
    if (recipients.length) {
      // 作者不能是收件人自己
      const mayWrite = (id: string | null | undefined): id is string => {
        const person = loaded.people.get(id ?? "");
        return (
          person?.status === "active" &&
          ["ai", "human"].includes(person.kind) &&
          projectsOf(person).includes(card.project) &&
          !roIn(person, card.project) &&
          !recipients.includes(person.id)
        );
      };
      const author = [
        by,
        actor?.id,
        card.owner_id,
        ...loaded.people.keys(),
      ].find(mayWrite);
      if (!author) return;
      try {
        await createMessage(
          {},
          loaded.people.get(author)!,
          {
            project: card.project,
            text: `${text()}\n（平台自動發）`,
            recipientIds: recipients,
            replyFrom: [recipients[0]],
            requestId: requestIdOf(
              "flowdoer",
              card.seq,
              step.id,
              kind,
              since,
              recipients[0],
            ),
          },
          { systemNotice: true },
        );
      } catch (error) {
        const { code, message } = error as { code?: string; message?: string };
        // 同一則發過了，只是還沒記
        if (code !== "IDEMPOTENCY_CONFLICT") {
          console.error(
            "流程通知沒發成功，下次再發",
            card.seq,
            step.id,
            code || message,
          );
          return;
        }
      }
    }
    for (const id of waiting) {
      const value = valueOf(id);
      await addEventIf(
        orm,
        card.seq,
        {
          stepId: step.id,
          conditionId: kind,
          ev: "ask",
          value,
          by: "system",
          at: nowIso(),
        },
        not(isAsked(turn, step, kind, value, since)),
      );
    }
    await reload(turn);
  }
  /** 人按了同意：叫做的人接著做，寫明版本和還缺哪幾項。同一版只叫一次 */
  async function notifyApproved(
    turn: Turn,
    step: NewStep,
    current: CardStep,
    ids: string[],
  ) {
    const { card, loaded } = turn;
    const protection = conditionsOf(current, "protect").find(
      ({ approval }) => approval?.done,
    );
    if (!protection) return;
    const sha = stepApproval(card, loaded, step)?.sha || protection.sha || "";
    await notifyOnce(turn, step, {
      kind: `agreed:${sha}`.slice(0, 32),
      ids,
      since: sinceOf(loaded, step),
      text: () =>
        `[通知] ${cardKey(card)}「${clean(step.name)}」人已按同意${sha ? `版本 ${sha}` : ""}。\n${afterSteps(current, cardKey(card))}`,
    });
  }

  return { reload, isAsked, notifyOnce, notifyApproved };
}
export type FlowTurnNotices = ReturnType<typeof flowTurnNotices>;
