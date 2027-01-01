// 確認整理的重點、收件草稿：記下這一票，人數夠了就在同一批鎖版
import { and, eq, ilike, inArray, not, or, sql } from "drizzle-orm";
import type { Db, Person } from "../../api.ts";
import { asStatement, type Orm } from "../../db/client.ts";
import { card_step_events } from "../../db/schema.ts";
import {
  addEventIf,
  addLogIf,
  escapeLike,
  isWritten,
  personLog,
} from "../cards/flow-card-writes.ts";
import { closed, isMine, type Entry } from "./flow-question-entry.ts";
import type { FlowQuestionNotices } from "./flow-question-notices.ts";

interface Deps {
  orm: Orm;
  db: Db;
  nowIso(): string;
  notices: Pick<
    FlowQuestionNotices,
    "nextVersion" | "lockedText" | "hasAnswered"
  >;
}
export function flowQuestionConfirm({
  orm,
  db,
  nowIso,
  notices: { nextVersion, lockedText, hasAnswered },
}: Deps) {
  /** 回傳鎖版了沒 */
  async function confirm(me: Person, entry: Entry) {
    const { event, card, step, actionId, action, round, loaded } = entry;
    const about = event.seq;
    const at = nowIso();
    const [seat] = action.choices;
    const principal = seat.ownerId;
    const isDelegated = principal !== me.id;
    const own = and(
      eq(card_step_events.by_id, principal),
      not(ilike(card_step_events.value, '%"onBehalf":%')),
    );
    const proxied = sql`${card_step_events.value} ilike ${`%"onBehalf":"${escapeLike(principal)}"%`} escape '!'`;
    const isTaken = hasAnswered(
      entry,
      about,
      or(
        inArray(card_step_events.ev, ["fix", "lock"]),
        and(eq(card_step_events.ev, "confirm"), or(own, proxied)),
      ),
    );
    const base = { stepId: step.id, conditionId: actionId, by: me.id, at };
    const written = (ev: string) =>
      hasAnswered(entry, about, isMine(ev, me), eq(card_step_events.at, at));
    const log = (text: string, ev: string) =>
      asStatement(
        addLogIf(orm, personLog(card.seq, at, me, text), written(ev)),
      );
    const author = isDelegated
      ? `（${me.name} 代 ${loaded.people.get(principal)?.name || principal}）`
      : "";
    const what = event.ev === "draft" ? "收件草稿" : "整理的重點";
    const statements = [
      asStatement(
        addEventIf(
          orm,
          card.seq,
          {
            ...base,
            ev: "confirm",
            round: about,
            value: {
              to: about,
              ...(isDelegated
                ? { onBehalf: principal, delegationId: seat.delegationId }
                : {}),
            },
          },
          not(isTaken),
        ),
      ),
      log(`流程「${step.name}」確認${what}${author}`, "confirm"),
    ];
    // 這一票之後人數夠了，就在同一批鎖版
    const by = [
      ...new Set([
        ...(round?.confirms ?? []).map(
          (vote) => vote.onBehalf || vote.by.participantId,
        ),
        principal,
      ]),
    ];
    const isEnough =
      action.state === "confirming" &&
      (action.mode !== "all" ||
        action.confirmOwners.every((id) => by.includes(id)));
    if (isEnough) {
      const version = await nextVersion(card.seq);
      const isLocked = hasAnswered(
        entry,
        about,
        inArray(card_step_events.ev, ["lock", "fix"]),
      );
      statements.push(
        asStatement(
          addEventIf(
            orm,
            card.seq,
            {
              ...base,
              ev: "lock",
              round: about,
              value: { to: about, by, version, ...lockedText(event) },
            },
            and(not(isLocked), written("confirm")),
          ),
        ),
        log(`流程「${step.name}」需求鎖版：第 ${version} 版`, "lock"),
      );
    }
    const [saved] = await db.batch(statements);
    if (!saved) throw closed("已經有人說不對，或你已經確認過");
    return isEnough;
  }
  /** 兩個人同時按，兩邊都以為還差一個：讀回來人數夠了就補鎖 */
  async function lock(me: Person, entry: Entry, by: string[]) {
    const { event, card, step, actionId } = entry;
    const version = await nextVersion(card.seq);
    const at = nowIso();
    const locked = {
      stepId: step.id,
      conditionId: actionId,
      ev: "lock",
      by: me.id,
      at,
    };
    const text = `流程「${step.name}」需求鎖版：第 ${version} 版`;
    await db.batch([
      asStatement(
        addEventIf(
          orm,
          card.seq,
          {
            ...locked,
            round: event.seq,
            value: { to: event.seq, by, version, ...lockedText(event) },
          },
          not(hasAnswered(entry, event.seq, eq(card_step_events.ev, "lock"))),
        ),
      ),
      asStatement(
        addLogIf(
          orm,
          personLog(card.seq, at, me, text),
          isWritten(orm, card.seq, locked),
        ),
      ),
    ]);
  }

  return { confirm, lock };
}
export type FlowQuestionConfirm = ReturnType<typeof flowQuestionConfirm>;
