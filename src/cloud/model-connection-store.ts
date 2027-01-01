// 模型設定的資料：網址、加密的金鑰、勾選的模型。給專案的設定頁、舊設定搬家、雲端 AI 共用
import { asc, count, eq } from "drizzle-orm";
import { usageByConnection, type Usage } from "./cloud-usage.ts";
import type { Orm } from "../db/client.ts";
import { cloud_agents, model_connections as saved } from "../db/schema.ts";
import { checkModelUrl } from "./model-addresses.ts";
import type { FailureKind } from "./model-client.ts";
import { isOfficial, labelOf } from "./model-providers.ts";

const MAX_LOG = 200;

export type Connection = typeof saved.$inferSelect;
/** 變更紀錄。moved：從全站設定搬過來的，畫面照語言組字 */
interface Change {
  at: string;
  by: string | null;
  byName: string;
  text: string;
  moved?: { name: string; last4: string };
}

export function modelsOf({ models }: Connection): string[] {
  try {
    const list: unknown = JSON.parse(models || "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
/** 不是供應者自己的網址 */
export const isPrivate = ({ kind, url }: Connection) => !isOfficial(kind, url);
const hostOf = (url: string) =>
  URL.canParse(url) ? new URL(url).hostname : "";

const STATUS: Partial<Record<FailureKind, string>> = {
  key: "key_error",
  quota: "quota",
  unreachable: "unreachable",
  model: "model_error",
};
/** 呼叫失敗後，這組設定的狀態 */
export const statusAfter = (kind: FailureKind) => STATUS[kind] ?? "error";

export interface ConnectionStoreDeps {
  orm: Orm;
  nowIso(): string;
  getJson(key: string): Promise<unknown>;
  setJson(key: string, value: unknown): Promise<unknown>;
  invalidatePeople(): void;
}

export function connectionStore({
  orm,
  nowIso,
  getJson,
  setJson,
  invalidatePeople,
}: ConnectionStoreDeps) {
  async function find(id: string) {
    const [connection] = await orm.select().from(saved).where(eq(saved.id, id));
    return connection as Connection | undefined;
  }
  const listIn = (project: string) =>
    orm
      .select()
      .from(saved)
      .where(eq(saved.project, project))
      .orderBy(asc(saved.created_at));
  /** 幾隻 AI 在用、今天的用量 */
  async function usage() {
    const rows = await orm
      .select({ id: cloud_agents.connection_id, users: count() })
      .from(cloud_agents)
      .groupBy(cloud_agents.connection_id);
    const usedBy = new Map(rows.map(({ id, users }) => [id, users]));
    return { usedBy, today: await usageByConnection(orm) };
  }
  /** 金鑰只給看末四碼，一般成員連末四碼都看不到（withKey） */
  function view(
    connection: Connection,
    { usedBy, today }: Partial<Awaited<ReturnType<typeof usage>>> = {},
    withKey = true,
  ) {
    const { id, project, name, kind, url, status } = connection;
    const { last_test, last_test_at, key_enc, key_last4 } = connection;
    const isOwn = isPrivate(connection);
    const none: Usage = { runs: 0, tokens: 0 };
    return {
      id,
      project: project || null,
      name,
      kind,
      kindLabel: labelOf(kind),
      url,
      official: !isOwn,
      private: isOwn,
      privateHost: isOwn ? hostOf(url) : null,
      insecure: !!checkModelUrl(url).insecure,
      hasKey: !!key_enc,
      keyLast4: withKey ? key_last4 || null : null,
      models: modelsOf(connection),
      status,
      lastTest: last_test || null,
      lastTestAt: last_test_at ? new Date(last_test_at).toISOString() : null,
      usedBy: usedBy?.get(id) ?? 0,
      today: today?.get(id) ?? none,
    };
  }

  const logKey = (project: string) => `model_conn_log:${project}`;
  const readLog = async (project: string) =>
    ((await getJson(logKey(project))) as Change[] | null) || [];
  async function record(
    project: string,
    by: { id: string | null; name: string },
    text: string,
    moved?: Change["moved"],
  ) {
    const change: Change = {
      at: nowIso(),
      by: by.id,
      byName: by.name,
      text,
      ...(moved ? { moved } : {}),
    };
    const log = [change, ...(await readLog(project))];
    await setJson(logKey(project), log.slice(0, MAX_LOG));
  }

  /** 回傳幾隻 AI 因此叫不醒 */
  async function remove({ id, name }: Connection) {
    await orm.delete(saved).where(eq(saved.id, id));
    const affected = await orm
      .update(cloud_agents)
      .set({
        state: "error",
        state_note: `模型設定「${name}」已刪除，請專案負責人或管理員改選別組設定`,
      })
      .where(eq(cloud_agents.connection_id, id))
      .returning({ id: cloud_agents.ai_id });
    invalidatePeople();
    return affected.length;
  }
  return { find, listIn, usage, view, readLog, record, remove };
}
export type ConnectionStore = ReturnType<typeof connectionStore>;
