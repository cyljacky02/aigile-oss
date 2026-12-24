// 依專案：左邊專案清單，右邊人／AI 兩組成員表（照舊版 permByProjectHtml）
import { L, personName } from '../../../../shared/i18n';
import type { SelectOption } from '../../../../shared/ui/select';
import type { AdminParticipant } from '../../types';
import { MemberFindBar, type MemberFind } from '../member-tools';
import { ActCell, LeadCell, Marked, RoCell, RoleCell, TableHead, type ReadOnlyMap } from './cells';
import { findHit, roleIn, type Perm } from './model';

export interface ViewActions {
  update: (change: (perm: Perm) => void) => void;
  toggleReadOnly: (person: AdminParticipant, project: string, on: boolean) => void;
  reset: (person: AdminParticipant) => void;
}

interface Props extends ViewActions {
  perm: Perm;
  project: string;
  readOnly: ReadOnlyMap;
  choices: SelectOption[];
  find: MemberFind;
  onFind: (patch: Partial<MemberFind>) => void;
  onGotoMember: (id: string) => void;
}

export function ProjectMembers(props: Props) {
  const { perm, project: pj, find, onFind } = props;
  const members = perm.env.people.filter(p => perm.inProj(p, pj));
  const roles = [...new Set(members.map(p => roleIn(p, pj)).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, 'zh-Hant'),
  );
  const q = find.q.trim().toLowerCase();
  // 角色不在這個專案的選項裡就不套用（看不到的條件人清不掉）
  const role = roles.includes(find.role) ? find.role : '';
  const shown = members.filter(
    p => findHit(p, q, pj) && (!find.kind || p.memberType === find.kind) && (!role || roleIn(p, pj) === role),
  );
  const filtering = !!(q || find.kind || role);
  const humans = shown.filter(p => p.memberType === 'human');
  const owner = (p: AdminParticipant) => perm.owner(p)?.name || '';
  const ais = shown
    .filter(p => p.memberType === 'ai') // 依主人分組
    .sort((a, b) => owner(a).localeCompare(owner(b), 'zh-Hant') || a.name.localeCompare(b.name, 'zh-Hant'));
  const removed = perm.env.people.filter(p => perm.wasIn(p, pj) && !perm.inProj(p, pj));
  const group = (text: string) => (
    <tr className="pm-grp-tr">
      <td colSpan={4}>{text}</td>
    </tr>
  );
  const none = (text: string) => (
    <tr>
      <td colSpan={4} className="muted small">
        {text}
      </td>
    </tr>
  );
  const rows = (list: AdminParticipant[]) =>
    list.map(p => <MemberRow key={p.participantId} {...props} person={p} q={q} />);
  return (
    <>
      <MemberFindBar
        find={find}
        roles={roles}
        shown={shown.length}
        total={members.length}
        onChange={onFind}
      />
      <table className="pm-table">
        <caption className="sr-only">{L('專案成員權限表', 'Project members and permissions')}</caption>
        <TableHead first={L('成員', 'Member')} />
        <tbody>
          {find.kind !== 'ai' && (
            <>
              {group(L(`人 · ${humans.length}`, `People · ${humans.length}`))}
              {humans.length
                ? rows(humans)
                : none(
                    filtering ? L('沒有符合的人', 'No matching people') : L('沒有人成員', 'No human members'),
                  )}
            </>
          )}
          {find.kind !== 'human' && (
            <>
              {group(
                L(
                  `AI · ${ais.length}（依主人分組；角色跟著 AI 設定）`,
                  `AI · ${ais.length} (grouped by owner; role comes from the AI setup)`,
                ),
              )}
              {ais.length
                ? rows(ais)
                : none(filtering ? L('沒有符合的 AI', 'No matching AI') : L('沒有 AI', 'No AI'))}
            </>
          )}
          {removed.length > 0 && (
            <>
              {group(L('這次會移出', 'Will be removed'))}
              {removed.map(p => (
                <tr key={p.participantId} className="pm-tr chg pm-gone">
                  <td className="c-name">
                    <s data-nt="name">{personName(p.name)}</s>
                    <span className="pill-tag red">{L('將移出', 'Removing')}</span>
                    {p.memberType === 'ai' && (
                      <span className="pm-sub"> · {L(`${owner(p)}的`, `${owner(p)}'s`)}</span>
                    )}
                  </td>
                  <td className="c-role">
                    <span className="muted">—</span>
                  </td>
                  <td className="c-lead">
                    <span className="muted">—</span>
                  </td>
                  <td className="c-act">
                    <button
                      type="button"
                      className="btn small"
                      data-pm-restore={p.participantId}
                      onClick={() => props.update(next => next.add(p, pj))}
                    >
                      {L('復原', 'Undo')}
                    </button>
                  </td>
                </tr>
              ))}
            </>
          )}
        </tbody>
      </table>
      {filtering && (
        <div className="fb-empty">
          {!shown.length && L('沒有符合的。', 'Nothing matches. ')}
          {L('找不到？試試代號（AB12）或角色（測試、QA）', "Can't find it? Try a code (AB12) or a role (QA)")}
          <button
            type="button"
            className="btn small"
            data-fb-clear="perm"
            onClick={() => onFind({ q: '', kind: '', role: '' })}
          >
            {L('清除篩選', 'Clear filters')}
          </button>
        </div>
      )}
    </>
  );
}

function MemberRow(props: Props & { person: AdminParticipant; q: string }) {
  const { perm, project: pj, person: p, q, update } = props;
  const { isAdmin, adminIds, meId } = perm.env;
  const isNew = !perm.wasIn(p, pj);
  const leadChanged = perm.cur(p).leaders.has(pj) !== perm.base(p).leaders.has(pj);
  const owner = perm.owner(p)?.name || '';
  const cell = { perm, person: p, project: pj };
  const name = (
    <span data-nt="name">
      <Marked text={personName(p.name)} q={q} />
    </span>
  );
  return (
    <tr className={`pm-tr${isNew || leadChanged ? ' chg' : ''}`} data-pm-row={p.participantId}>
      <td className="c-name">
        {isAdmin ? (
          <button
            type="button"
            className="pm-name-link"
            data-pm-goto-mem={p.participantId}
            title={L(`看 ${p.name} 的所有專案`, `See all projects of ${p.name}`)}
            onClick={() => props.onGotoMember(p.participantId)}
          >
            {name}
          </button>
        ) : (
          <b>{name}</b>
        )}
        {adminIds.includes(p.participantId) ? (
          <span className="pill-tag blue">{L('管理員', 'Admin')}</span>
        ) : (
          perm.cross(p) && <span className="pm-cross-tag">{L('跨專案', 'Cross-project')}</span>
        )}
        {isNew && <span className="pill-tag yellow">{L('新加入', 'New')}</span>}
        {!isAdmin && p.participantId === meId && <span className="muted small">· {L('你', 'you')}</span>}
        {isAdmin && p.needsLogin && (
          <>
            <span className="pill-tag red">{L('要重設登入才進得來', 'Needs a sign-in reset')}</span>
            <button
              type="button"
              className="link small"
              data-pm-reset={p.participantId}
              onClick={() => props.reset(p)}
            >
              {L('重設登入…', 'Reset sign-in…')}
            </button>
          </>
        )}
        <RoCell
          {...cell}
          readOnly={props.readOnly}
          isNew={isNew}
          onToggle={on => props.toggleReadOnly(p, pj, on)}
        />
        {(p.shortCode || p.memberType === 'ai') && (
          <span className="pm-sub pm-sub-line">
            {p.shortCode && (
              <>
                #<Marked text={p.shortCode} q={q} />
              </>
            )}
            {p.shortCode && p.memberType === 'ai' && ' · '}
            {p.memberType === 'ai' && L(`${owner}的`, `${owner}'s`)}
          </span>
        )}
      </td>
      <td className="c-role">
        <RoleCell
          {...cell}
          q={q}
          choices={props.choices}
          onRole={value => update(next => next.setRole(p, pj, value))}
        />
      </td>
      <td className="c-lead">
        <LeadCell {...cell} onStar={() => update(next => next.star(p, pj))} />
      </td>
      <td className="c-act">
        <ActCell
          {...cell}
          crossWhere={L('到「依成員」', 'in "By member" ')}
          onRemove={() => update(next => next.remove(p, pj))}
        />
      </td>
    </tr>
  );
}
