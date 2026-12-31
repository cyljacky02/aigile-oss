// 排程工作，伺服器每十分鐘叫一次：清除過期的、封存完成的卡、提醒流程、推進自動步驟
import { sql } from "drizzle-orm";
import { failureOf, type Orm } from "./db/client.ts";
import { app_settings } from "./db/schema.ts";

const HOUR_MS = 60 * 60_000;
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
  /** 要掃過所有卡片的工作，全部伺服器合起來隔一段時間才做一次。先搶到的做 */
  async function isDue(name: string, force: boolean) {
    if (!(every > 0)) return true;
    const now = Date.now();
    const claimed = await orm
      .insert(app_settings)
      .values({ key: `sched_at:${name}`, value: String(now) })
      .onConflictDoUpdate({
        target: app_settings.key,
        set: { value: String(now) },
        setWhere: sql`cast(${app_settings.value} as bigint) <= ${now - every}`,
      })
      .returning({ key: app_settings.key })
      .catch(() => [true]); // 時間壞掉就照做
    return force || claimed.length > 0;
  }
  /** 台灣時間凌晨三點那一次 */
  function isNight() {
    const now = new Date();
    return now.getUTCHours() === 19 && now.getUTCMinutes() < 10;
  }
  const ackStale = async (force = false) =>
    force || isNight() ? jobs.ackStale() : 0;
  /** 失敗只記下來，其他照做 */
  const quietly = (name: string, work: Work<unknown>) =>
    inTransaction(work).catch((error: unknown) => {
      console.error(`${name} failed:`, failureOf(error));
      return 0;
    });

  /** force：伺服器啟動的那一次，重的工作一定做 */
  async function run({ force = false } = {}) {
    const generation = await restore.snapshot();
    if (await restore.current()) return { skipped: "restore-in-progress" };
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
      };
    });
  }
  return { run, ackStale };
}
