// 排程工作，伺服器每十分鐘叫一次：清除過期的、封存完成的卡、提醒流程、推進自動步驟
import { sql } from "drizzle-orm";
import { failureOf, type Orm } from "./db/client.ts";
import { app_settings } from "./db/schema.ts";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** 每台伺服器的時鐘最多差這麼多 */
const CLOCK_ERROR_MS = 5 * 60_000;
/** 台灣時間凌晨三點 */
const NIGHT_UTC_HOUR = 19;
type Work<Result> = () => Promise<Result>;

interface Deps {
  orm: Orm;
  /** 重的工作多久一次；沒設定是一小時，0 是每次 */
  heavyEvery?: string | number;
  /** 一項一個交易，中間讓別人寫入 */
  inTransaction<Result>(work: Work<Result>): Promise<Result>;
  restore: {
    current(): Promise<unknown>;
    snapshot(): Promise<string>;
    /** 做到一半資料被還原的話，寫入會失敗 */
    guard<Result>(generation: string, work: Work<Result>): Promise<Result>;
  };
  /** 其他工作區可以寫入 */
  isSecondaryReady(): Promise<unknown>;
  jobs: {
    purgeProjects(includeSecondary: boolean): Promise<unknown>;
    purgeMessages(includeSecondary: boolean): Promise<unknown>;
    cleanFiles: Work<unknown>;
    archiveCards: Work<unknown>;
    expireProposals: Work<unknown>;
    ackStale: Work<unknown>;
    remindTimeouts: Work<unknown>;
    runFlows: Work<unknown>;
    remindQuestions: Work<unknown>;
    runCloudAis: Work<unknown>;
    /** 知識庫抽字抽到一半停掉的。自己提交，不能包在交易裡 */
    indexAgain: Work<unknown>;
    /** 專案文件從磁碟搬進資料庫。自己一份一份提交，不拿寫入的鎖 */
    moveDocuments: Work<unknown>;
    removeLostDocuments: Work<unknown>;
  };
}

export function schedule({
  orm,
  heavyEvery = "",
  inTransaction,
  restore,
  isSecondaryReady,
  jobs,
}: Deps) {
  const every = heavyEvery === "" ? HOUR_MS : Number(heavyEvery);
  /**
   * 全部伺服器合起來，上次做是在 before 之前才做，先搶到的做。哪一台當掉都沒關係，下次由別台搶。
   * 回傳 first 是以前從來沒做過
   */
  async function claim(
    name: string,
    before: number,
  ): Promise<"claimed" | "first" | null> {
    const now = Date.now();
    const value = String(now);
    const at = sql`cast(${app_settings.value} as bigint)`;
    const [claimed] = await orm
      .insert(app_settings)
      .values({ key: `sched_at:${name}`, value })
      .onConflictDoUpdate({
        target: app_settings.key,
        set: { value },
        // 比現在還晚：有一台的時鐘錯過，不能等到那時候
        setWhere: sql`${at} <= ${before} or ${at} > ${now + CLOCK_ERROR_MS}`,
      })
      .returning({ isFirst: sql<number>`(xmax = 0)::int` })
      .catch(() => [{ isFirst: 0 }]); // 時間壞掉就照做
    if (!claimed) return null;
    return claimed.isFirst ? "first" : "claimed";
  }
  /** 要掃過所有卡片的工作，隔一段時間才做一次 */
  async function isDue(name: string, force: boolean) {
    if (!(every > 0)) return true;
    const claimed = await claim(name, Date.now() - every);
    return force || claimed !== null;
  }
  /** 一天一次，台灣時間凌晨三點之後的第一次。那時候沒開機就晚點做；新站從第二天開始 */
  async function isNightDue() {
    const today = new Date();
    today.setUTCHours(NIGHT_UTC_HOUR, 0, 0, 0);
    const last = today.getTime() - (today.getTime() > Date.now() ? DAY_MS : 0);
    return (await claim("night", last - 1)) === "claimed";
  }
  const ackStale = async (force = false) =>
    force || (await isNightDue()) ? jobs.ackStale() : 0;
  /** 失敗只記下來，其他照做 */
  const noted = (name: string, done: Promise<unknown>) =>
    done.catch((error: unknown) => {
      console.error(`${name} failed:`, failureOf(error));
      return 0;
    });
  const quietly = (name: string, work: Work<unknown>) =>
    noted(name, inTransaction(work));

  /**
   * force：伺服器啟動的那一次，重的工作一定做。
   * everyMs：每台伺服器多久叫一次；這段時間裡別台做過就不做
   */
  async function run({ force = false, everyMs = 0 } = {}) {
    const generation = await restore.snapshot();
    if (await restore.current()) return { skipped: "restore-in-progress" };
    // 每台的計時器會差一點點，所以少算一成
    if (everyMs > 0) {
      const claimed = await claim("run", Date.now() - everyMs * 0.9);
      if (!claimed && !force) return { skipped: "done-by-another-server" };
    }
    return restore.guard(generation, async () => {
      const includeSecondary = !!(await isSecondaryReady());
      const isRemindDue = await isDue("flow-remind", force);
      const isArchiveDue = await isDue("archive", force);
      // 照順序一項一項做；清除和封存失敗就停，下次再來
      return {
        projectsPurged: await inTransaction(() =>
          jobs.purgeProjects(includeSecondary),
        ),
        messagesPurged: await inTransaction(() =>
          jobs.purgeMessages(includeSecondary),
        ),
        filesCleaned: await inTransaction(jobs.cleanFiles),
        cardsArchived: isArchiveDue
          ? await inTransaction(jobs.archiveCards)
          : 0,
        proposalsExpired: await jobs.expireProposals().catch(() => 0),
        pendingAutoAcked: await inTransaction(() => ackStale()).catch(() => 0),
        flowTimeouts: isRemindDue
          ? await quietly("flow timeouts", jobs.remindTimeouts)
          : 0,
        flowRuns: await quietly("flow runs", jobs.runFlows),
        flowQa: isRemindDue
          ? await quietly("flow qa", jobs.remindQuestions)
          : 0,
        cloudSteps: await quietly("cloud drain", jobs.runCloudAis),
        documentsIndexed: await noted("kb index", jobs.indexAgain()),
        documentsRemoved: isArchiveDue
          ? await quietly("lost documents", jobs.removeLostDocuments)
          : 0,
        documentsMoved: await noted("document move", jobs.moveDocuments()),
      };
    });
  }
  return { run, ackStale };
}
