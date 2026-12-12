import type { KeyboardEvent, MouseEvent } from 'react';
import { L, lang, t } from '../../../shared/i18n';
import type { MyProjects } from '../../../shared/permissions/projects';
import { Avatar } from '../../../shared/ui/avatar';
import { needsToken } from '../ai-state';
import { rowContext } from '../row-context';
import { aiRow } from '../row-state';
import { toolName } from '../tools';
import type { Tools } from '../use-tools';
import type { MyAiItem } from '../types';
import { AiMenu } from './ai-menu';
import { AiPanel, type Tab } from './ai-panel';
import { AiTags } from './ai-tags';
import type { ConnectFocus } from './connect-tab';
import { Status } from './status';
import { ExternalAgentRow } from './external-agent';

function avatarOf(ai: MyAiItem) {
  const short = /^[A-Za-z]{2,4}$/.test(ai.roleKey ?? '')
    ? ai.roleKey!.toUpperCase()
    : [...(ai.name || 'AI')][0]!;
  return { ...ai, memberType: 'ai' as const, avatar: ai.avatar || (ai.imgUrl ? '' : short) };
}
function ProjectTags({ ids, projects }: { ids: string[]; projects: MyProjects }) {
  const shown = ids.filter(id => projects.all.some(p => p.id === id && !p.archived));
  if (!shown.length) return null;
  return (
    <span className="ma-pjs">
      {shown.slice(0, 2).map(id => (
        <span key={id} className="ptag" data-p={id}>
          {projects.name(id)}
        </span>
      ))}
      {shown.length > 2 && <span className="ptag">+{shown.length - 2}</span>}
    </span>
  );
}

export function AiRow({ ai, now, query, tab, focus, tools, off, projects, onOpen, onAct }: Props) {
  if (ai.external)
    return (
      <ExternalAgentRow
        ai={ai}
        projects={projects}
        open={!!tab}
        onToggle={() => onOpen(tab ? null : 'set')}
        onAct={onAct}
      />
    );
  const row = aiRow(ai, rowContext(ai, tools, now));
  const active = ai.status === 'active';
  const tool = ai.cloud ? '' : toolName(ai.launcher?.tool || tools.of(ai));
  const act = (name: string) => onAct(ai, name);
  const canRun = active && !ai.cloud && !['copilot', 'other'].includes(tools.of(ai));
  const toggle = (e: MouseEvent | KeyboardEvent) => {
    // 列上的按鈕、選單自己處理，不順便展開
    if ((e.target as HTMLElement).closest('button, a, input, select, label, [role="menu"]')) return;
    onOpen(tab ? null : !active ? 'set' : ai.cloud ? 'cloud' : ai.lastSeenAt ? 'skills' : 'conn');
  };
  const classes = ['ma-row', needsToken(ai, now) ? 'warn' : '', active ? '' : 'off']
    .filter(Boolean)
    .join(' ');
  return (
    <div
      className={tab ? 'ma-item open' : 'ma-item'}
      data-testid="ai-row"
      data-ma={ai.participantId}
      data-id={ai.participantId}
    >
      <div
        className={classes}
        role="button"
        tabIndex={0}
        aria-expanded={!!tab}
        onClick={toggle}
        onKeyDown={e => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          toggle(e);
        }}
      >
        <Avatar of={avatarOf(ai)} />
        <div className="ma-main">
          <div className="ma-nm">
            <b>
              <Marked text={ai.name} query={query} />
            </b>
            {tool && <span className="muted small">{t(tool)}</span>}
            <Status row={row} />
            <AiTags ai={ai} row={row} now={now} onAct={act} />
          </div>
          <div className="ma-meta">
            {ai.role && <span>{lang() === 'en' && ai.builtinRoleEn ? ai.builtinRoleEn : ai.role}</span>}
            {ai.cloud && (
              <>
                {ai.role && ' · '}
                <span className="ma-cloud" data-testid="ai-cloud-model">
                  {ai.cloud.private
                    ? L(
                        `☁️ 雲端 · 🏠 私人模型「${ai.cloud.connectionName ?? ''}」`,
                        `☁️ Cloud · 🏠 Private model "${ai.cloud.connectionName ?? ''}"`,
                      )
                    : `${L('☁️ 雲端', '☁️ Cloud')}${ai.cloud.kindLabel ? ` · ${ai.cloud.kindLabel}` : ''}`}
                  {ai.cloud.model ? ` · ${ai.cloud.model}` : ''}
                </span>
              </>
            )}
            <ProjectTags ids={ai.projects ?? []} projects={projects} />
          </div>
        </div>
        <div className="ma-right">
          {row.btn && (
            <button
              type="button"
              className={
                row.btn[0] === 'local-launch'
                  ? 'btn small primary'
                  : row.btn[0] === 'force-stop'
                    ? 'btn small danger-outline'
                    : 'btn small'
              }
              data-testid="ai-action"
              data-act={row.btn[0]}
              data-way={row.btn[0] === 'conn' ? (canRun ? 'run' : 'line') : undefined}
              data-tab={row.btn[0] === 'tab' ? 'cloud' : undefined}
              data-id={ai.participantId}
              disabled={row.btn[0] === 'local-launch' && row.btnDisabled}
              onClick={() => act(row.btn![0])}
            >
              {row.btn[1]}
            </button>
          )}
          {row.secondaryBtn && (
            <button
              type="button"
              className={row.secondaryBtn[0] === 'local-launch' ? 'btn small primary' : 'btn small'}
              data-testid="ai-action-secondary"
              data-act={row.secondaryBtn[0]}
              data-way={row.secondaryBtn[0] === 'conn-line' ? 'line' : undefined}
              data-id={ai.participantId}
              disabled={row.secondaryBtn[0] === 'local-launch' && row.btnDisabled}
              onClick={() => act(row.secondaryBtn![0])}
            >
              {row.secondaryBtn[1]}
            </button>
          )}
          {row.extraBtn && (
            <button
              type="button"
              className="btn small"
              data-testid="ai-action-manual"
              data-act={row.extraBtn[0]}
              data-way={row.extraBtn[0] === 'conn-line' ? 'line' : undefined}
              data-id={ai.participantId}
              onClick={() => act(row.extraBtn![0])}
            >
              {row.extraBtn[1]}
            </button>
          )}
          <AiMenu ai={ai} row={row} now={now} canRun={canRun} onAct={act} />
        </div>
      </div>
      {tab && (
        <AiPanel
          projects={projects}
          ai={ai}
          tab={tab}
          tools={tools}
          off={off}
          now={now}
          focus={focus}
          onAct={act}
          onTab={onOpen}
          onClose={() => onOpen(null)}
        />
      )}
    </div>
  );
}
interface Props {
  ai: MyAiItem;
  now: number;
  /** 搜尋字（小寫），名字裡符合的那段標亮 */
  query?: string;
  tab: Tab | undefined;
  focus: ConnectFocus | undefined;
  tools: Tools;
  off: Set<string>;
  projects: MyProjects;
  onOpen: (tab: Tab | null) => void;
  onAct: (ai: MyAiItem, act: string) => void;
}

function Marked({ text, query }: { text: string; query?: string }) {
  const at = query ? text.toLowerCase().indexOf(query) : -1;
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark>{text.slice(at, at + query!.length)}</mark>
      {text.slice(at + query!.length)}
    </>
  );
}
