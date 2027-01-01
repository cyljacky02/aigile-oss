// 配對：網頁發一個八碼的一次性碼，綁目前登入的人；在電腦上輸入，就換到那台電腦的金鑰。
// 十分鐘內有效，只能用一次。資料庫只存雜湊
import { and, desc, eq, exists, gt, isNull, lt, lte } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  type Db,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
} from "./api.ts";
import { asStatement, type Orm } from "./db/client.ts";
import {
  launcher_jobs as jobs,
  launcher_pair_codes as codes,
  launcher_pair_workspaces as paired,
  launchers,
  participants,
} from "./db/schema.ts";
import { isActiveOf, MACHINE, ONLINE_MS } from "./launcher-devices.ts";
import { type LauncherFolders, readFolder } from "./launcher-folders.ts";
import type { LauncherPairLimits } from "./launcher-pair-limits.ts";

const VALID_MS = 10 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** 不用容易看錯的 I、L、O、0、1 */
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE = /^[A-HJKMNP-Z2-9]{8}$/;

interface Deps {
  orm: Orm;
  db: Pick<Db, "batch">;
  readJson: ReadJson;
  randId(prefix: string): string;
  newToken(): string;
  sha256(text: string): Promise<string>;
  requireHuman(me: Person): void;
  peopleMap(ctx: RequestScope): Promise<People>;
  limits: LauncherPairLimits;
  folders: LauncherFolders;
}

const randomCode = () =>
  Array.from(
    crypto.getRandomValues(new Uint8Array(8)),
    (byte) => ALPHABET[byte % ALPHABET.length],
  ).join("");

export function launcherPairing({
  orm,
  db,
  readJson,
  randId,
  newToken,
  sha256,
  requireHuman,
  peopleMap,
  limits,
  folders,
}: Deps) {
  async function issue(owner_id: string) {
    const now = Date.now();
    await orm.delete(codes).where(lt(codes.expires_at, now - DAY_MS));
    const expires_at = now + VALID_MS;
    for (let tries = 0; tries < 5; tries++) {
      const otp = randomCode();
      const issued = await orm
        .insert(codes)
        .values({
          code: await sha256(otp),
          owner_id,
          created_at: now,
          expires_at,
        })
        .onConflictDoNothing({ target: codes.code })
        .returning({ code: codes.code });
      if (issued.length)
        return { otp, expiresAt: new Date(expires_at).toISOString() };
    }
    throw new ApiError(500, "INTERNAL", "暫時無法產生一次性碼，請稍後再試");
  }
  /** 網頁等電腦配好時一直問：用掉了就回是哪台電腦、哪個資料夾 */
  async function statusOf(me: Person, otp: unknown) {
    const hash =
      typeof otp === "string" && CODE.test(otp) ? await sha256(otp) : null;
    const [code] = hash
      ? await orm
          .select()
          .from(codes)
          .where(and(eq(codes.code, hash), eq(codes.owner_id, me.id)))
      : [];
    if (!code) throw new ApiError(404, "NOT_FOUND", "找不到這組一次性碼");
    if (!code.used_at)
      return { used: false, expired: code.expires_at <= Date.now() };
    const [found] = await orm
      .select({
        folder: paired.folder,
        id: launchers.id,
        name: launchers.name,
        platform: launchers.platform,
      })
      .from(paired)
      .innerJoin(
        launchers,
        and(eq(launchers.id, paired.returning_id), isActiveOf(me.id)),
      )
      .where(eq(paired.secret_hash, code.code));
    return {
      used: true,
      launcherId: found?.id ?? null,
      name: found?.name ?? "",
      platform: found?.platform ?? "",
      folder: found?.folder ?? "",
    };
  }

  /** 用掉配對碼，回傳是誰發的。檢查和用掉是同一句，同時送來的只有一個成功 */
  async function redeem(req: Request, given: unknown, now: number) {
    const limit = await limits.forRequest(req, now);
    await limit.assertAllowed();
    const otp = typeof given === "string" ? given.trim().toUpperCase() : "";
    if (!CODE.test(otp)) throw await limit.fail();
    const hash = await sha256(otp);
    const isOwnerActive = exists(
      orm
        .select({ id: participants.id })
        .from(participants)
        .where(
          and(
            eq(participants.id, codes.owner_id),
            eq(participants.status, "active"),
          ),
        ),
    );
    const [code] = await orm
      .update(codes)
      .set({ used_at: now })
      .where(
        and(
          eq(codes.code, hash),
          isNull(codes.used_at),
          gt(codes.expires_at, now),
          isNull(codes.browser_hash), // 舊流程留下的，不能用在這裡
          isOwnerActive,
          limit.isAllowed,
        ),
      )
      .returning({ owner: codes.owner_id });
    if (!code) throw await limit.fail();
    return { hash, owner: code.owner };
  }
  /** 帶著還能用的金鑰來的，是同一台。只有電腦名稱一樣不算 */
  async function findByToken(owner: string, token: unknown) {
    if (!token) return undefined;
    const hash = await sha256(String(token));
    const [launcher] = await orm
      .select({ id: launchers.id, name: launchers.name })
      .from(launchers)
      .where(and(isActiveOf(owner), eq(launchers.token_hash, hash)));
    return launcher;
  }
  /** 設定檔不見了，但認得是同一台電腦。在線的不算：還有別的啟動器在用，不能換掉它的金鑰 */
  async function findByMachine(
    owner: string,
    machine: string | null,
    now: number,
  ) {
    if (!machine) return undefined;
    const [launcher] = await orm
      .select({ id: launchers.id, name: launchers.name })
      .from(launchers)
      .where(
        and(
          isActiveOf(owner),
          eq(launchers.machine_hash, machine),
          lte(launchers.last_seen_at, now - ONLINE_MS),
        ),
      )
      .orderBy(desc(launchers.last_seen_at), desc(launchers.created_at))
      .limit(1);
    return launcher;
  }

  async function pair(ctx: RequestScope, req: Request) {
    const body = await readJson(req);
    const folder = readFolder(body.workspace);
    const name =
      String(body.name || "")
        .trim()
        .slice(0, 80) || "我的電腦";
    const platform = String(body.platform || "")
      .trim()
      .slice(0, 32);
    const now = Date.now();
    const { hash, owner } = await redeem(req, body.otp, now);
    const machine =
      typeof body.machine === "string" && MACHINE.test(body.machine)
        ? body.machine
        : null;
    const kept = await findByToken(owner, body.deviceToken);
    const same = kept ? undefined : await findByMachine(owner, machine, now);
    const existing = kept ?? same;
    const token = kept ? (body.deviceToken as string) : `lk_${newToken()}`;
    const id = existing?.id ?? randId("ln");
    const place = { launcher_id: id, folder };
    const ownerName = (await peopleMap(ctx)).get(owner)?.name ?? "";
    const latest = {
      platform,
      last_seen_at: now,
      token_hash: await sha256(token),
      ...(machine ? { machine_hash: machine } : {}),
    };
    const save = existing
      ? orm
          .update(launchers)
          .set(latest)
          .where(and(eq(launchers.id, id), isActiveOf(owner)))
      : orm
          .insert(launchers)
          .values({ ...latest, id, owner_id: owner, name, created_at: now });
    // 舊設定檔開的視窗已經管不到：紀錄當作關了，不擋重新啟動，也不會去關電腦上的視窗
    const forgetWindows = orm
      .update(jobs)
      .set({ window_closed_at: now })
      .where(
        and(
          eq(jobs.launcher_id, id),
          eq(jobs.status, "opened"),
          isNull(jobs.window_closed_at),
        ),
      );
    await db.batch([
      asStatement(save),
      ...(existing ? folders.withdraw(place) : []),
      ...(same ? [asStatement(forgetWindows)] : []),
      folders.register(place, body.folderControl),
      // 記下配上哪台、哪個資料夾給網頁顯示。不自動開 AI，主人看過是自己的電腦再按啟動
      asStatement(orm.delete(paired).where(lte(paired.expires_at, now))),
      asStatement(
        orm.insert(paired).values({
          secret_hash: hash,
          folder,
          expires_at: now + VALID_MS,
          returning_id: id,
        }),
      ),
    ]);
    return {
      generation: (await folders.find(place))?.generation,
      launcherId: id,
      token,
      name: existing?.name || name,
      ownerName,
    };
  }

  const routes = new Hono<ApiEnv>()
    .post("/api/launcher/otp", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      return c.json(await issue(me.id));
    })
    .post("/api/launcher/otp/status", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const { otp } = await readJson(c.req.raw);
      return c.json(await statusOf(me, otp));
    })
    .post("/api/launcher/pair", async (c) => {
      const { base } = c.env;
      return c.json({ ...(await pair(c.get("ctx"), c.req.raw)), base }, 201);
    });
  return { routes };
}
