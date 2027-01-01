// 審查用的程式差異，從 GitHub 讀。AI 在本機算好的在 review-local.ts

export const MAX_FILES = 3000;
const MAX_PAGES = 30;
export const MAX_LINES = 500;
export const MAX_CONTENT = 2 * 1024 * 1024;
const MAX_RESPONSE = 8 * 1024 * 1024;
/** 一行最多幾個位元組（JSON 編碼後） */
export const MAX_LINE = 60_000;
const TIMEOUT_MS = 15_000;
const TEST_TIMEOUT_MS = 8000;
const COMMIT = /^[a-f0-9]{40}$/;
const STATUSES: Record<string, string> = {
  added: "A",
  removed: "D",
  renamed: "R",
  modified: "M",
};

interface ChangedFile {
  name: string;
  previousName?: string;
  status: string;
  added: number;
  removed: number;
  totalLines?: number;
  truncated?: boolean;
}
/** index：files 的第幾個 */
export type Patch = { index: number; lines: string[] };
type Fetch = (url: string, options: RequestInit) => Promise<Response>;
interface Options {
  fetchImpl?: Fetch;
  /** 程式庫設定填的唯讀金鑰 */
  token?: string;
}
interface Repo {
  url?: string;
}
/** GitHub 回的提交；都還沒檢查 */
interface Commit {
  sha?: string;
  parents?: { sha?: string }[];
  files?: {
    filename?: unknown;
    previous_filename?: string;
    status: string;
    additions?: unknown;
    deletions?: unknown;
    patch?: unknown;
  }[];
}
interface Comparison {
  status?: string;
  base_commit?: { sha?: string };
  merge_base_commit?: { sha?: string };
}
interface RepoInfo {
  full_name?: string;
  default_branch?: string;
  private?: boolean;
}
export const isCommit = (value: unknown): value is string =>
  typeof value === "string" && COMMIT.test(value);
export const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
export const bytesOf = (line: string) =>
  new TextEncoder().encode(JSON.stringify(line)).length + 1;

/** 邊讀邊數，太大就停 */
async function readJson<Result>({ body }: Response) {
  const reader = (body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return JSON.parse(text + decoder.decode()) as Result;
    size += value.byteLength;
    if (size > MAX_RESPONSE) {
      await reader.cancel();
      throw new Error("Git 主機回應超過大小上限");
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** 沒有金鑰時 GitHub 對私有庫回 404（不說是私有），所以沒金鑰的 404 一律提示「私有庫請填唯讀金鑰」 */
function problemOf(status: number, token: string, missing: string) {
  if (status === 401)
    return "讀取金鑰無效或已過期（HTTP 401），請到程式庫設定換一把唯讀金鑰";
  if (status === 404)
    return token
      ? `${missing}，或讀取金鑰沒有這個程式庫的讀取權限（HTTP 404）`
      : `${missing}；如果這是私有庫，請到程式庫設定填唯讀的讀取金鑰（HTTP 404）`;
  if (status === 403 || status === 429)
    return token
      ? `讀取金鑰沒有權限，或 GitHub 查詢次數已達上限（HTTP ${status}）`
      : `GitHub 查詢次數已達上限（HTTP ${status}）；在程式庫設定填讀取金鑰可提高上限`;
  return `Git 主機讀取失敗（HTTP ${status}）`;
}

/**
 * 金鑰只放在 Authorization 標頭送給固定的 api.github.com，不放網址、不轉送、不寫進錯誤訊息。
 * 不跟隨轉址：拿到 3xx（或瀏覽器式的 opaqueredirect）就停，金鑰才不會送到別處
 */
async function askGitHub(
  { fetchImpl = fetch, token = "" }: Options,
  url: string,
  signal: AbortSignal,
  headers: Record<string, string> = {},
) {
  const response = await fetchImpl(url, {
    signal,
    redirect: "manual",
    headers: {
      ...headers,
      "User-Agent": "Aigile-review",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  const { type, status } = response;
  if (type === "opaqueredirect" || (status >= 300 && status < 400))
    throw new Error(
      `Git 主機要求轉址（HTTP ${status || "3xx"}），為了不把讀取金鑰送到別處，已停止讀取`,
    );
  return response;
}
const JSON_ONLY = { Accept: "application/vnd.github+json" };

/** 只收 github.com 的網址，主機固定是 api.github.com */
function apiOf(url: unknown, unsupported: string) {
  const [, owner, name] =
    /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+?)\/?$/.exec(
      String(url || ""),
    ) ?? [];
  if (!owner) throw new Error(unsupported);
  const repo = name.replace(/\.git$/, "");
  if (!repo || repo === "." || repo === "..") throw new Error("程式庫網址無效");
  return `https://api.github.com/repos/${owner}/${repo}`;
}
const repoApi = (repo: Repo | null | undefined) =>
  apiOf(repo?.url, "這個程式庫尚未設定支援的唯讀 Git 連線");

/** childSha 是不是已經在 deploymentSha 裡 */
export async function includesCommit(
  repo: Repo | null | undefined,
  childSha: string,
  deploymentSha: string,
  options: Options = {},
) {
  if (![childSha, deploymentSha].every((sha) => COMMIT.test(sha)))
    throw new Error("需要完整的 commit SHA");
  if (childSha === deploymentSha) return true;
  const response = await askGitHub(
    options,
    `${repoApi(repo)}/compare/${childSha}...${deploymentSha}?per_page=1`,
    AbortSignal.timeout(TIMEOUT_MS),
    JSON_ONLY,
  );
  if (!response.ok)
    throw new Error(
      problemOf(response.status, options.token ?? "", "找不到要核對的提交"),
    );
  const result = await readJson<Comparison>(response);
  const status = result.status ?? "";
  if (
    result.base_commit?.sha !== childSha ||
    !["ahead", "identical", "behind", "diverged"].includes(status)
  )
    throw new Error("Git 主機回傳的比較版本不符");
  return (
    result.merge_base_commit?.sha === childSha &&
    ["ahead", "identical"].includes(status)
  );
}

export async function fetchReviewChanges(
  repo: Repo | null | undefined,
  version: string,
  {
    allowContent = false,
    ...options
  }: Options & { allowContent?: boolean } = {},
) {
  if (!COMMIT.test(version))
    throw new Error("這是差異指紋，Git 主機需要完整的 commit SHA");
  const url = `${repoApi(repo)}/commits/${version}`;
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const files: ChangedFile[] = [];
  const patches: Patch[] = [];
  let byteLimit = false;
  let remaining = MAX_CONTENT;
  /** 放得下的行數；整份或單行太大就停在那裡 */
  function keep(lines: string[]) {
    const kept: string[] = [];
    for (const line of lines.slice(0, MAX_LINES)) {
      const bytes = bytesOf(line);
      if (bytes > remaining) {
        byteLimit = true;
        break;
      }
      if (bytes > MAX_LINE) break;
      remaining -= bytes;
      kept.push(line);
    }
    return kept;
  }
  for (let page = 1; page <= MAX_PAGES; page++) {
    const response = await askGitHub(
      options,
      `${url}?per_page=100&page=${page}`,
      signal,
      JSON_ONLY,
    );
    if (!response.ok)
      throw new Error(
        problemOf(response.status, options.token ?? "", "主機找不到這個提交"),
      );
    const commit = await readJson<Commit>(response);
    if (commit.sha !== version || !Array.isArray(commit.files))
      throw new Error("Git 主機回傳的版本或檔案清單不符");
    const base = commit.parents?.[0]?.sha || null;
    for (const item of commit.files) {
      const { filename: name, additions, deletions, patch, status } = item;
      if (
        typeof name !== "string" ||
        !isCount(additions) ||
        !isCount(deletions)
      )
        throw new Error("Git 主機回傳的統計格式不符");
      const file: ChangedFile = {
        name,
        previousName: item.previous_filename,
        status: STATUSES[status] || status,
        added: additions,
        removed: deletions,
      };
      if (typeof patch === "string" && allowContent) {
        const lines = patch.split("\n");
        const kept = keep(lines);
        file.totalLines = lines.length;
        file.truncated = kept.length < lines.length;
        if (kept.length) patches.push({ index: files.length, lines: kept });
      }
      files.push(file);
    }
    const link = response.headers.get("link") || "";
    if (!/;\s*rel="next"/.test(link))
      return {
        manifest: {
          base,
          version,
          files,
          byteLimit,
          contentAllowed: allowContent,
        },
        patches,
      };
    if (files.length >= MAX_FILES) break;
  }
  throw new Error("檔案數超過支援上限");
}

/** 設定程式庫時按「測試連線」 */
export async function testGitHubRepo(
  input: unknown,
  branch: unknown,
  fetchImpl: Fetch = fetch,
  token = "",
) {
  const url = apiOf(input, "請填完整的 GitHub 程式庫網址");
  const options = { fetchImpl, token };
  const signal = AbortSignal.timeout(TEST_TIMEOUT_MS);
  const response = await askGitHub(options, url, signal);
  if (!response.ok)
    throw new Error(
      problemOf(response.status, token, "讀不到這個程式庫，請確認網址"),
    );
  const repo = await readJson<RepoInfo>(response);
  const selected = branch || repo.default_branch;
  if (!selected || !repo.full_name)
    throw new Error("Git 主機未回傳程式庫與分支");
  const found = await askGitHub(
    options,
    `${url}/branches/${encodeURIComponent(selected as string)}`,
    signal,
  );
  if (!found.ok)
    throw new Error(`找不到分支，請檢查設定（HTTP ${found.status}）`);
  const { commit } = await readJson<{ commit?: { sha?: string } }>(found);
  if (!isCommit(commit?.sha)) throw new Error("分支沒有可驗證的最新提交");
  return {
    repository: repo.full_name,
    branch: selected,
    sha: commit.sha,
    private: repo.private === true,
    usedKey: !!token,
  };
}
