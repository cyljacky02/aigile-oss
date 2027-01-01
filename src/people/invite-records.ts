// 邀請存的內容：給誰、哪些專案、什麼角色，和現在還能不能用。
// 舊的寫法把每個專案的角色、哪些唯讀都放在 role 欄（JSON 或一句話）；新的放在 admission
import { invalid, type People } from "../api.ts";
import type { invites } from "../db/schema.ts";

export type Invite = typeof invites.$inferSelect;
export interface Preset {
  project: string;
  role: "member" | "viewer" | "admin";
  /** 在那個專案的角色名稱 */
  title: string;
}
/** 存在 admission 的 JSON */
export interface Admission {
  presets: Preset[];
  /** 只能由這個公司帳號接受 */
  directory?: { scope: string; id: string };
  /** 被移出的人回來，要用原本的帳號 */
  rejoinId?: string;
}
type Texts = Record<string, string>;

const HOUR_MS = 60 * 60_000;
export const INVITE_TTLS: Record<string, number> = {
  "15m": HOUR_MS / 4,
  "1h": HOUR_MS,
  "24h": 24 * HOUR_MS,
  "7d": 7 * 24 * HOUR_MS,
};
export const INVITE_TTL_DEFAULT = "24h";
const DEFAULT_TTL = INVITE_TTLS[INVITE_TTL_DEFAULT];

/** 沒帶就用 fallback */
export function readTtl(value: unknown, fallback = DEFAULT_TTL) {
  if (value === undefined || value === null || value === "") return fallback;
  if (!Object.hasOwn(INVITE_TTLS, value as string))
    throw invalid(`ttl 只能是 ${Object.keys(INVITE_TTLS).join("、")}`);
  return INVITE_TTLS[value as string];
}
const ttlOf = ({ created_at, expires_at }: Invite) =>
  Object.entries(INVITE_TTLS).find(([, ms]) => ms === expires_at - created_at);
export const ttlMsOf = (invite: Invite) => ttlOf(invite)?.[1] ?? DEFAULT_TTL;

export function statusOf(invite: Invite) {
  if (invite.used_at) return "已使用";
  if (invite.revoked_at) return "已取消";
  return invite.expires_at <= Date.now() ? "已過期" : "有效";
}
export const admissionOf = ({ admission }: Invite) =>
  admission ? (JSON.parse(admission) as Admission) : null;

/** 還沒有 admission 的寫法；壞掉的 JSON 當成沒有 */
function roleColumn({ role }: Invite) {
  if (!role.startsWith("{")) return null;
  try {
    const { __ro, ...roles } = JSON.parse(role) as Texts & { __ro?: string[] };
    return { roles: roles as Texts, readOnly: __ro ?? [] };
  } catch {
    return null;
  }
}
/** 專案 → 角色；只寫一句的是 null */
export const rolesOf = (invite: Invite) => roleColumn(invite)?.roles ?? null;
export const readOnlyOf = (invite: Invite) =>
  roleColumn(invite)?.readOnly ?? [];

export function kindOf(invite: Invite) {
  const admission = admissionOf(invite);
  if (admission?.directory) return "directory";
  if (admission?.rejoinId) return "rejoin";
  return invite.participant_id ? "reset" : "new";
}
const isoOf = (time: number | null) =>
  time ? new Date(time).toISOString() : null;

interface Deps {
  PROJECTS: string[];
  nameOf(project: string): string;
}
export function inviteRecords({ PROJECTS, nameOf }: Deps) {
  /** 封存、刪除的專案不算 */
  const projectsOf = ({ projects }: Pick<Invite, "projects">) =>
    projects
      .split(",")
      .map((project) => project.trim())
      .filter((project) => PROJECTS.includes(project));
  function roleText(invite: Invite) {
    const roles = rolesOf(invite);
    if (!roles) return invite.role;
    return Object.entries(roles)
      .map(([project, role]) => `${nameOf(project)} ${role}`)
      .join("、");
  }
  function presetsOf(invite: Invite): Preset[] {
    const presets = admissionOf(invite)?.presets;
    if (presets) return presets;
    return projectsOf(invite).map((project) => ({
      project,
      role: readOnlyOf(invite).includes(project) ? "viewer" : "member",
      title: rolesOf(invite)?.[project] ?? roleText(invite),
    }));
  }
  const view = (invite: Invite, people: People) => ({
    id: invite.id,
    kind: kindOf(invite),
    name: invite.name,
    role: roleText(invite),
    roles: rolesOf(invite),
    readOnly: readOnlyOf(invite),
    projects: projectsOf(invite),
    presets: presetsOf(invite),
    status: statusOf(invite),
    createdAt: isoOf(invite.created_at),
    expiresAt: isoOf(invite.expires_at),
    usedAt: isoOf(invite.used_at),
    ttl: ttlOf(invite)?.[0] ?? null,
    usedByName: people.get(invite.used_by ?? "")?.name ?? null,
    createdByName: people.get(invite.created_by)?.name ?? null,
  });
  return { projectsOf, roleText, presetsOf, view };
}
export type InviteRecords = ReturnType<typeof inviteRecords>;
