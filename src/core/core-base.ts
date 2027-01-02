// 每個功能都要用的：加了保護的資料庫、交易、即時通道、背景工作、編號和 Token、設定
import { createAccessShadow } from "../access/access-shadow.ts";
import { ApiError } from "../api.ts";
import { type AppConfig, readConfig } from "../app-config.ts";
import { saveSetting } from "../app-settings.ts";
import { backgroundWork } from "../background-work.ts";
import { databaseError, openOrm } from "../db/client.ts";
import type { Database } from "../guarded-writes.ts";
import type { LiveHub } from "../messages/live-push.ts";
import { type Files, KEY_FINGERPRINT, masterKey } from "../cloud/master-key.ts";
import { app_settings } from "../db/schema.ts";
import { readSetting } from "../access/permission-lists.ts";
import { parseLimit, readBody, readJson } from "../request-body.ts";
import {
  afterCommit,
  type Pool,
  requestTransactions,
} from "../request-transaction.ts";
import type { Disk } from "../knowledge/document-storage.ts";
import { resolveDocStorage } from "../backup/restore-doc-storage.ts";
import { bindRestoreWrites } from "../restore-write-guard.ts";
import type { Releases } from "../site-info.ts";
import {
  newToken,
  nowIso,
  randId,
  randomBytes,
  sha256,
  tokenKey,
} from "../tokens.ts";
import {
  workspaceWrites,
  type WorkspaceDeployment,
} from "../projects/workspace-writes.ts";

/** node/db-pg.ts，或包在它外面的保護 */
interface AppDatabase extends Database {
  pool: Pool;
  /** 自動編號接到目前最大號之後 */
  syncIds(): Promise<void>;
}
interface FileStorage extends Partial<Files> {
  put(key: string, bytes: Uint8Array): Promise<unknown>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<unknown>;
  /** 存在資料庫裡的，要改用加了保護的那一個 */
  forDatabase?(db: AppDatabase): FileStorage;
  /** 還沒搬進資料庫的舊檔案在哪裡 */
  onDisk?: Pick<Disk, "get"> | null;
}
/** src/messages/live.ts */
export interface Live extends LiveHub {
  open(
    who: { id: string; kind: string },
    options: { signal: AbortSignal },
  ):
    | { response: Response; send(type: string): unknown; error?: undefined }
    | { error: string };
  dropPerson(id: string, workspace?: string): unknown;
  size(): number;
  lastEventAt(): string | null;
}
export interface AppOptions {
  db: AppDatabase;
  /** 接入規格、API 參考、流程說明 */
  docText: string;
  apiRefText?: string;
  flowsText?: string;
  releases?: Releases | null;
  config?: AppConfig;
  /** 訊息附件和技能包 */
  storage?: FileStorage | null;
  /** 專案文件；沒有就不能上傳 */
  docStorage?: FileStorage | null;
  /** AI 下載的腳本 → SHA-256，寫進接入設定讓 AI 核對 */
  scriptHashes?: Record<string, string>;
  /** LIVE=0 時沒有 */
  live?: Live | null;
  workspaceDeployment?: WorkspaceDeployment | null;
}
type Probe = Parameters<typeof createAccessShadow>[0]["onDifference"];
/** 測試用：每個請求都比對，差異交給它 */
const PROBE = Symbol.for("aigile.accessShadow");

/** 提交之後才推 */
const afterCommitOnly = (live: Live): Live => ({
  ...live,
  toPeople: (...args) => afterCommit(() => live.toPeople(...args)),
  dropPerson: (...args) => afterCommit(() => live.dropPerson(...args)),
});

export function openBase(options: AppOptions) {
  const { config = {}, scriptHashes = {} } = options;
  const restoreWrites = bindRestoreWrites(options.db);
  // 丟出 ApiError 是正常的拒絕，只留 keepSoFar 之前寫的；其他錯誤整個回復
  const transactions = requestTransactions(options.db, {
    expected: (error) => databaseError(error) instanceof ApiError,
  });
  const live = options.live ? afterCommitOnly(options.live) : null;

  let { db } = restoreWrites;
  const probe = (globalThis as { [PROBE]?: Probe })[PROBE];
  const shadow =
    config.accessShadow === "1" || probe
      ? createAccessShadow({
          db,
          onDifference:
            probe ??
            ((item) => console.warn("權限比對差異", JSON.stringify(item))),
        })
      : null;
  if (shadow) ({ db } = shadow);
  const orm = openOrm(db);
  const bound = (storage: FileStorage | null | undefined) =>
    storage?.forDatabase?.(db) ?? storage ?? null;
  const rawDocStorage = bound(options.docStorage);
  const docStorage = resolveDocStorage(db, rawDocStorage);
  const { background, flush } = backgroundWork({
    run: transactions.background,
  });

  /** 存成 JSON 的設定；沒有、壞掉都是 null */
  async function getJson<Value>(key: string): Promise<Value | null> {
    try {
      return JSON.parse((await readSetting(orm, key)) ?? "null");
    } catch {
      return null;
    }
  }
  async function setJson(key: string, value: unknown) {
    await saveSetting(orm, key, JSON.stringify(value));
  }
  return {
    /** 每個模組都可以拿的 */
    tools: {
      orm,
      db,
      readJson,
      readBody,
      parseLimit,
      getJson,
      setJson,
      nowIso,
      randId,
      randomBytes,
      newToken,
      tokenKey,
      sha256,
    },
    config,
    settings: readConfig(config),
    scriptHashes,
    transactions,
    restoreWrites,
    workspaces: workspaceWrites(orm, options.workspaceDeployment ?? null),
    shadow,
    hasShadowProbe: !!probe,
    storage: bound(options.storage),
    docStorage,
    /** 還原備份用：沒有把檔名換成還原後的那一份 */
    rawDocStorage,
    vault: masterKey({
      given: config.masterKey,
      storage: docStorage,
      async register(fingerprint, replace = false) {
        if (replace) await saveSetting(orm, KEY_FINGERPRINT, fingerprint);
        else
          await orm
            .insert(app_settings)
            .values({ key: KEY_FINGERPRINT, value: fingerprint })
            .onConflictDoNothing();
        return (await readSetting(orm, KEY_FINGERPRINT)) ?? "";
      },
    }),
    live,
    background,
    flushBackground: flush,
  };
}
export type Base = ReturnType<typeof openBase>;
