// 排程：太久沒動的提醒，AI 太久沒判就換一隻，太久沒選就改請人選
import { and, asc, desc, eq, gt, ilike, inArray, not, sql } from "drizzle-orm";
import type { People, Person } from "../../api.ts";
import { UNFINISHED, type Card } from "../../cards/card-view.ts";
import { anyOf, type Orm } from "../../db/client.ts";
import { card_flows, card_step_events, cards } from "../../db/schema.ts";
import type { FlowAdvance } from "./flow-advance.ts";
import type { FlowCardLoad } from "./flow-card-load.ts";
import type { CardStep } from "../flow-card-types.ts";
import { addEventIf, addLog, hasEvent, systemLog } from "./flow-card-writes.ts";
import { conditionsOf } from "../state/flow-conditions.ts";
import { JUDGE_WAIT_MS } from "../state/flow-judge-calls.ts";
import {
  isNewFlow,
  type LoadedFlow,
  type LoadedNewFlow,
  type NoFlow,
  type Scope,
} from "../flow-loaded-types.ts";
import { REMIND_MAX, type TimeoutState } from "../state/flow-progress.ts";
import { manualStatus } from "../state/flow-status.ts";
import type { FlowStepOpen } from "./flow-step-open.ts";
import type { SendMessage } from "../../messages/message-send.ts";

const MAX_CARDS = 200;
const HOURS = { "4h": 4, "12h": 12, "1d": 24, "3d": 72 };

/** 這些專案還沒結案的卡 */
export const isOpenIn = (projects: string[]) =>
  and(anyOf(cards.project, projects), inArray(cards.status, UNFINISHED));

interface Deps {
  orm: Orm;
  nowIso(): string;
  cardKey(card: Card): string;
  createMessage: SendMessage;
  projectsOf(person: Person): string[];
  v2Projects(): Promise<string[]>;
  /** 排程沒有經過登入，專案清單要自己載入 */
  loadProjects(): Promise<unknown>;
  load: FlowCardLoad["load"];
  stepsOf(
    card: Card,
    ctx: Scope,
    loaded: LoadedFlow | NoFlow | null,
    me: Person | null,
  ): Promise<CardStep[]>;
  advance: FlowAdvance["advance"];
  whoIds: FlowStepOpen["whoIds"];
}
export function flowReminders({
  orm,
  nowIso,
  cardKey,
  createMessage,
  projectsOf,
  v2Projects,
  loadProjects,
  load,
  stepsOf,
  advance,
  whoIds,
}: Deps) {
  /** 流程快照裡有這段文字、還沒結案的卡 */
  const cardsWith = async (projects: string[], text: string) =>
    (
      await orm
        .select({ card: cards })
        .from(card_flows)
        .innerJoin(cards, eq(cards.seq, card_flows.card_seq))
        .where(and(isOpenIn(projects), ilike(card_flows.snapshot, text)))
        .orderBy(desc(cards.seq))
        .limit(MAX_CARDS)
    ).map(({ card }) => card);
  /** 叫了 AI 來判、三十分鐘還沒判的 */
  async function lateJudging(projects: string[]) {
    const due = new Date(Date.parse(nowIso()) - JUDGE_WAIT_MS).toISOString();
    const state = sql`${card_flows.state}::json`;
    const isWaiting = sql`exists (
      select 1 from ${card_step_events} e
      where e.card_seq = ${cards.seq} and e.at <= ${due}
        and case when pg_input_is_valid(e.value, 'json') then e.value::json ->> 'to' end is not null
        and (e.ev = 'judgeDispatch' or (e.ev = 'ask'
          and (${state} ->> 'kind' = 'aiJudging' or ${state} ->> 'act' = 'noJudge')))
        and not exists (
          select 1 from ${card_step_events} newer
          where newer.card_seq = e.card_seq and newer.step_id = e.step_id
            and newer.condition_id = e.condition_id and newer.seq > e.seq
            and newer.ev in ('judgeDispatch', 'judge')))`;
    const rows = await orm
      .select({ card: cards })
      .from(card_flows)
      .innerJoin(cards, eq(cards.seq, card_flows.card_seq))
      .where(
        and(
          isOpenIn(projects),
          ilike(card_flows.snapshot, '%"type":"judge"%'),
          isWaiting,
        ),
      )
      .orderBy(asc(cards.seq))
      .limit(MAX_CARDS);
    return rows.map(({ card }) => card);
  }
  /** 一張卡出錯不影響其他張。人直接改過狀態的不動 */
  async function each(
    list: Card[],
    what: string,
    work: (
      card: Card,
      loaded: LoadedNewFlow,
      steps: CardStep[],
      ctx: Scope,
    ) => Promise<number>,
  ) {
    let count = 0;
    for (const card of list)
      try {
        const ctx: Scope = {};
        const loaded = await load(card, ctx);
        if (!loaded.flow || !isNewFlow(loaded)) continue;
        if (manualStatus(loaded.v2.events)) continue;
        const steps = await stepsOf(card, ctx, loaded, null);
        count += await work(card, loaded, steps, ctx);
      } catch (error) {
        console.error(
          `flow ${what} failed:`,
          card.seq,
          error instanceof Error ? error.message : error,
        );
      }
    return count;
  }
  /** 平台自動發的訊息也要有作者：借卡片負責人的名義，不能是收件人自己 */
  function authorOf({ project, owner_id }: Card, people: People, to: string[]) {
    const id = [owner_id, ...people.keys()].find((candidate) => {
      const person = people.get(candidate ?? "");
      return (
        person?.status === "active" &&
        projectsOf(person).includes(project) &&
        !to.includes(person.id)
      );
    });
    return people.get(id ?? "");
  }

  /** isSecond：提醒過還是沒動，找設定的第二個人，只找一次。沒有合適的作者就只記在卡上 */
  async function remind(
    card: Card,
    { people }: LoadedNewFlow,
    { stepId, name }: CardStep,
    timeout: TimeoutState,
    isSecond: boolean,
  ) {
    const { hours, after, then, notify, reminded, since } = timeout;
    const round = isSecond ? 1 : reminded + 1;
    const at = nowIso();
    const ev = isSecond ? "timeoutThen" : "timeout";
    const added = await addEventIf(
      orm,
      card.seq,
      { stepId, ev, round, by: "system", at },
      not(
        hasEvent(
          orm,
          card.seq,
          eq(card_step_events.step_id, stepId),
          eq(card_step_events.ev, ev),
          eq(card_step_events.round, round),
          gt(card_step_events.at, since),
        ),
      ),
    ).returning();
    if (!added.length) return 0;
    const to = await whoIds({}, card, isSecond ? then?.who : notify);
    const total =
      (hours || (after ? HOURS[after] : 0)) +
      (isSecond ? (then?.hours ?? 0) : 0);
    const waited = total % 24 ? `${total} 小時` : `${total / 24} 天`;
    const which = isSecond
      ? "提醒後還是沒動，找你處理"
      : `第 ${round} 次提醒，最多 ${REMIND_MAX} 次`;
    const line = `流程「${name}」超過 ${waited}沒有動靜（${which}）`;
    await addLog(orm, systemLog(card.seq, at, line));
    const author = authorOf(card, people, to);
    if (to.length && author)
      await createMessage(
        {},
        author,
        {
          project: card.project,
          text: `[通知] ${cardKey(card)} ${line}，請看一下。\n（平台自動提醒）`,
          recipientIds: to,
          replyFrom: [to[0]],
          requestId: `flowv2_${ev}_${card.seq}_${stepId}_${round}_${since}`,
        },
        { systemNotice: true },
      ).catch((error: Error) =>
        console.error("flow timeout notice failed:", error.message),
      );
    return 1;
  }

  /** 排程每 10 分鐘；沒有專案開新版流程就只多讀一次設定 */
  async function remindTimeouts() {
    const projects = await v2Projects();
    if (!projects.length) return 0;
    await loadProjects();
    const timed = await cardsWith(projects, '%"timeout":%');
    const judged = await each(
      await lateJudging(projects),
      "judge timeout",
      async (card, loaded, steps, ctx) => {
        const isDue = steps.some((step) =>
          conditionsOf(step, "judge").some(
            ({ open, judgeNext }) => open && judgeNext,
          ),
        );
        const { people } = loaded;
        const actor =
          people.get(card.owner_id ?? "") ?? authorOf(card, people, []);
        if (!isDue || !actor) return 0;
        await advance(card, loaded, steps, actor, ctx);
        return 1;
      },
    );
    // AI 直接選等太久就改請人
    const chosen = await each(
      await cardsWith(projects, '%"ai":{%'),
      "ai choose timeout",
      async (card, loaded, steps, ctx) => {
        const late = steps.flatMap(({ decision }) =>
          decision?.ai?.handoff?.why === "late" ? [decision] : [],
        );
        const to = late.flatMap(({ who }) =>
          who.map(({ participantId }) => participantId),
        );
        const author = authorOf(card, loaded.people, to);
        if (!late.length || !author) return 0;
        await advance(card, loaded, steps, author, ctx);
        return late.length;
      },
    );
    const reminded = await each(
      timed,
      "timeout",
      async (card, loaded, steps) => {
        let count = 0;
        for (const step of steps) {
          const { timeout } = step;
          if (timeout?.remindNow)
            count += await remind(card, loaded, step, timeout, false);
          if (timeout?.thenNow)
            count += await remind(card, loaded, step, timeout, true);
        }
        return count;
      },
    );
    return judged + chosen + reminded;
  }

  return { remindTimeouts, cardsWith };
}
export type FlowReminders = ReturnType<typeof flowReminders>;
