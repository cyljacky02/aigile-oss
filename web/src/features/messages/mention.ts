// 群組輸入框打 @：誰可以選、送出時換成什麼收件人（舊版 mentionCandidates、resolveRecipients）
import type { Participant } from '../../shared/api/types';
import { store } from '../../shared/auth/store';
import { memberIn } from '../../shared/permissions/members';

export const ALL_NAME = '所有人';
const MINE_RE = /@(我的所有 AI|All my AIs)(?![A-Za-z])/;
const ROLE_RE = /@([^\s@（(]{1,30})(?:（角色）| \(role\))/g;

export interface MentionScope {
  /** 發到哪個專案；null＝跨專案 */
  project: string | null;
  meId: string;
  readOnly?: Record<string, string[]>;
}

const humanOf = (p: Participant) => (p.memberType === 'ai' ? p.ownerParticipantId : p.participantId);

export function mentionPeople(people: Participant[], scope: MentionScope): Participant[] {
  const { project, meId, readOnly } = scope;
  return people.filter(p => {
    if (p.participantId === meId || p.status === 'disabled' || p.status === 'deleted') return false;
    if (p.memberType === 'system') return false;
    if (!project) return true;
    // 沒加入的人（含只有管理權的管理員）與唯讀的人不列
    if (!memberIn(p, project)) return false;
    return !readOnly?.[project]?.includes(humanOf(p) ?? '');
  });
}

export const roleKeyIn = (p: Participant, project: string) =>
  (p.memberType === 'human' ? p.projectRoles?.[project] : p.roleKey) || '';

export const myAisIn = (people: Participant[], scope: MentionScope) =>
  mentionPeople(people, scope).filter(p => p.memberType === 'ai' && p.ownerParticipantId === scope.meId);

export function rolesIn(people: Participant[], scope: MentionScope): [string, number][] {
  const { project } = scope;
  if (!project) return [];
  const count = new Map<string, number>();
  for (const p of mentionPeople(people, scope)) {
    const role = roleKeyIn(p, project);
    if (role) count.set(role, (count.get(role) ?? 0) + 1);
  }
  return [...count].sort(([a], [b]) => a.localeCompare(b));
}

/** 同名的人插入時帶短代碼 */
export function mentionText(person: Participant, people: Participant[]) {
  const key = person.name.trim().toLowerCase();
  const same = people.filter(p => p.name.trim().toLowerCase() === key).length > 1;
  return same && person.shortCode ? `@${person.name}·${person.shortCode} ` : `@${person.name} `;
}

/** 內文 @ 到的人（依出現順序）；回覆時被回覆的人排第一 */
export function mentionedIds(text: string, people: Participant[], scope: MentionScope, replyAuthor?: string) {
  if (text.includes('@' + ALL_NAME)) return [];
  const list = mentionPeople(people, scope);
  const at = (p: Participant) => {
    const coded = p.shortCode ? text.indexOf(`@${p.name}·${p.shortCode}`) : -1;
    return coded >= 0 ? coded : text.indexOf(mentionText(p, list).trimEnd());
  };
  const named = list
    .map(p => ({ id: p.participantId, at: at(p) }))
    .filter(x => x.at >= 0)
    .sort((a, b) => a.at - b.at)
    .map(x => x.id);
  const reply = replyAuthor && replyAuthor !== scope.meId ? replyAuthor : null;
  return reply ? [reply, ...named.filter(id => id !== reply)] : named;
}

/** @ 到、但不在這個專案的人名 */
export function outsideNames(text: string, people: Participant[], scope: MentionScope) {
  if (!scope.project || !text.includes('@')) return [];
  const inside = new Set(mentionPeople(people, scope).map(p => p.name));
  return mentionPeople(people, { ...scope, project: null })
    .filter(p => !inside.has(p.name) && text.includes('@' + p.name))
    .map(p => p.name);
}

const rolesInText = (text: string, people: Participant[], scope: MentionScope) => {
  const known = new Set(rolesIn(people, scope).map(([role]) => role));
  return [...new Set([...text.matchAll(ROLE_RE)].map(m => m[1]!))].filter(r => known.has(r));
};

/** 「我的所有 AI」「某角色」實際會通知到誰 */
export function wakeTargets(text: string, people: Participant[], scope: MentionScope) {
  if (text.includes('@' + ALL_NAME)) return [];
  const roles = rolesInText(text, people, scope);
  const byRole = mentionPeople(people, scope).filter(
    p => scope.project && roles.includes(roleKeyIn(p, scope.project)),
  );
  const mine = MINE_RE.test(text) ? myAisIn(people, scope) : [];
  return [...new Map([...mine, ...byRole].map(p => [p.participantId, p])).values()];
}

/** 送出時要多帶的欄位；ask＝使用者點過的「要回覆／知會」 */
export function mentionBody(
  text: string,
  people: Participant[],
  scope: MentionScope,
  replyAuthor?: string,
  ask: ReadonlyMap<string, boolean> = new Map(),
) {
  if (text.includes('@' + ALL_NAME)) return { audience: 'all' as const };
  const ids = mentionedIds(text, people, scope, replyAuthor);
  const asked = ids.filter((id, i) => ask.get(id) ?? i === 0);
  const mine = MINE_RE.test(text) ? myAisIn(people, scope).map(p => p.participantId) : [];
  const roles = rolesInText(text, people, scope);
  if (mine.length) {
    const to = [...new Set([...mine, ...ids])];
    return {
      recipientIds: to,
      replyFrom: [...new Set([...mine, ...asked])],
      ...(roles.length ? { roles } : {}),
    };
  }
  if (roles.length) return { roles, ...(ids.length ? { recipientIds: ids } : {}) };
  if (!ids.length) return {};
  return ids.length > 1 ? { recipientIds: ids, replyFrom: asked } : { recipientIds: ids };
}

// 最近 @ 過的人記在這台裝置（最多 10 位，選單用前 5 位；舊版 aigile-recent-at）
export const RECENT_AT = 'aigile-recent-at';
export const RECENT_SHOWN = 5;

export function recentAt(): string[] {
  try {
    const list: unknown = JSON.parse(store.get(RECENT_AT) || '[]');
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function noteRecentAt(participantId: string) {
  store.set(
    RECENT_AT,
    JSON.stringify([participantId, ...recentAt().filter(x => x !== participantId)].slice(0, 10)),
  );
}
