// 首頁「專案」分頁：搜尋、篩選、專案卡、加入與建立
import { useParticipants, useProjects } from '../../../shared/api/queries';
import type { Me } from '../../../shared/api/types';
import { L } from '../../../shared/i18n';
import { memberIn } from '../../../shared/permissions/members';
import { setHubView, useStartProject, useHubView, type HubView, type Todo } from '../../../shared/todo';
import { Avatar } from '../../../shared/ui/avatar';
import { ProjectIcon } from '../../../shared/ui/project-icon';
import { agoText } from '../format';
import { orderProjects, type HubProject } from '../hub-logic';
import { useLatestMessages, useStarProject } from '../queries';
import type { BoardActions } from '../types';
import { HubJoinable } from './hub-joinable';
import { SearchInput } from '../../../shared/ui/search-input';

export function HubProjects({ me, todo, actions }: Props) {
  const view = useHubView();
  const leaders = useProjects().data?.leaders;
  const start = useStartProject();
  if (!todo.projects.mine.length) return <HubJoinable actions={actions} />;
  const search = view.search.toLowerCase();
  const matches = (p: HubProject) =>
    view.filter === 'all' ||
    (view.filter === 'star' ? !!p.starred : !!leaders?.[p.id]?.includes(me.participantId));
  const filtered = todo.projects.all.filter(
    p => todo.projects.mine.includes(p.id) && p.name.toLowerCase().includes(search) && matches(p),
  );
  const { ordered, recent, rest } = orderProjects(filtered);
  const startText = start.requestOnly ? L('申請建立專案', 'Request a project') : L('新增專案', 'Add project');
  const startButton = (className: string) => (
    <button
      type="button"
      className={className}
      data-hub-newproj=""
      onClick={() => actions.newProject(start.requestOnly)}
    >
      ＋ {startText}
    </button>
  );
  const joinButton = (className: string) => (
    <button type="button" className={className} data-join-open="" onClick={actions.joinList}>
      {L('申請加入專案', 'Request to join a project')}
    </button>
  );
  const joinTile = (
    <div className="join-tile">
      {start.may ? <>{startButton('link')} · </> : '＋ '}
      {joinButton('link')}
      {start.requestOnly && (
        <>
          {' · '}
          <button
            type="button"
            className="link"
            data-my-project-requests=""
            onClick={() => actions.projectRequests()}
          >
            {L('我的建案申請', 'My project requests')}
          </button>
        </>
      )}
    </div>
  );
  const grid = (list: HubProject[], last = true) => (
    <div className="project-grid">
      {list.map(p => (
        <Tile key={p.id} project={p} todo={todo} actions={actions} />
      ))}
      {last && joinTile}
    </div>
  );
  const heading = (label: string, count: number) => (
    <h3>
      {label} <span className="wcount">{count}</span>
    </h3>
  );
  return (
    <>
      <header className="hub-panel-head">
        <h2>{L('專案', 'Projects')}</h2>
        <Filters current={view.filter} />
        {start.may ? startButton('btn small') : joinButton('btn small')}
      </header>
      <SearchInput
        id="hub-search"
        value={view.search}
        placeholder={L('篩選專案', 'Filter projects')}
        onValue={search => setHubView({ search })}
      />
      {ordered.length <= 6 ? (
        grid(ordered)
      ) : (
        <>
          {heading(L('加星號和最近去過', 'Starred and recent'), recent.length)}
          {grid(recent, false)}
          {heading(L('其他專案', 'Other projects'), rest.length)}
          {grid(rest.slice(0, view.showAll ? rest.length : 6))}
        </>
      )}
      {rest.length > 6 && !view.showAll && (
        <button
          type="button"
          className="link"
          data-project-more=""
          onClick={() => setHubView({ showAll: true })}
        >
          {L('再顯示', 'Show more')} {rest.length - 6} ▾
        </button>
      )}
      <p>
        <button type="button" className="btn" data-proj="cross" onClick={() => actions.goView('cross')}>
          {L('跨專案頻道 · 規則公告、跨團隊協調', 'Cross-project channel · Announcements and coordination')} ›
        </button>
      </p>
    </>
  );
}
interface Props {
  me: Me;
  todo: Todo;
  actions: BoardActions;
}

function Filters({ current }: { current: HubView['filter'] }) {
  const options = [
    ['all', L('全部', 'All')],
    ['star', L('★ 加星號', '★ Starred')],
    ['lead', L('我負責的', 'I lead')],
  ] as const;
  return (
    <div className="hub-segments">
      {options.map(([value, label]) => (
        <button
          key={value}
          type="button"
          className="btn small"
          data-hub-choice="filter"
          data-value={value}
          aria-pressed={current === value}
          onClick={() => setHubView({ filter: value })}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function Tile({ project: p, todo, actions }: { project: HubProject; todo: Todo; actions: BoardActions }) {
  const star = useStarProject();
  const people = useParticipants().data ?? [];
  const messages = useLatestMessages();
  const members = people.filter(m => m.status !== 'disabled' && memberIn(m, p.id));
  const activity = messages.data?.filter(m => (m.project || null) === p.id).at(-1);
  const count = todo.counts[p.id];
  const waiting = messages.isLoading ? <i className="skel-line" aria-hidden="true" /> : '—';
  return (
    <article className="project-tile">
      <button
        type="button"
        className="project-star"
        data-project-star={p.id}
        aria-label={`${L('加星號', 'Star')} ${p.name}`}
        aria-pressed={!!p.starred}
        disabled={star.isPending}
        onClick={() => star.mutate({ id: p.id, starred: !p.starred })}
      >
        {p.starred ? '★' : '☆'}
      </button>
      <button type="button" className="project-entry" data-proj={p.id} onClick={() => actions.goView(p.id)}>
        <ProjectIcon id={p.id} projects={todo.projects} size={32} />
        <span>
          <b>{todo.projects.name(p.id)}</b>
          <small>{p.description || ''}</small>
        </span>
        <span className="project-footer">
          <span className="project-people">
            {members.slice(0, 3).map(m => (
              <Avatar key={m.participantId} of={m} />
            ))}
            {members.length > 3 ? '+' + (members.length - 3) : ''}
          </span>
          <small>
            {L('最後動態', 'Last activity')} {activity ? agoText(activity.createdAt) : waiting}
          </small>
          {!!count && (
            <span className="hub-pill">
              {L('要你處理', 'Needs you')} {count}
            </span>
          )}
        </span>
      </button>
    </article>
  );
}
