// 成員表，放在記憶體。幾乎每個請求都要用，但成員很少改：
// 改成員的請求結束時換一個新的版本記號，別台伺服器每三十秒只讀這個記號，變了才整張重讀。
// 在線時間一直在變、不換記號，所以同時補上最近有活動的人
import { asc, eq, gt, sql } from "drizzle-orm";
import type { Person, RequestScope } from "../api.ts";
import { saveSetting } from "../app-settings.ts";
import { changeTracker } from "../change-tracker.ts";
import type { Orm } from "../db/client.ts";
import {
  app_settings,
  cloud_agents,
  model_connections,
  participants,
} from "../db/schema.ts";

const VERSION = "people_ver";
const MINUTE = 60_000;
/** 沒換記號也要整張重讀，以防有人直接改資料庫；找不到的人也這麼久才再找一次 */
const MAX_AGE_MS = 10 * MINUTE;
/** 前景網頁每 60 秒寫一次在線時間 */
const HUMAN_ONLINE_MS = 1.5 * MINUTE;
/** AI 每 15 分鐘來一次 */
const AI_ONLINE_MS = 20 * MINUTE;

/** 雲端 AI 多這幾欄 */
export interface Member extends Person {
  cloud_conn?: true;
  cloud_kind?: string;
  cloud_url?: string;
  /** 模型設定有問題，叫不醒 */
  cloud_err?: string;
}
type Members = Map<string, Member>;
/** 同一個請求從頭到尾用同一份成員表 */
interface Scope extends RequestScope {
  people?: Members | null;
  /** 讀的時候是第幾代，見 isCurrent */
  peopleGen?: number;
  /** 這個請求已經整張重讀過 */
  peopleFresh?: boolean;
}
interface Loaded {
  members: Members;
  version: string;
  loadedAt: number;
  /** 上次確認版本記號 */
  checkedAt: number;
  /** 上次補在線時間 */
  seenAt: number;
}
interface Deps {
  orm: Orm;
  /** 多久比一次版本記號 */
  checkEveryMs: number;
  /** 從成員算出來的也要清掉 */
  onForget(): void;
}

export const isAiAlive = ({ last_seen_at }: Person) =>
  Date.now() - last_seen_at < AI_ONLINE_MS;
/** 雲端 AI 隨時可以叫醒 */
export const isOnline = (person: Member, now = Date.now()) =>
  person.status === "active" &&
  (!!person.cloud_conn ||
    now - person.last_seen_at <
      (person.kind === "ai" ? AI_ONLINE_MS : HUMAN_ONLINE_MS));

export function peopleCache({ orm, checkEveryMs, onForget }: Deps) {
  let loaded: Loaded | null = null;
  /** 清掉幾次。讀到一半被清掉的話，讀到的可能是舊的：這個請求照用，但不能留給別人 */
  let generation = 0;
  /** 有請求改了成員，結束時要換版本記號 */
  let isTouched = false;
  /** 整張重讀也找不到的人 → 什麼時候找的 */
  const absent = new Map<string, number>();

  function forget() {
    absent.clear();
    generation++;
    loaded = null;
    onForget();
  }
  const changes = changeTracker(forget);

  async function readVersion() {
    const [row] = await orm
      .select({ value: app_settings.value })
      .from(app_settings)
      .where(eq(app_settings.key, VERSION));
    return row?.value ?? "";
  }
  async function readCloud() {
    const rows = await orm
      .select({
        id: cloud_agents.ai_id,
        state: cloud_agents.state,
        note: cloud_agents.state_note,
        kind: model_connections.kind,
        url: model_connections.url,
      })
      .from(cloud_agents)
      .leftJoin(
        model_connections,
        eq(model_connections.id, cloud_agents.connection_id),
      );
    return new Map(rows.map((row) => [row.id, row]));
  }
  /** 照加入順序 */
  async function readMembers() {
    const rows = (await orm
      .select()
      .from(participants)
      .orderBy(asc(sql`${participants}.rowid`))) as Member[];
    const cloud = await readCloud();
    for (const member of rows) {
      const agent = cloud.get(member.id);
      if (!agent) continue;
      member.cloud_conn = true;
      member.cloud_kind = agent.kind ?? "";
      member.cloud_url = agent.url ?? "";
      if (agent.state === "error")
        member.cloud_err = agent.note || "模型設定有問題";
    }
    return new Map(rows.map((member) => [member.id, member]));
  }
  async function loadAll(ctx: Scope) {
    const now = Date.now();
    const started = generation;
    const before = loaded;
    // 先讀記號再讀成員：中間有人改的話，下次比對就會不一樣
    const version = await readVersion();
    const members = await readMembers();
    if (started === generation && loaded === before && !changes.byOther())
      loaded = { members, version, loadedAt: now, checkedAt: now, seenAt: now };
    ctx.people = members;
    ctx.peopleGen = started;
    ctx.peopleFresh = true;
    return members;
  }
  /** 補上別台伺服器記的在線時間和叫醒次數。false：查的時候快取被清掉了 */
  async function refreshSeen(cache: Loaded) {
    const started = generation;
    const now = Date.now();
    const rows = await orm
      .select({
        id: participants.id,
        last_seen_at: participants.last_seen_at,
        standby_at: participants.standby_at,
        wake_day: participants.wake_day,
        wake_count: participants.wake_count,
        wake_at: participants.wake_at,
      })
      .from(participants)
      .where(gt(participants.last_seen_at, cache.seenAt - 5_000));
    if (loaded !== cache || started !== generation) return false;
    for (const { id, last_seen_at, standby_at, ...wake } of rows) {
      const member = cache.members.get(id);
      if (!member) continue;
      member.last_seen_at = Math.max(member.last_seen_at, last_seen_at);
      member.standby_at = Math.max(member.standby_at ?? 0, standby_at ?? 0);
      if ((wake.wake_at ?? 0) >= (member.wake_at ?? 0))
        Object.assign(member, wake);
    }
    cache.seenAt = now;
    return true;
  }
  async function membersFor(ctx: Scope) {
    const cache = loaded;
    const now = Date.now();
    if (!cache || now - cache.loadedAt > MAX_AGE_MS) return loadAll(ctx);
    const started = generation;
    if (now - cache.checkedAt > checkEveryMs) {
      cache.checkedAt = now;
      const isSame = (await readVersion()) === cache.version;
      if (!isSame || !(await refreshSeen(cache))) return loadAll(ctx);
    }
    ctx.people = cache.members;
    ctx.peopleGen = started;
    return cache.members;
  }
  /** needed：一定要找得到的人。別台伺服器剛加的，這裡還沒有，所以缺人就整張重讀，每個請求最多一次 */
  async function read(ctx: Scope, needed: (string | null)[] = []) {
    const members = ctx.people ?? (await membersFor(ctx));
    if (ctx.peopleFresh) return members;
    const missing = needed.filter(
      (id): id is string =>
        !!id &&
        !members.has(id) &&
        Date.now() - (absent.get(id) ?? 0) >= MAX_AGE_MS,
    );
    if (!missing.length) return members;
    const latest = await loadAll(ctx);
    if (absent.size > 500) absent.clear();
    for (const id of missing) if (!latest.has(id)) absent.set(id, Date.now());
    return latest;
  }
  return {
    read,
    /** 別台改過：下一次比版本 */
    recheck() {
      if (loaded) loaded.checkedAt = 0;
    },
    /** 這個請求改了成員：下一次整張重讀 */
    invalidate() {
      changes.mark();
      forget();
      isTouched = true;
    },
    /** 換版本記號，讓別台伺服器知道。請求結束時有改才換；force 是整批改完馬上換 */
    async publish(force = false) {
      if (!isTouched && !force) return;
      isTouched = false;
      const next = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
      await saveSetting(orm, VERSION, next).catch(() => {});
    },
    /** 這個人登入了，但快取裡沒有他（別台剛加的）：只有這台要重讀 */
    expect(id: string) {
      if (!loaded || loaded.members.has(id)) return;
      loaded = null;
      onForget();
    },
    /** 剛寫進資料庫的在線時間、叫醒次數，快取也要改；不用整張重讀 */
    note(id: string, saved: Partial<Member>) {
      const member = loaded?.members.get(id);
      if (member) Object.assign(member, saved);
    },
    /** 這個請求手上的成員還是最新的，算出來的東西可以留給別人用 */
    isCurrent: (ctx: Scope) =>
      !!ctx.people && ctx.peopleGen === generation && !changes.byOther(),
  };
}
