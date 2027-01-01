// 收件匣「要你處理」裡流程的三種：等我回答或確認的、提醒三次還沒動的、代理別人（或別人代理我）處理的
import { and, desc, eq, exists, inArray, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { ApiEnv, People, Person } from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import type { Orm } from "../../db/client.ts";
import { card_flows, card_step_events, cards } from "../../db/schema.ts";
import type { CardStep } from "../flow-card-types.ts";
import { escapeLike } from "./flow-card-writes.ts";
import { conditionsOf } from "../state/flow-conditions.ts";
import { delegationPrincipals } from "./flow-delegation-rows.ts";
import type { Scope } from "../flow-loaded-types.ts";
import { REMIND_MAX } from "../state/flow-progress.ts";
import { OPENERS } from "../questions/flow-questions-state.ts";
import { isOpenIn } from "./flow-reminders.ts";
import type { FlowStepOpen } from "./flow-step-open.ts";

const MAX_QUESTIONS = 100;

interface Deps {
  orm: Orm;
  cardKey(card: Card): string;
  peopleMap(ctx: Scope): Promise<People>;
  projectsOf: {
    (person: Person): string[];
    /** 自己加入的，不含管理員看得到的 */
    joined(person: Person): string[];
  };
  roIn(person: Person, project: string): boolean;
  v2Projects(): Promise<string[]>;
  stepsOf(
    card: Card,
    ctx: Scope,
    loaded: null,
    me: Person,
  ): Promise<CardStep[]>;
  whoIds: FlowStepOpen["whoIds"];
}
export function flowWaiting({
  orm,
  cardKey,
  peopleMap,
  projectsOf,
  roIn,
  v2Projects,
  stepsOf,
  whoIds,
}: Deps) {
  const joinedNew = async (me: Person) =>
    (await v2Projects()).filter((project) =>
      projectsOf.joined(me).includes(project),
    );
  /** 提醒三次還沒動、找的人是我的步驟 */
  async function overdue(ctx: Scope, me: Person) {
    const projects = await joinedNew(me);
    if (!projects.length) return [];
    const list = await orm
      .select()
      .from(cards)
      .where(
        and(
          isOpenIn(projects),
          exists(
            orm
              .select({ seq: card_step_events.seq })
              .from(card_step_events)
              .where(
                and(
                  eq(card_step_events.card_seq, cards.seq),
                  eq(card_step_events.ev, "timeout"),
                  eq(card_step_events.round, REMIND_MAX),
                ),
              ),
          ),
        ),
      )
      .orderBy(desc(cards.seq))
      .limit(50);
    const items = [];
    for (const card of list)
      for (const { stepId, name, timeout } of await stepsOf(
        card,
        ctx,
        null,
        me,
      )) {
        if (!timeout?.red) continue;
        if (!(await whoIds(ctx, card, timeout.notify)).includes(me.id))
          continue;
        items.push({
          cardId: cardKey(card),
          title: card.title,
          project: card.project,
          stepId,
          name,
          timeout,
        });
      }
    return items;
  }
  /** 我代理別人、或別人代理我的：現在輪到的同意和決策點 */
  async function delegated(ctx: Scope, me: Person) {
    if (me.kind !== "human") return [];
    const projects = (await joinedNew(me)).filter(
      (project) => !roIn(me, project),
    );
    if (!projects.length) return [];
    const principals = await delegationPrincipals(orm, ctx, me.id, Date.now());
    if (!principals.length) return [];
    const isWaiting = [...new Set([me.id, ...principals])].map(
      (id) =>
        sql`${card_flows.state} ilike ${`%"${escapeLike(id)}"%`} escape '!'`,
    );
    const list = await orm
      .select({ card: cards })
      .from(card_flows)
      .innerJoin(cards, eq(cards.seq, card_flows.card_seq))
      .where(and(isOpenIn(projects), or(...isWaiting)))
      .orderBy(desc(cards.seq))
      .limit(40);
    const people = await peopleMap(ctx);
    const items = [];
    for (const { card } of list)
      for (const step of await stepsOf(card, ctx, null, me)) {
        const { decision } = step;
        const waiting = [
          ...conditionsOf(step, "approve", "protect")
            .filter(({ canDecide }) => canDecide)
            .map(({ id, type, delegates }) => ({ id, type, delegates })),
          ...(decision?.canChoose && !decision.chosen
            ? [
                {
                  id: "choose",
                  type: "decision",
                  delegates: decision.delegates,
                },
              ]
            : []),
        ];
        for (const { id, type, delegates } of waiting) {
          const seat = delegates?.find(
            ({ delegationId, actorId, ownerId }) =>
              delegationId && (actorId === me.id || ownerId === me.id),
          );
          if (!seat) continue;
          items.push({
            cardId: cardKey(card),
            title: card.title,
            project: card.project,
            stepId: step.stepId,
            actionId: id,
            protected: type === "protect",
            ...(seat.actorId === me.id
              ? { owner: people.get(seat.ownerId)?.name }
              : { delegate: people.get(seat.actorId)?.name }),
          });
        }
      }
    return items;
  }
  /** 等我回答、確認，或（專案負責人）等我決定的 */
  async function questions(ctx: Scope, me: Person) {
    if (me.kind !== "human") return [];
    const projects = await joinedNew(me);
    if (!projects.length) return [];
    const asked = orm
      .select({ seq: card_step_events.card_seq })
      .from(card_step_events)
      .where(inArray(card_step_events.ev, [...OPENERS]));
    const list = await orm
      .select()
      .from(cards)
      .where(and(isOpenIn(projects), inArray(cards.seq, asked)))
      .orderBy(desc(cards.seq))
      .limit(MAX_QUESTIONS);
    const items = [];
    for (const card of list)
      for (const { stepId, actions = [] } of await stepsOf(card, ctx, null, me))
        for (const action of actions) {
          const last = action.rounds.at(-1);
          const base = {
            project: card.project,
            title: card.title,
            askedBy: last?.by ?? null,
            round: last?.round,
            maxRounds: action.maxRounds,
            at: last?.at,
          };
          const place = { cardId: cardKey(card), stepId, actionId: action.id };
          const questions = last?.questions;
          if (action.canAnswer || action.canConfirm)
            items.push({
              id: action.openId,
              kind: last?.kind,
              ...base,
              ...place,
              ...(questions ? { count: questions.length, questions } : {}),
            });
          else if (action.canEscalate)
            items.push({
              id: last?.id ?? null,
              kind: "escalated",
              ...base,
              why: action.escalated,
              ...place,
            });
        }
    return items;
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/flow-qa", async (c) =>
      c.json({ items: await questions(c.get("ctx"), c.get("me")) }),
    )
    .get("/api/flow-v2/overdue", async (c) =>
      c.json({ items: await overdue(c.get("ctx"), c.get("me")) }),
    )
    .get("/api/flow-v2/delegated", async (c) =>
      c.json({ items: await delegated(c.get("ctx"), c.get("me")) }),
    );
  return { routes, questions, overdue, delegated };
}
export type FlowWaiting = ReturnType<typeof flowWaiting>;
