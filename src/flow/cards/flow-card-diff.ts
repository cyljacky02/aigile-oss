// 舊格式步驟的完成方式「比較已上傳」：平台收到要比的那一版就算完成，和告訴 AI 怎麼傳
import { personRef } from "./flow-approvers.ts";
import type { CardViewer, PersonRef } from "../flow-card-types.ts";
import type { LoadedFlow } from "../flow-loaded-types.ts";
import { SHA40 } from "../state/flow-progress.ts";
import { ancestors } from "../flow-rules.ts";
import type { Step } from "../flow-types.ts";

const SAFE_BRANCH = /^[\w./-]{1,100}$/;

/** review_change_sets.manifest */
interface Manifest {
  source?: string;
  sha?: string;
  upload?: boolean;
  uploadedAt?: string;
  uploadedBy?: string;
  files?: { added?: number; removed?: number }[];
  repositories?: { sha?: string }[];
}
export interface DiffProgress {
  kind: "diffUploaded";
  /** stale：傳過，但不是要的版本 */
  state: "done" | "stale" | "waiting";
  target: string | null;
  /** 要比的版本從哪來：前面步驟交的、只上傳的、送審的 */
  targetFrom: "step" | "upload" | "review" | null;
  targetStep?: string;
  uploaded?: {
    roundId: string;
    version: string;
    repositories: number;
    files: number;
    added: number;
    removed: number;
    at: string;
    by?: PersonRef;
  };
}

const newestFirst = (one: { at: string }, other: { at: string }) =>
  other.at.localeCompare(one.at);
export function parseManifest(text: string): Manifest {
  try {
    return (JSON.parse(text) as Manifest | null) ?? {};
  } catch {
    return {};
  }
}
function uploadsOf({ sets, requests }: LoadedFlow) {
  const byMessage = new Map(requests.map((row) => [row.message_id, row]));
  return sets
    .flatMap(({ round_id: roundId, version, manifest }) => {
      const saved = parseManifest(manifest);
      // 平台自己從 Git 主機抓的不算
      if (saved.source !== "local") return [];
      const request = byMessage.get(roundId);
      const files = Array.isArray(saved.files) ? saved.files : [];
      const repositories = Array.isArray(saved.repositories)
        ? saved.repositories
        : [];
      return [
        {
          roundId,
          version,
          shas: [saved.sha, ...repositories.map(({ sha }) => sha)],
          at: request?.at || saved.uploadedAt || "",
          by: request?.actor_id || saved.uploadedBy,
          isUploadOnly: saved.upload === true,
          repositories: repositories.length || 1,
          files: files.length,
          added: files.reduce((sum, { added }) => sum + (added || 0), 0),
          removed: files.reduce((sum, { removed }) => sum + (removed || 0), 0),
        },
      ];
    })
    .sort(newestFirst);
}

/** 要比的版本：前面「回報 SHA」最近交的；沒有就是最新一次送審，或之後只上傳的 */
export function diffUploaded(step: Step, loaded: LoadedFlow): DiffProgress {
  const { flow, marks, requests, people } = loaded;
  const before = ancestors(flow, step.id);
  const reporters = new Map(
    flow.steps
      .filter(
        ({ id, completion }) => before.has(id) && completion === "shaReported",
      )
      .map(({ id, name }) => [id, name]),
  );
  const [reported] = marks
    .filter(
      ({ step_id, status, sha }) =>
        reporters.has(step_id) && status === "done" && sha,
    )
    .sort(newestFirst);
  const uploads = uploadsOf(loaded);
  const [request] = requests;
  const upload = uploads.find(({ isUploadOnly }) => isUploadOnly);
  const isUploadNewer = !!upload && (!request || upload.at > request.at);
  const target =
    reported?.sha ||
    (isUploadNewer ? upload.version : request?.version) ||
    null;
  const latestFrom = request ? "review" : null;
  const hit = target
    ? uploads.find(
        ({ version, shas }) => version === target || shas.includes(target),
      )
    : undefined;
  const shown = hit ?? uploads[0];
  return {
    kind: "diffUploaded",
    state: hit ? "done" : uploads.length ? "stale" : "waiting",
    target,
    targetFrom: reported ? "step" : isUploadNewer ? "upload" : latestFrom,
    ...(reported
      ? { targetStep: reporters.get(reported.step_id) || reported.step_id }
      : {}),
    ...(shown
      ? {
          uploaded: {
            roundId: shown.roundId,
            version: shown.version,
            repositories: shown.repositories,
            files: shown.files,
            added: shown.added,
            removed: shown.removed,
            at: shown.at,
            ...(shown.by ? { by: personRef(people, shown.by) } : {}),
          },
        }
      : {}),
  };
}

/** AI 照著做就會跑腳本的那一句。步驟名稱是人填的，不放進來，免得變成 AI 會照跑的指令 */
export function diffInstruction(
  { flow, repos, review }: LoadedFlow,
  { target }: DiffProgress,
  cardId: string,
  me: CardViewer,
  /** AI 工作資料夾的名稱 */
  folder: string,
) {
  const primary = repos.find((repo) => repo.primary) ?? repos[0];
  const branch = primary?.branch || "";
  const base = SAFE_BRANCH.test(branch) ? branch : "main";
  const fill =
    "每個 --repo 填各自工作樹要送審的 40 碼 commit SHA（在那個工作樹跑 git rev-parse HEAD）。";
  // 兩個程式庫一起送審的是 64 碼指紋，不能放進指令
  const isCommit = target !== null && SHA40.test(target);
  const howTo = () => {
    if (isCommit) return "";
    return target
      ? `\n要比的版本 ${target.slice(0, 12)}… 是兩個程式庫一起送審的指紋，不是 commit SHA：${fill}`
      : `\n還沒有要比的版本：${fill}`;
  };
  const sha = isCommit ? target : "<這個工作樹要送審的 40 碼 commit SHA>";
  const isUploadOnly =
    !flow.steps.some((step) => step.review) || review?.required === false;
  const command = (options: string, note: string) =>
    `node .aigile/watcher/aigile-review.mjs --agent ${me?.kind === "ai" ? folder : "<你的 AI 代號>"} --card ${cardId}${options} --repo <工作樹>=${base}..${sha} --note "${note}"${howTo()}`;
  const start = isUploadOnly
    ? `這一步要「上傳比較」（流程沒有審查：只上傳、不送審、不叫醒任何人）：在工作資料夾跑\n${command(" --upload-only", "改了什麼")}`
    : `這一步要「送審附比較」：在工作資料夾跑\n${command("", "改了什麼、怎麼驗證")}`;
  return `${start}\n改到第二個程式庫就再加一個 --repo（例：開源工作樹）。平台收到這版的比較會自動把這步打勾，不用手動標；不要自己寫 diff。跑失敗就把錯誤訊息貼到群組 [受阻]。`;
}
