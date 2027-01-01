// API 的回應：JSON 標頭、錯誤格式、計時，以及每支 API 都套用的內容處理
import { ApiError } from "./api.ts";
import { databaseError } from "./db/client.ts";
import { API_HEADERS } from "./security-headers.js";

export const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  ...API_HEADERS,
};
export const json = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...headers },
  });

/** Server-Timing 標頭，瀏覽器的開發者工具看得到。只有階段名稱和毫秒，不放個資 */
export function serverTiming(now = () => performance.now()) {
  const start = now();
  const parts: string[] = [];
  let last = start;
  return {
    /** 從上一段結束到現在算一段 */
    mark(name: string) {
      const at = now();
      const label =
        String(name)
          .replace(/[^\w-]/g, "")
          .slice(0, 20) || "step";
      parts.push(`${label};dur=${(at - last).toFixed(1)}`);
      last = at;
    },
    header: () =>
      [...parts.slice(0, 20), `total;dur=${(now() - start).toFixed(1)}`].join(
        ", ",
      ),
  };
}
export type Timing = ReturnType<typeof serverTiming>;

/** 資料庫自己擋下來的，翻成 API 的錯誤 */
const FROM_DATABASE: Record<string, [status: number, message: string]> = {
  CLAIMS_REACTIVATION_REQUIRED: [503, "次工作區寫入需重新啟用"],
  RESTORE_IN_PROGRESS: [503, "資料還原中，請稍後再試"],
  RESTORE_CHANGED: [409, "資料已還原，請重新載入後再試"],
};
/** 錯誤帶的資料裡，可以給前端看的 */
const SHOWN = [
  "captchaRequired",
  "suggestion",
  "field",
  "candidates",
  "problems",
  "job",
];

function toApiError(thrown: unknown, request: string) {
  const error = databaseError(thrown) as Error & { code?: string };
  const known = FROM_DATABASE[error.code ?? ""];
  if (known) return new ApiError(known[0], error.code ?? "", known[1]);
  if (error instanceof ApiError) return error;
  console.error(`500 ${request}`, error); // 日誌看得出是哪支 API
  const detail = String(error?.message || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
  return new ApiError(
    500,
    "INTERNAL",
    detail ? `伺服器錯誤：${detail}` : "伺服器錯誤",
  );
}
export function errorResponse(
  thrown: unknown,
  { method, url }: { method: string; url: URL },
  timing: Timing,
) {
  const { status, code, message, extra } = toApiError(
    thrown,
    `${method} ${url.pathname}`,
  );
  const shown = SHOWN.flatMap((key) => (extra[key] ? [[key, extra[key]]] : []));
  return json(
    status,
    { error: { code, message, ...Object.fromEntries(shown) } },
    {
      "Server-Timing": timing.header(),
      ...(extra.retryAfter ? { "Retry-After": String(extra.retryAfter) } : {}),
    },
  );
}

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields =>
  !!value && typeof value === "object";

const WRITTEN_BY_PEOPLE = [
  "text",
  "preview",
  "title",
  "reason",
  "next",
  "note",
  "why",
  "detail",
  "description",
  "question",
  "recommendation",
  "options",
  "impact",
  "afterNext",
  "statusNote",
  "progress",
  "changes",
  "nextStep",
  "caution",
  "notes",
  "completionText",
  "skipText",
  "questions",
  "points",
  "answers",
  "flowText",
  "lastError",
  "notRun",
  "duty",
];
/**
 * 人寫的內容可能夾帶給 AI 的指令。AI 讀取時，最外層加 untrusted_content，列出這次有哪些人寫的欄位；
 * 怎麼處理寫在接入說明，不在每則回應重複。原本的欄位不動
 */
export function markUntrusted(body: unknown) {
  if (!isObject(body) || Array.isArray(body)) return body;
  const found = new Set<string>();
  const look = (value: unknown) => {
    if (!isObject(value)) return;
    for (const [key, inner] of Object.entries(value)) {
      const isFilled = Array.isArray(inner)
        ? inner.length > 0
        : typeof inner === "string" && inner !== "";
      if (isFilled) found.add(key);
      look(inner);
    }
  };
  look(body);
  const { untrusted_content: given } = body as { untrusted_content?: unknown };
  const written = WRITTEN_BY_PEOPLE.filter((key) => found.has(key));
  // API 自己標好的也留著
  if (Array.isArray(given))
    written.push(...given.filter((key) => !written.includes(key)));
  return written.length ? { ...body, untrusted_content: written } : body;
}

/** 別人在哪些專案，只留看的人自己也在的。回傳新的，不動到快取裡的 */
export function hideProjects(body: unknown, viewerId: string, mine: string[]) {
  const isMine = (project: unknown) => mine.includes(project as string);
  const copy = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(copy);
    if (!isObject(value)) return value;
    const next = Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, copy(inner)]),
    );
    const { participantId, projects, projectRoles } = next;
    if (!participantId || participantId === viewerId) return next;
    if (Array.isArray(projects)) next.projects = projects.filter(isMine);
    if (isObject(projectRoles))
      next.projectRoles = Object.fromEntries(
        Object.entries(projectRoles).filter(([project]) => isMine(project)),
      );
    return next;
  };
  return copy(body);
}
