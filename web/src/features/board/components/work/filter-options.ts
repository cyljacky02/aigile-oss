// 下拉裡的人與每個選項有幾張
import type { Participant } from '../../../../shared/api/types';
import { NOTE_TYPE, cardColumn, type Card } from '../../../../shared/cards';
import { lang } from '../../../../shared/i18n';
import { memberIn } from '../../../../shared/permissions/members';
import { useWork } from '../../work/context';
import { matchFilters, matchTime, NONE_OWNER, typeOf, type FilterColumn } from '../../work/logic';

/** 這個專案的成員，加上不在名單裡但手上有卡的、已經勾了的 */
export function useFilterPeople() {
  const { project, people, all, state } = useWork();
  const list = people
    .filter(p => p.status !== 'disabled' && memberIn(p, project))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'));
  const more = new Set(state.owners);
  for (const c of all)
    if (c.owner && c.status !== '已封存' && c.project === project) more.add(c.owner.participantId);
  for (const id of more) {
    const person = people.find(p => p.participantId === id);
    if (person && !list.includes(person)) list.push(person);
  }
  return list;
}

/** 同名的加上短代碼 */
export function nameWithCode(p: Participant, list: Participant[]) {
  const key = (s: string) => s.trim().toLowerCase();
  const same = list.filter(x => key(x.name) === key(p.name)).length > 1;
  return same && p.shortCode ? `${p.name} · ${p.shortCode}` : p.name;
}

export function roleText(p: Participant, project: string) {
  const role = p.memberType !== 'human' || !p.projectRoles ? p.role : p.projectRoles[project];
  return lang() === 'en' && p.memberType === 'ai' && p.builtinRoleEn ? p.builtinRoleEn : role || '';
}

const VALUE_OF: Record<Exclude<FilterColumn, 'time'>, (c: Card) => string> = {
  owner: c => c.owner?.participantId || NONE_OWNER,
  status: cardColumn,
  type: typeOf,
};

/** 算某一欄每個選項有幾張時，不看那一欄自己 */
export function useOptionCount() {
  const { all, project, state } = useWork();
  const inView = all.filter(c => c.project === project && c.status !== '已封存' && c.type !== NOTE_TYPE);
  return (column: FilterColumn, value: string) => {
    const rest = inView.filter(c => matchFilters(c, state, state.showArchived, column));
    return column === 'time'
      ? rest.filter(c => matchTime(c, value, state)).length
      : rest.filter(c => VALUE_OF[column](c) === value).length;
  };
}
