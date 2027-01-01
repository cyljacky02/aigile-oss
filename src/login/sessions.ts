// Token → 是誰。網頁登入的是「裝置」（dv_ 開頭）；人的登入碼和 AI Token 存在成員表。資料庫都只存雜湊
import { and, eq, getColumns, notIlike } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { ApiError, type Person } from "../api.ts";
import type { Orm } from "../db/client.ts";
import { devices, participants } from "../db/schema.ts";

export const DEVICE_PREFIX = "dv_";
/** 成員表的雜湊用這個開頭；沒有的是還沒轉的舊原文 */
const HASHED = "h:%";

export interface Device {
  id: string;
  last_used_at: number;
  /** local 或 directory（公司帳號） */
  provider: string;
}
export interface Session {
  person: Person | null;
  /** AI 的主人；沒有主人是 null */
  ownerStatus: string | null;
  device: Device | null;
}
interface Deps {
  orm: Orm;
  sha256(text: string): Promise<string>;
  /** 成員表存的雜湊 */
  tokenKey(token: string): Promise<string>;
  invalidatePeople(): void;
}
const owners = alias(participants, "owners");
const nobody: Session = { person: null, ownerStatus: null, device: null };
const isPlain = notIlike(participants.token, HASHED);

export function sessions({ orm, sha256, tokenKey, invalidatePeople }: Deps) {
  let areHashed = false;

  const setToken = (id: string, from: string, to: string) =>
    orm
      .update(participants)
      .set({ token: to })
      .where(and(eq(participants.id, id), eq(participants.token, from)));

  /** 登入碼或 AI Token */
  async function byToken(token: string): Promise<Session> {
    const find = async (condition: ReturnType<typeof and>) => {
      const [row] = await orm
        .select({
          person: getColumns(participants),
          ownerStatus: owners.status,
        })
        .from(participants)
        .leftJoin(owners, eq(owners.id, participants.owner_id))
        .where(condition);
      return row as Omit<Session, "device"> | undefined;
    };
    const hash = await tokenKey(token);
    const found = await find(eq(participants.token, hash));
    if (found) return { ...found, device: null };
    if (token.startsWith("h:")) return nobody; // 拿雜湊本身來登入不算
    const old = await find(and(eq(participants.token, token), isPlain));
    if (!old?.person) return nobody;
    await setToken(old.person.id, token, hash);
    return { ...old, person: { ...old.person, token: hash }, device: null };
  }
  async function byDevice(token: string): Promise<Session> {
    const [row] = await orm
      .select({
        device: getColumns(devices),
        person: getColumns(participants),
        ownerStatus: owners.status,
      })
      .from(devices)
      .leftJoin(participants, eq(participants.id, devices.participant_id))
      .leftJoin(owners, eq(owners.id, participants.owner_id))
      .where(eq(devices.token_hash, await sha256(token)));
    if (!row || row.device.revoked_at)
      throw new ApiError(
        401,
        "INVALID_TOKEN",
        "這台裝置已登出，請重新配對或用登入碼登入",
      );
    const { id, last_used_at, expires_at, login_provider } = row.device;
    if (expires_at < Date.now())
      throw new ApiError(
        401,
        "TOKEN_EXPIRED",
        "這台裝置太久沒使用，登入已過期，請重新配對",
      );
    return {
      person: row.person as Person | null,
      ownerStatus: row.ownerStatus,
      device: { id, last_used_at, provider: login_provider },
    };
  }
  return {
    byToken,
    find: (token: string) =>
      token.startsWith(DEVICE_PREFIX) ? byDevice(token) : byToken(token),
    /** 啟動後的第一個請求：舊資料存的是原文，全部改存雜湊 */
    async hashOld() {
      if (areHashed) return;
      areHashed = true;
      const old = await orm
        .select({ id: participants.id, token: participants.token })
        .from(participants)
        .where(isPlain);
      if (!old.length) return;
      for (const { id, token } of old)
        await setToken(id, token, await tokenKey(token));
      invalidatePeople();
      console.log(`已把 ${old.length} 個舊的登入碼／AI Token 改存雜湊`);
    },
  };
}
export type Sessions = ReturnType<typeof sessions>;
