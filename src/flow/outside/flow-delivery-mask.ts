// 投遞紀錄要存的請求和回應：先遮掉金鑰、簽章、回報網址，太長的不存。不碰資料庫
const HIDDEN = "••••";
const REQUEST_BYTES = 8192;
const RESPONSE_BYTES = 4096;
const MAX_DEPTH = 30;
const SECRET_NAME =
  /^(?:authorization|proxy[-_]?authorization|(?:set[-_]?)?cookie|password|passwd|secret|client[-_]?secret|token|access[-_]?token|refresh[-_]?token|api[-_]?key|key|signature|x[-_]aigile[-_]signature)$/i;
const CALLBACK = /(\/api\/flow-callback\/run_[\w-]+\/)[0-9a-f]{64}/gi;
const SCHEME = /\b(?:Bearer|Basic)\s+(?:••••|[^\s,;"'<>]+)/gi;
const NAMED_SECRET =
  /\b(authorization|cookie|password|passwd|secret|token|api[_-]?key|signature)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;&<>]+)/gi;
/** 可以照原樣存的標頭 */
const PLAIN_HEADERS = ["Content-Type", "X-Aigile-Run", "X-Aigile-Timestamp"];

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface DeliveryMask {
  text(value: string): string;
  /** 整個 JSON：名稱像金鑰的，值整個遮掉 */
  json(value: unknown): unknown;
}
export function deliveryMask(
  secrets: (string | null | undefined)[],
): DeliveryMask {
  const known = secrets.filter((secret) => !!secret) as string[];
  const forms = known.flatMap((secret) => [secret, encodeURIComponent(secret)]);
  // 長的先換，不然短的換掉一截，長的就對不到
  const hidden = [...new Set(forms)].sort((a, b) => b.length - a.length);
  const text = (value: string) =>
    hidden
      .reduce((masked, secret) => masked.replaceAll(secret, HIDDEN), value)
      .replace(CALLBACK, `$1${HIDDEN}`)
      .replace(SCHEME, HIDDEN)
      .replace(NAMED_SECRET, `$1=${HIDDEN}`);
  function json(value: unknown, depth = 0): unknown {
    if (depth > MAX_DEPTH) return HIDDEN;
    if (typeof value === "string") return text(value);
    if (Array.isArray(value)) return value.map((each) => json(each, depth + 1));
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([name, inner]) => [
        text(name),
        SECRET_NAME.test(name) ? HIDDEN : json(inner, depth + 1),
      ]),
    );
  }
  return { text, json: (value) => json(value) };
}

function shorten(text: string, bytes: number) {
  const encoded = encoder.encode(text);
  return encoded.length <= bytes
    ? text
    : `${decoder.decode(encoded.subarray(0, bytes))}…`;
}
/** 對方回了什麼。最多讀到上限多一個位元組，知道有沒有超過就好 */
export async function readResponse(response: Response, mask: DeliveryMask) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const buffer = new Uint8Array(RESPONSE_BYTES + 1);
  let used = 0;
  try {
    while (used < buffer.length) {
      const { value, done } = await reader.read();
      if (done) break;
      const part = value.subarray(0, buffer.length - used);
      buffer.set(part, used);
      used += part.length;
    }
  } catch {
    return "（未能讀取回應內容）";
  } finally {
    await reader.cancel().catch(() => {});
  }
  // 不留前面一段：金鑰可能剛好被切斷，遮不到
  if (used > RESPONSE_BYTES) return "（對方的回應超過 4 KB）";
  const content = decoder.decode(buffer.subarray(0, used));
  let safe: string;
  try {
    safe = JSON.stringify(mask.json(JSON.parse(content)));
  } catch {
    safe = mask.text(content);
  }
  return shorten(safe, RESPONSE_BYTES);
}

export interface SavedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}
/** 要存的請求。內容被遮過的不能再送一次，送出去會不一樣 */
export function requestRecord(
  request: Omit<SavedRequest, "body"> & { payload: unknown },
  mask: DeliveryMask,
): { request: SavedRequest; replayable: boolean } {
  const { method, url, headers, payload } = request;
  const safe = mask.json(payload);
  const text = JSON.stringify(safe);
  const isTooLong = encoder.encode(text).length > REQUEST_BYTES;
  const shown = Object.entries(headers).map(([name, value]) => [
    name,
    PLAIN_HEADERS.includes(name) ? value : HIDDEN,
  ]);
  return {
    request: {
      method,
      url,
      headers: Object.fromEntries(shown),
      body: isTooLong ? "（送出的內容超過 8 KB）" : safe,
    },
    replayable: !isTooLong && text === JSON.stringify(payload),
  };
}
