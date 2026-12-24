// 「＋ 加入成員」挑選面板（照舊版 permPickerHtml）：勾人時名下的 AI 列在下面；主人不在的 AI 鎖住
// 管理員自己還不是這個專案的成員時列在最上面，勾了可以順便選角色（不選也能加入）
import { useState } from 'react';
import { L, t, personName } from '../../../../shared/i18n';
import { SearchInput } from '../../../../shared/ui/search-input';
import { Select, type SelectOption } from '../../../../shared/ui/select';
import type { AdminParticipant } from '../../types';
import type { Perm } from './model';

interface Props {
  perm: Perm;
  project: string;
  /** 角色選項（跟成員表格同一套） */
  choices: SelectOption[];
  onCancel: () => void;
  onAdd: (ids: string[], readOnly: boolean, myRole: string) => void;
}

export function MemberPicker({ perm, project: pj, choices, onCancel, onAdd }: Props) {
  const [query, setQuery] = useState('');
  const [sel, setSel] = useState<string[]>([]);
  const [ro, setRo] = useState(false);
  const [myRole, setMyRole] = useState('');
  const { env } = perm;
  const name = env.projName(pj);
  const q = query.trim().toLowerCase();
  const out = env.people.filter(p => !perm.inProj(p, pj));
  const match = (p: AdminParticipant) =>
    !q || p.name.toLowerCase().includes(q) || (p.role || '').toLowerCase().includes(q);
  const mine = perm.byId(env.meId)?.projects ?? [];
  const humanOk = (p: AdminParticipant) => {
    const projects = [...perm.base(p).projects];
    return env.isAdmin || (!projects.length && !perm.cross(p)) || projects.some(x => mine.includes(x));
  };
  const me = perm.byId(env.meId);
  const self = env.isAdmin && me?.memberType === 'human' && !perm.inProj(me, pj) ? me : null;
  const people = out.filter(p => p.memberType === 'human' && p !== self && humanOk(p));
  const humans = self ? [self, ...people] : people;
  const ownerIn = (a: AdminParticipant) => {
    const o = perm.owner(a);
    return !!o && (perm.inProj(o, pj) || sel.includes(o.participantId));
  };
  const toggle = (id: string, on: boolean) =>
    setSel(list => (on ? [...list, id] : list.filter(x => x !== id)));

  const row = (p: AdminParticipant, indent: boolean, lock = '') => {
    const owner = perm.owner(p)?.name || '';
    const cur = perm.cur(p);
    const note =
      lock ||
      (p.memberType === 'ai'
        ? indent
          ? L('跟著主人', 'Follows owner')
          : L(`${owner}的`, `${owner}'s`)
        : cur.projects.size || perm.cross(p)
          ? L('人', 'Human')
          : L('人 · 還沒有專案', 'Human · no project yet'));
    return (
      <label
        key={p.participantId}
        className={`pm-row pm-pick-row${indent ? ' indent' : ''}${lock ? ' off' : ''}`}
      >
        <input
          type="checkbox"
          data-pm-picksel={p.participantId}
          checked={sel.includes(p.participantId)}
          disabled={!!lock}
          onChange={e => toggle(p.participantId, e.target.checked)}
        />
        <span className="pm-name">
          <b data-nt="name">{personName(p.name)}</b>
        </span>
        <span className="muted small">{note}</span>
      </label>
    );
  };

  const selfRow = (p: AdminParticipant) => {
    const on = sel.includes(p.participantId);
    return (
      <div key={p.participantId} className="pm-row pm-pick-row pm-pick-self">
        <label>
          <input
            type="checkbox"
            data-pm-picksel={p.participantId}
            checked={on}
            onChange={e => toggle(p.participantId, e.target.checked)}
          />
          <span className="pm-name">
            <b data-nt="name">{personName(p.name)}</b>
          </span>
          <span className="muted small">{L('你', 'You')}</span>
        </label>
        {on && (
          <Select
            label={L(`你在${name}的角色`, `Your role in ${name}`)}
            className={myRole ? undefined : 'pm-role-empty'}
            testId="pm-pick-myrole"
            value={myRole}
            options={[
              { value: '', label: L('角色（可不選）', 'Role (optional)'), keep: true },
              ...choices.filter(o => o.value),
            ]}
            onChange={setMyRole}
          />
        )}
      </div>
    );
  };

  const rows = [];
  for (const h of humans) {
    // 勾了人類，名下的 AI 才列在下面
    const kids = sel.includes(h.participantId)
      ? out.filter(a => a.memberType === 'ai' && a.ownerParticipantId === h.participantId)
      : [];
    if (!match(h) && !kids.some(match)) continue;
    rows.push(h === self ? selfRow(h) : row(h, false), ...kids.map(a => row(a, true)));
  }
  const listed = new Set(humans.filter(h => sel.includes(h.participantId)).map(h => h.participantId));
  const loose = out.filter(a => a.memberType === 'ai' && !listed.has(a.ownerParticipantId ?? ''));
  const ownerHere = loose.filter(a => {
    const o = perm.owner(a);
    return !!o && perm.inProj(o, pj) && match(a);
  });
  if (ownerHere.length)
    rows.push(
      <div key="grp-here" className="pm-grp">
        {L('主人已在這個專案的 AI', 'AI whose owner is already here')}
      </div>,
      ...ownerHere.map(a => row(a, false)),
    );
  const others = env.isAdmin ? loose.filter(a => !ownerIn(a) && match(a)) : [];
  if (others.length)
    rows.push(
      <details key="others" className="ui-fold pm-others">
        <summary className="pm-grp">
          {L(
            `其他（主人不在${name}的 AI，${others.length} 個）`,
            `Others (${others.length} AI whose owner is not in ${name})`,
          )}
        </summary>
        {others.map(a => {
          const owner = perm.owner(a)?.name || '';
          return row(a, false, L(`主人 ${owner}不在${name}`, `Owner ${owner} is not in ${name}`));
        })}
      </details>,
    );
  const pending = Object.keys(perm.drafts).length > 0;
  const title = L(`加入${name}的成員`, `Add members to ${name}`);
  return (
    <section className="pm-col pm-pick" aria-label={title}>
      <div className="pm-dhead">
        <strong>{title}</strong>
      </div>
      <div className="pm-search">
        <SearchInput
          id="pm-pickq"
          autoFocus
          placeholder={L('搜尋要加入的人', 'Search who to add')}
          aria-label={L('搜尋要加入的人', 'Search who to add')}
          value={query}
          onValue={setQuery}
        />
      </div>
      <div className="pm-pick-list">
        {rows.length ? rows : <p className="muted small pm-pad">{L('沒有可以加入的人', 'No one to add')}</p>}
      </div>
      <label className="chk pm-pick-ro">
        <input type="checkbox" id="pm-pick-ro" checked={ro} onChange={e => setRo(e.target.checked)} />{' '}
        {L(
          '以唯讀加入（只能看，不能發訊息或操作；只套用在勾選的人）',
          'Add as view-only (can look, cannot post or act; applies to the people you tick)',
        )}
      </label>
      <div className="pm-pick-foot">
        <button type="button" className="btn" data-pm-pick-cancel="" onClick={onCancel}>
          {t('取消')}
        </button>
        <button
          type="button"
          className="btn primary"
          data-pm-pick-ok=""
          disabled={!sel.length}
          onClick={() => onAdd(sel, ro, self && sel.includes(self.participantId) ? myRole : '')}
        >
          {pending
            ? L(
                `加入 ${sel.length} 人（跟其他變更一起儲存）`,
                `Add ${sel.length} (saved with the other changes)`,
              )
            : L(`加入 ${sel.length} 人`, `Add ${sel.length}`)}
        </button>
      </div>
      <p className="muted small pm-pad">
        {pending
          ? L(
              '底下還有沒儲存的變更，這次加入會一起放進變更列。',
              'There are unsaved changes below; these additions go into the same change bar.',
            )
          : L(
              '加入不會退回任何卡片，按下就直接儲存，10 秒內可以復原。',
              'Adding returns no cards; it saves right away and can be undone for 10 seconds.',
            )}
        {L('勾人時，名下的 AI 會列在下面可一起勾。', ' Ticking a person lists their AI below.')}
      </p>
    </section>
  );
}
