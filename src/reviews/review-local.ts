// 審查用的程式差異：檢查 AI 在本機算好、送上來的
import {
  bytesOf,
  isCommit,
  isCount,
  MAX_CONTENT,
  MAX_FILES,
  MAX_LINE,
  MAX_LINES,
  type Patch,
} from "./review-manifest.ts";

const MAX_MANIFEST = 500_000;
const MAX_NAME = 2048;

/** 送來的，都還沒檢查 */
interface LocalFile {
  origin: string;
  name?: unknown;
  previousName?: unknown;
  status: string;
  added?: unknown;
  removed?: unknown;
  lines?: unknown;
  binary?: unknown;
  truncated?: unknown;
  totalLines?: unknown;
}
interface LocalRepo {
  origin: string;
  fingerprint: string;
  base?: unknown;
  sha?: unknown;
}

/** content：可以附程式內容 */
export function localSnapshot(
  body: Record<string, unknown>,
  version: string,
  origins: string[],
  content: boolean,
  invalid: (message: string) => Error,
) {
  const given = body.files as (LocalFile | null)[];
  if (
    body.version !== version ||
    !Array.isArray(given) ||
    given.length > MAX_FILES
  )
    throw invalid("版本或檔案數不符");
  const patches: Patch[] = [];
  let size = 0;
  function readLines(lines: unknown) {
    if (!content || !Array.isArray(lines) || lines.length > MAX_LINES)
      throw invalid("這次送審不接受這份程式差異");
    for (const line of lines as unknown[]) {
      if (typeof line !== "string") throw invalid("差異格式不符");
      const bytes = bytesOf(line);
      if (bytes > MAX_LINE) throw invalid("單行超過大小上限");
      size += bytes;
    }
    if (size > MAX_CONTENT) throw invalid("這次差異超過 2 MB");
    return lines as string[];
  }
  const files = given.map((file, index) => {
    const { name, added, removed, previousName, totalLines } = file ?? {};
    if (
      !file ||
      !origins.includes(file.origin) ||
      typeof name !== "string" ||
      !name ||
      name.length > MAX_NAME ||
      !["A", "M", "R", "D", "T"].includes(file.status) ||
      !isCount(added) ||
      !isCount(removed)
    )
      throw invalid("檔案統計格式不符");
    if (file.lines !== undefined)
      patches.push({ index, lines: readLines(file.lines) });
    return {
      name,
      origin: file.origin,
      status: file.status,
      added,
      removed,
      previousName:
        typeof previousName === "string"
          ? previousName.slice(0, MAX_NAME)
          : undefined,
      binary: file.binary === true,
      truncated: file.truncated === true,
      totalLines: Number.isSafeInteger(totalLines)
        ? (totalLines as number)
        : undefined,
    };
  });
  const sent = body.repositories as LocalRepo[] | undefined;
  const repositories = origins.map((origin) => {
    const entry = sent?.find((repo) => repo.origin === origin);
    if (!entry || !/^[a-f0-9]{64}$/.test(entry.fingerprint))
      throw invalid("缺少工作樹指紋");
    const { fingerprint, base, sha } = entry;
    if (sha === undefined) return { origin, fingerprint };
    // 腳本算的已提交範圍：各庫的基底與 SHA（基底 null＝第一個提交）；一個庫時 SHA 就是送審版本
    if (
      !isCommit(sha) ||
      (base !== null && !isCommit(base)) ||
      (origins.length === 1 && sha !== version)
    )
      throw invalid("提交範圍格式不符");
    return { origin, fingerprint, base, sha };
  });
  const [only] = repositories;
  const manifest = {
    version,
    ...(repositories.length === 1 && only.sha ? { base: only.base } : {}),
    repositories,
    source: "local",
    byteLimit: body.byteLimit === true,
    files,
    contentAllowed: content,
  };
  const text = new TextEncoder().encode(JSON.stringify(manifest));
  if (text.length > MAX_MANIFEST) throw invalid("檔案清單超過大小上限");
  return { manifest, patches };
}
