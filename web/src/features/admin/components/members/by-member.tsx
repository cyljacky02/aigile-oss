// 依成員：左邊人／AI 清單，右邊所屬專案表（照舊版 permByMemberHtml；舊版這裡不標同名短代碼）
import type { ReactNode } from 'react';
import { L, personName } from '../../../../shared/i18n';
import { Menu, MenuItem } from '../../../../shared/ui/menu';
import { SearchInput } from '../../../../shared/ui/search-input';
import type { SelectOption } from '../../../../shared/ui/select';
import type { AdminParticipant } from '../../types';
import type { ViewActions } from './by-project';
import { ActCell, LeadCell, Marked, RoCell, RoleCell, TableHead, type ReadOnlyMap } from './cells';
import { findHit, type Perm } from './model';

const ago = (iso: string) => {
  const m = Math.floor((Date.now() - Date.parse(iso)) / 60000);
  if (m < 1) return L('剛剛', 'Just now');
  if (m < 60) return L(`${m} 分鐘前`, `${m} min ago`);
  if (m < 1440) return L(`${Math.floor(m / 60)} 小時前`, `${Math.floor(m / 60)} h ago`);
  return L(`${Math.floor(m / 1440)} 天前`, `${Math.floor(m / 1440)} d ago`);
};

export function MemberList(props: {
  perm: Perm;
  selected: string;
  query: string;
  /** 依專案／依成員切換鈕 */
  seg: ReactNode;
  onQuery: (q: string) => void;
  onSelect: (id: string) => void;
}) {
  const { perm, query } = props;
  const all = perm.env.people;
  const q = query.trim().toLowerCase();
  const list = all.filter(p => findHit(p, q, ''));
  const item = (p: AdminParticipant) => (
    <button
      key={p.participantId}
      type="button"
      data-pm-mem={p.participantId}
      className={`pm-li${p.participantId === props.selected ? ' sel' : ''}`}
      aria-current={p.participantId === props.selected}
      onClick={() => props.onSelect(p.participantId)}
    >
      <b data-nt="name">
        <Marked text={personName(p.name)} q={q} />
      </b>
      {perm.env.isAdmin && p.needsLogin && (
        <span className="pill-tag red">{L('要重設登入', 'Needs login reset')}</span>
      )}
      {perm.drafts[p.participantId] && <span className="pm-chg-tag">{L('變更', 'Changed')}</span>}
      <span className="muted small">
        {perm.cross(p)
          ? L('全部', 'All')
          : L(`${perm.cur(p).projects.size} 專案`, `${perm.cur(p).projects.size} projects`)}
      </span>
    </button>
  );
  const humans = list.filter(p => p.memberType === 'human');
  const ais = list.filter(p => p.memberType === 'ai');
  const hint = L(`搜尋成員（${all.length} 人）`, `Search members (${all.length})`);
  return (
    <>
      <div className="pm-search">
        {props.seg}
        <SearchInput
          id="pm-mq"
          placeholder={hint}
          aria-label={L('搜尋成員', 'Search members')}
          value={query}
          onValue={props.onQuery}
        />
      </div>
      {humans.length > 0 && <div className="pm-sec">{L('人', 'People')}</div>}
      {humans.map(item)}
      {ais.length > 0 && <div className="pm-sec">AI</div>}
      {ais.map(item)}
      {!list.length && <p className="muted small pm-pad">{L('找不到成員', 'No members found')}</p>}
    </>
  );
}

interface DetailProps extends ViewActions {
  perm: Perm;
  person: AdminParticipant;
  readOnly: ReadOnlyMap;
  choicesFor: (project: string) => SelectOption[];
  onGotoProject: (id: string) => void;
  onOpenAccounts: () => void;
  onJoinProject: (person: AdminParticipant, project: string) => void;
}

export function MemberDetail(props: DetailProps) {
  const { perm, person: p } = props;
  const { env } = perm;
  const c = perm.cur(p);
  const cross = perm.cross(p);
  const projects = cross ? env.projectIds : env.projectIds.filter(x => c.projects.has(x));
  const gone = cross ? [] : env.projectIds.filter(x => perm.wasIn(p, x) && !c.projects.has(x));
  const addable = cross ? [] : env.projectIds.filter(x => !c.projects.has(x) && perm.canEdit(x));
  const addWhy = (x: string) => {
    const owner = perm.owner(p);
    if (p.memberType !== 'ai' || (owner && perm.inProj(owner, x))) return '';
    return L(`主人不在${env.projName(x)}`, `Owner is not in ${env.projName(x)}`);
  };
  const ownerName = perm.owner(p)?.name || '';
  const sub = [
    p.memberType === 'ai' ? 'AI' : L('人', 'Human'),
    p.memberType === 'ai' ? L(`${ownerName}的`, `${ownerName}'s`) : '',
    p.lastSeenAt ? L(`最後上線 ${ago(p.lastSeenAt)}`, `Last seen ${ago(p.lastSeenAt)}`) : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const reset = p.memberType === 'human' && p.needsLogin;
  return (
    <>
      <div className="pm-dhead">
        <div className="pm-dtitle">
          <strong data-nt="name">{personName(p.name)}</strong>
          {env.adminIds.includes(p.participantId) ? (
            <span className="pill-tag blue">{L('管理員', 'Admin')}</span>
          ) : (
            cross && <span className="pm-cross-tag">{L('跨專案', 'Cross-project')}</span>
          )}
          <span className="pm-sub"> · {sub}</span>
        </div>
      </div>
      <div className="pm-sec">{L('所屬專案', 'Projects')}</div>
      <table className="pm-table">
        <caption className="sr-only">{L('成員所屬專案', 'Member projects')}</caption>
        <TableHead first={L('專案', 'Project')} />
        <tbody>
          {projects.map(x => (
            <ProjectRow key={x} {...props} project={x} />
          ))}
          {!projects.length && (
            <tr>
              <td colSpan={4} className="muted small">
                {L('還沒有專案', 'No projects yet')}
              </td>
            </tr>
          )}
          {gone.map(x => (
            <tr key={x} className="pm-tr chg pm-gone">
              <td className="c-name">
                <s data-nt="">{env.projName(x)}</s>
                <span className="pill-tag red">{L('將離開', 'Leaving')}</span>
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
                  onClick={() => props.update(next => next.add(p, x))}
                >
                  {L('復原', 'Undo')}
                </button>
              </td>
            </tr>
          ))}
          {addable.length > 0 && (
            <tr className="pm-add-tr">
              <td colSpan={4}>
                <span className="pm-addwrap">
                  <Menu
                    label={L('加入專案', 'Add to a project')}
                    className="pm-addmenu"
                    trigger={
                      <button type="button" className="link pm-add-proj" data-pm-addopen="">
                        {L('＋ 加入專案', '+ Add to a project')}
                      </button>
                    }
                  >
                    {addable.map(x => {
                      const why = addWhy(x);
                      return (
                        <MenuItem key={x} asChild disabled={!!why} onSelect={() => props.onJoinProject(p, x)}>
                          <button type="button" data-pm-addp={x} disabled={!!why} title={why || undefined}>
                            <span data-nt="">{env.projName(x)}</span>
                            {why && <span className="muted small">{why}</span>}
                          </button>
                        </MenuItem>
                      );
                    })}
                  </Menu>
                </span>
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {env.isAdmin && (
        <>
          <div className="pm-sec">{L('帳號', 'Account')}</div>
          <p className="pm-acc-line small">
            {L('跨專案角色、重設登入', 'Cross-project role and sign-in reset')}{' '}
            <button type="button" className="link small" data-adm="accounts" onClick={props.onOpenAccounts}>
              {L('在管理員設定 › 帳號與權限 ›', 'in Admin settings › Accounts & permissions ›')}
            </button>
            {reset && (
              <>
                {' '}
                <span className="pill-tag red">{L('要重設登入才進得來', 'Needs a sign-in reset')}</span>{' '}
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
          </p>
        </>
      )}
    </>
  );
}

function ProjectRow(props: DetailProps & { project: string }) {
  const { perm, person: p, project: x, update } = props;
  const isNew = !perm.wasIn(p, x);
  const leadChanged = perm.cur(p).leaders.has(x) !== perm.base(p).leaders.has(x);
  const name = perm.env.projName(x);
  const cell = { perm, person: p, project: x };
  return (
    <tr className={`pm-tr${isNew || leadChanged ? ' chg' : ''}`} data-pm-row={x}>
      <td className="c-name">
        <button
          type="button"
          className="pm-name-link"
          data-pm-goto-proj={x}
          title={L(`看${name}的成員`, `See members of ${name}`)}
          onClick={() => props.onGotoProject(x)}
        >
          <span data-nt="">{name}</span>
        </button>
        {isNew && <span className="pill-tag yellow">{L('新加入', 'New')}</span>}
        <RoCell
          {...cell}
          readOnly={props.readOnly}
          isNew={isNew}
          onToggle={on => props.toggleReadOnly(p, x, on)}
        />
      </td>
      <td className="c-role">
        <RoleCell
          {...cell}
          choices={props.choicesFor(x)}
          onRole={value => update(next => next.setRole(p, x, value))}
        />
      </td>
      <td className="c-lead">
        <LeadCell {...cell} onStar={() => update(next => next.star(p, x))} />
      </td>
      <td className="c-act">
        <ActCell
          {...cell}
          crossWhere={L('到「管理員設定 › 帳號與權限」', 'in Admin settings › Accounts & permissions ')}
          onRemove={() => update(next => next.remove(p, x))}
        />
      </td>
    </tr>
  );
}
