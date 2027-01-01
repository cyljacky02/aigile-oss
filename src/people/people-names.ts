// 人和 AI 的名稱、短代碼：規則，和有沒有人用
import { and, eq, ne } from "drizzle-orm";
import { ApiError, invalid, type Person } from "../api.ts";
import type { Orm } from "../db/client.ts";
import { participants } from "../db/schema.ts";

/** 平台自己發的訊息用這個名字 */
export const SYSTEM_NAME = "平台通知";
/** 沒有容易看錯的 I、O、0、1 */
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

interface Deps {
  orm: Orm;
  randomBytes(count: number): Uint8Array;
  PROJECTS: string[];
  nameOf(project: string): string;
  /** 名稱算在哪些專案；管理員和跨專案角色是全部 */
  reachOf(person: Person): Promise<string[]>;
}

/** 頭像文字：最多 2 個字（含表情符號），空白是用預設 */
export function readAvatarText(value: unknown) {
  const text = String(value ?? "").trim();
  const letters = new Intl.Segmenter("zh", { granularity: "grapheme" });
  if ([...letters.segment(text)].length > 2 || text.length > 16)
    throw invalid("頭像文字最多 2 個字");
  return text;
}
/** 專案裡的角色 */
export function readRole(value: unknown) {
  const role = String(value ?? "").trim();
  if (role.length > 10) throw invalid("角色最多 10 字");
  if (/[\n\r]/.test(role)) throw invalid("角色不能換行");
  return role;
}
export function readPersonName(value: unknown) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 40) throw invalid("名稱需為 1～40 字");
  if (/[\s@]/.test(name)) throw invalid("名稱不可包含空白或 @");
  if (name === "所有人" || name === SYSTEM_NAME)
    throw invalid(`「${name}」是保留字`);
  return name;
}

export function peopleNames({
  orm,
  randomBytes,
  PROJECTS,
  nameOf,
  reachOf,
}: Deps) {
  /**
   * 同一個專案不能同名，不同專案可以。
   * 沒有 projects（還沒加入任何專案的人）：只跟每個專案都有的人比
   */
  async function assertFree(
    name: string,
    {
      exceptId,
      projects = [],
    }: { exceptId?: string; projects?: string[] } = {},
  ) {
    const wanted = projects.filter((id) => PROJECTS.includes(id));
    const holders = await orm
      .select()
      .from(participants)
      .where(
        and(
          eq(participants.name, name),
          ne(participants.status, "disabled"),
          ne(participants.kind, "system"),
          exceptId ? ne(participants.id, exceptId) : undefined,
        ),
      );
    for (const holder of holders) {
      const theirs = await reachOf(holder as Person);
      const isEverywhere = PROJECTS.every((id) => theirs.includes(id));
      const shared = wanted.length
        ? wanted.filter((id) => theirs.includes(id))
        : isEverywhere
          ? PROJECTS
          : [];
      if (shared.length)
        throw new ApiError(
          409,
          "NAME_TAKEN",
          `名稱「${name}」在「${[...new Set(shared)].map(nameOf).join("、")}」已被使用，請改用別的名字`,
        );
    }
  }
  /** 沒人用過的四個字 */
  async function newCode() {
    for (;;) {
      const code = [...randomBytes(4)]
        .map((byte) => CODE_CHARS[byte % CODE_CHARS.length])
        .join("");
      if (!(await orm.$count(participants, eq(participants.code, code))))
        return code;
    }
  }
  return { assertFree, newCode };
}
