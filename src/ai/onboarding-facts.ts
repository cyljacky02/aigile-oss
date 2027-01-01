// 接入說明要的資料：讀好之後交給 onboarding-text.ts 寫成文字。
// 網頁複製、一次性連結、AI 自己重新接上、本機啟動器都用這裡
import { and, asc, eq } from "drizzle-orm";
import { ApiError, type Person } from "../api.ts";
import type { aiGrants } from "./ai-grants.ts";
import type { Orm } from "../db/client.ts";
import { participants } from "../db/schema.ts";
import type { FlowDefinition } from "../flow/flow-types.ts";
import {
  onboardingText,
  type ConvoMode,
  type OnboardingFacts,
} from "./onboarding-text.ts";
import type { projectRepositories } from "../projects/project-repositories.ts";
import { ROLES } from "../access/roles.ts";

interface Options {
  /** 主人同意自動待命 */
  consent: boolean;
  convo?: ConvoMode | null;
  tool: string | null;
  /** 用一行啟動接的 */
  oneLine?: boolean;
  /** Token 原文；AI 自己來拿的是 null */
  token: string | null;
}
interface Deps {
  orm: Orm;
  nowIso(): string;
  settingsOf(ai: Person): OnboardingFacts["settings"];
  projectsOf(person: Person): string[];
  /** 沒封存的專案 */
  PROJECTS: string[];
  nameOf(project: string): string;
  groupName(): Promise<string>;
  repositories: Pick<ReturnType<typeof projectRepositories>, "readAll">;
  grants: Pick<ReturnType<typeof aiGrants>, "read">;
  readWorkflows(
    projects: string[],
  ): Promise<
    Record<string, Pick<FlowDefinition, "mode" | "revision"> | undefined>
  >;
  /** AI 存在平台的工作記憶 */
  readMemory(id: string): Promise<{ state?: unknown } | null>;
  live: boolean;
  setupSha256: string;
  // ---------- 本機啟動器用的 ----------
  assertToolOn(tool: unknown): Promise<void>;
  newToken(): string;
  tokenKey(token: string): Promise<string>;
  tokenTtlMs: number;
  invalidatePeople(): void;
}

/**
 * AI 在電腦上的資料夾名（.aigile/<代號>/），也是它的代號，例如 PG_2URQ。
 * 有短代碼，同一台電腦的兩個 PG 才不會共用資料夾、互相蓋掉 Token
 */
export const folderOf = ({ role_key, code }: Person) =>
  `${role_key && role_key !== "custom" ? role_key : "AI"}_${code}`;
/** watcher.env 的內容；接入檢查從 GET /api/me/watcher-env 拿 */
export function watcherEnv(base: string, ai: Person) {
  const folder = `.aigile/${folderOf(ai)}`;
  return [
    `AIGILE_BASE=${base}`,
    `AIGILE_ME=${ai.id}`,
    `AIGILE_TOKEN_FILE=${folder}/.token`,
    "WAKE_CMD=echo WAKE",
    `BELL_FILE=${folder}/bell.json`,
    `PID_FILE=${folder}/watcher.pid`,
  ].join("\n");
}

export function onboardingInstructions({
  orm,
  nowIso,
  settingsOf,
  projectsOf,
  PROJECTS,
  nameOf,
  groupName,
  repositories,
  grants,
  readWorkflows,
  readMemory,
  live,
  setupSha256,
  assertToolOn,
  newToken,
  tokenKey,
  tokenTtlMs,
  invalidatePeople,
}: Deps) {
  async function readOwner(ai: Person) {
    const [owner] = await orm
      .select({ id: participants.id, name: participants.name })
      .from(participants)
      .where(eq(participants.id, ai.owner_id ?? ""));
    return owner;
  }
  /** 最早加入的 PO */
  async function readPo() {
    const [po] = await orm
      .select({ id: participants.id, name: participants.name })
      .from(participants)
      .where(
        and(
          eq(participants.kind, "ai"),
          eq(participants.status, "active"),
          eq(participants.role_key, "PO"),
        ),
      )
      .orderBy(asc(participants.created_at))
      .limit(1);
    return po;
  }
  async function write(base: string, ai: Person, options: Options) {
    const ids = projectsOf(ai).filter((id) => PROJECTS.includes(id));
    const { token } = options;
    const [owner, po, group, repos, granted, workflows, memory] =
      await Promise.all([
        readOwner(ai),
        readPo(),
        groupName(),
        repositories.readAll(),
        grants.read(ai),
        readWorkflows(ids),
        readMemory(ai.id),
      ]);
    return onboardingText({
      base,
      group,
      ai,
      agent: folderOf(ai),
      owner,
      settings: settingsOf(ai),
      trial: ROLES.find(({ key }) => key === ai.role_key)?.resident === false,
      po,
      projects: ids.map((id) => {
        const workflow = workflows[id];
        return {
          id,
          name: nameOf(id),
          repositories: repos[id]?.items ?? [],
          flowRevision:
            workflow?.mode === "configured" ? workflow.revision : null,
        };
      }),
      grants: granted,
      isReconnect: token === null || !!memory?.state,
      live,
      setupSha256,
      consent: options.consent,
      convo: options.convo ?? null,
      tool: options.tool,
      oneLine: options.oneLine ?? false,
      token,
    });
  }
  /** 本機啟動器開 AI 時要的。手上的 Token 還能用就沿用，不然換一組新的 */
  async function forLauncher(
    ai: Person,
    base: string,
    tool: string,
    current: unknown,
  ) {
    await assertToolOn(tool);
    const options = { consent: true, oneLine: true, tool };
    const isUsable =
      typeof current === "string" &&
      current.length <= 256 &&
      (ai.token_expires_at ?? 0) > Date.now() &&
      (await tokenKey(current)) === ai.token;
    if (isUsable) return write(base, ai, { ...options, token: current });
    const token = newToken();
    const token_expires_at = Date.now() + tokenTtlMs;
    // 兩台電腦同時啟動、剛好被停用或移交時，只有一個換得到
    const changed = await orm
      .update(participants)
      .set({
        token: await tokenKey(token),
        token_expires_at,
        updated_at: nowIso(),
      })
      .where(
        and(
          eq(participants.id, ai.id),
          eq(participants.kind, "ai"),
          eq(participants.owner_id, ai.owner_id ?? ""),
          eq(participants.status, "active"),
          eq(participants.token, ai.token),
        ),
      )
      .returning({ id: participants.id });
    if (!changed.length)
      throw new ApiError(409, "AI_CHANGED", "AI 狀態已改變，請重新啟動");
    invalidatePeople();
    return write(base, { ...ai, token_expires_at }, { ...options, token });
  }
  return { write, forLauncher };
}
