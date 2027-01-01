// 專案的對外連線：存在 app_settings 的 flowExt:<專案>，網址和金鑰都加密。每條最近一次的結果另外存一筆，不跟改設定互相蓋掉
import { eq, sql } from "drizzle-orm";
import { ApiError, type Person } from "../../api.ts";
import { readJsonOf } from "../../app-settings.ts";
import { NOTE } from "../../cards/card-view.ts";
import type { ConnectionTemplate } from "./flow-connection-library.ts";
import type { FlowOutsideDeps } from "./flow-outside.ts";
import { type PayloadBody, readText } from "./flow-payload.ts";
import { failureOf } from "../../db/client.ts";
import { app_settings, project_events } from "../../db/schema.ts";

const HOUR = 3600_000;
const DEFAULT_RETRIES = 2;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_EVENT = 300;
const MAX_ERROR = 200;

/** 通知對象：人、角色、負責人、群組、連線 */
export interface Target {
  kind: string;
  id?: string;
}
export interface Authentication {
  type: string;
  user?: string;
  header?: string;
  secretEnc?: string;
  last4?: string;
}
export interface SavedHeader {
  name: string;
  valueEnc: string;
}
/** 連線自己選的「什麼時候送」；step 是 * 表示任何一步 */
export interface StepSubscription {
  flow?: string;
  step: string;
  ev: string;
}
export interface Connection {
  id: string;
  name: string;
  /** notify 送通知、act 請它做事 */
  kind?: string;
  host?: string;
  insecure?: boolean;
  urlEnc?: string;
  method?: string;
  auth?: Authentication;
  /** 舊的寫法，當成 Bearer */
  keyEnc?: string;
  last4?: string;
  headers?: SavedHeader[];
  body?: PayloadBody;
  events?: StepSubscription[];
  subscriptions?: string[];
  cardTypes?: string[];
  retry?: number;
  timeoutMs?: number;
  autoPause?: boolean;
  template?: ConnectionTemplate;
  /** 暫停中：誰、什麼時候、是不是自動的 */
  enabled?: boolean;
  offBy?: string;
  offAt?: string;
  offAuto?: boolean;
  resumedAt?: number;
  by?: string;
  at?: string;
}
export interface FlowSettings {
  on: boolean;
  /** 舊格式的內容要不要帶標題 */
  sendTitle: boolean;
  /** 流程失敗時通知誰 */
  failTo: Target | null;
  conns: Connection[];
  /** 這個站的網址，背景送的時候用 */
  base?: string;
}
/** 最近一次的結果，和今天成功幾則 */
export interface LastResult {
  at: number;
  ok: boolean;
  err: string;
  day: string;
  n: number;
}

export const authenticationOf = (connection: Connection): Authentication =>
  connection.auth ||
  (connection.keyEnc
    ? {
        type: "bearer",
        secretEnc: connection.keyEnc,
        last4: connection.last4 || "",
      }
    : { type: "none" });
export const isPaused = ({ enabled }: Connection) => enabled === false;
/** 會送通知：不是請它做事的，也沒有暫停 */
export const isNotifying = (connection: Connection) =>
  connection.kind !== "act" && !isPaused(connection);
export const methodOf = ({ method }: Connection) => method || "POST";
export const retriesOf = ({ retry }: Connection) => retry ?? DEFAULT_RETRIES;
export const triesOf = (connection: Connection) => 1 + retriesOf(connection);
export const timeoutOf = ({ timeoutMs }: Connection) =>
  timeoutMs || DEFAULT_TIMEOUT_MS;
/** 沒選卡片類型的，人類紀錄以外都送 */
export const matchesCard = (
  { cardTypes }: Connection,
  card: { type: string } | null | undefined,
) =>
  cardTypes?.length
    ? cardTypes.includes(card?.type as string)
    : card?.type !== NOTE;
export const isSameTarget = (
  one: Target | null | undefined,
  other: Target | null | undefined,
) =>
  !!one &&
  !!other &&
  one.kind === other.kind &&
  (one.id || "") === (other.id || "");
/** 「今天」照台灣時間 */
export const today = () =>
  new Date(Date.now() + 8 * HOUR).toISOString().slice(0, 10);

export function findConnection({ conns }: FlowSettings, id: unknown) {
  const connection = conns.find((each) => each.id === id);
  if (!connection) throw new ApiError(404, "NOT_FOUND", "找不到這條連線");
  return connection;
}

const settingsKey = (project: string) => `flowExt:${project}`;
const resultsKey = (project: string) => `flowExtStat:${project}`;

export function connectionStore({
  orm,
  getJson,
  setJson,
  nowIso,
}: Pick<FlowOutsideDeps, "orm" | "getJson" | "setJson" | "nowIso">) {
  async function read(project: string): Promise<FlowSettings> {
    const saved = await getJson<Partial<FlowSettings>>(settingsKey(project));
    return { on: false, sendTitle: false, failTo: null, conns: [], ...saved };
  }
  const save = (project: string, settings: FlowSettings, base: string) =>
    setJson(settingsKey(project), { ...settings, ...(base ? { base } : {}) });
  /** 每個專案的連線，看範本有沒有人在用 */
  async function listAll() {
    const all = await readJsonOf<Partial<FlowSettings>>(orm, "flowExt");
    return [...all.values()].flatMap(({ conns }) => conns ?? []);
  }
  const readResults = async (project: string) =>
    (await getJson<Record<string, LastResult | undefined>>(
      resultsKey(project),
    )) ?? {};
  async function forgetResult(project: string, id: string) {
    const results = await readResults(project);
    if (!results[id]) return;
    delete results[id];
    await setJson(resultsKey(project), results);
  }
  /** 直接改這一條的那一格：同時送好幾則也不會互相蓋掉。記不起來不影響送出 */
  async function recordResult(
    project: string,
    id: string,
    ok: boolean,
    error?: string,
  ) {
    const day = today();
    const count = ok ? 1 : 0;
    const err = ok ? "" : readText(error, MAX_ERROR);
    const result: LastResult = { at: Date.now(), ok, err, day, n: count };
    const saved = sql`${app_settings.value}::jsonb -> ${id}::text`;
    const total = sql`${count}::bigint + CASE WHEN ${saved} ->> 'day' = ${day}
      THEN COALESCE((${saved} ->> 'n')::bigint, 0) ELSE 0 END`;
    try {
      await orm
        .insert(app_settings)
        .values({
          key: resultsKey(project),
          value: JSON.stringify({ [id]: result }),
        })
        .onConflictDoUpdate({
          target: app_settings.key,
          set: {
            value: sql`jsonb_set(${app_settings.value}::jsonb, ARRAY[${id}]::text[],
              (excluded.value::jsonb -> ${id}::text) || jsonb_build_object('n', ${total}))::text`,
          },
        });
    } catch (error) {
      console.error("flow ext stat failed:", failureOf(error));
    }
  }
  /** 改目前設定裡的這一條，不用舊的整份蓋掉管理員剛存的。回傳有沒有真的暫停 */
  async function pauseFailing(project: string, id: string) {
    const key = settingsKey(project);
    const { rows } = await orm.execute(sql`
      UPDATE ${app_settings} a SET value = jsonb_set(a.value::jsonb,
        ARRAY['conns', (j.i - 1)::text],
        j.conn || jsonb_build_object('enabled', false, 'offAuto', true, 'offAt', ${nowIso()}::text))::text
      FROM LATERAL jsonb_array_elements(
        (SELECT value::jsonb FROM ${app_settings} WHERE ${eq(app_settings.key, key)}) -> 'conns')
        WITH ORDINALITY AS j(conn, i)
      WHERE a.key = ${key} AND a.value::jsonb -> 'conns' -> ((j.i - 1)::int) = j.conn
        AND j.conn ->> 'id' = ${id} AND j.conn ->> 'autoPause' IN ('true', '1')
        AND COALESCE(j.conn ->> 'enabled', 'true') IN ('true', '1')
      RETURNING a.key`);
    return rows.length > 0;
  }
  /** 專案的異動紀錄 */
  async function record(
    project: string,
    actor: Pick<Person, "id">,
    line: string,
  ) {
    await orm.insert(project_events).values({
      project_id: project,
      at: nowIso(),
      actor_id: actor.id,
      text: line.slice(0, MAX_EVENT),
    });
  }
  return {
    read,
    save,
    listAll,
    readResults,
    forgetResult,
    recordResult,
    pauseFailing,
    record,
  };
}
export type FlowConnectionStore = ReturnType<typeof connectionStore>;
