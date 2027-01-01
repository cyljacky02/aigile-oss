// 技能包的格式：檔案檢查、哪些算腳本、整包雜湊、發給誰怎麼存。不碰資料庫
import { ApiError, invalid } from "../api.ts";

/** 平台共用技能也放在 skills 表，project 固定這個值；各專案用 skill_uses 選用（引用） */
export const SHARED = "__shared__";
const PLUGIN_JSON = ".claude-plugin/plugin.json";
const MB = 1024 * 1024;
const LIMITS = {
  skill: { bytes: MB, files: 100 },
  pack: { bytes: 5 * MB, files: 800 },
};
/** Claude Code、Codex 共通的技能名稱規則（也是資料夾名） */
export const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const PATH_PART = /^[A-Za-z0-9._-]+$/;
const SCRIPT_FILE =
  /\.(sh|bash|zsh|ps1|psm1|bat|cmd|py|js|mjs|cjs|ts|rb|pl|php|lua|go|exe|dll|so)$/i;
const TEST_FILE =
  /(^|\/)(tests?|__tests__|fixtures?|corpus|testdata|snapshots?)\/|\.(test|spec)\.[a-z]+$/i;
/** 常見金鑰樣式（平台成員 Token 另由 assertNoSecret 擋） */
export const KEYISH =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b|\bsk-[A-Za-z0-9_-]{20,}|\bghp_[A-Za-z0-9]{30,}|\bxox[abp]-[A-Za-z0-9-]{10,}/;

export interface SkillFile {
  path: string;
  text: string;
}
/** 技能包的檔案本體放檔案儲存，skills.files 只存這個小清單 */
export interface PackInfo {
  key: string;
  skills: number;
  agents: number;
  files: number;
  /** 會執行的腳本數 */
  runs: number;
}
export interface SkillPackage {
  files: SkillFile[];
  name: string;
  description: string;
  size: number;
  scripts: number;
  pack: Omit<PackInfo, "key"> | null;
}

/** 放在任何一層 scripts/ 底下，或副檔名是常見腳本 */
export const isScript = (path: string) =>
  path.split("/").slice(0, -1).includes("scripts") || SCRIPT_FILE.test(path);
/** 上架前給負責人看：真的會執行的，不含測試資料、資料檔 */
export const runsScript = (path: string) =>
  SCRIPT_FILE.test(path) && !TEST_FILE.test(path);
/** 整包雜湊的原文：依路徑排序後的 [路徑, 內容]（aigile-setup.mjs 用同樣算法核對） */
export const canonical = (files: SkillFile[]) =>
  JSON.stringify(
    files
      .map(({ path, text }) => [path, text])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
export function parseFrontmatter(text: string) {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text || "");
  if (!block) return null;
  const fields: Record<string, string> = {};
  for (const line of block[1].split(/\r?\n/)) {
    const field = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (field) fields[field[1]] = field[2].replace(/^["']|["']$/g, "").trim();
  }
  return fields;
}

// ---------- 發給誰 ----------
/** 都空＝所有 AI */
export interface Target {
  roles: string[];
  ais: string[];
}
/** 存法有兩種：陣列＝指定角色（舊資料都是這種）；{"ais":[…]}＝指定 AI。讀這一欄都用這裡，不要直接當陣列 */
export function targetOf(row: { roles?: string | null } | null): Target {
  const texts = (value: unknown) =>
    Array.isArray(value) ? value.map(String) : [];
  try {
    const saved = JSON.parse(row?.roles || "[]");
    return Array.isArray(saved)
      ? { roles: texts(saved), ais: [] }
      : { roles: texts(saved?.roles), ais: texts(saved?.ais) };
  } catch {
    return { roles: [], ais: [] };
  }
}
export const encTarget = ({ roles, ais }: Target) =>
  JSON.stringify(ais.length ? { ais: [...ais].sort() } : [...roles].sort());
/** 有指定＝裝到 AI 自己的代號資料夾 */
export const isTargeted = ({ roles, ais }: Target) =>
  roles.length > 0 || ais.length > 0;

// ---------- 檢查上傳的檔案 ----------
const plainPath = (path: unknown) =>
  String(path || "")
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "");
const megabytes = (bytes: number) => (bytes / MB).toFixed(2);
const isName = (name: string) => NAME.test(name) && name.length <= 64;
/**
 * 技能：最上層有 SKILL.md（frontmatter 有 name、description），1 MB、100 個檔內。
 * 技能包（Claude Code 外掛）：最上層有 .claude-plugin/plugin.json，5 MB、800 個檔內，skills/ 底下至少一個 SKILL.md。
 * 都只收文字，擋金鑰
 */
export function readPackage(raw: unknown): SkillPackage {
  if (!Array.isArray(raw) || !raw.length)
    throw invalid("files 需為 [{ path, text }]，至少一個檔");
  const isPack = raw.some((file) => plainPath(file?.path) === PLUGIN_JSON);
  const limit = isPack ? LIMITS.pack : LIMITS.skill;
  if (raw.length > limit.files)
    throw invalid(
      isPack
        ? `技能包最多 ${limit.files} 個檔（圖片等非文字檔不算，上傳前拿掉）`
        : `一個技能最多 ${limit.files} 個檔`,
    );
  const seen = new Set<string>();
  const files = raw.map((file): SkillFile => {
    const path = plainPath(file?.path);
    const badPart = (part: string) =>
      !PATH_PART.test(part) || part === "." || part === "..";
    if (!path || path.length > 200 || path.split("/").some(badPart))
      throw invalid(
        `檔名不合法：${path || "（空白）"}（只能用英數、. _ -，不能有 ..）`,
      );
    if (seen.has(path)) throw invalid(`檔名重複：${path}`);
    seen.add(path);
    const text: unknown = file.text;
    if (typeof text !== "string")
      throw invalid(`${path} 不是文字檔（技能只收文字，二進位檔請拿掉）`);
    if (text.includes("\u0000") || text.includes("\ufffd"))
      throw invalid(`${path} 看起來是二進位檔（技能只收文字）`);
    if (KEYISH.test(text))
      throw new ApiError(
        400,
        "SECRET_IN_TEXT",
        `${path} 裡有像金鑰的內容（私鑰、雲端金鑰、Token），請拿掉再上傳`,
      );
    return { path, text };
  });
  const encoder = new TextEncoder();
  const size = files.reduce(
    (total, { text }) => total + encoder.encode(text).length,
    0,
  );
  if (size > limit.bytes)
    throw invalid(
      isPack
        ? `技能包的文字要在 5 MB 內（目前 ${megabytes(size)} MB）`
        : `技能整包要在 1 MB 內（目前 ${megabytes(size)} MB）`,
    );
  const textOf = (path: string) =>
    files.find((file) => file.path === path)?.text;
  const scripts = files.filter(({ path }) => isScript(path));
  const about = { files, size, scripts: scripts.length };
  if (!isPack) {
    const main = textOf("SKILL.md");
    if (main === undefined) throw invalid("最上層要有 SKILL.md");
    const { name, description } = parseFrontmatter(main) ?? {};
    if (!name || !description)
      throw invalid("SKILL.md 開頭要有 frontmatter，寫 name 與 description");
    if (!isName(name))
      throw invalid(
        `name「${name}」只能用小寫英數與單一連字號（1～64 字），也是資料夾名`,
      );
    return {
      ...about,
      name,
      description: description.slice(0, 300),
      pack: null,
    };
  }
  const { name, description } = readPlugin(textOf(PLUGIN_JSON) ?? "");
  if (!isName(name))
    throw invalid(
      `plugin.json 的 name「${name}」只能用小寫英數與單一連字號（1～64 字），也是資料夾名`,
    );
  const count = (pattern: RegExp) =>
    files.filter(({ path }) => pattern.test(path)).length;
  const skills = count(/^skills\/[^/]+\/SKILL\.md$/);
  if (!skills)
    throw invalid(
      "技能包的 skills/ 底下至少要有一個技能（skills/<名稱>/SKILL.md）",
    );
  return {
    ...about,
    name,
    description: String(description || `技能包，${skills} 個技能`).slice(
      0,
      300,
    ),
    pack: {
      skills,
      agents: count(/^agents\/[^/]+\.md$/),
      files: files.length,
      runs: scripts.filter(({ path }) => runsScript(path)).length,
    },
  };
}
function readPlugin(text: string): { name: string; description?: unknown } {
  try {
    const plugin = JSON.parse(text);
    if (typeof plugin?.name === "string") return plugin;
  } catch {
    // 不是 JSON：同樣的錯誤
  }
  throw invalid(`${PLUGIN_JSON} 要是 JSON，寫 name`);
}
