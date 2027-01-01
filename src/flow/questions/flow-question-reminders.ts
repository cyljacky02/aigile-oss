// 排程：流程寫了「沒人回答怎麼辦」的，1 天沒動提醒一次，2 天找負責人或先照建議做。沒人確認只會找負責人，不會自動鎖
import { eq, gt, inArray, not } from "drizzle-orm";
import type { Person } from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import type { Orm } from "../../db/client.ts";
import { card_step_events } from "../../db/schema.ts";
import type { FlowCardLoad } from "../cards/flow-card-load.ts";
import type { CardStep, TodoState } from "../flow-card-types.ts";
import { addEventIf, addLog, systemLog } from "../cards/flow-card-writes.ts";
import {
  isNewFlow,
  type LoadedFlow,
  type LoadedNewFlow,
  type Scope,
} from "../flow-loaded-types.ts";
import type { FlowQuestionNotices } from "./flow-question-notices.ts";
import type { FlowReminders } from "../cards/flow-reminders.ts";

const REMIND_MS = 24 * 3600_000;
const ESCALATE_MS = 48 * 3600_000;

interface Deps {
  orm: Orm;
  nowIso(): string;
  cardKey(card: Card): string;
  v2Projects(): Promise<string[]>;
  loadProjects(): Promise<unknown>;
  cardsWith: FlowReminders["cardsWith"];
  load: FlowCardLoad["load"];
  stepsOf(
    card: Card,
    ctx: Scope,
    loaded: LoadedFlow,
    me: Person | null,
  ): Promise<CardStep[]>;
  notices: FlowQuestionNotices;
}
export function flowQuestionReminders({
  orm,
  nowIso,
  cardKey,
  v2Projects,
  loadProjects,
  cardsWith,
  load,
  stepsOf,
  notices: { askNote, tellAsPlatform, doerOf, hasAnswered, escalate },
}: Deps) {
  async function remindOne(
    card: Card,
    { people, v2 }: LoadedNewFlow,
    { stepId, name }: CardStep,
    action: TodoState,
  ) {
    const current = action.rounds.at(-1);
    const { noAnswer, openId, id: actionId } = action;
    if (!current || !openId) return 0;
    const isAsk = current.kind === "ask";
    // 沒寫沒人答怎麼辦：一直等、不提醒
    const isHandled =
      noAnswer === "escalate" || (noAnswer === "assume" && isAsk);
    if (!isHandled) return 0;
    const about = Number(openId.slice(2));
    const place = { card, step: { id: stepId, name }, actionId };
    // 負責人再給一次的話，從那時重新算
    const retry = v2.events.findLast(
      ({ step_id, condition_id, ev }) =>
        step_id === stepId && condition_id === actionId && ev === "retry",
    );
    const since = retry && retry.at > current.at ? retry.at : current.at;
    const age = Date.now() - Date.parse(since);
    const event = {
      stepId,
      conditionId: actionId,
      round: about,
      by: "system",
    };
    const log = (text: string) =>
      addLog(orm, systemLog(card.seq, nowIso(), `流程「${name}」${text}`));

    if (age >= ESCALATE_MS) {
      if (noAnswer === "escalate") {
        const why = isAsk ? "noAnswer" : "noConfirm";
        return escalate({}, null, place, people, about, why);
      }
      const isAnswered = hasAnswered(
        place,
        about,
        inArray(card_step_events.ev, ["assume", "answer"]),
      );
      const added = await addEventIf(
        orm,
        card.seq,
        {
          ...event,
          ev: "assume",
          value: { to: about },
          reason: "2 天沒人回答，先照建議做",
          at: nowIso(),
        },
        not(isAnswered),
      ).returning();
      if (!added.length) return 0;
      await log("2 天沒人回答，先照建議做，標成假設");
      const doer = doerOf(people, card, current.by.participantId);
      await tellAsPlatform(
        {},
        people,
        card,
        doer ? [doer] : [],
        `[通知] ${cardKey(card)} 問題 2 天沒人回答，先照建議做；請看 card_get 的 next 整理重點，照建議的那幾點標 assumed。`,
        `flowqa_assume_${about}`,
        true,
      );
      return 1;
    }
    if (age < REMIND_MS) return 0;
    const isReminded = hasAnswered(
      place,
      about,
      eq(card_step_events.ev, "qaRemind"),
      gt(card_step_events.at, since),
    );
    const added = await addEventIf(
      orm,
      card.seq,
      { ...event, ev: "qaRemind", at: nowIso() },
      not(isReminded),
    ).returning();
    if (!added.length) return 0;
    const done = (isAsk ? current.answers : current.confirms) ?? [];
    const pool = (isAsk ? action.who : action.confirmers) ?? [];
    const waiting = pool
      .map(({ participantId }) => participantId)
      .filter((id) => !done.some(({ by }) => by.participantId === id));
    await log(`1 天沒人${isAsk ? "回答" : "確認"}，提醒一次`);
    await tellAsPlatform(
      {},
      people,
      card,
      waiting,
      askNote(
        card,
        `還在等你${isAsk ? "回答問題" : "確認"}`,
        card.reason,
        openId,
      ),
      `flowqa_remind_${about}_${since}`,
    );
    return 1;
  }

  async function remindQuestions() {
    const projects = await v2Projects();
    if (!projects.length) return 0;
    await loadProjects();
    let count = 0;
    for (const card of await cardsWith(projects, '%"actions":[{%'))
      try {
        const loaded = await load(card, {});
        if (!loaded.flow || !isNewFlow(loaded)) continue;
        for (const step of await stepsOf(card, {}, loaded, null))
          for (const action of step.actions ?? [])
            count += await remindOne(card, loaded, step, action);
      } catch (error) {
        console.error(
          "flow qa reminder failed:",
          card.seq,
          error instanceof Error ? error.message : error,
        );
      }
    return count;
  }
  return { remindQuestions };
}
