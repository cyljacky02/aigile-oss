// 公司帳號（AD／LDAP，連線在 node/directory-ldaps.ts）：用公司的帳號密碼登入、連結到這裡的帳號，
// 並定期確認他在公司那邊還有效；停用了，他和他的 AI 立刻不能用
import {
  and,
  asc,
  eq,
  exists,
  isNull,
  lte,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { Hono } from "hono";
import type { AdminWrites } from "../access/admin-writes.ts";
import {
  ApiError,
  type ApiEnv,
  invalid,
  type Person,
  queryOf,
  type ReadJson,
  type Statement,
} from "../api.ts";
import { asStatement, databaseError, type Orm } from "../db/client.ts";
import {
  credentials,
  devices,
  directory_identities as linkedTo,
  invites,
  pair_codes,
  participants,
} from "../db/schema.ts";
import type { LoginLimits } from "./login-limits.ts";
import { outsideTransaction } from "../request-transaction.ts";

/** 這麼久沒確認過，公司登入就要重新驗證 */
const CONFIRMED_MS = 15 * 60_000;
const CHECK_EVERY_MS = 60_000;
/** 每輪查五分之一，約五分鐘輪完，比上面的時間多留兩倍 */
const ROUNDS = 5;
const MIN_PER_ROUND = 25;
const AT_ONCE = 5;
const MAX_NAME = 40;
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

/** 公司那邊的身分 */
export interface Identity {
  id: string;
  login?: string;
  displayName: string;
  enabled: boolean;
}
/** createLdapsDirectory 給的 */
interface Source {
  scope: string;
  allowInsecureHttp?: boolean;
  /** auto：第一次登入就自動建立帳號 */
  admission?: string;
  verify(login: { login: string; password: string }): Promise<Identity | null>;
  lookupByLogin(login: string): Promise<Identity | null>;
  lookupById(id: string): Promise<Identity | null>;
}
type Linked = typeof linkedTo.$inferSelect;
interface Deps {
  /** 沒有設定公司登入是 undefined */
  source?: Source;
  orm: Orm;
  db: { batch(statements: Statement[]): Promise<unknown> };
  readJson: ReadJson;
  requireHuman(me: Person): void;
  isPlatformAdmin(me: Person): boolean;
  requireReauth(me: Person): Promise<unknown>;
  limits: LoginLimits;
  writes: AdminWrites;
  readName(value: unknown): string;
  randId(prefix: string): string;
  nowIso(): string;
  newToken(): string;
  tokenKey(token: string): Promise<string>;
  newCode(): Promise<string>;
  invalidatePeople(): void;
  /** 收掉他的即時連線 */
  dropPerson(id: string): void;
  /** 一個人一個交易；目前的請求回復了就不做，沒有結果 */
  inTurn<Result>(work: () => Promise<Result>): Promise<Result | undefined>;
}

const notFound = (message: string) => new ApiError(404, "NOT_FOUND", message);
const alreadyLinked = (message: string) =>
  new ApiError(409, "DIRECTORY_ALREADY_LINKED", message);
const notAdmitted = () =>
  new ApiError(
    403,
    "DIRECTORY_INVITE_REQUIRED",
    "此公司身分尚未獲准入，請聯絡工作區管理員",
  );

export function companyDirectory({
  source,
  orm,
  db,
  readJson,
  requireHuman,
  isPlatformAdmin,
  requireReauth,
  limits,
  writes,
  readName,
  randId,
  nowIso,
  newToken,
  tokenKey,
  newCode,
  invalidatePeople,
  dropPerson,
  inTurn,
}: Deps) {
  const isAuto = source?.admission === "auto";
  const unavailable = () =>
    new ApiError(503, "DIRECTORY_UNAVAILABLE", "公司目錄暫時無法使用");
  /** 密碼要傳給公司，所以要 HTTPS */
  function sourceFor(req: Request) {
    if (!source) throw unavailable();
    const isSecure = new URL(req.url).protocol === "https:";
    if (isSecure || source.allowInsecureHttp) return source;
    throw new ApiError(403, "HTTPS_REQUIRED", "公司登入需要 HTTPS");
  }
  /** 問公司的時候先放開交易，慢了不會擋住別人 */
  const ask = (question: () => Promise<Identity | null>) =>
    outsideTransaction(question).catch(() => {
      throw unavailable();
    }) as Promise<Identity | null>;
  async function askEnabled(question: () => Promise<Identity | null>) {
    const identity = await ask(question);
    if (identity?.enabled) return identity;
    throw notFound("找不到啟用的公司身分");
  }
  function readLogin(value: unknown) {
    const login = typeof value === "string" ? value.trim() : "";
    if (login && login.length <= 256) return login;
    throw invalid("請提供公司登入名稱");
  }

  const isIdentity = (scope: string, id: string) =>
    and(eq(linkedTo.scope, scope), eq(linkedTo.directory_id, id));
  async function findLink(condition: ReturnType<typeof and>) {
    const [link] = await orm.select().from(linkedTo).where(condition);
    return link as Linked | undefined;
  }
  /** 這個人連結的公司身分 */
  const linked = (person: string | null) =>
    findLink(eq(linkedTo.participant_id, person ?? ""));

  /** 帳號密碼不對是 null */
  async function verifyIdentity(body: Record<string, unknown>, req: Request) {
    const company = sourceFor(req);
    const { username, password } = body;
    const login = typeof username === "string" ? username.trim() : "";
    if (!login || login.length > 256) return null;
    if (typeof password !== "string" || !password || password.length > 1024)
      return null;
    return ask(() => company.verify({ login, password }));
  }
  /** 回傳登入的人。restorer：還原備份中，只有這個人能登入 */
  async function verify(
    body: Record<string, unknown>,
    req: Request,
    restorer?: string,
  ) {
    const identity = await verifyIdentity(body, req);
    if (!identity) return null;
    const { scope } = sourceFor(req);
    const isMe = isIdentity(scope, identity.id);
    let link = await findLink(isMe);
    if (!link && isAuto && !restorer) {
      await admit(identity, String(body.username), scope);
      link = await findLink(isMe);
    }
    if (!link) throw notAdmitted();
    if (restorer && link.participant_id !== restorer)
      throw new ApiError(
        503,
        "RESTORE_IN_PROGRESS",
        "資料還原中，僅匯入的操作者能登入",
      );
    const confirmed = await orm
      .update(linkedTo)
      .set({ confirmed_at: Date.now(), disabled_at: null })
      .where(isMe)
      .returning({ id: linkedTo.participant_id });
    if (!confirmed.length) throw notAdmitted();
    const [person] = await orm
      .select()
      .from(participants)
      .where(and(eq(participants.id, link.participant_id), isActiveHuman));
    return (person as Person | undefined) ?? null;
  }
  const isActiveHuman = and(
    eq(participants.kind, "human"),
    eq(participants.status, "active"),
  );

  // ---------- 第一次登入，自動建立帳號 ----------
  /** 名稱不能有空白和 @；公司的顯示名稱不能用就用登入名稱 */
  function nameFor({ displayName }: Identity, login: string) {
    for (const text of [displayName, login, "member"]) {
      const name = String(text || "")
        .trim()
        .replace(/[\s@]+/g, "-");
      try {
        return readName(name.slice(0, MAX_NAME));
      } catch {
        // 換下一個
      }
    }
    return "member";
  }
  /** 同名的本機帳號可能是他，也可能是別人搶先註冊：不自動合併，也不默默多建一個 */
  async function assertNoLocalAccount(login: string) {
    const link = orm
      .select({ id: linkedTo.participant_id })
      .from(linkedTo)
      .where(eq(linkedTo.participant_id, participants.id));
    const locals = await orm
      .select({ id: participants.id })
      .from(credentials)
      .innerJoin(participants, eq(participants.id, credentials.participant_id))
      .where(
        and(
          eq(credentials.username, login),
          eq(participants.status, "active"),
          notExists(link),
        ),
      );
    if (locals.length)
      throw new ApiError(
        409,
        "DIRECTORY_LINK_REQUIRED",
        "已有相同名稱的本機帳號。若是你本人，請先用本機帳密登入，再到個人設定連結公司帳號；不是你的帳號，請管理員發公司邀請給你",
      );
  }
  const peopleNamed = (name: string) =>
    orm
      .select({ id: participants.id })
      .from(participants)
      .where(
        and(
          eq(participants.status, "active"),
          ne(participants.kind, "system"),
          sql`lower(${participants.name}) = lower(${name})`,
        ),
      );
  const anyone = () =>
    orm.select({ id: participants.id }).from(participants).where(isActiveHuman);

  /** 只給預設工作區一般成員的資格，沒有任何專案。重名就加上 -2、-3 */
  async function admit(identity: Identity, typed: string, scope: string) {
    const login = String(identity.login || typed)
      .trim()
      .toLowerCase()
      .replace(/^.*\\/, "") // DOMAIN\kim
      .replace(/@.*$/, ""); // kim@corp.example
    await assertNoLocalAccount(login);
    // 第一個人會是管理員，不能這樣產生
    if (!(await anyone().limit(1)).length) throw notAdmitted();
    const base = nameFor(identity, login);
    for (let number = 1; number <= 99; number++) {
      const suffix = number === 1 ? "" : `-${number}`;
      const name = base.slice(0, MAX_NAME - suffix.length) + suffix;
      if ((await peopleNamed(name)).length) continue;
      try {
        await addPerson(identity, scope, name, suffix ? base : null);
        invalidatePeople();
        return;
      } catch (error) {
        // 同一個人同時登入兩次，另一個請求已經建好
        if (await findLink(isIdentity(scope, identity.id))) return;
        if (!(await peopleNamed(name)).length) throw error;
      }
    }
    throw notAdmitted();
  }
  async function addPerson(
    { id: directory_id, displayName }: Identity,
    scope: string,
    name: string,
    sameName: string | null,
  ) {
    const id = randId("p");
    const time = nowIso();
    const now = Date.now();
    const isKnown = orm
      .select({ id: linkedTo.participant_id })
      .from(linkedTo)
      .where(isIdentity(scope, directory_id));
    const isAllowed = and(
      notExists(isKnown),
      notExists(peopleNamed(name)),
      exists(anyone()),
    );
    const entry = writes.event(
      { id },
      "directory.admit",
      id,
      null,
      sameName ? { sameName } : {},
      time,
      "default",
    );
    const person = {
      id,
      kind: "human",
      name,
      code: await newCode(),
      token: await tokenKey(newToken()),
      workspace_id: "default",
      created_at: time,
      updated_at: time,
      last_seen_at: now,
      projects: "",
    };
    const link = {
      scope,
      directory_id,
      participant_id: id,
      display_name: displayName,
      confirmed_at: now,
    };
    await writes.together("default", [
      writes.assertEvent(sql`${isAllowed}`, entry),
      asStatement(orm.insert(participants).values(person)),
      asStatement(orm.insert(linkedTo).values(link)),
    ]);
  }

  // ---------- 連結到現有的帳號 ----------
  async function link(me: Person, person: string, identity: Identity) {
    const { scope } = source as Source;
    const isSame = (other: Linked | undefined) =>
      other?.directory_id === identity.id && other.scope === scope;
    const before = await linked(person);
    if (before && !isSame(before)) throw alreadyLinked("這個帳號已有公司身分");
    const { id: directory_id, displayName } = identity;
    const entry = writes.event(
      me,
      "directory.link",
      person,
      null,
      {},
      nowIso(),
      "default",
    );
    const insert = orm.insert(linkedTo).values({
      scope,
      directory_id,
      participant_id: person,
      display_name: displayName,
      confirmed_at: Date.now(),
    });
    try {
      await db.batch([asStatement(insert), writes.record(entry)]);
    } catch (error) {
      const { code }: { code?: string } = Object(databaseError(error));
      if (code !== "23505") throw error;
      if (!isSame(await linked(person)))
        throw alreadyLinked("這個公司身分已經連結");
    }
    return { ok: true, participantId: person, displayName };
  }

  // ---------- 每個請求、定期確認 ----------
  /** AI 看主人 */
  async function checkActor(person: Person, provider: string) {
    const isCompany = provider === "directory";
    if (!source && !isCompany) return;
    const { kind, owner_id, id } = person;
    const mine = await linked(kind === "ai" ? owner_id : id);
    if (mine?.disabled_at)
      throw new ApiError(401, "DIRECTORY_DISABLED", "公司帳號的存取已撤銷");
    if (!isCompany) return;
    const isConfirmed =
      !!mine &&
      mine.scope === source?.scope &&
      Date.now() - mine.confirmed_at < CONFIRMED_MS;
    if (!isConfirmed)
      throw new ApiError(
        401,
        "DIRECTORY_REAUTH_REQUIRED",
        "公司登入須重新確認",
      );
  }
  /** 公司那邊停用了：所有登入和 Token 立刻作廢 */
  async function revoke({ scope, directory_id, participant_id: id }: Linked) {
    const now = Date.now();
    const isTheirs = and(
      eq(participants.kind, "ai"),
      eq(participants.owner_id, id),
    );
    const targets = await orm
      .select({ id: participants.id })
      .from(participants)
      .where(or(eq(participants.id, id), isTheirs))
      .orderBy(asc(participants.id));
    const changes = [
      orm
        .update(linkedTo)
        .set({ disabled_at: now })
        .where(
          and(isIdentity(scope, directory_id), isNull(linkedTo.disabled_at)),
        ),
      orm
        .update(devices)
        .set({ revoked_at: now })
        .where(and(eq(devices.participant_id, id), isNull(devices.revoked_at))),
      orm
        .update(invites)
        .set({ revoked_at: now })
        .where(
          and(
            eq(invites.participant_id, id),
            isNull(invites.revoked_at),
            isNull(invites.used_at),
          ),
        ),
      orm.delete(pair_codes).where(eq(pair_codes.participant_id, id)),
    ].map((change) => asStatement(change));
    for (const target of targets) {
      const token = await tokenKey(newToken());
      const rotate = orm
        .update(participants)
        .set({ token, token_expires_at: 1 })
        .where(eq(participants.id, target.id));
      changes.push(asStatement(rotate));
    }
    const entry = writes.event(null, "directory.revoke", id);
    await db.batch([...changes, writes.record(entry)]);
    invalidatePeople();
    for (const target of targets) dropPerson(target.id);
  }
  /** 回傳公司有沒有回答；別台伺服器正在查的是 null */
  async function refreshOne(company: Source, link: Linked) {
    const { scope, directory_id, checked_at } = link;
    const isMe = isIdentity(scope, directory_id);
    const now = Date.now();
    const claimed = await orm
      .update(linkedTo)
      .set({ checked_at: now })
      .where(and(isMe, eq(linkedTo.checked_at, checked_at)))
      .returning({ id: linkedTo.participant_id });
    if (!claimed.length) return null;
    let identity: Identity | null;
    try {
      identity = await outsideTransaction(() =>
        company.lookupById(directory_id),
      );
    } catch {
      return false; // 連不上不算停用
    }
    if (identity?.enabled)
      await orm
        .update(linkedTo)
        .set({ confirmed_at: now, disabled_at: null })
        .where(isMe);
    else if (!link.disabled_at) await revoke(link);
    return true;
  }
  async function refresh() {
    if (!source) return 0;
    const isOurs = eq(linkedTo.scope, source.scope);
    const total = await orm.$count(linkedTo, isOurs);
    const rows = await orm
      .select()
      .from(linkedTo)
      .where(and(isOurs, lte(linkedTo.checked_at, Date.now() - CHECK_EVERY_MS)))
      .orderBy(asc(linkedTo.checked_at), asc(linkedTo.participant_id))
      .limit(Math.max(MIN_PER_ROUND, Math.ceil(total / ROUNDS)));
    const queue = [...rows];
    let answered = 0;
    let failed = 0;
    async function work(company: Source) {
      // 一個都沒回答、又連續失敗，就是整個連不上：提早停，不逐個等逾時
      while (queue.length && (answered || failed < AT_ONCE)) {
        const link = queue.shift() as Linked;
        const outcome = await inTurn(() => refreshOne(company, link));
        if (outcome === true) answered++;
        if (outcome === false) failed++;
      }
    }
    const company = source;
    await Promise.all(Array.from({ length: AT_ONCE }, () => work(company)));
    return rows.length - queue.length;
  }

  function requirePlatformAdmin(me: Person, message: string) {
    requireHuman(me);
    if (!isPlatformAdmin(me)) throw new ApiError(403, "NOT_ADMIN", message);
  }
  const MINE = "/api/me/directory-identity";
  const routes = new Hono<ApiEnv>()
    .get(MINE, async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const mine = source ? await linked(me.id) : undefined;
      return c.json({
        enabled: !!source,
        linked: !!mine,
        ...(mine ? { displayName: mine.display_name } : {}),
      });
    })
    // 自己連結：兩邊的密碼都驗過，不用管理員代辦
    .post(MINE, async (c) => {
      const me = c.get("me");
      const req = c.req.raw;
      requireHuman(me);
      if (!source) throw notFound("沒有啟用公司登入");
      await requireReauth(me);
      limits.assertAllowed(req);
      const body = await readJson(req);
      await limits.assertHuman(req, body.turnstileToken);
      const identity = await verifyIdentity(body, req);
      if (!identity)
        throw limits.failure(req, "LOGIN_FAILED", "公司帳號或密碼不對。");
      return c.json(await link(me, me.id, identity));
    })
    // 管理員先查是誰，再連結
    .get("/api/platform/directory-identity", async (c) => {
      const me = c.get("me");
      requirePlatformAdmin(me, "只有平台管理員能查公司身分");
      await requireReauth(me);
      const company = sourceFor(c.req.raw);
      const login = readLogin(queryOf(c).login);
      const identity = await askEnabled(() => company.lookupByLogin(login));
      return c.json({ id: identity.id, displayName: identity.displayName });
    })
    .put("/api/participants/:id/directory-identity", async (c) => {
      const me = c.get("me");
      const id = c.req.param("id");
      requirePlatformAdmin(me, "只有平台管理員能連結公司身分");
      await requireReauth(me);
      const company = sourceFor(c.req.raw);
      const { directoryId } = await readJson(c.req.raw);
      if (typeof directoryId !== "string" || !UUID.test(directoryId))
        throw invalid("請選擇有效的公司身分");
      const [person] = await orm
        .select({ id: participants.id })
        .from(participants)
        .where(and(eq(participants.id, id), isActiveHuman));
      if (!person) throw notFound("找不到成員");
      const identity = await askEnabled(() => company.lookupById(directoryId));
      return c.json(await link(me, id, identity));
    });
  return {
    routes,
    enabled: !!source,
    autoAdmission: isAuto,
    scope: source?.scope,
    linked,
    link,
    verify,
    verifyIdentity,
    checkActor,
    refresh,
    /** 用公司登入名稱邀請 */
    async inviteRecipient(login: unknown, req: Request) {
      const company = sourceFor(req);
      const name = readLogin(login);
      const { id } = await askEnabled(() => company.lookupByLogin(name));
      return { scope: company.scope, id };
    },
  };
}
export type Directory = ReturnType<typeof companyDirectory>;
