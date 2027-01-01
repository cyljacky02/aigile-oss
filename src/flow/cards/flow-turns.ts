// 輪到誰：卡片重算時，還沒人做的由平台挑，只叫醒那一位，卡片負責人跟著轉。每一輪每件事只通知一次
import { eq, gt, not, sql } from "drizzle-orm";
import type { Person } from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import type { Orm } from "../../db/client.ts";
import { card_step_events, cards } from "../../db/schema.ts";
import {
  DAY_MS,
  isDoable,
  isGiven,
  rolesOf,
  type Doer,
  type FlowAssignPeople,
} from "./flow-assign-people.ts";
import type { CardStep } from "../flow-card-types.ts";
import { addEventIf, addLog, hasEvent, systemLog } from "./flow-card-writes.ts";
import { clean } from "../state/flow-guide-text.ts";
import { turnText } from "../state/flow-guide-todo.ts";
import type { CardPeople, LoadedNewFlow, Scope } from "../flow-loaded-types.ts";
import { resetsOf } from "../state/flow-progress.ts";
import { isDecision, isV2 } from "../flow-rules.ts";
import { withSkillInstallation } from "../flow-skills.ts";
import {
  sinceOf,
  type FlowTurnNotices,
  type Turn,
} from "./flow-turn-notices.ts";
import type { NewStep } from "../flow-types.ts";

/** 第一步也叫醒是這時開始的，更早開的卡不補叫 */
const FIRST_WAKE_SINCE = Date.parse("2026-12-03T19:56:00+08:00");
const CLOSED = ["已封存", "已完成"];
const NOBODY = "（或 Token 過期）";

/** 卡片重算時補上的 */
export type TurnStep = CardStep & {
  doer?: { offline?: true; at?: string; reason?: string };
  /** 「輪到你做」已經叫醒他，flow-outside.ts 的開始通知不再發 */
  doerWoken?: true;
};
/** system：排程或自動步驟觸發的，me 只是借名，不算他看過 */
export type TurnScope = Scope & { system?: boolean };

interface Deps extends Pick<CardPeople, "isManager"> {
  orm: Orm;
  nowIso(): string;
  cardKey(card: Card): string;
  notices: FlowTurnNotices;
  people: Pick<
    FlowAssignPeople,
    | "poolOf"
    | "unreachableText"
    | "isPickable"
    | "isOnlineNow"
    | "doerOf"
    | "candidatesOf"
    | "suggest"
  >;
}
export function flowTurns({
  orm,
  nowIso,
  cardKey,
  notices,
  isManager,
  people: {
    poolOf,
    unreachableText,
    isPickable,
    isOnlineNow,
    doerOf,
    candidatesOf,
    suggest,
  },
}: Deps) {
  const { reload, isAsked, notifyOnce, notifyApproved } = notices;

  /** 平台挑一位。同時重算也只挑一次；沒有人在線就請負責人指定 */
  async function pickDoer(
    turn: Turn,
    step: NewStep,
    since: number,
  ): Promise<Doer | null> {
    const { card, loaded } = turn;
    const list = await candidatesOf(card, loaded, step);
    const { best, why } = await suggest(card, loaded, step, list);
    if (!best) {
      const { leads } = loaded.v2who;
      if (leads.length)
        await notifyOnce(turn, step, {
          kind: "nobody",
          ids: leads,
          since,
          text: () =>
            `[通知] ${cardKey(card)}「${clean(step.name)}」輪到 ${clean(rolesOf(step).join("、"))}，但目前沒有人在線可自動指派，請你打開卡片指定一位。${unreachableText(card, loaded, step)}`,
        });
      return null;
    }
    const last = loaded.v2.events.at(-1)?.seq || 0;
    const added = await addEventIf(
      orm,
      card.seq,
      {
        stepId: step.id,
        ev: "assign",
        value: { to: best.participantId, how: why ? "mine" : "auto" },
        by: "system",
        at: nowIso(),
      },
      not(
        hasEvent(
          orm,
          card.seq,
          eq(card_step_events.step_id, step.id),
          eq(card_step_events.ev, "assign"),
          gt(card_step_events.seq, last),
        ),
      ),
    ).returning();
    if (added.length)
      await addLog(
        orm,
        systemLog(
          card.seq,
          nowIso(),
          `流程「${step.name}」平台挑 ${best.name}${why ? `（${why}）` : ""}`.slice(
            0,
            500,
          ),
        ),
      );
    await reload(turn);
    return doerOf(card, loaded, step);
  }
  /** 卡片負責人轉給輪到的人。每一步每一輪只轉一次，同時做的幾步不會來回搶 */
  async function passOwner(
    turn: Turn,
    step: NewStep,
    id: string,
    since: number,
  ) {
    const { card, loaded } = turn;
    const person = loaded.people.get(id);
    if (card.owner_id === id || person?.status !== "active") return;
    const value = JSON.stringify({ to: id });
    const at = nowIso();
    const added = await addEventIf(
      orm,
      card.seq,
      {
        stepId: step.id,
        conditionId: "owner",
        ev: "ask",
        value,
        reason: card.owner_id || null, // 轉之前的負責人
        by: "system",
        at,
      },
      not(isAsked(turn, step, "owner", value, since)),
    ).returning();
    if (!added.length) return;
    await orm
      .update(cards)
      .set({ owner_id: id, updated_at: at, version: sql`${cards.version} + 1` })
      .where(eq(cards.seq, card.seq));
    await addLog(
      orm,
      systemLog(
        card.seq,
        nowIso(),
        `流程轉給 ${person.name || "?"}（輪到「${clean(step.name)}」）`,
      ),
    );
    Object.assign(card, {
      owner_id: id,
      updated_at: at,
      version: card.version + 1,
    });
    await reload(turn);
  }

  const reasonOf = ({ people }: LoadedNewFlow, doer: Doer) => {
    const name = (fallback: string) =>
      people.get(doer.byId ?? "")?.name || fallback;
    switch (doer.how) {
      case "picked":
        return `，${name("前一步")} 指定的`;
      case "default":
        return "，前一步沒挑、平台預設";
      case "auto":
        return "，平台挑的";
      case "mine":
        return "，這張卡是你負責的";
      case "reassign":
        return `，${name("?")} 改給你${doer.reason ? `：${clean(doer.reason, 120)}` : ""}`;
      case "again":
        return "，退回重做";
      default:
        return "";
    }
  };
  /** 叫醒輪到的人，告訴他怎麼做 */
  async function wakeDoer(
    turn: Turn,
    step: NewStep,
    current: TurnStep,
    doer: Doer,
    isRedo: boolean,
  ) {
    const { card, loaded } = turn;
    const since = Math.max(
      sinceOf(loaded, step),
      isGiven(doer) ? doer.seq || 0 : 0,
    );
    current.doerWoken = true;
    await passOwner(turn, step, doer.id, since);
    const isAi = loaded.people.get(doer.id)?.kind === "ai";
    const shown =
      current.skills?.length && isAi
        ? {
            ...current,
            skills: await withSkillInstallation(
              orm,
              card.project,
              current.skills,
              doer.id,
            ),
          }
        : current;
    const isRedoNoted = ["again", "reassign"].includes(doer.how);
    await notifyOnce(turn, step, {
      kind: "doer",
      ids: [doer.id],
      since,
      by: isGiven(doer) ? doer.byId : null,
      text: () =>
        `[通知] ${cardKey(card)}「${clean(step.name)}」輪到你做${isRedo && !isRedoNoted ? "（退回重做）" : ""}${reasonOf(loaded, doer)}。\n${turnText({ cardId: cardKey(card), s: shown, events: loaded.v2.events, ai: isAi, redone: isRedo })}`,
    });
    await notifyApproved(turn, step, current, [doer.id]);
  }
  /** 整批的步驟不挑人，輪到時擔任的人都通知 */
  async function wakeBatch(
    turn: Turn,
    step: NewStep,
    current: CardStep,
    isNewTurn: boolean,
  ) {
    const { card, loaded } = turn;
    const pool = poolOf(card, loaded, step);
    const ids = pool.map(({ id }) => id);
    const since = sinceOf(loaded, step);
    const who = clean(
      rolesOf(step).join("、") || pool.map(({ name }) => name).join("、"),
    );
    const head = `[通知] ${cardKey(card)}「${clean(step.name)}」輪到 ${who}`;
    const missing = () => unreachableText(card, loaded, step);
    if (ids.length) {
      if (isNewTurn)
        await notifyOnce(turn, step, {
          kind: "doer",
          ids,
          since,
          text: () =>
            `${head}（整批：跟同一批的卡一起做）。${missing()}\n${turnText({ cardId: cardKey(card), s: current, events: loaded.v2.events, ai: pool.every(({ kind }) => kind === "ai") })}`,
        });
      await notifyApproved(turn, step, current, ids);
      return;
    }
    const { leads } = loaded.v2who;
    if (isNewTurn && leads.length)
      await notifyOnce(turn, step, {
        kind: "nobody",
        ids: leads,
        since,
        text: () =>
          `${head}，但現在沒有人擔任${missing() || NOBODY}，請你處理。`,
      });
  }
  const viewDoer = ({ people }: LoadedNewFlow, doer: Doer) => {
    const person = people.get(doer.id);
    const { how, byId, at, reason } = doer;
    return {
      participantId: doer.id,
      name: person?.name || "?",
      how,
      ...(person && !isOnlineNow(person) ? { offline: true as const } : {}),
      ...(byId && byId !== "system"
        ? {
            by: { participantId: byId, name: people.get(byId)?.name || "?" },
          }
        : {}),
      ...(at ? { at } : {}),
      ...(reason ? { reason } : {}),
    };
  };

  async function run(
    card: Card,
    loaded: LoadedNewFlow,
    steps: TurnStep[],
    ctx: TurnScope,
    me: Person | null,
  ) {
    const turn: Turn = { card, loaded, actor: ctx.system ? null : me };
    const { flow, v2, v2who } = loaded;
    const { leads } = v2who;
    const resets = resetsOf(v2.events);
    const isLead =
      !!me &&
      (leads.includes(me.id) || (await isManager(ctx, me, card.project)));
    // 套流程之前就完成的卡不動
    const isOld = CLOSED.includes(card.status) && !v2.lock.state;
    const isStill =
      isOld || card.status === "已封存" || steps.some(({ stopped }) => stopped);
    const wakeSince = Math.min(FIRST_WAKE_SINCE, Date.now() - DAY_MS);
    const isRecent = (at: string | undefined) =>
      Date.parse(at ?? "") >= wakeSince;
    // 舊卡第一次被讀也會自動鎖版，那不算新的一輪
    const startedAt =
      v2.lock.set_by === "system" ? card.created_at : v2.lock.at;

    for (const current of steps) {
      const step = flow.steps.find(({ id }) => id === current.stepId);
      if (!step || !isV2(step)) continue;
      const isNewTurn =
        !!step.dependsOn?.length ||
        isRecent(startedAt) ||
        isRecent(resets.at.get(step.id));
      const isOpen = current.status === "ready" && !isStill;
      const isDoing = isOpen && current.phase === "doing";
      if (
        step.scope === "batch" &&
        !isDecision(step) &&
        !step.auto &&
        !current.branch &&
        isDoing
      ) {
        await wakeBatch(turn, step, current, isNewTurn);
        continue;
      }
      if (!isDoable(step) || current.branch || current.status === "notRun")
        continue;
      const canPick = isPickable(card, loaded, step);
      let doer = doerOf(card, loaded, step);
      if (
        isOpen &&
        isNewTurn &&
        !current.noDoer &&
        canPick &&
        !isGiven(doer) &&
        doer?.how !== "again"
      )
        doer = await pickDoer(turn, step, resets.seq.get(step.id) || 0);
      if (doer) current.doer = viewDoer(loaded, doer);
      if (
        canPick &&
        ["ready", "pending"].includes(current.status) &&
        me &&
        (doer?.id === me.id || isLead) &&
        (doer || isOpen)
      )
        current.canAssign = true;

      if (!isDoing || current.noDoer) continue;
      const isReassigned = doer?.how === "reassign" && isRecent(doer.at);
      if (!isNewTurn && !isReassigned) {
        if (doer) await notifyApproved(turn, step, current, [doer.id]);
        continue;
      }
      if (doer) {
        // 只是在退回範圍裡、還沒做過的不算重做
        const isRedo =
          resets.seq.has(step.id) &&
          loaded.marks.some(
            ({ step_id, status }) =>
              step_id === step.id && ["done", "skipped"].includes(status),
          );
        await wakeDoer(turn, step, current, doer, isRedo);
        continue;
      }
      const isEmpty = !poolOf(card, loaded, step).length;
      if (!canPick && rolesOf(step).length && isEmpty && leads.length)
        await notifyOnce(turn, step, {
          kind: "nobody",
          ids: leads,
          since: resets.seq.get(step.id) || 0,
          text: () =>
            `[通知] ${cardKey(card)}「${clean(step.name)}」輪到 ${clean(rolesOf(step).join("、"))}，但現在沒有人擔任${unreachableText(card, loaded, step) || NOBODY}，請你處理。`,
        });
    }
  }
  return { run };
}
export type FlowTurns = ReturnType<typeof flowTurns>;
