// 真的送出去：解開金鑰、加上驗證和簽章、再檢查一次網址，回應遮掉金鑰才往外給
import type { AllowedUrl, FlowAddresses } from "./flow-addresses.ts";
import {
  authenticationOf,
  type Connection,
  methodOf,
  timeoutOf,
} from "./flow-connection-store.ts";
import {
  deliveryMask,
  readResponse,
  requestRecord,
  type SavedRequest,
} from "./flow-delivery-mask.ts";
import type { FlowOutsideDeps } from "./flow-outside.ts";
import { buildPayload, isTooLong, type PayloadValues } from "./flow-payload.ts";
import { ModelError } from "../../cloud/model-client.ts";
import { outsideTransaction } from "../../request-transaction.ts";

/** 這麼長的路徑片段可能是金鑰 */
const LONG_PART = 12;
/** 這幾種過一陣子可能就好了 */
const TEMPORARY = [408, 425, 429];

/** 送一次的結果 */
export interface Outcome {
  ok: boolean;
  status?: number;
  error?: string;
  /** 再送也沒用 */
  stop?: boolean;
  response?: string;
  ms?: number;
  /** 送到哪裡的雜湊，再送一次時比對 */
  targetHash?: string;
  /** 真的送出去才有 */
  request?: Partial<SavedRequest>;
  replayable?: boolean;
}
const stopped = (error: string): Outcome => ({ ok: false, error, stop: true });

const encode = (text: string) => new TextEncoder().encode(text);
const toBase64 = (text: string) =>
  btoa(Array.from(encode(text), (byte) => String.fromCharCode(byte)).join(""));
async function signBody(secret: string, text: string) {
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  const key = await crypto.subtle.importKey(
    "raw",
    encode(secret),
    algorithm,
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encode(text));
  return Array.from(new Uint8Array(signature), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
function whyRefused(status: number) {
  if (status >= 300 && status < 400) return "對方要轉到別的網址，不跟";
  if (status === 401 || status === 403)
    return `對方拒收（${status}）：金鑰不對`;
  return status === 404 ? "網址找不到（404）" : `對方回 ${status}`;
}
function outcomeOf(status: number): Outcome {
  if (status >= 200 && status < 300) return { ok: true, status };
  const stop = status >= 300 && status < 500 && !TEMPORARY.includes(status);
  return { ok: false, status, error: whyRefused(status), stop };
}

export function flowRequests({
  addresses,
  decrypt,
  sha256,
  fetchOutside,
}: Pick<FlowOutsideDeps, "decrypt" | "sha256" | "fetchOutside"> & {
  addresses: FlowAddresses;
}) {
  /** 網址、標頭，和裡面的秘密 */
  async function open(connection: Connection, body: string, id: string) {
    const url = await decrypt(connection.urlEnc);
    const { type, user, header, secretEnc } = authenticationOf(connection);
    const secret = secretEnc ? await decrypt(secretEnc) : "";
    const secrets = [secret];
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Aigile-Run": id,
    };
    if (type === "bearer") headers.Authorization = `Bearer ${secret}`;
    if (type === "basic")
      headers.Authorization = `Basic ${toBase64(`${user}:${secret}`)}`;
    if (type === "header") headers[header as string] = secret;
    if (type === "hmac") {
      const time = String(Math.floor(Date.now() / 1000));
      headers["X-Aigile-Timestamp"] = time;
      headers["X-Aigile-Signature"] =
        `sha256=${await signBody(secret, `${time}.${body}`)}`;
    }
    for (const { name, valueEnc } of connection.headers ?? []) {
      headers[name] = await decrypt(valueEnc);
      secrets.push(headers[name]);
    }
    return { url, headers, secrets };
  }
  function maskFor(
    { url }: AllowedUrl,
    headers: Record<string, string>,
    secrets: string[],
    { callback }: Record<string, unknown>,
  ) {
    const { href, searchParams, pathname } = new URL(url);
    const signature =
      typeof callback === "string"
        ? /\/api\/flow-callback\/run_[\w-]+\/([0-9a-f]{64})$/.exec(
            callback,
          )?.[1]
        : null;
    return deliveryMask([
      ...secrets,
      headers.Authorization,
      headers["X-Aigile-Signature"],
      signature,
      href,
      ...searchParams.values(),
      ...pathname.split("/").filter((part) => part.length >= LONG_PART),
    ]);
  }

  /** expectedTarget：再送一次時，網址要跟原本的一樣 */
  async function post(
    connection: Connection,
    base: string | undefined,
    payload: Record<string, unknown>,
    id: string,
    expectedTarget?: string,
  ): Promise<Outcome> {
    const body = JSON.stringify(payload);
    const opened = await open(connection, body, id).catch(() => null);
    if (!opened) return stopped("網址或金鑰解不開，請專案負責人重填");
    const { url, headers, secrets } = opened;
    const checked = addresses.check(url, base);
    if (!checked.ok) return stopped(checked.error);
    const targetHash = await sha256(checked.url);
    if (expectedTarget && targetHash !== expectedTarget)
      return stopped("連線網址已變更，原紀錄不能重送");
    const startedAt = Date.now();
    const method = methodOf(connection);
    const mask = maskFor(checked, headers, secrets, payload);
    const shownUrl = `${new URL(checked.url).protocol}//${checked.host}/••••`;
    const record = requestRecord(
      { method, url: shownUrl, headers, payload },
      mask,
    );
    const timeout = timeoutOf(connection);
    const send = addresses.isTest(url) ? fetch : fetchOutside;
    const finish = (outcome: Outcome): Outcome => ({
      ...outcome,
      ms: Date.now() - startedAt,
      targetHash,
      ...record,
    });
    try {
      const { status, response } = await outsideTransaction(async () => {
        const reply = await send(checked.url, {
          method,
          redirect: "manual",
          signal: AbortSignal.timeout(timeout),
          headers,
          body,
        });
        const { status } = reply;
        return { status, response: await readResponse(reply, mask) };
      });
      return finish({ ...outcomeOf(status), response });
    } catch (error) {
      if (error instanceof ModelError)
        return finish({
          ok: false,
          error: mask.text(error.message),
          stop: error.kind === "blocked",
        });
      const { name } = (error ?? {}) as Partial<Error>;
      const isLate = name === "TimeoutError" || name === "AbortError";
      return finish({
        ok: false,
        error: isLate
          ? `送不到：等了 ${timeout / 1000} 秒對方沒回應`
          : "連不到對方",
        stop: false,
      });
    }
  }
  /** 照連線設定的格式填好再送 */
  async function send(
    connection: Connection,
    base: string | undefined,
    values: PayloadValues,
    extra?: Record<string, string>,
  ): Promise<Outcome> {
    let payload: Record<string, unknown>;
    try {
      payload = buildPayload(connection, values, extra);
    } catch (error) {
      return stopped((error as Error).message);
    }
    if (connection.body?.mode === "json" && isTooLong(payload))
      return stopped("送出的 JSON 超過 8 KB");
    return post(connection, base, payload, values.id);
  }
  return { post, send };
}
export type FlowRequests = ReturnType<typeof flowRequests>;
