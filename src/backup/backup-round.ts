// 匯入的一個回合：從「開始」到「結束」，記在 app_settings 的 restore_state。重新開始就是新的回合，舊回合的寫入都不算
import { RESTORE_ROUND as ROUND } from "../restore-write-guard.ts";
import { eq, exists, ne, not, or, sql, type SQL } from "drizzle-orm";
import { ApiError, type Person, type Statement } from "../api.ts";
import { hasSetting } from "../app-settings.ts";
import { asStatement, insertIf, type Orm } from "../db/client.ts";
import {
  app_settings,
  cards,
  dms,
  docs,
  messages,
  participants,
  skills,
} from "../db/schema.ts";
import { readSetting } from "../access/permission-lists.ts";

/** 空站不能有這些 */
const CONTENT = [messages, dms, cards, skills, docs];

export interface Round {
  /** 舊版開始的沒有 */
  id?: string;
  /** 開始匯入的人 */
  by: string;
  at: string;
  /** 他原本的名字和代碼；匯入時暫時改名 */
  name: string;
  code: string;
  appVersion: unknown;
  backupDigest?: string;
}
/** record：存在資料庫裡的原文，寫入時用來確認還是同一個回合 */
export type CurrentRound = Round & { record: string };

/** 匯入用的資料庫介面 */
export interface BackupDb {
  batch(
    statements: Statement[],
    options?: { restoreLock: "exclusive" },
  ): Promise<unknown>;
  syncIds(): Promise<void>;
}

export const roundChanged = () =>
  new ApiError(409, "RESTORE_CHANGED", "還原回合已變更");

export function readRound(
  record: string | null | undefined,
): CurrentRound | null {
  if (!record) return null;
  try {
    const round = JSON.parse(record) as Round | null;
    return round ? { ...round, record } : null;
  } catch {
    return null;
  }
}
export function backupRounds(orm: Orm, requireHuman: (me: Person) => void) {
  const isRound = eq(app_settings.key, ROUND);
  /** 正在進行的回合；沒有是 null */
  const current = async () => readRound(await readSetting(orm, ROUND));
  /** 只認開始匯入的那位：備份的成員寫進來後，最早的人類會變成管理員，不能再看誰是管理員 */
  async function mine(me: Person) {
    requireHuman(me);
    const round = await current();
    if (!round || round.by !== me.id)
      throw new ApiError(
        409,
        "NOT_RESTORING",
        "沒有你開始的匯入（先按匯入，restore/begin）",
      );
    return round;
  }
  /** 網頁帶來的回合編號。舊版網頁不帶，不檢查 */
  function assertSame(round: CurrentRound, id: unknown) {
    if (id !== undefined && id !== round.id) throw roundChanged();
  }
  /** 只看有沒有，不數全部 */
  const isAnyIn = (table: (typeof CONTENT)[number]) =>
    exists(orm.select({ found: sql`1` }).from(table));
  const isUsedBeside = (me: Person) =>
    or(
      exists(
        orm
          .select({ id: participants.id })
          .from(participants)
          .where(ne(participants.id, me.id)),
      ),
      ...CONTENT.map(isAnyIn),
    ) as SQL;
  /** 空站：只有你一位人類、沒有 AI、訊息、私訊、卡片、技能、文件（新站自動建的預設專案與設定不算） */
  async function isEmpty(me: Person) {
    const { rows } = await orm.execute(sql`SELECT 1 WHERE ${isUsedBeside(me)}`);
    return !rows.length;
  }

  /** 條件成立時寫入 NULL，違反 NOT NULL，整批取消 */
  const refuseIf = (condition: SQL | undefined) =>
    asStatement(
      insertIf(
        orm,
        app_settings,
        { key: "restore_write_guard", value: null as never },
        condition,
      ),
    );
  /** 先更新回合那一列，讓同時的寫入排隊 */
  const queue = () =>
    asStatement(
      orm
        .update(app_settings)
        .set({ value: sql`${app_settings.value}` })
        .where(isRound),
    );
  const isStill = ({ record }: CurrentRound) => hasSetting(orm, ROUND, record);
  /** 每一批寫入的前兩句：還是同一個回合才算 */
  const guard = (round: CurrentRound) => [
    queue(),
    refuseIf(not(isStill(round))),
  ];
  /** 開始新回合的前兩句：接著自己上一個回合，或還是空站 */
  function guardStart(me: Person, previous: CurrentRound | null) {
    if (previous) return guard(previous);
    const anyRound = orm
      .select({ key: app_settings.key })
      .from(app_settings)
      .where(isRound);
    return [queue(), refuseIf(or(exists(anyRound), isUsedBeside(me)))];
  }
  const start = (round: Round) =>
    asStatement(
      orm
        .insert(app_settings)
        .values({ key: ROUND, value: JSON.stringify(round) }),
    );
  const end = () => asStatement(orm.delete(app_settings).where(isRound));
  /** 寫入失敗了：回合換掉的話，說清楚 */
  async function assertCurrent(round: CurrentRound | null) {
    if ((await current())?.record !== round?.record) throw roundChanged();
  }
  return {
    current,
    mine,
    assertSame,
    isEmpty,
    refuseIf,
    queue,
    isStill,
    guard,
    guardStart,
    start,
    end,
    assertCurrent,
  };
}
export type BackupRounds = ReturnType<typeof backupRounds>;
