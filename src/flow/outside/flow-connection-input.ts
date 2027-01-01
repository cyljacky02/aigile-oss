// 讀進來的連線設定：檢查每一項，網址、金鑰、標頭的值加密。新增、修改、還沒存的測試共用
import { ApiError, invalid } from "../../api.ts";
import { CARD_TYPES } from "../../cards/card-fields.ts";
import { assertAllowed, type FlowAddresses } from "./flow-addresses.ts";
import {
  type Authentication,
  authenticationOf,
  type Connection,
  type FlowSettings,
  type SavedHeader,
  type StepSubscription,
} from "./flow-connection-store.ts";
import type { FlowOutsideDeps } from "./flow-outside.ts";
import {
  assertReadable,
  PROJECT_EVENTS,
  readBody,
  readText,
} from "./flow-payload.ts";

export const KINDS = ["notify", "act"];
export const AUTH_TYPES = ["none", "bearer", "basic", "header", "hmac"];
const METHODS = ["POST", "PUT", "PATCH"];
const STEP_EVENTS = ["start", "done", "back", "stuck"];
const MAX_NAME = 40;
const MAX_SECRET = 2000;
const MIN_SIGNING_SECRET = 16;
const MAX_USER = 200;
const MAX_HEADERS = 10;
const MAX_HEADER_VALUE = 2000;
const MAX_EVENTS = 200;
const MAX_ID = 80;

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
/** 平台自己處理的標頭 */
const RESERVED_HEADERS = [
  "host",
  "content-length",
  "content-type",
  "transfer-encoding",
  "connection",
  "cookie",
  "set-cookie",
  "authorization",
  "proxy-authorization",
  "upgrade",
  "te",
  "trailer",
  "keep-alive",
  "expect",
];
const isReserved = (name: string) =>
  RESERVED_HEADERS.includes(name.toLowerCase()) ||
  /^(cf-|x-forwarded-|x-aigile-)/i.test(name);
export const isUsableHeader = (name: string) =>
  HEADER_NAME.test(name) && !isReserved(name);

export type AuthenticationInput = Partial<
  Record<"type" | "user" | "header" | "secret", unknown>
>;
/** 還沒檢查的內容。auth 是 null 等於沒帶 */
export interface ConnectionInput extends Record<string, unknown> {
  auth?: AuthenticationInput | null;
}
interface Change {
  settings: FlowSettings;
  input: ConnectionInput;
  /** 改之前的；新增是 null */
  previous: Connection | null;
  base: string;
  /** 只是要送測試，不會存 */
  isTest: boolean;
}

export function readHeaderName(value: unknown) {
  const name = readText(value, 65);
  if (!HEADER_NAME.test(name)) throw invalid("標頭名稱只能是英數與 - _");
  if (isReserved(name)) throw invalid(`「${name}」不能自己加，這個由平台處理`);
  return name;
}
function readSecret(value: unknown) {
  const secret = readText(value, MAX_SECRET + 1);
  if (secret.length > MAX_SECRET || /[^\x21-\x7e]/.test(secret))
    throw invalid("金鑰最多 2000 字，只能是英數與符號、不能有空白");
  return secret;
}
function readName({ conns }: FlowSettings, value: unknown, self: string) {
  const name = readText(value, MAX_NAME + 1);
  if (!name || name.length > MAX_NAME) throw invalid("連線名稱 1～40 字");
  if (conns.some((other) => other.id !== self && other.name === name))
    throw invalid("已經有同名的連線");
  return name;
}
/** 照固定的順序存 */
function readChoices(name: string, value: unknown, allowed: string[]) {
  if (!Array.isArray(value) || value.some((each) => !allowed.includes(each)))
    throw invalid(`${name} 包含不支援的選項`);
  return allowed.filter((each) => value.includes(each));
}
function readStepEvents(value: unknown) {
  if (!Array.isArray(value) || value.length > MAX_EVENTS)
    throw invalid("什麼時候送：太多了");
  const events = new Map<string, StepSubscription>();
  for (const each of value) {
    const step = readText(each?.step, MAX_ID);
    const flow = readText(each?.flow, MAX_ID);
    const ev = each?.ev;
    if (!step || !STEP_EVENTS.includes(ev))
      throw invalid(
        "什麼時候送：要有步驟（或 *＝任何一步）與 start、done、back、stuck",
      );
    const key = `${flow}|${step}|${ev}`;
    if (!events.has(key))
      events.set(key, { ...(flow ? { flow } : {}), step, ev });
  }
  return [...events.values()];
}
/** 用途、訂閱、重試這些不是秘密的 */
function readOptions(connection: Connection, input: ConnectionInput) {
  const { kind, subscriptions, cardTypes, retry, timeoutSec } = input;
  const { autoPause, method } = input;
  // 不認得的用途當一般格式
  if (KINDS.includes(kind as string)) connection.kind = kind as string;
  if (subscriptions !== undefined)
    connection.subscriptions = readChoices(
      "subscriptions",
      subscriptions,
      Object.keys(PROJECT_EVENTS),
    );
  if (cardTypes !== undefined)
    connection.cardTypes = readChoices("cardTypes", cardTypes, CARD_TYPES);
  if (connection.kind === "act") connection.subscriptions = [];
  if (retry !== undefined) {
    if (![0, 1, 2, 3].includes(retry as number))
      throw invalid("再試次數只能是 0～3");
    connection.retry = retry as number;
  }
  if (timeoutSec !== undefined) {
    if (timeoutSec !== 5 && timeoutSec !== 10)
      throw invalid("等待時間只能是 5 或 10 秒");
    connection.timeoutMs = timeoutSec * 1000;
  }
  if (autoPause !== undefined) {
    if (typeof autoPause !== "boolean")
      throw invalid("autoPause 需為 true／false");
    connection.autoPause = autoPause;
  }
  if (method !== undefined) {
    if (!METHODS.includes(method as string))
      throw invalid("method 只能是 POST、PUT、PATCH");
    connection.method = method as string;
  }
}
/** 要換成哪一種驗證；沒有要換是 null。key、clearKey 是舊的寫法 */
function wantedAuthentication(
  input: ConnectionInput,
): AuthenticationInput | null {
  if (input.auth !== undefined) return input.auth;
  if (readText(input.key, 1)) return { type: "bearer", secret: input.key };
  return input.clearKey === true ? { type: "none" } : null;
}

export function connectionInput({
  addresses,
  encrypt,
  decrypt,
  randId,
}: Pick<FlowOutsideDeps, "encrypt" | "decrypt" | "randId"> & {
  addresses: FlowAddresses;
}) {
  /** 回傳是不是換到別的地方：換主機，或從 https 改成 http */
  async function readUrl(
    connection: Connection,
    { input, previous, base, isTest }: Change,
  ) {
    if (input.url === undefined && previous) return false;
    const checked = addresses.check(input.url, base);
    assertAllowed(checked);
    const { host, insecure, url } = checked;
    if (insecure && !isTest && input.allowHttp !== true)
      throw new ApiError(
        400,
        "HTTP_CONFIRM",
        "http 的內容和金鑰會明文傳送，確認後再存（allowHttp）",
      );
    const hasMoved =
      !!previous &&
      (host !== previous.host || (insecure && !previous.insecure));
    // 同一個網址每次加密的結果都不同；沒換就留著原本的，排隊中的通知才認得
    const before = previous && (await decrypt(previous.urlEnc).catch(() => ""));
    const urlEnc = before === url ? previous?.urlEnc : await encrypt(url);
    Object.assign(connection, { host, insecure, urlEnc });
    return hasMoved;
  }
  /** 沒重填的金鑰留著用；換了地方就一定要重填，不把舊金鑰送過去 */
  async function readAuthentication(
    { input, previous }: Change,
    hasMoved: boolean,
  ): Promise<Authentication> {
    const old: Authentication = previous
      ? authenticationOf(previous)
      : { type: "none" };
    const wanted = wantedAuthentication(input);
    if (!wanted) {
      if (hasMoved && old.secretEnc)
        throw invalid(
          "換了主機或改成 http 要重填金鑰（不會把舊金鑰送到新的地方）",
        );
      return old;
    }
    const type = wanted.type as string;
    if (!AUTH_TYPES.includes(type))
      throw invalid("驗證方式只能是 none、bearer、basic、header、hmac");
    const next: Authentication = { type };
    if (type === "basic") {
      const user = readText(wanted.user, MAX_USER + 1);
      // eslint-disable-next-line no-control-regex -- 帳號不能有控制字元
      if (!user || user.length > MAX_USER || /[:\x00-\x1f]/.test(user))
        throw invalid("帳號 1～200 字，不能有冒號");
      next.user = user;
    }
    if (type === "header") next.header = readHeaderName(wanted.header);
    if (type === "none") return next;
    const secret = wanted.secret === undefined ? "" : readSecret(wanted.secret);
    if (type === "hmac" && secret && secret.length < MIN_SIGNING_SECRET)
      throw invalid("簽章密碼至少 16 字");
    if (secret) {
      const last4 = secret.length >= 8 ? secret.slice(-4) : "";
      return { ...next, secretEnc: await encrypt(secret), last4 };
    }
    if (old.type !== type || !old.secretEnc || hasMoved)
      throw invalid(
        hasMoved
          ? "換了主機或改成 http 要重填金鑰（不會把舊金鑰送到新的地方）"
          : "這個驗證方式要填金鑰／密碼",
      );
    return { ...next, secretEnc: old.secretEnc, last4: old.last4 || "" };
  }
  async function readHeaders(
    value: unknown,
    used: string | undefined,
    previous: SavedHeader[],
    hasMoved: boolean,
  ) {
    if (!Array.isArray(value) || value.length > MAX_HEADERS)
      throw invalid(`其他標頭最多 ${MAX_HEADERS} 個`);
    const seen = new Set(used ? [used.toLowerCase()] : []);
    const headers: SavedHeader[] = [];
    for (const each of value) {
      const name = readHeaderName(each?.name);
      const key = name.toLowerCase();
      if (seen.has(key)) throw invalid(`標頭「${name}」重複了`);
      seen.add(key);
      if (each.value !== undefined) {
        const text = typeof each.value === "string" ? each.value : "";
        if (
          !text ||
          text.length > MAX_HEADER_VALUE ||
          /[^\x20-\x7e]/.test(text)
        )
          throw invalid(`標頭「${name}」的值 1～2000 字，只能是英數與符號`);
        headers.push({ name, valueEnc: await encrypt(text) });
        continue;
      }
      const saved = previous.find((old) => old.name.toLowerCase() === key);
      if (!saved || hasMoved)
        throw invalid(
          hasMoved
            ? `換了主機，標頭「${name}」的值要重填`
            : `標頭「${name}」要填值`,
        );
      headers.push(saved);
    }
    return headers;
  }

  async function read(change: Change): Promise<Connection> {
    const { settings, input, previous, isTest } = change;
    const connection = (
      previous ? structuredClone(previous) : { id: randId("con") }
    ) as Connection;
    if (!isTest)
      connection.name = readName(
        settings,
        input.name ?? previous?.name,
        connection.id,
      );
    else if (input.name !== undefined)
      connection.name = readText(input.name, MAX_NAME);
    readOptions(connection, input);
    const hasMoved = await readUrl(connection, change);
    connection.auth = await readAuthentication(change, hasMoved);
    delete connection.keyEnc;
    delete connection.last4;
    if (input.headers !== undefined)
      connection.headers = await readHeaders(
        input.headers,
        connection.auth.header,
        previous?.headers ?? [],
        hasMoved,
      );
    else if (hasMoved && connection.headers?.length)
      throw invalid("換了主機，其他標頭的值要重填");
    if (input.events !== undefined)
      connection.events = readStepEvents(input.events);
    if (input.body !== undefined) {
      const body = readBody(input.body, connection.kind);
      if (body) connection.body = body;
      else delete connection.body;
    }
    assertReadable(connection.body?.mode, connection.kind);
    return connection;
  }
  return { read };
}
export type ConnectionReader = ReturnType<typeof connectionInput>;
