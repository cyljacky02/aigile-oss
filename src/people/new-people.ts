// 新的人：自己註冊，和新站的預設管理員。
// 「還沒有任何人」要在寫入的交易裡查：交易一次只有一個在跑，好幾台伺服器同時也只會有一位第一人
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
} from "../api.ts";
import { saveSetting } from "../app-settings.ts";
import { clientIp, type Captcha } from "../login/captcha.ts";
import type { Orm } from "../db/client.ts";
import type { Credentials } from "../login/credentials.ts";
import { app_settings, credentials, participants } from "../db/schema.ts";
import type { groupSettings } from "./group-settings.ts";
import { hashPassword } from "../login/password.ts";
import { readPersonName, type peopleNames } from "./people-names.ts";
import { keepSoFar } from "../request-transaction.ts";

/** 還沒有帳號的人用的 */
export const OPEN_JOIN_ROUTES = ["POST /api/join"];
const HOUR_MS = 3600_000;
const GUESS_WINDOW_MS = 600_000;
const MAX_GUESSES = 10;
const MAX_ADDRESSES = 5000;
/** 預設管理員還沒改帳號密碼 */
export const mustChangeKey = (id: string) => `must_change_cred:${id}`;

interface Deps {
  orm: Orm;
  readJson: ReadJson;
  randId(prefix: string): string;
  nowIso(): string;
  newToken(): string;
  tokenKey(token: string): Promise<string>;
  /** 人的登入碼多久沒用才過期 */
  tokenTtlMs: number;
  /** 自己開一個寫入的交易 */
  inTransaction<Result>(work: () => Promise<Result>): Promise<Result>;
  PROJECTS: string[];
  joinRules: ReturnType<typeof groupSettings>["joinRules"];
  /** 同一個 IP 一小時能註冊幾個 */
  signupsPerHour: number;
  captcha: Pick<Captcha, "verify">;
  names: ReturnType<typeof peopleNames>;
  creds: Pick<Credentials, "choose" | "save">;
  adminOf(people: People): Person | null;
  peopleMap(ctx: RequestScope): Promise<People>;
  publicView(person: Person, people: People): object;
  invalidatePeople(): void;
}

/**
 * 每個 IP 註冊了幾個、群組密碼猜錯幾次。
 * 只記在這台伺服器的記憶體，擋大量灌帳號夠用
 */
function visitorLimits(signupsPerHour: number) {
  interface Visitor {
    start: number;
    signups: number;
    guessStart: number;
    guesses: number;
  }
  const visitors = new Map<string, Visitor>();
  const secondsUntil = (time: number) => Math.ceil((time - Date.now()) / 1000);
  function of(ip: string) {
    const now = Date.now();
    let visitor = visitors.get(ip);
    if (!visitor || now - visitor.start >= HOUR_MS) {
      visitor = { start: now, signups: 0, guessStart: now, guesses: 0 };
      visitors.set(ip, visitor);
    }
    if (now - visitor.guessStart >= GUESS_WINDOW_MS) {
      visitor.guesses = 0;
      visitor.guessStart = now;
    }
    if (visitors.size > MAX_ADDRESSES)
      for (const [address, { start }] of visitors)
        if (now - start >= HOUR_MS) visitors.delete(address);
    return visitor;
  }
  return {
    /** 沒有 IP（程式裡直接呼叫）不限 */
    open(ip: string) {
      if (!ip) return null;
      const visitor = of(ip);
      if (visitor.signups >= signupsPerHour)
        throw new ApiError(
          429,
          "TOO_MANY_SIGNUPS",
          "這個網路註冊太多帳號了，請一小時後再試",
          { retryAfter: secondsUntil(visitor.start + HOUR_MS) },
        );
      if (visitor.guesses >= MAX_GUESSES)
        throw new ApiError(
          429,
          "TOO_MANY_ATTEMPTS",
          "群組密碼錯太多次，請 10 分鐘後再試",
          { retryAfter: secondsUntil(visitor.guessStart + GUESS_WINDOW_MS) },
        );
      return visitor;
    },
  };
}

export function newPeople({
  orm,
  readJson,
  randId,
  nowIso,
  newToken,
  tokenKey,
  tokenTtlMs,
  inTransaction,
  PROJECTS,
  joinRules,
  signupsPerHour,
  captcha,
  names,
  creds,
  adminOf,
  peopleMap,
  publicView,
  invalidatePeople,
}: Deps) {
  const limits = visitorLimits(signupsPerHour);
  async function hasAnyone() {
    const [someone] = await orm
      .select({ id: participants.id })
      .from(participants)
      .where(
        and(eq(participants.kind, "human"), eq(participants.status, "active")),
      )
      .limit(1);
    return !!someone;
  }
  /** 第一位是管理員，在每個專案；之後的人還沒有專案，等人加 */
  async function add(
    values: { name: string; role: string; last_seen_at: number },
    token: string,
    isFirst: boolean,
  ) {
    const at = nowIso();
    const [person] = await orm
      .insert(participants)
      .values({
        ...values,
        id: randId("p"),
        kind: "human",
        code: await names.newCode(),
        token: await tokenKey(token),
        token_expires_at: Date.now() + tokenTtlMs,
        created_at: at,
        updated_at: at,
        projects: isFirst ? PROJECTS.join(",") : "",
        is_admin: Number(isFirst),
        platform_role: isFirst ? "admin" : "none",
      })
      .returning();
    return person as Person;
  }

  // ---------- 自己註冊 ----------
  async function join(
    ctx: RequestScope,
    req: Request,
    body: Record<string, unknown>,
  ) {
    const rules = await joinRules();
    if (!rules.openJoin && (await hasAnyone())) {
      const admin = adminOf(await peopleMap(ctx));
      throw new ApiError(
        403,
        "JOIN_CLOSED",
        `要加入群組，請管理員 ${admin?.name || ""} 傳邀請連結給你`,
      );
    }
    const visitor = limits.open(clientIp(req));
    // 先過人機驗證才看群組密碼，擋機器猜密碼
    await captcha.verify(body.turnstileToken, req);
    if (rules.roomCodeSet && !String(body.roomCode ?? "").trim())
      throw new ApiError(400, "ROOM_CODE_REQUIRED", "請輸入群組密碼", {
        field: "roomCode",
      });
    if (!(await rules.checkRoomCode(body.roomCode))) {
      if (visitor) visitor.guesses++;
      throw new ApiError(403, "FORBIDDEN", "群組密碼錯誤");
    }
    const name = readPersonName(body.name);
    await names.assertFree(name);
    // 網頁一定帶帳號密碼；API 可以不帶，只拿登入碼
    const wantsLogin = [body.username, body.password, body.passwordAgain].some(
      (value) => value !== undefined && value !== null && value !== "",
    );
    const chosen = wantsLogin ? await creds.choose(body) : null;
    const token = newToken();
    const role = String(body.role || "")
      .trim()
      .slice(0, 30);
    const isFirst = !(await hasAnyone());
    const person = await add(
      { name, role, last_seen_at: Date.now() },
      token,
      isFirst,
    );
    const { id } = person;
    invalidatePeople();
    if (visitor) visitor.signups++;
    if (chosen)
      try {
        await creds.save(id, chosen.username, chosen.password);
      } catch (error) {
        // 帳號剛好被搶走：人不留，換一個帳號就能重來
        await orm.delete(participants).where(eq(participants.id, id));
        keepSoFar(); // 算密碼雜湊時，人已經提交了
        invalidatePeople();
        throw error;
      }
    return {
      token,
      participant: publicView(person, await peopleMap(ctx)),
      ...(chosen ? { username: chosen.username } : {}),
    };
  }

  // ---------- 預設管理員 ----------
  /** 新站還沒有人：建一位帳號是 admin 的管理員，第一次登入要改帳號和密碼 */
  async function ensureAdmin(password: string) {
    if (await hasAnyone()) return;
    const pwd_hash = await hashPassword(password);
    const isCreated = await inTransaction(async () => {
      if (await hasAnyone()) return false; // 別台伺服器剛建好
      const { id } = await add(
        { name: "管理員", role: "", last_seen_at: 0 },
        newToken(),
        true,
      );
      await orm.insert(credentials).values({
        participant_id: id,
        username: "admin",
        pwd_hash,
        updated_at: Date.now(),
      });
      await saveSetting(orm, mustChangeKey(id), "1");
      await orm
        .insert(app_settings)
        .values({ key: "setup_wizard", value: "pending" })
        .onConflictDoNothing();
      return true;
    });
    invalidatePeople();
    if (!isCreated) return;
    console.log("已建立預設管理員（帳號 admin）：第一次登入要先改帳號和密碼");
    if (password === "admin")
      console.warn(
        "⚠ 管理員密碼是預設的 admin：公開部署請先設 ADMIN_PASSWORD，並馬上登入改掉帳號密碼（誰先登入誰就拿到管理員）",
      );
  }

  const routes = new Hono<ApiEnv>().post("/api/join", async (c) =>
    c.json(await join(c.get("ctx"), c.req.raw, await readJson(c.req.raw)), 201),
  );
  return { routes, ensureAdmin };
}
