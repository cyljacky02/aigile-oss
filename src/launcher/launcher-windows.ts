// 開好的視窗：電腦回報還開著沒，主人在網頁停止。停止有兩種：立刻關，或先請 AI 收尾
import {
  and,
  type Column,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  invalid,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
} from "../api.ts";
import type { Orm } from "../db/client.ts";
import {
  ai_state,
  launcher_jobs as jobs,
  launchers,
  participants,
} from "../db/schema.ts";
import type { DirectMessages } from "../messages/direct-messages.ts";
import { type LauncherDevices, ONLINE_MS } from "./launcher-devices.ts";

/** 請 AI 收尾最多等這麼久；到了只問人，不自動關 */
const WRAP_MS = 2 * 60_000;
const MAX_WINDOWS = 20;
const KEY = /^[0-9a-f]{64}$/;
const WRAPPED = "[收尾完成]";
const ASK_TO_WRAP =
  "[停止視窗] 我要關掉你這個視窗，請在 2 分鐘內收尾：1. 停在安全的地方，不要開始新工作；2. 用 aigile_memory 存目前進度；3. 用 aigile_dm 回我一則，開頭寫「[收尾完成]」，後面一句做到哪、還剩什麼。平台收到那一則就會關視窗；沒做完的照實寫，不算交接。";

interface Deps {
  orm: Orm;
  readJson: ReadJson;
  sha256(text: string): Promise<string>;
  requireHuman(me: Person): void;
  peopleMap(ctx: RequestScope): Promise<People>;
  projectsOf(person: Person): string[];
  /** 發私訊 */
  writeDm: DirectMessages["write"];
  requireLauncher: LauncherDevices["requireLauncher"];
}

/** 已經有時間的不改 */
const keep = (column: Column, now: number) => sql`coalesce(${column}, ${now})`;

export function launcherWindows({
  orm,
  readJson,
  sha256,
  requireHuman,
  peopleMap,
  projectsOf,
  writeDm,
  requireLauncher,
}: Deps) {
  const isUnclosed = isNull(jobs.window_closed_at);
  const isStarted = inArray(jobs.status, ["pending", "opened"]);
  async function findPerson(id: string) {
    const [person] = await orm
      .select()
      .from(participants)
      .where(eq(participants.id, id));
    return person as Person | undefined;
  }

  /** 視窗自己連上來，才請 AI 收尾、開始倒數；離線時排著的，連上之前不動 */
  async function startWrap(id: string) {
    const now = Date.now();
    const [job] = await orm
      .update(jobs)
      .set({ wrap_started_at: now, wrap_until: now + WRAP_MS })
      .where(
        and(
          eq(jobs.id, id),
          isNotNull(jobs.wrap_requested_at),
          isNull(jobs.wrap_started_at),
          isNull(jobs.stop_requested_at),
        ),
      )
      .returning({ ai: jobs.ai_id, owner: jobs.owner_id });
    if (!job) return;
    const ai = await findPerson(job.ai);
    const human = await findPerson(job.owner);
    if (!ai || !human) return;
    await writeDm({
      human,
      ai,
      from: human.id,
      project: projectsOf(ai)[0] ?? null,
      requestId: `stop_${id}`,
      text: ASK_TO_WRAP,
    }).catch(() => {});
  }
  /** AI 回「[收尾完成]」：只認這隻 AI 正在收尾的視窗，有的話回 true。isSent：私訊送出了，可以關視窗 */
  async function wrapDone(me: Person, text: string, isSent?: boolean) {
    if (me.kind !== "ai" || !text.startsWith(WRAPPED)) return false;
    const isWrapping = and(
      eq(jobs.ai_id, me.id),
      eq(jobs.status, "opened"),
      isUnclosed,
      isNotNull(jobs.wrap_started_at),
      isNull(jobs.wrap_done_at),
    );
    if (!(await orm.$count(jobs, isWrapping))) return false;
    if (!isSent) return true;
    const [memory] = await orm
      .select({ at: ai_state.updated_at })
      .from(ai_state)
      .where(eq(ai_state.participant_id, me.id));
    const savedAt = Date.parse(memory?.at ?? "") || 0;
    const now = Date.now();
    await orm
      .update(jobs)
      .set({
        wrap_done_at: now,
        // 收尾開始之後有存進度才算
        wrap_saved: sql`case when ${savedAt} >= ${jobs.wrap_started_at} then 1 else 0 end`,
        stop_requested_at: keep(jobs.stop_requested_at, now),
      })
      .where(isWrapping);
    return true;
  }

  /** wrap 先收尾；now 立刻關；wait 再等兩分鐘；cancel 取消還沒送到電腦的 */
  function changeFor(action: unknown, now: number) {
    const wrap_requested_at = keep(jobs.wrap_requested_at, now);
    if (action === "wrap") return { set: { wrap_requested_at } };
    if (action === "now")
      return {
        set: {
          wrap_requested_at,
          stop_requested_at: keep(jobs.stop_requested_at, now),
        },
      };
    if (action === "wait")
      return {
        set: { wrap_until: now + WRAP_MS },
        when: and(
          isNotNull(jobs.wrap_started_at),
          isNull(jobs.stop_requested_at),
        ),
      };
    if (action !== "cancel")
      throw invalid("action 需為 wrap、now、wait 或 cancel");
    const offline = orm
      .select({ id: launchers.id })
      .from(launchers)
      .where(lte(launchers.last_seen_at, now - ONLINE_MS));
    return {
      set: { wrap_requested_at: null, stop_requested_at: null },
      when: and(
        isNull(jobs.wrap_started_at),
        isNotNull(jobs.wrap_requested_at),
        inArray(jobs.launcher_id, offline),
      ),
    };
  }
  /** 只停畫面上那幾個視窗，之後新開的不受影響 */
  async function stop(me: Person, ai: Person, body: Record<string, unknown>) {
    const { jobIds, action } = body;
    if (
      !Array.isArray(jobIds) ||
      !jobIds.length ||
      jobIds.length > MAX_WINDOWS ||
      jobIds.some((id) => typeof id !== "string")
    )
      throw invalid("請選擇要停止的視窗");
    const change = changeFor(action, Date.now());
    const ids = [...new Set(jobIds as string[])];
    const isChosen = and(
      inArray(jobs.id, ids),
      eq(jobs.ai_id, ai.id),
      isUnclosed,
    );
    const open = await orm
      .select({ stop_hash: jobs.stop_hash })
      .from(jobs)
      .innerJoin(
        launchers,
        and(
          eq(launchers.id, jobs.launcher_id),
          eq(launchers.owner_id, jobs.owner_id),
          isNull(launchers.revoked_at),
        ),
      )
      .where(
        and(isChosen, eq(jobs.owner_id, me.id), eq(jobs.status, "opened")),
      );
    if (open.length !== ids.length)
      throw new ApiError(
        409,
        "WINDOW_CHANGED",
        "視窗已經關掉或換了一個，請看最新狀態。",
      );
    if (open.some(({ stop_hash }) => !stop_hash))
      throw new ApiError(
        409,
        "OLD_LAUNCHER",
        "這個視窗是舊版啟動器開的，網頁停不了，請到那台電腦直接關掉視窗。",
      );
    const changed = await orm
      .update(jobs)
      .set(change.set)
      .where(and(isChosen, isNotNull(jobs.stop_hash), change.when))
      .returning({ id: jobs.id });
    if (!changed.length)
      throw new ApiError(
        409,
        "STOP_CHANGED",
        action === "cancel"
          ? "已經送到那台電腦，取消不了。"
          : "狀態已經變了，請看最新狀態。",
      );
    return { ok: true, action };
  }

  /** 視窗每兩秒來一次：第一把金鑰就定下來。沒有要改就只讀不寫。回傳要不要關 */
  async function report(
    id: string,
    launcher: string,
    hash: string,
    isClosed: boolean,
  ) {
    const isFirst = and(isNull(jobs.stop_hash), isUnclosed);
    const isThis = and(
      eq(jobs.id, id),
      eq(jobs.launcher_id, launcher),
      isNotNull(jobs.setup_claimed_at),
      isStarted,
      or(eq(jobs.stop_hash, hash), isFirst),
    );
    let [window] = await orm.select().from(jobs).where(isThis);
    const isNew = window?.stop_hash !== hash;
    if (window && (isNew || (isClosed && window.window_closed_at === null)))
      [window] = await orm
        .update(jobs)
        .set({
          stop_hash: hash,
          ...(isClosed
            ? { window_closed_at: keep(jobs.window_closed_at, Date.now()) }
            : {}),
        })
        .where(isThis)
        .returning();
    if (!window) throw new ApiError(409, "SESSION_CHANGED", "Invalid session");
    const isStopping = window.stop_requested_at !== null;
    const mustWrap =
      window.wrap_requested_at !== null && window.wrap_started_at === null;
    if (!isClosed && mustWrap && !isStopping) await startWrap(id);
    return isStopping;
  }

  const routes = new Hono<ApiEnv>()
    .post("/api/my-ais/:id/stop", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const ai = (await peopleMap(c.get("ctx"))).get(c.req.param("id"));
      if (ai?.kind !== "ai" || ai.status === "deleted")
        throw new ApiError(404, "NOT_FOUND", "找不到這隻 AI");
      if (ai.owner_id !== me.id)
        throw new ApiError(
          403,
          "FORBIDDEN",
          "只有這隻 AI 的主人能停止它的視窗",
        );
      return c.json(await stop(me, ai, await readJson(c.req.raw)));
    })
    .post("/api/launcher/jobs/:id/session", async (c) => {
      const launcher = await requireLauncher(c.req.raw);
      const { key, closed } = await readJson(c.req.raw);
      if (typeof key !== "string" || !KEY.test(key))
        throw invalid("Invalid session key");
      const id = c.req.param("id");
      const hash = await sha256(key);
      return c.json({
        stop: await report(id, launcher.id, hash, closed === true),
      });
    })
    // 啟動器發現視窗的程式已經不在（關掉、重開機），視窗自己來不及回報時靠這個
    .post("/api/launcher/jobs/:id/closed", async (c) => {
      const launcher = await requireLauncher(c.req.raw);
      const closed = await orm
        .update(jobs)
        .set({ window_closed_at: keep(jobs.window_closed_at, Date.now()) })
        .where(
          and(
            eq(jobs.id, c.req.param("id")),
            eq(jobs.launcher_id, launcher.id),
            isStarted,
          ),
        )
        .returning({ id: jobs.id });
      if (!closed.length)
        throw new ApiError(404, "NOT_FOUND", "找不到已開啟的視窗");
      return c.json({ closed: true });
    });
  return { routes, wrapDone };
}
