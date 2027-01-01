// 專案清單，放在記憶體。幾乎每個請求都要用，但專案很少改：
// 改專案的請求結束時換一個新的版本記號，別台伺服器每分鐘只讀這個記號，變了才整張重讀
import { asc, eq, isNull } from "drizzle-orm";
import { readKindsOf, saveSetting } from "../app-settings.ts";
import { changeTracker } from "../change-tracker.ts";
import type { Orm } from "../db/client.ts";
import { app_settings, projects } from "../db/schema.ts";
import type { Project } from "./project-names.ts";
import { projectCodes } from "./workspace-activation.ts";

export const PROJECTS_VERSION = "projects_ver";
/** 沒換記號也要整張重讀，以防有人直接改資料庫 */
const MAX_AGE_MS = 10 * 60_000;

type ByText = Record<string, string>;
interface Deps {
  orm: Orm;
  /** 多久比一次版本記號 */
  checkEveryMs: number;
  /** 新站還沒有專案 */
  createFirst(): Promise<unknown>;
}

export function projectRows({ orm, checkEveryMs, createFirst }: Deps) {
  /** 沒封存的專案 id。原地更新，別的模組拿的是同一個陣列 */
  const PROJECTS: string[] = [];
  let rows: Project[] = [];
  /** current：專案 → 代號；former：舊代號 → 專案 */
  let codes: { current: ByText; former: ByText } = { current: {}, former: {} };
  /** 上次確認是最新的時間；0 是要重讀 */
  let checkedAt = 0;
  let loadedAt = 0;
  let version: string | null = null;
  /** 清掉幾次。讀到一半被清掉的話，讀到的可能是舊的，下次要再讀 */
  let generation = 0;
  /** 這個請求改了專案，結束時要換版本記號 */
  let isTouched = false;

  function forget() {
    generation++;
    checkedAt = 0;
    version = null;
  }
  const changes = changeTracker(forget);

  async function readVersion() {
    const [row] = await orm
      .select({ value: app_settings.value })
      .from(app_settings)
      .where(eq(app_settings.key, PROJECTS_VERSION));
    return row?.value ?? "";
  }
  const readRows = () =>
    orm
      .select()
      .from(projects)
      .where(isNull(projects.deleted_at))
      .orderBy(asc(projects.created_at), asc(projects.id));
  /** 正在還原備份：專案還沒寫進來，不能當成新站 */
  async function isRestoring() {
    const count = await orm.$count(
      app_settings,
      eq(app_settings.key, "restore_state"),
    );
    return count > 0;
  }
  /** 沒設代號的專案，代號從網址英文名來 */
  async function readCodes(list: Project[]) {
    const saved = await readKindsOf(orm, ["pcode", "pcodeold", "slug"]);
    const former = Object.fromEntries(saved.pcodeold);
    const current = projectCodes(
      list,
      Object.fromEntries(saved.pcode),
      Object.fromEntries(saved.slug),
      former,
    ) as ByText;
    return { current, former };
  }
  /**
   * true：這個請求要改專案，一定重讀。
   * fresh：要最新的，先比版本記號，沒變就不重讀。
   * 不帶：一分鐘內直接用現有的
   */
  async function load(force: boolean | "fresh" = false) {
    const now = Date.now();
    if (force === true) {
      changes.mark();
      isTouched = true;
    } else if (rows.length && changes.byOther()) return; // 他提交之後會重讀
    const started = generation;
    let latest: string | null = null;
    if (force !== true && checkedAt && rows.length) {
      if (force !== "fresh" && now - checkedAt < checkEveryMs) return;
      latest = await readVersion();
      if (
        started === generation &&
        now - loadedAt < MAX_AGE_MS &&
        latest === version
      ) {
        checkedAt = now;
        return;
      }
    }
    // 先讀記號再讀專案：中間有人改的話，下次比對就會不一樣
    latest ??= await readVersion();
    rows = await readRows();
    if (!rows.length && !(await isRestoring())) {
      await createFirst();
      rows = await readRows();
    }
    PROJECTS.splice(
      0,
      PROJECTS.length,
      ...rows.filter(({ archived }) => !archived).map(({ id }) => id),
    );
    codes = await readCodes(rows);
    loadedAt = Date.now();
    checkedAt = started === generation ? loadedAt : 0;
    version = latest;
  }
  /** 剛改了專案：下一次整張重讀 */
  function invalidate() {
    changes.mark();
    generation++;
    checkedAt = 0;
    isTouched = true;
  }
  /** 請求結束時呼叫：有改專案就換版本記號，讓別台伺服器知道 */
  async function publish() {
    if (!isTouched) return;
    isTouched = false;
    const next = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
    await saveSetting(orm, PROJECTS_VERSION, next).catch(() => {});
    version = next;
  }
  return {
    /** 別台伺服器改過：下一次整張重讀 */
    forget,
    PROJECTS,
    rows: () => rows,
    codes: () => codes,
    find: (id: string | null | undefined) => rows.find((row) => row.id === id),
    nameOf: (id: string) => rows.find((row) => row.id === id)?.name || id,
    load,
    invalidate,
    publish,
  };
}
export type ProjectRows = ReturnType<typeof projectRows>;
