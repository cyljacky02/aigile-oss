// 回答頁（/ask/q_…）的 API：看題目、先存著、回答、確認、說不對。只給這個需求和題目，不帶卡號和流程
import { and, eq, inArray, not } from "drizzle-orm";
import { Hono } from "hono";
import {
  invalid,
  type ApiEnv,
  type Db,
  type Person,
  type ReadJson,
} from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import { asStatement, type Orm } from "../../db/client.ts";
import { card_step_events } from "../../db/schema.ts";
import {
  addEvent,
  addEventIf,
  addLogIf,
  isWritten,
  personLog,
} from "../cards/flow-card-writes.ts";
import type {
  LoadedFlow,
  Scope,
  WorkflowOptions,
  WorkflowView,
} from "../flow-loaded-types.ts";
import type { FlowQuestionConfirm } from "./flow-question-confirm.ts";
import {
  closed,
  isAbout,
  isMine,
  questionsOf,
  type Entry,
  type FlowQuestionEntry,
} from "./flow-question-entry.ts";
import type { FlowQuestionNotices } from "./flow-question-notices.ts";
import { cleanAnswers } from "./flow-questions-input.ts";
import { readText } from "../cards/flow-step-open.ts";

const MAX_FIX = 1000;

interface Deps {
  orm: Orm;
  db: Db;
  readJson: ReadJson;
  nowIso(): string;
  cardKey(card: Card): string;
  after(
    card: Card,
    ctx: Scope,
    me: Person,
    previous: LoadedFlow,
    options: WorkflowOptions,
  ): Promise<WorkflowView>;
  entries: FlowQuestionEntry;
  confirming: FlowQuestionConfirm;
  notices: Pick<
    FlowQuestionNotices,
    "tell" | "doerOf" | "hasAnswered" | "escalate"
  >;
}
export function flowQuestionPage({
  orm,
  db,
  readJson,
  nowIso,
  cardKey,
  after,
  entries: { withSteps, entryOf, draftOf, view, open },
  confirming: { confirm, lock },
  notices: { tell, doerOf, hasAnswered, escalate },
}: Deps) {
  const PAGE = "/api/flow-qa/:id";
  const routes = new Hono<ApiEnv>()
    .get(PAGE, async (c) => {
      const me = c.get("me");
      const entry = await entryOf(c.req.param("id"), me, c.get("ctx"));
      return c.json(await view(entry, me));
    })
    .put(`${PAGE}/draft`, async (c) => {
      const me = c.get("me");
      const body = (await readJson(c.req.raw)) ?? {};
      const entry = await open(
        c.req.param("id"),
        me,
        c.get("ctx"),
        "canAnswer",
      );
      const { event, card, step, actionId } = entry;
      const items = cleanAnswers(body.answers, questionsOf(event), true);
      const value = { to: event.seq, items };
      const old = await draftOf(entry, me);
      if (old)
        await orm
          .update(card_step_events)
          .set({ value: JSON.stringify(value), at: nowIso() })
          .where(eq(card_step_events.seq, old.seq));
      else
        await addEvent(orm, card.seq, {
          stepId: step.id,
          conditionId: actionId,
          ev: "qdraft",
          round: event.seq,
          value,
          by: me.id,
          at: nowIso(),
        });
      return c.json({ saved: true });
    })
    .post(`${PAGE}/answer`, async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const id = c.req.param("id");
      const body = (await readJson(c.req.raw)) ?? {};
      const entry = await open(id, me, ctx, "canAnswer");
      const { event, card, step, actionId, setting } = entry;
      const items = cleanAnswers(body.answers, questionsOf(event));
      const at = nowIso();
      const about = event.seq;
      // 同一人只收一份；「其中一位」只收第一份
      const isEveryone = setting.type === "ask" && setting.mode === "all";
      const isAnswered = hasAnswered(
        entry,
        about,
        eq(card_step_events.ev, "answer"),
        isEveryone ? eq(card_step_events.by_id, me.id) : undefined,
      );
      const text = `流程「${step.name}」回答了第 ${event.round} 輪的問題`;
      const [saved] = await db.batch([
        asStatement(
          addEventIf(
            orm,
            card.seq,
            {
              stepId: step.id,
              conditionId: actionId,
              ev: "answer",
              round: about,
              value: { to: about, items },
              by: me.id,
              at,
            },
            not(isAnswered),
          ),
        ),
        asStatement(
          orm
            .delete(card_step_events)
            .where(and(...isAbout(event), isMine("qdraft", me))),
        ),
        asStatement(
          addLogIf(
            orm,
            personLog(card.seq, at, me, text),
            hasAnswered(entry, about, isMine("answer", me)),
          ),
        ),
      ]);
      if (!saved) throw closed("這一則已經有人答了");
      const now = await entryOf(id, me, ctx);
      if (now.action.state !== "waiting")
        await tell(
          ctx,
          me,
          now.card,
          [doerOf(now.loaded.people, now.card, now.event.by_id)],
          `[通知] ${cardKey(now.card)} 第 ${now.event.round} 輪的問題答好了，請看 card_get 的 next 接著做。`,
          `flowqa_answered_${about}`,
          true,
        );
      return c.json(await view(now, me));
    })
    .post(`${PAGE}/confirm`, async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const id = c.req.param("id");
      const entry = await open(id, me, ctx, "canConfirm");
      const isLocked = await confirm(me, entry);
      const advance = async (from: Entry) => {
        const { card, loaded } = from;
        const options = { stepsOnly: true };
        const { steps = [] } = await after(card, ctx, me, loaded, options);
        return withSteps(from, steps);
      };
      let now = isLocked
        ? await advance(entry)
        : await entryOf(id, me, ctx, entry.loaded);
      if (!isLocked && now.action.state === "confirming") {
        const by = (now.round?.confirms ?? []).map(
          (vote) => vote.onBehalf || vote.by.participantId,
        );
        if (now.action.confirmOwners.every((owner) => by.includes(owner))) {
          await lock(me, now, by);
          now = await advance(now);
        }
      }
      const { event, card, loaded, action, current } = now;
      if (action.state === "done" && current.status !== "done")
        await tell(
          ctx,
          me,
          card,
          [doerOf(loaded.people, card, event.by_id)],
          `[通知] ${cardKey(card)} ${event.ev === "draft" ? "收件草稿" : "整理的重點"}確認好了，請看 card_get 的 next 接著做。`,
          `flowqa_locked_${event.seq}`,
          true,
        );
      return c.json(await view(now, me));
    })
    .post(`${PAGE}/fix`, async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const id = c.req.param("id");
      const reason = readText((await readJson(c.req.raw))?.reason, MAX_FIX);
      const entry = await open(id, me, ctx, "canConfirm");
      if (!reason) throw invalid("哪裡不對要寫（reason）");
      const { event, card, step, actionId } = entry;
      const at = nowIso();
      const about = event.seq;
      const fixed = {
        stepId: step.id,
        conditionId: actionId,
        ev: "fix",
        by: me.id,
        at,
      };
      const text = `流程「${step.name}」說整理得不對：${reason}`;
      const [saved] = await db.batch([
        asStatement(
          addEventIf(
            orm,
            card.seq,
            { ...fixed, round: about, value: { to: about }, reason },
            not(
              hasAnswered(
                entry,
                about,
                inArray(card_step_events.ev, ["fix", "lock"]),
              ),
            ),
          ),
        ),
        asStatement(
          addLogIf(
            orm,
            personLog(card.seq, at, me, text),
            isWritten(orm, card.seq, fixed),
          ),
        ),
      ]);
      if (!saved) throw closed("已經有人說不對，或已經確認好了");
      const now = await entryOf(id, me, ctx);
      const { maxRounds, roundsUsed } = now.action;
      const { people } = now.loaded;
      if (maxRounds !== null && roundsUsed > maxRounds)
        await escalate(ctx, me, now, people, about, "rounds");
      else
        await tell(
          ctx,
          me,
          now.card,
          [doerOf(people, now.card, now.event.by_id)],
          `[通知] ${cardKey(now.card)} 有人說整理得不對，意見在卡上（card_get 的 actions），請改好再送。`,
          `flowqa_fix_${about}`,
          true,
        );
      return c.json(await view(await entryOf(id, me, ctx), me));
    });
  return { routes };
}
