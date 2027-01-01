// 審查的規則，都是純計算：設定怎麼讀、一輪怎麼算通過、兩個版本是不是同一個、請人同意 commit 寫的版本對不對。
// 「審查者不能是作者」寫死，其他由各專案負責人自訂
import { invalid } from "../api.ts";
import type { card_reviews } from "../db/schema.ts";

export type ReviewEvent = typeof card_reviews.$inferSelect;

// ---------- 設定 ----------
const CARDS = { off: "不審", code: "只有程式卡", all: "全部的卡" };
const WHO = {
  any: "人或 AI 都可以",
  ai: "只有 AI",
  human: "只有人",
  roles: "指定角色",
  members: "指定幾位",
};
const PASS = { separate: "分開按", combined: "通過就算同意 commit" };
/** 審查者要多不一樣，只管 AI：any 不是作者就好／vendor 不同家（一定也是不同模型） */
const DIFFER = { any: "不限", model: "不同模型", vendor: "不同家" };

export interface ReviewConfig {
  cards: keyof typeof CARDS;
  who: keyof typeof WHO;
  roles: string[];
  members: string[];
  need: number;
  needHuman: boolean;
  differ: keyof typeof DIFFER;
  /** 作者的主人、同一位主人的 AI 也不能審 */
  notOwner: boolean;
  /** 人審查通過時，算不算同意 commit */
  humanPass: keyof typeof PASS;
  /** Git 主機抓不到差異時，可以由本機補傳 */
  localFallback: boolean;
  /** 送審可以上傳程式內容 */
  diffUpload: boolean;
}
export interface LogEntry {
  at: string;
  by: string;
  byName: string;
  text: string;
}
/** app_settings 的 review 存的；diffTool 是舊設定（要不要不同家） */
export type StoredConfig = Partial<ReviewConfig> & {
  diffTool?: boolean;
  log?: LogEntry[];
};
/** 流程裡開了「要審查」的步驟 */
export interface ReviewStep {
  id: string;
  name: string;
  skipped?: boolean;
  beforeCommit?: boolean;
  review: Pick<ReviewConfig, "who" | "need" | "differ"> &
    Partial<Pick<ReviewConfig, "roles" | "members" | "needHuman">> & {
      skipWhen?: string;
    };
}
/** 一張卡實際用的規則 */
export interface CardRules extends ReviewConfig {
  fromFlow?: true;
  step?: { id: string; name: string; beforeCommit?: boolean };
}

export const DEFAULTS: ReviewConfig = {
  cards: "off",
  who: "any",
  roles: [],
  members: [],
  need: 1,
  needHuman: false,
  differ: "any",
  notOwner: false,
  humanPass: "separate",
  localFallback: false,
  diffUpload: true, // 開源版預設可以上傳（架在自己的伺服器，不會離開公司；負責人可以關）
};
/** 開了流程的專案，審查頁只留這幾項；其他看流程的步驟 */
export const SHARED_KEYS = [
  "notOwner",
  "humanPass",
  "localFallback",
  "diffUpload",
];

export function readStored(stored: StoredConfig = {}): ReviewConfig {
  const { diffTool, ...config } = stored;
  delete config.log;
  const known = config.differ && Object.hasOwn(DIFFER, config.differ);
  return {
    ...DEFAULTS,
    ...config,
    differ: known ? config.differ! : diffTool === true ? "vendor" : "any",
  };
}
/** 卡片走流程時：要不要審、誰審、幾位、要多不一樣看那一步。沒有步驟要審（null）或標了不用審就不審 */
export function rulesOfStep(
  shared: ReviewConfig,
  step: ReviewStep | null,
): CardRules {
  if (!step || step.skipped)
    return {
      ...shared,
      cards: "off",
      fromFlow: true,
      ...(step ? { step: { id: step.id, name: step.name } } : {}),
    };
  const { review } = step;
  return {
    ...shared,
    cards: review.skipWhen === "notCode" ? "code" : "all",
    who: review.who,
    roles: review.roles || [],
    members: review.members || [],
    need: review.need,
    needHuman: !!review.needHuman,
    differ: review.differ,
    fromFlow: true,
    step: {
      id: step.id,
      name: step.name,
      beforeCommit: step.beforeCommit !== false,
    },
  };
}

/** 讀送來的設定；沒帶的沿用 current */
export function readConfig(
  body: Record<string, unknown>,
  current: ReviewConfig,
): ReviewConfig {
  const next = { ...current };
  function choice<Value extends string>(
    name: string,
    options: Record<Value, string>,
    now: Value,
  ) {
    const value = body[name];
    if (value === undefined) return now;
    if (typeof value !== "string" || !Object.hasOwn(options, value))
      throw invalid(`${name} 只能是 ${Object.keys(options).join("、")}`);
    return value as Value; // 上一行檢查過
  }
  next.cards = choice("cards", CARDS, next.cards);
  next.who = choice("who", WHO, next.who);
  next.humanPass = choice("humanPass", PASS, next.humanPass);
  next.differ = choice("differ", DIFFER, next.differ);
  if (body.differ === undefined && body.diffTool !== undefined) {
    // 舊的呼叫方式照樣能用
    if (typeof body.diffTool !== "boolean")
      throw invalid(
        "diffTool 需為 true／false（新的設定請用 differ：any、model、vendor）",
      );
    next.differ = body.diffTool ? "vendor" : "any";
  }
  if (body.need !== undefined) {
    if (body.need !== 1 && body.need !== 2) throw invalid("need 只能是 1 或 2");
    next.need = body.need;
  }
  for (const name of [
    "needHuman",
    "notOwner",
    "diffUpload",
    "localFallback",
  ] as const) {
    const value = body[name];
    if (value === undefined) continue;
    if (typeof value !== "boolean") throw invalid(`${name} 需為 true／false`);
    next[name] = value;
  }
  for (const name of ["roles", "members"] as const) {
    const value = body[name];
    if (value === undefined) continue;
    const isText = (item: unknown): item is string =>
      typeof item === "string" && !!item.trim() && item.length <= 40;
    if (!Array.isArray(value) || value.length > 30 || !value.every(isText))
      throw invalid(`${name} 需為 0～30 個字串的陣列`);
    next[name] = [...new Set(value.map((item) => item.trim()))];
  }
  if (next.need === 1) next.needHuman = false; // 「至少要有一位是人」只在要 2 位時能設
  if (next.who === "ai" && next.needHuman)
    throw invalid("「只有 AI」不能同時要「至少一位是人」");
  return next;
}
/** 設定改了哪幾項，寫進審查設定的紀錄 */
export function changesText(before: ReviewConfig, after: ReviewConfig) {
  const lines: string[] = [];
  const choice = <Value extends string>(
    label: string,
    names: Record<Value, string>,
    from: Value,
    to: Value,
  ) => {
    if (from !== to) lines.push(`${label}：${names[from]} → ${names[to]}`);
  };
  choice("哪些卡要審", CARDS, before.cards, after.cards);
  choice("誰可以審", WHO, before.who, after.who);
  choice("審查者要多不一樣", DIFFER, before.differ, after.differ);
  choice("人審查通過時", PASS, before.humanPass, after.humanPass);
  if (before.need !== after.need)
    lines.push(`要幾位通過：${before.need} → ${after.need}`);
  if (before.needHuman !== after.needHuman)
    lines.push(`至少要有一位是人：${after.needHuman ? "要" : "不要"}`);
  if (before.notOwner !== after.notOwner)
    lines.push(`不能是作者的主人：${after.notOwner ? "要" : "不要"}`);
  if (before.localFallback !== after.localFallback)
    lines.push(after.localFallback ? "啟用本機差異補傳" : "停用本機差異補傳");
  if (before.diffUpload !== after.diffUpload)
    lines.push(
      `把「送審可以上傳 diff」改成${after.diffUpload ? "可以" : "不可以"}`,
    );
  const differs = (a: string[], b: string[]) =>
    JSON.stringify(a) !== JSON.stringify(b);
  if (after.who === "roles" && differs(before.roles, after.roles))
    lines.push(`指定角色：${after.roles.join("、") || "（沒有）"}`);
  if (after.who === "members" && differs(before.members, after.members))
    lines.push("指定幾位：改了名單");
  return lines;
}

// ---------- 模型 ----------
const MODEL = /^[A-Za-z0-9][A-Za-z0-9 ._:/@()[\]+-]{0,79}$/;
/** AI 回報的完整模型代號（例：claude-opus-5-5）；沒帶回 null */
export function readModel(value: unknown) {
  if (value === undefined || value === null || value === "") return null;
  const model = typeof value === "string" ? value.trim() : "";
  if (!MODEL.test(model))
    throw invalid(
      "model 是你目前用的完整模型代號（例：claude-opus-5-5），1～80 個英數字",
    );
  return model;
}
/** 不分大小寫；代號不一樣就算不同（新舊版本也算） */
export const sameModel = (
  a: string | null | undefined,
  b: string | null | undefined,
) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

// ---------- 版本 ----------
/** 40 碼 SHA，或兩庫的 diff 指紋 */
export const VERSION = /^(?:[0-9a-f]{40}|[0-9A-Za-z][0-9A-Za-z:._-]{6,79})$/;
export const shortVersion = (version: string) =>
  /^[0-9a-f]{40}$/.test(version) ? version.slice(0, 7) : version;
/** 40 碼 SHA 與 7 碼以上的開頭也算同一個 */
export function sameVersion(a: string, b: string) {
  if (!a || !b) return false;
  const isSha = (version: string) => /^[0-9a-f]{7,40}$/.test(version);
  return (
    a === b || (isSha(a) && isSha(b) && (a.startsWith(b) || b.startsWith(a)))
  );
}

export const COMMIT_ASK = /^\s*\[需確認\][\s\S]*commit/i;
const HEX = /\b(?=[0-9]*[a-f])[0-9a-f]{7,80}\b/g; // SHA、短 SHA、diff 指紋（至少一個 a～f，日期、編號不算）
const NOT_VERSION =
  /基底|基準|疊在|候選|父提交|上游|\b(?:parent|base|onto|candidate)\b/i;
const IS_VERSION =
  /版本|指紋|SHA|fingerprint|version|請同意\s*(?:push|部署|正式庫遷移)|請同意[ \t]*commit[ \t]*[:：][ \t]*`?$/i;
/**
 * 請同意 commit 裡要比的碼：只比標明是版本的（「版本／指紋／SHA」後面的碼，或「請同意 push／部署／正式庫遷移：」行），其他碼一律不比。
 * 看同一行、從上一個碼到這個碼之間的字（最後一個逗號／分號後）：有「基底、疊在、候選、父提交…」就不比；只隔頓號、空白的接著前一個。
 * 這是從文字猜的止血做法；之後請示與同意改帶結構化欄位（動作、卡號、程式庫、SHA）就不用再解析文字
 */
export function askVersions(text: string) {
  const versions = new Set<string>();
  let previousEnd = 0;
  let previousKind = "";
  for (const { 0: found, index } of text.matchAll(HEX)) {
    const lineStart = text.lastIndexOf("\n", index - 1) + 1;
    const from = Math.max(lineStart, previousEnd);
    const between = text.slice(from, index);
    const nearest = between.split(/[，,；;。]/).at(-1) ?? "";
    const follows =
      from > lineStart && previousKind && /^[\s、/與和及&+]*$/.test(between);
    const kind: string = follows
      ? previousKind
      : NOT_VERSION.test(nearest)
        ? "skip"
        : IS_VERSION.test(nearest)
          ? "version"
          : "other";
    if (kind === "version") versions.add(found);
    previousEnd = index + found.length;
    previousKind = kind;
  }
  return [...versions];
}
/** 對不上的那個碼（對得上回 null）：兩版指紋時每個碼都要認得出是總指紋或某一版的，且給了總指紋或兩版都給 */
export function askMismatch(
  asked: string[],
  version: string,
  repositories?: { fingerprint?: string }[],
) {
  const parts = (repositories || []).flatMap(
    ({ fingerprint }) => fingerprint || [],
  );
  if (parts.length < 2) {
    // 一個程式庫：每個標明的碼都要對得上。64 碼指紋寫開頭幾碼也算
    const matches = (code: string) =>
      [version, ...parts].some(
        (target) =>
          sameVersion(code, target) ||
          (code.length >= 7 && target.startsWith(code)),
      );
    return asked.find((code) => !matches(code)) || null;
  }
  const targets = [...new Set([version, ...parts])];
  const resolved = asked.map((code) => {
    const hits = targets.filter(
      (target) =>
        target === code ||
        (code.length >= 7 && code.length <= 12 && target.startsWith(code)),
    );
    return hits.length === 1 ? hits[0] : null;
  });
  const unknown = resolved.indexOf(null);
  if (unknown >= 0) return asked[unknown];
  return resolved.includes(version) ||
    parts.every((part) => resolved.includes(part))
    ? null
    : asked[0];
}

// ---------- 一輪審查 ----------
type RoundEvent = Pick<
  ReviewEvent,
  "ev" | "version" | "actor_id" | "reviewer_id" | "message_id"
>;
/**
 * 最新一輪：送審的版本、審查者、誰通過／要改。一輪＝一則送審訊息（message_id）：
 * 送審、通過、要改都記著這一輪的 message_id，只算同一輪的；前一輪晚到的回覆不會影響新一輪（同版本重新送審也一樣）
 */
export function roundOf<Event extends RoundEvent>(events: Event[]) {
  const start = events.findLastIndex(({ ev }) => ev === "request");
  const request = events.at(start);
  if (start < 0 || !request)
    return {
      request: null,
      id: null,
      reviewers: [],
      waiting: [],
      passes: [],
      changes: null,
      voided: null,
    };
  const id = request.message_id;
  const ofRound = events.filter(
    ({ message_id }) => id !== null && message_id === id,
  );
  const reviewers = [
    ...new Set(
      ofRound.flatMap(({ ev, reviewer_id }) =>
        ev === "request" && reviewer_id ? [reviewer_id] : [],
      ),
    ),
  ];
  const passes = ofRound.filter(
    ({ ev, version }) => ev === "pass" && sameVersion(version, request.version),
  );
  const changes = ofRound.findLast(({ ev }) => ev === "changes") ?? null;
  const voided =
    events.slice(start + 1).findLast(({ ev }) => ev === "void") ?? null;
  const replied = new Set(
    [...passes, ...(changes ? [changes] : [])].map(({ actor_id }) => actor_id),
  );
  return {
    request,
    id,
    reviewers,
    waiting:
      changes || voided
        ? []
        : reviewers.filter((reviewer) => !replied.has(reviewer)),
    passes,
    changes,
    voided,
  };
}
export type Round = ReturnType<typeof roundOf<ReviewEvent>>;
export function stateOf(
  round: Round,
  rules: Pick<ReviewConfig, "need" | "needHuman">,
  isHuman: (id: string) => boolean,
) {
  if (!round.request) return "none";
  if (round.voided) return "void";
  if (round.changes) return "changes";
  // 不同審查者各算一票
  const voters = new Set(
    round.passes
      .map(({ actor_id }) => actor_id)
      .filter((id) => round.reviewers.includes(id)),
  );
  return voters.size >= rules.need &&
    (!rules.needHuman || [...voters].some(isHuman))
    ? "passed"
    : "waiting";
}
/** 只審程式卡時，作者送審標了「不是程式卡」就不用（沒送審過的卡，請同意 commit 就算程式卡） */
export const needsReview = (rules: ReviewConfig, round: Round) =>
  rules.cards === "all" ||
  (rules.cards === "code" && round.request?.is_code !== 0);

// ---------- 送審的說明 ----------
export interface RequestDetails {
  note: string;
  branch: string | null;
  tests?: { name: string; passed: boolean }[];
  repo?: string | null;
  /** 還等本機補傳：content 逐行內容／summary 檔名與行數 */
  fallback?: "content" | "summary" | null;
  origins?: string[];
  local?: true;
  fetchIssue?: string | null;
  summary?: {
    files: number;
    added: number;
    removed: number;
    repositories?: { fingerprint?: string }[];
  } | null;
}
const JSON_MARK = "\u001e"; // 送審說明存成 JSON 的開頭；以前是純文字，後面可能接一行「分支：x」
export const packDetails = (details: RequestDetails) =>
  JSON_MARK + JSON.stringify(details);
export function unpackDetails(comment: string): RequestDetails {
  if (comment.startsWith(`${JSON_MARK}{`)) {
    try {
      const details: RequestDetails = JSON.parse(comment.slice(1));
      if (typeof details.note === "string" && Object.hasOwn(details, "repo")) {
        const { fallback, fetchIssue, summary } = details;
        return {
          note: details.note,
          tests: details.tests || [],
          branch: details.branch,
          repo: details.repo,
          ...(fallback
            ? {
                fallback,
                origins: details.origins,
                ...(details.local ? { local: true } : {}),
              }
            : {}),
          ...(fetchIssue ? { fetchIssue } : {}),
          ...(summary ? { summary } : {}),
        };
      }
    } catch {
      // 以前的說明也可能用同樣的字開頭
    }
  }
  const branch = /\n分支：(\S+)$/.exec(comment);
  return branch
    ? { note: comment.slice(0, branch.index), branch: branch[1] }
    : { note: comment, branch: null };
}

// ---------- 程式庫 ----------
export interface Repo {
  name: string;
  url: string;
  branch: string;
  primary: boolean;
}
/** 專案的程式庫設定：主要的那個，加上全部 */
export type RepoConfig = Partial<Repo> & { items: Repo[] };

/** 比對用的網址：去掉結尾 / 與 .git，主機名稱小寫；路徑只有 GitHub 轉小寫（其他主機可能分大小寫，跟轉接端 originOf 一致） */
export function canonicalRepo(url: unknown) {
  const plain = String(url || "")
    .replace(/\/$/, "")
    .replace(/\.git$/, "");
  const parts = /^(https?:\/\/)([^/]+)(.*)$/i.exec(plain);
  if (!parts) return plain.toLowerCase();
  const host = parts[2].toLowerCase();
  return (
    parts[1].toLowerCase() +
    host +
    (host === "github.com" ? parts[3].toLowerCase() : parts[3])
  );
}
const ORIGIN = /^https:\/\/[A-Za-z0-9][\w.-]*(:\d{1,5})?\/[^\s?#@]+$/;
/** 送來的 origin 都在專案的程式庫設定裡；任何 Git 主機都行 */
export const areConfigured = (
  config: RepoConfig | null,
  origins: unknown,
): origins is string[] =>
  Array.isArray(origins) &&
  origins.length >= 1 &&
  origins.length <= 2 &&
  new Set(origins).size === origins.length &&
  origins.every(
    (origin) =>
      typeof origin === "string" &&
      origin.length <= 300 &&
      ORIGIN.test(origin) &&
      config?.items.some(({ url }) => canonicalRepo(url) === origin),
  );
export function githubRepo(repo: Partial<Repo> | null | undefined) {
  const url = String(repo?.url || "").replace(/\.git$|\/$/g, "");
  return repo && /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+$/.test(url)
    ? { url, branch: repo.branch || "main" }
    : null;
}
/** GitHub 才有：有分支＝跟預設分支比；只有 SHA＝那個 commit */
export function compareUrl(
  repo: Partial<Repo> | null | undefined,
  version: string,
  branch: string | null,
) {
  const github = githubRepo(repo);
  if (!github) return null;
  if (branch)
    return `${github.url}/compare/${encodeURIComponent(github.branch)}...${encodeURIComponent(branch)}`;
  return /^[0-9a-f]{7,40}$/.test(version)
    ? `${github.url}/commit/${version}`
    : null;
}
export function comparisonsOf(
  config: RepoConfig | null,
  version: string,
  { repo, branch }: RequestDetails,
) {
  const items = config?.items ?? [];
  return {
    compareUrl: compareUrl(
      repo ? items.find(({ name }) => name === repo) : config,
      version,
      branch,
    ),
    comparisons: items.map((item) => ({
      name: item.name,
      primary: item.primary,
      branch: item.branch,
      url: compareUrl(item, version, branch),
    })),
  };
}
