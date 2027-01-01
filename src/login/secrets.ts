// 接入連結和 Token 不能出現在訊息、卡片、私訊、知識庫：拿到的人就能冒用那個人或 AI。
// 連結看格式就擋；Token 要真的是現在有效的才擋，一般的亂碼、雜湊不誤擋
import { ApiError } from "../api.ts";
import { anyOf, type Orm } from "../db/client.ts";
import { devices, launchers, participants } from "../db/schema.ts";
import { KEYISH } from "../knowledge/skill-package.ts";

const SETUP_LINK = /\/api\/setup\/p_[A-Za-z0-9]+\.[A-Za-z0-9_-]{16,}/;
/** 看起來像 Token 的一整段 */
const TOKENISH = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{32,64}(?![A-Za-z0-9_-])/g;
/** 連線字串裡的密碼，例如 postgres://user:password@host */
const CONNECTION_PASSWORD = /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s@/]{3,}@/i;
/** 有人在等的時候只查前幾個；背景抽字查比較多 */
const MAX_TYPED = 20;
const MAX_EXTRACTED = 2000;
const BATCH = 50;

interface Deps {
  orm: Orm;
  /** 資料庫裡 Token 的樣子 */
  tokenKey(token: string): Promise<string>;
  sha256(text: string): Promise<string>;
}

export function secrets({ orm, tokenKey, sha256 }: Deps) {
  async function anyToken(candidates: string[]) {
    const hashesOf = (prefix: string) =>
      Promise.all(candidates.filter((s) => s.startsWith(prefix)).map(sha256));
    // 還沒轉成雜湊的舊資料是原文，所以兩種都比
    const keys = [
      ...candidates,
      ...(await Promise.all(candidates.map(tokenKey))),
    ];
    if (await orm.$count(participants, anyOf(participants.token, keys)))
      return true;
    const device = await hashesOf("dv_");
    if (
      device.length &&
      (await orm.$count(devices, anyOf(devices.token_hash, device)))
    )
      return true;
    const launcher = await hashesOf("lk_");
    return (
      launcher.length > 0 &&
      (await orm.$count(launchers, anyOf(launchers.token_hash, launcher))) > 0
    );
  }
  async function hasToken(text: string, max: number) {
    const candidates = [...new Set(text.match(TOKENISH))].slice(0, max);
    for (let i = 0; i < candidates.length; i += BATCH)
      if (await anyToken(candidates.slice(i, i + BATCH))) return true;
    return false;
  }
  /** 有人要貼出來：擋掉，並說怎麼補救 */
  async function assertNone(text: string | null | undefined) {
    if (!text) return;
    const isLink = SETUP_LINK.test(text);
    if (!isLink && !(await hasToken(text, MAX_TYPED))) return;
    const what = isLink ? "連結" : "Token";
    const fix = isLink
      ? "重按「複製接入文字」讓舊連結失效"
      : "按「重發 Token」";
    throw new ApiError(
      400,
      "SECRET_IN_TEXT",
      `這是接入用的機密${what}，不要貼群組（卡片、私訊也不行）：拿到的人就能冒用。請直接貼到你的 AI 對話；已經貼出去的話，到「我的 AI」${fix}。`,
    );
  }
  /** 文件抽出來的文字：說是哪一種，沒有是 null。多查常見的金鑰和密碼，免得 AI 一搜尋就帶進對話 */
  async function find(text: string | null | undefined) {
    if (!text) return null;
    if (SETUP_LINK.test(text)) return "接入連結";
    if (KEYISH.test(text) || CONNECTION_PASSWORD.test(text))
      return "金鑰或密碼";
    return (await hasToken(text, MAX_EXTRACTED)) ? "Token" : null;
  }
  return { assertNone, find };
}
