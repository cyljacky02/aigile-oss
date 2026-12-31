// 用專案的模型設定呼叫模型：讀清單、測試連線，和平台的功能直接問一次
import type { MasterKey } from "./master-key.ts";
import {
  ModelError,
  QUICK_TIMEOUT_MS,
  type Endpoint,
  type ModelClient,
} from "./model-client.ts";
import {
  modelsOf,
  statusAfter,
  type Connection,
  type ConnectionStore,
} from "./model-connection-store.ts";
import type { ToolDefinition, Turn } from "./model-formats.ts";
import { labelOf } from "./model-providers.ts";

interface Deps {
  store: ConnectionStore;
  secrets: MasterKey;
  client: ModelClient;
}

export function projectModels({ store, secrets, client }: Deps) {
  const keyOf = ({ key_enc }: Connection) => secrets.decrypt(key_enc);
  /** 供應者有哪些模型。金鑰解不開也算失敗，不丟錯 */
  async function list(endpoint: Endpoint, readKey: () => Promise<string>) {
    try {
      return { models: await client.listModels(endpoint, await readKey()) };
    } catch (error) {
      if (!(error instanceof ModelError)) throw error;
      return { models: null, error: error.message, errorKind: error.kind };
    }
  }
  /** 請模型回一句話 */
  async function tryOut(connection: Connection, chosen: string) {
    const started = Date.now();
    try {
      const key = await keyOf(connection);
      const model = chosen || modelsOf(connection)[0];
      if (!model)
        throw new ModelError(
          "model",
          0,
          "還沒有可用的模型，請先勾選或輸入模型",
        );
      const ping: Turn[] = [{ role: "user", text: "ping" }];
      await client.chat(
        connection,
        key,
        model,
        "Reply with OK.",
        ping,
        null,
        16,
        QUICK_TIMEOUT_MS,
      );
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      const message = `連線成功：${model} 回應 ${seconds} 秒`;
      return { ok: true, status: "ok", message };
    } catch (error) {
      if (!(error instanceof ModelError)) throw error;
      const { kind, status, message } = error;
      const isRefused = kind === "key" && status;
      return {
        ok: false,
        status: statusAfter(kind),
        message: isRefused ? `${message}。請按「換金鑰」重貼` : message,
        errorKind: kind,
      };
    }
  }
  // ---------- 平台的功能直接問模型：不算一輪，也不給平台的工具 ----------
  async function usableModels(project: string) {
    const rows = await store.listIn(project);
    return rows
      .filter(({ status }) => status !== "key_error")
      .flatMap((connection) =>
        modelsOf(connection).map((model) => ({
          connectionId: connection.id,
          name: connection.name,
          kindLabel: labelOf(connection.kind),
          model,
        })),
      );
  }
  /** 只能用這個專案的設定、勾選過的模型 */
  async function complete(
    project: string,
    question: {
      connectionId: string;
      model: string;
      system: string;
      convo: Turn[];
      tools?: ToolDefinition[];
      maxOut: number;
    },
  ) {
    const { connectionId, model, system, convo, tools, maxOut } = question;
    const connection = await store.find(connectionId);
    if (
      connection?.project !== project ||
      !modelsOf(connection).includes(model)
    )
      throw new ModelError("model", 0, "這個模型不在專案的模型設定裡");
    const key = await keyOf(connection);
    return client.chat(connection, key, model, system, convo, tools, maxOut);
  }

  return { keyOf, list, tryOut, usableModels, complete };
}
export type ProjectModels = ReturnType<typeof projectModels>;
