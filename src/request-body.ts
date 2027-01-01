// 讀請求的內容和 limit 參數
import { ApiError, invalid } from "./api.ts";

const MAX_JSON = 256 * 1024;
const MAX_LIST = 100;

/** 先看 content-length，太大直接 413；沒帶長度就邊讀邊數，超過立刻中止，不把整包讀進記憶體 */
export async function readBody(
  req: Request,
  max: number,
  message: string,
  code = "PAYLOAD_TOO_LARGE",
) {
  const tooBig = () => new ApiError(413, code, message);
  const length = Number(req.headers.get("content-length"));
  if (Number.isFinite(length) && length > max) throw tooBig();
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      reader.cancel().catch(() => {}); // 不等：clone() 出來的那份還沒讀完時，cancel() 不會結束
      throw tooBig();
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.length;
  }
  return body;
}
/** max：上傳技能可以放寬，技能包放進 JSON 會變大 */
export async function readJson(
  req: Request,
  max = MAX_JSON,
): Promise<Record<string, unknown>> {
  const body = await readBody(req, max, "請求內容過大");
  const text = new TextDecoder().decode(body);
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw invalid("JSON 格式錯誤");
  }
}
export function parseLimit(
  { searchParams }: { searchParams: URLSearchParams },
  standard = 50,
  max = MAX_LIST,
) {
  const given = searchParams.get("limit");
  if (given === null) return standard;
  const limit = Number(given);
  if (!Number.isInteger(limit) || limit < 1 || limit > max)
    throw invalid(`limit 需為 1～${max} 的整數`);
  return limit;
}
