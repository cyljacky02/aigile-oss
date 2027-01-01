// 電腦上的腳本：啟動器登記名稱（指令不上傳，只留在主人的電腦）、領工作、回報結果
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  invalid,
  type Person,
  type RequestScope,
} from "../../api.ts";
import { readJsonOf } from "../../app-settings.ts";
import { flow_runs as runs, launchers } from "../../db/schema.ts";
import { answerFinished, MAX_REPORT_BYTES } from "./flow-callbacks.ts";
import type { FlowConnectionStore } from "./flow-connection-store.ts";
import type { FlowOutsideDeps } from "./flow-outside.ts";
import { readText } from "./flow-payload.ts";
import type { FlowRunRecords } from "./flow-run-records.ts";
import type { FlowRunResults } from "./flow-run-results.ts";
import type { Launcher } from "../../launcher/launcher-devices.ts";
import { keepSoFar } from "../../request-transaction.ts";

const MINUTE = 60_000;
/** 這麼久沒連線，畫面上算離線 */
const OFFLINE_MS = 3 * MINUTE;
/** 腳本跑完之後，留給電腦回報的時間 */
const REPORT_MS = 2 * MINUTE;
const MAX_SCRIPTS = 20;
const MAX_PROJECTS = 10;
const MAX_NAME = 40;
const MAX_TIMEOUT_SECONDS = 86_400;
const MAX_WAITING = 5;
const KIND = "launcherScripts";
const SCRIPT_ID = /^scr_[a-z0-9]{16}$/;
/** 失敗的原因，啟動器只給代號 */
const REASONS = new Map([
  ["exit", "結束碼不是 0"],
  ["timeout", "跑太久被停掉"],
  ["notRegistered", "那台電腦沒有登記這支腳本"],
  ["folderMissing", "資料夾不見了"],
  ["spawnFailed", "啟動不了"],
  ["interrupted", "跑到一半啟動器關掉"],
]);
/** 再跑也沒用的 */
const FINAL_REASONS: unknown[] = ["notRegistered", "folderMissing"];

interface SavedScript {
  id: string;
  name: string;
  projects: string[];
  timeoutSec: number;
}
/** 專案可以用的腳本 */
export interface LauncherScript {
  id: string;
  name: string;
  timeoutSec: number;
  launcherId: string;
  launcherName: string;
  ownerId: string;
  ownerName: string;
  online: boolean;
  lastSeenAt: number;
}

export function flowScripts({
  orm,
  setJson,
  readJson,
  requireLauncher,
  ready,
  peopleMap,
  projectsOf,
  isReadOnly,
  isKnownProject,
  sha256,
  newToken,
  store,
}: Pick<
  FlowOutsideDeps,
  | "orm"
  | "setJson"
  | "readJson"
  | "requireLauncher"
  | "ready"
  | "peopleMap"
  | "projectsOf"
  | "isReadOnly"
  | "isKnownProject"
  | "sha256"
  | "newToken"
> & { store: FlowConnectionStore }) {
  /** 沒停用的電腦登記的 */
  async function listAll() {
    const saved = await readJsonOf<SavedScript[]>(orm, KIND);
    if (!saved.size) return [];
    const active = await orm
      .select({
        id: launchers.id,
        owner_id: launchers.owner_id,
        name: launchers.name,
        last_seen_at: launchers.last_seen_at,
      })
      .from(launchers)
      .where(isNull(launchers.revoked_at));
    const byId = new Map(active.map((launcher) => [launcher.id, launcher]));
    return [...saved].flatMap(([id, scripts]) => {
      const launcher = byId.get(id);
      return launcher ? scripts.map((script) => ({ ...script, launcher })) : [];
    });
  }
  /** 這個專案可以用的：電腦的主人要還在專案裡，而且能寫入 */
  async function listFor(
    ctx: Partial<RequestScope>,
    project: string,
  ): Promise<LauncherScript[]> {
    const all = await listAll();
    if (!all.length) return [];
    const people = await peopleMap(ctx);
    return all.flatMap(({ id, name, timeoutSec, projects, launcher }) => {
      const owner = people.get(launcher.owner_id);
      if (
        !projects.includes(project) ||
        owner?.status !== "active" ||
        !projectsOf(owner).includes(project) ||
        isReadOnly(owner, project)
      )
        return [];
      const lastSeenAt = launcher.last_seen_at || 0;
      return {
        id,
        name,
        timeoutSec,
        launcherId: launcher.id,
        launcherName: launcher.name,
        ownerId: owner.id,
        ownerName: owner.name,
        online: Date.now() - lastSeenAt < OFFLINE_MS,
        lastSeenAt,
      };
    });
  }

  // ---------- 登記 ----------
  /** 主人能寫入的專案才算 */
  function readScript(
    value: Partial<Record<string, unknown>> | null | undefined,
    owner: Person | undefined,
  ) {
    const { projects, timeoutSec } = value ?? {};
    const given = Array.isArray(projects) ? projects : [];
    const names = given.filter((each) => typeof each === "string");
    const allowed = [...new Set<string>(names)]
      .slice(0, MAX_PROJECTS)
      .filter(
        (project) =>
          owner &&
          isKnownProject(project) &&
          projectsOf(owner).includes(project) &&
          !isReadOnly(owner, project),
      );
    return {
      id: readText(value?.id, 40),
      name: readText(value?.name, MAX_NAME + 1),
      projects: allowed,
      timeoutSec: timeoutSec as number,
    };
  }
  /** 哪一項不對；都對是 null */
  function problemOf({ id, name, projects, timeoutSec }: SavedScript) {
    if (!SCRIPT_ID.test(id)) return "id";
    if (!name || name.length > MAX_NAME) return "name";
    if (
      !Number.isInteger(timeoutSec) ||
      timeoutSec < 1 ||
      timeoutSec > MAX_TIMEOUT_SECONDS
    )
      return "timeoutSec";
    return projects.length ? null : "project";
  }
  async function register(
    ctx: Partial<RequestScope>,
    launcher: Launcher,
    given: unknown[],
  ) {
    const owner = (await peopleMap(ctx)).get(launcher.owner_id);
    const accepted = new Map<string, SavedScript>();
    const skipped: { id: string; why: string }[] = [];
    for (const value of given) {
      const script = readScript(value as Record<string, unknown>, owner);
      const { id } = script;
      const why = accepted.has(id) ? "id" : problemOf(script);
      if (why) skipped.push({ id, why });
      else accepted.set(id, script);
    }
    // 別台電腦已經用的不收，不能冒用別人的腳本
    const others = (await listAll()).filter(
      (script) => script.launcher.id !== launcher.id,
    );
    const taken = new Set(others.map(({ id }) => id));
    const mine: SavedScript[] = [];
    for (const script of accepted.values())
      if (taken.has(script.id)) skipped.push({ id: script.id, why: "taken" });
      else mine.push(script);
    await setJson(`${KIND}:${launcher.id}`, mine);
    return { accepted: mine.map(({ id }) => id), skipped };
  }

  // ---------- 領工作、回報 ----------
  /** 輪詢時順便給：排給這台、還沒過期、專案開著的 */
  async function runsFor({ id }: Pick<Launcher, "id">) {
    const waiting = await orm
      .select({ id: runs.id, ref: runs.ref, project: runs.project })
      .from(runs)
      .where(
        and(
          eq(runs.state, "queued"),
          eq(runs.kind, "script"),
          eq(runs.launcher_id, id),
          gt(runs.next_at, Date.now()),
        ),
      )
      .orderBy(asc(runs.next_at))
      .limit(MAX_WAITING);
    const isOn = new Map<string, boolean>();
    for (const { project } of waiting)
      if (!isOn.has(project)) isOn.set(project, (await store.read(project)).on);
    return waiting
      .filter(({ project }) => isOn.get(project))
      .map((run) => ({
        id: run.id,
        action: "script",
        scriptId: run.ref,
        project: run.project,
      }));
  }

  function scriptRoutes({
    records,
    results,
  }: {
    records: FlowRunRecords;
    results: FlowRunResults;
  }) {
    async function runOf(launcher: Launcher, id: string) {
      const run = await records.findRun(id);
      if (run?.kind !== "script" || run.launcher_id !== launcher.id)
        throw new ApiError(404, "NOT_FOUND", "找不到這個工作");
      return run;
    }
    /** 領走，回傳回報要用的鑰匙；資料庫只存雜湊 */
    async function claim(
      ctx: Partial<RequestScope>,
      launcher: Launcher,
      id: string,
    ) {
      const run = await runOf(launcher, id);
      if (run.state !== "queued")
        throw new ApiError(409, "CLAIMED", "已經領過或結案");
      await ready();
      const context = await records.contextOf(run);
      const script = (await listFor(ctx, run.project)).find(
        (each) => each.id === run.ref && each.launcherId === launcher.id,
      );
      let why = "";
      if (!context) why = "卡片或步驟不見了";
      else if (!context.settings.on) why = "專案沒有打開對外連線與腳本";
      else if (!script) why = "腳本沒有登記了";
      else if (!(await records.isCurrent(context, run))) why = "這一步已經作廢";
      if (why || !script) {
        await results.fail(run, why, true);
        keepSoFar(); // 這一筆已經結束，不是這次沒領到
        throw new ApiError(409, "GONE", "這個工作已經不用跑");
      }
      const key = newToken();
      const now = Date.now();
      const claimed = await orm
        .update(runs)
        .set({
          state: "sending",
          tries: sql`${runs.tries} + 1`,
          claim_hash: await sha256(key),
          next_at: now + script.timeoutSec * 1000 + REPORT_MS,
          updated_at: now,
        })
        .where(and(eq(runs.id, run.id), eq(runs.state, "queued")))
        .returning({ id: runs.id });
      if (!claimed.length) throw new ApiError(409, "CLAIMED", "已經領過");
      return { key };
    }
    return new Hono<ApiEnv>()
      .post("/api/launcher/scripts", async (c) => {
        const launcher = await requireLauncher(c.req.raw);
        const { scripts } = (await readJson(c.req.raw)) ?? {};
        if (!Array.isArray(scripts) || scripts.length > MAX_SCRIPTS)
          throw invalid(`scripts 要是最多 ${MAX_SCRIPTS} 筆`);
        await ready();
        return c.json(await register(c.get("ctx"), launcher, scripts));
      })
      .post("/api/launcher/runs/:id/claim", async (c) => {
        const launcher = await requireLauncher(c.req.raw);
        const id = c.req.param("id");
        return c.json(await claim(c.get("ctx"), launcher, id));
      })
      .post("/api/launcher/runs/:id/result", async (c) => {
        const launcher = await requireLauncher(c.req.raw);
        const run = await runOf(launcher, c.req.param("id"));
        const body = await readJson(c.req.raw, MAX_REPORT_BYTES);
        const { ok, key, reason, exitCode } = body ?? {};
        if (typeof ok !== "boolean") throw invalid("ok 需為 true／false");
        const { claim_hash } = run;
        if (!claim_hash || (await sha256(String(key || ""))) !== claim_hash)
          throw new ApiError(403, "BAD_KEY", "領取的鑰匙不對");
        const finished = answerFinished(run, ok);
        if (finished) return c.json(finished);
        const code = Number.isInteger(exitCode) ? `結束碼 ${exitCode}` : "";
        if (ok) await results.finish(run, "ok", code);
        else {
          const what = REASONS.get(String(reason)) ?? "失敗";
          const why = code ? `${what}，${code}` : what;
          await results.fail(run, why, FINAL_REASONS.includes(reason));
        }
        return c.json({ ok: true });
      });
  }
  return { listFor, runsFor, scriptRoutes };
}
export type FlowScripts = ReturnType<typeof flowScripts>;
