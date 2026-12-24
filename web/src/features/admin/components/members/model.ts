// 成員頁的暫存變更與規則（照舊版 perm.draft、permSet、permSummary、permSave）
import { L } from '../../../../shared/i18n';
import type { AdminParticipant } from '../../types';

export interface MemberDraft {
  projects: Set<string>;
  leaders: Set<string>;
  roles: Map<string, string>;
}
export type Drafts = Record<string, MemberDraft>;

export interface PermEnv {
  people: AdminParticipant[];
  projectIds: string[];
  projName: (id: string) => string;
  crossIds: string[];
  adminIds: string[];
  meId: string;
  isAdmin: boolean;
  leadIds: string[];
  leaders: Record<string, string[]>;
}

const sameSet = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every(x => b.has(x));
const sameRoles = (a: Map<string, string>, b: Map<string, string>) =>
  [...new Set([...a.keys(), ...b.keys()])].every(k => (a.get(k) || '') === (b.get(k) || ''));

/** 讀寫同一份 drafts；要改狀態時傳一份複本進來，改完再 setState */
export function createPerm(env: PermEnv, drafts: Drafts) {
  const byId = (id: string | undefined) => env.people.find(p => p.participantId === id);
  const cross = (p: AdminParticipant) => env.crossIds.includes(p.participantId);
  const base = (p: AdminParticipant): MemberDraft => ({
    projects: new Set((p.projects ?? []).filter(x => env.projectIds.includes(x))),
    leaders: new Set(env.projectIds.filter(pj => env.leaders[pj]?.includes(p.participantId))),
    roles: new Map(Object.entries(p.projectRoles ?? {}).filter(([, v]) => !!v)),
  });
  const cur = (p: AdminParticipant) => drafts[p.participantId] ?? base(p);
  /** 只看實際加入（含還沒存的變更）。跨專案角色在公開專案已經加入，私人專案不會自動加入 */
  const inProj = (p: AdminParticipant, pj: string) => cur(p).projects.has(pj);
  const wasIn = (p: AdminParticipant, pj: string) => base(p).projects.has(pj);
  const owner = (p: AdminParticipant) => byId(p.ownerParticipantId);
  const canEdit = (pj: string) => env.isAdmin || env.leadIds.includes(pj);
  const canRemove = (p: AdminParticipant, pj: string) =>
    canEdit(pj) &&
    !cross(p) &&
    (env.isAdmin || (!env.adminIds.includes(p.participantId) && p.participantId !== env.meId));

  function set(p: AdminParticipant, next: Partial<MemberDraft>) {
    const b = base(p);
    const was = cur(p);
    const projects = next.projects ?? new Set(was.projects);
    // 移出專案，leader 身分一起拿掉
    const leaders = new Set([...(next.leaders ?? was.leaders)].filter(pj => projects.has(pj)));
    // 角色沿用目前的；移出的專案角色清掉、原本就在的專案加回來時恢復原角色
    const roles = new Map(next.roles ?? was.roles);
    for (const pj of env.projectIds) {
      const inNow = projects.has(pj);
      if (!inNow) roles.delete(pj);
      else if (!roles.has(pj) && wasIn(p, pj) && b.roles.has(pj) && !inProj(p, pj))
        roles.set(pj, b.roles.get(pj)!);
    }
    if (sameSet(projects, b.projects) && sameSet(leaders, b.leaders) && sameRoles(roles, b.roles))
      delete drafts[p.participantId];
    else drafts[p.participantId] = { projects, leaders, roles };
  }
  const add = (p: AdminParticipant, pj: string) => set(p, { projects: new Set([...cur(p).projects, pj]) });
  function remove(p: AdminParticipant, pj: string) {
    const projects = new Set(cur(p).projects);
    projects.delete(pj);
    set(p, { projects });
    // 人類移出時，他在這個專案的 AI 一併移出（列在「這次會移出」看得到）
    if (p.memberType === 'human')
      for (const a of env.people)
        if (
          a.memberType === 'ai' &&
          a.ownerParticipantId === p.participantId &&
          !cross(a) &&
          cur(a).projects.has(pj)
        )
          remove(a, pj);
  }
  function setRole(p: AdminParticipant, pj: string, value: string) {
    const roles = new Map(cur(p).roles);
    if (value) roles.set(pj, value);
    else roles.delete(pj);
    set(p, { roles });
  }
  function star(p: AdminParticipant, pj: string) {
    const leaders = new Set(cur(p).leaders);
    if (leaders.has(pj)) leaders.delete(pj);
    else leaders.add(pj);
    set(p, { leaders });
  }

  /** AI 所屬人類不在那個專案時鎖住（以畫面上的變更後狀態判斷） */
  function ownerBlocks(p: AdminParticipant, pj: string) {
    if (p.memberType !== 'ai') return '';
    const o = owner(p);
    if (!o) return L('找不到所屬人類', 'Owner not found');
    if (inProj(o, pj)) return '';
    const name = env.projName(pj);
    return L(
      `所屬人類 ${o.name} 不在${name}，AI 的專案不能超出所屬人類`,
      `Owner ${o.name} is not in ${name}; an AI cannot join projects its owner is not in`,
    );
  }

  function summary() {
    const out: string[] = [];
    for (const [id, d] of Object.entries(drafts)) {
      const p = byId(id);
      if (!p) continue;
      const b = base(p);
      const n = p.name;
      for (const x of d.projects)
        if (!b.projects.has(x)) out.push(L(`${n}加入${env.projName(x)}`, `${n} joins ${env.projName(x)}`));
      for (const x of b.projects)
        if (!d.projects.has(x)) out.push(L(`${n}離開${env.projName(x)}`, `${n} leaves ${env.projName(x)}`));
      for (const x of env.projectIds)
        if ((d.roles.get(x) || '') !== (b.roles.get(x) || '') && d.projects.has(x)) {
          const role = d.roles.get(x) || L('未設定', 'Unset');
          out.push(
            L(
              `${n}在${env.projName(x)}的角色改成${role}`,
              `${n}'s role in ${env.projName(x)} becomes ${role}`,
            ),
          );
        }
      for (const x of d.leaders)
        if (!b.leaders.has(x))
          out.push(L(`${n}成為${env.projName(x)} leader`, `${n} becomes project lead of ${env.projName(x)}`));
      for (const x of b.leaders)
        if (!d.leaders.has(x))
          out.push(
            L(`${n}不再是${env.projName(x)} leader`, `${n} is no longer project lead of ${env.projName(x)}`),
          );
    }
    return out;
  }

  /** PUT /api/members/matrix 的 changes：人先 AI 後 */
  function changes() {
    const order = Object.keys(drafts).sort(
      (a, b) => Number(byId(a)?.memberType === 'ai') - Number(byId(b)?.memberType === 'ai'),
    );
    const out: Array<Record<string, unknown>> = [];
    for (const id of order) {
      const p = byId(id);
      if (!p) continue;
      const d = drafts[id]!;
      const b = base(p);
      const change: Record<string, unknown> = { id };
      if (!cross(p) || !sameSet(d.projects, b.projects))
        change.projects = env.projectIds.filter(x => d.projects.has(x));
      if (env.isAdmin && !sameSet(d.leaders, b.leaders))
        change.leaderOf = env.projectIds.filter(x => d.leaders.has(x));
      if (p.memberType === 'human') {
        const changed = env.projectIds.filter(
          x =>
            d.projects.has(x) &&
            canEdit(x) &&
            (d.roles.get(x) || '') !== (b.roles.get(x) || '') &&
            (wasIn(p, x) || !!d.roles.get(x)),
        );
        if (changed.length)
          change.projectRoles = Object.fromEntries(changed.map(x => [x, d.roles.get(x) || '']));
      }
      if (!env.isAdmin && sameSet(d.projects, b.projects) && !change.projectRoles) continue;
      out.push(change);
    }
    return out;
  }

  return {
    env,
    drafts,
    byId,
    cross,
    base,
    cur,
    inProj,
    wasIn,
    owner,
    canEdit,
    canRemove,
    set,
    add,
    remove,
    setRole,
    star,
    ownerBlocks,
    summary,
    changes,
  };
}
export type Perm = ReturnType<typeof createPerm>;

/** 在這個專案的角色（舊版 roleIn：人看專案角色，AI 看自己的角色） */
export function roleIn(p: AdminParticipant, pj: string) {
  if (p.memberType !== 'human' || !p.projectRoles) return p.role || '';
  return p.projectRoles[pj] || '';
}

export const findHit = (p: AdminParticipant, q: string, pj: string) =>
  !q ||
  [p.name, p.shortCode, roleIn(p, pj), p.role, p.roleKey].some(v =>
    String(v || '')
      .toLowerCase()
      .includes(q),
  );
