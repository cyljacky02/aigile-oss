// 訊息讀到哪裡：AI 和網頁拿著 nextCursor 接著讀。內容是訊息的流水號，外面不用懂格式
import { ApiError } from "./api.ts";

/** 只有數字和英文，編完只會多出結尾的 = */
export const encodeCursor = (seq: number) =>
  `cur_${btoa(JSON.stringify({ s: seq })).replace(/=+$/, "")}`;

export function decodeCursor(cursor: unknown) {
  try {
    const text = String(cursor)
      .replace(/^cur_/, "")
      .replaceAll("-", "+")
      .replaceAll("_", "/");
    const { s: seq } = JSON.parse(atob(text)) as { s: unknown };
    if (Number.isInteger(seq) && Number(seq) >= 0) return Number(seq);
  } catch {
    // 解不開跟內容不對一樣，下面一起報錯
  }
  throw new ApiError(
    400,
    "INVALID_CURSOR",
    "游標無效，請重新呼叫 GET /api/messages?limit=1 取得基準",
  );
}
