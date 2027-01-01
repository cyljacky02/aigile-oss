// 每個請求先驗證身分：Token 有效、每分鐘次數沒超過，並記下他剛剛來過
import { eq } from "drizzle-orm";
import { ApiError, type Person, type Statement } from "../api.ts";
import { asStatement, type Orm } from "../db/client.ts";
import { devices, participants } from "../db/schema.ts";
import type { Member } from "../people/people.ts";
import type { Sessions } from "./sessions.ts";

const MINUTE = 60_000;
const PER_MINUTE = 120;
/** 多久寫一次在線時間。網頁一直開著，寫太密會佔掉大部分的寫入 */
const SEEN_GAP = { ai: MINUTE / 3, page: MINUTE, backgroundPage: 5 * MINUTE };

export interface Actor extends Person {
  /** device：網頁登入；code：登入碼或 AI Token */
  authKind: "device" | "code";
  deviceId: string | null;
  loginProvider: string;
}
interface Deps {
  orm: Orm;
  db: { batch(statements: Statement[]): Promise<unknown> };
  sessions: Pick<Sessions, "find">;
  /** 沒設定是 120 */
  perMinute?: number;
  /** 人的登入，最後一次使用後多久過期 */
  loginTtlMs: number;
  /** 公司帳號：已撤銷或太久沒確認就丟 401 */
  checkDirectory(person: Person, provider: string): Promise<void>;
  /** 成員快取：剛加入的人要讀得到；剛寫的在線時間也要改 */
  people: {
    expect(id: string): void;
    note(id: string, saved: Partial<Member>): void;
  };
}

/** 不收網址裡的 ?token=，那會留在瀏覽器紀錄和代理日誌 */
function tokenOf({ headers }: Request) {
  const header = headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (token) return token;
  throw new ApiError(
    401,
    "INVALID_TOKEN",
    "缺少 Authorization: Bearer <token>",
  );
}

export function authentication({
  orm,
  db,
  sessions,
  perMinute = PER_MINUTE,
  loginTtlMs,
  checkDirectory,
  people,
}: Deps) {
  /** 成員 id → 這一分鐘從什麼時候開始、來了幾次 */
  const windows = new Map<string, { start: number; count: number }>();

  /** 只看 Token 對不對，不算次數也不寫入 */
  async function assertKnown(req: Request) {
    const { person, ...session } = await sessions.find(tokenOf(req));
    if (person?.status === "active") return { ...session, person };
    throw new ApiError(401, "INVALID_TOKEN", "Token 不存在、已重設或已撤銷");
  }
  function countRequest(id: string, now: number) {
    const last = windows.get(id);
    const isSame = !!last && now - last.start < MINUTE;
    const current = isSame ? last : { start: now, count: 0 };
    current.count++;
    windows.set(id, current);
    if (current.count <= perMinute) return;
    const retryAfter = Math.ceil((current.start + MINUTE - now) / 1000);
    throw new ApiError(429, "RATE_LIMITED", "請求頻率超過限制", { retryAfter });
  }
  const update = (id: string, saved: Partial<Person>) =>
    asStatement(
      orm.update(participants).set(saved).where(eq(participants.id, id)),
    );

  async function authenticate(req: Request): Promise<Actor> {
    const { person, ownerStatus, device } = await assertKnown(req);
    const { id, kind } = person;
    const provider = device?.provider || "local";
    await checkDirectory(person, provider);
    if (person.owner_id && ownerStatus !== "active")
      throw new ApiError(401, "INVALID_TOKEN", "所屬人類已離開群組");
    people.expect(id);
    const now = Date.now();
    const isHuman = kind === "human";
    const expiresAt = person.token_expires_at;
    if (!isHuman && expiresAt && expiresAt < now)
      throw new ApiError(
        401,
        "TOKEN_EXPIRED",
        "Token 已過期，請所屬人類在網頁重新產生",
      );
    countRequest(id, now);

    const isBackground = req.headers.get("x-aigile-bg") === "1";
    const page = isBackground ? SEEN_GAP.backgroundPage : SEEN_GAP.page;
    const gap = isHuman ? page : SEEN_GAP.ai;
    const loginEnds = now + loginTtlMs;
    if (isHuman) person.token_expires_at = loginEnds; // 使用中自動展延
    const writes: Statement[] = [];
    if (device && now - device.last_used_at >= gap)
      writes.push(
        asStatement(
          orm
            .update(devices)
            .set({ last_used_at: now, expires_at: loginEnds })
            .where(eq(devices.id, device.id)),
        ),
      );
    const { token_expires_at } = person;
    const seen: Partial<Person> = {};
    if (now - person.last_seen_at > gap)
      Object.assign(seen, { last_seen_at: now, token_expires_at });
    // 監看程式的心跳：AI 沒在做事，但叫得醒
    const isWatcher = req.headers.get("x-aigile-source") === "watcher";
    if (kind === "ai" && isWatcher && now - (person.standby_at ?? 0) > MINUTE)
      Object.assign(seen, { standby_at: now, last_seen_at: now });
    const isSeen = Object.keys(seen).length > 0;
    if (isSeen) writes.push(update(id, seen));
    if (writes.length) await db.batch(writes);
    if (isSeen) people.note(id, seen);
    return {
      ...person,
      ...seen,
      authKind: device ? "device" : "code",
      deviceId: device?.id ?? null,
      loginProvider: provider,
    };
  }
  return { assertKnown, authenticate };
}
