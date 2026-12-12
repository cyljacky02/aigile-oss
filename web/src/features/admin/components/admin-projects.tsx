import { Fragment, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { useProjects } from '../../../shared/api/queries';
import { formatDateTime, L } from '../../../shared/i18n';
import { confirmDialog } from '../../../shared/ui/confirm';
import { toast } from '../../../shared/ui/toast';
import { PromptModal, usePrompt } from '../../../shared/ui/prompt-modal';
import type { AdminProject } from '../types';
import { ProjectDmItem } from './project-dm-item';

interface DeletedRecord {
  name: string;
  code?: string;
  byName?: string;
  at: string;
  counts?: { messages?: number; cards?: number; docs?: number };
}

interface ProjectEvent {
  at: string;
  text: string;
}

export function AdminProjectsSection({
  isAdmin,
  leadProjectIds,
  onNewProject,
  onOpenRecovery,
  onEditSlug,
  onOpenSettings,
}: {
  isAdmin: boolean;
  leadProjectIds: string[];
  onNewProject: () => void;
  onOpenRecovery: () => void;
  onEditSlug: (p: AdminProject) => void;
  onOpenSettings: (projectId: string, section?: string) => void;
}) {
  const qc = useQueryClient();
  const projQ = useProjects();
  const allProjects = (projQ.data?.items ?? []) as AdminProject[];
  const list = isAdmin ? allProjects : allProjects.filter(p => leadProjectIds.includes(p.id));
  const activeCount = list.filter(p => !p.archived).length;

  const [moreOpen, setMoreOpen] = useState<string | null>(null);
  const [openLog, setOpenLog] = useState<string | null>(null);
  const [eventsMap, setEventsMap] = useState<Record<string, ProjectEvent[]>>({});

  const delsQ = useQuery({
    queryKey: ['admin', 'project-deletions'],
    queryFn: () => api<{ items: DeletedRecord[] }>('/api/project-deletions'),
    enabled: isAdmin,
  });

  async function toggleLog(projectId: string) {
    setMoreOpen(null);
    if (openLog === projectId) {
      setOpenLog(null);
      return;
    }
    setOpenLog(projectId);
    if (!eventsMap[projectId]) {
      try {
        const res = await api<{ items: ProjectEvent[] }>(
          `/api/projects/${encodeURIComponent(projectId)}/events?limit=30`,
        );
        setEventsMap(prev => ({ ...prev, [projectId]: res.items ?? [] }));
      } catch {
        setEventsMap(prev => ({ ...prev, [projectId]: [] }));
      }
    }
  }

  const [editingCode, setEditingCode] = useState<AdminProject | null>(null);
  const [ask, promptNode] = usePrompt();
  const projectUrl = (id: string) => `/api/projects/${encodeURIComponent(id)}`;

  async function describeProject(p: AdminProject) {
    setMoreOpen(null);
    const description = await ask({
      title: L('一句描述', 'Short description'),
      label: L('一句描述（最多 40 字）', 'Description (up to 40 characters)'),
      value: p.description || '',
      max: 40,
    });
    if (description === null) return;
    try {
      await api(projectUrl(p.id), { method: 'PATCH', body: { description } });
      await qc.invalidateQueries({ queryKey: keys.projects() });
    } catch (err) {
      toast((err as Error).message);
    }
  }

  async function saveCode(p: AdminProject, code: string | null) {
    setEditingCode(null);
    if (!code || code.toUpperCase() === p.code) return;
    try {
      await api(`${projectUrl(p.id)}/code`, { method: 'PUT', body: { code } });
      await Promise.all([
        qc.invalidateQueries({ queryKey: keys.projects() }),
        qc.invalidateQueries({ queryKey: ['cards'] }),
      ]);
      toast(L(`專案代號改成 ${code.toUpperCase()}`, `Project code is now ${code.toUpperCase()}`));
    } catch (err) {
      toast((err as Error).message);
    }
  }

  async function renameProject(p: AdminProject) {
    setMoreOpen(null);
    const next = await ask({
      title: L('專案改名', 'Rename project'),
      label: L('新的專案名稱', 'New project name'),
      value: p.name,
      max: 20,
    });
    if (!next || next === p.name) return;
    try {
      await api(`/api/projects/${encodeURIComponent(p.id)}`, {
        method: 'PATCH',
        body: { name: next },
      });
      await qc.invalidateQueries({ queryKey: keys.projects() });
      toast(L('已改名', 'Renamed'));
    } catch (err) {
      toast((err as Error).message);
    }
  }

  async function archiveProject(p: AdminProject) {
    setMoreOpen(null);
    if (!p.archived && (p.openCards ?? 0) > 0) return;
    const ok = await confirmDialog({
      title: L('封存專案？', 'Archive project?'),
      message: L(
        `封存「${p.name}」後，不能再選它來發訊息或建卡；歷史內容保留，之後可以還原。`,
        `After archiving "${p.name}", no one can post or add cards in it. History is kept and you can restore it later.`,
      ),
      confirmText: L('封存這個專案', 'Archive this project'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`${projectUrl(p.id)}/archive`, { method: 'POST' });
      await qc.invalidateQueries({ queryKey: keys.projects() });
      toast(L('已封存', 'Archived'));
    } catch (err) {
      toast((err as Error).message);
    }
  }

  async function unarchiveProject(p: AdminProject) {
    try {
      await api(`${projectUrl(p.id)}/unarchive`, { method: 'POST' });
      await qc.invalidateQueries({ queryKey: keys.projects() });
      toast(L('已還原', 'Restored'));
    } catch (err) {
      toast((err as Error).message);
    }
  }

  async function purgeProject(p: AdminProject) {
    try {
      const pv = await api<{
        name: string;
        blockers: string[];
        recoveryDays?: number | null;
        aisToDelete?: string[];
        counts: {
          messages: number;
          cards: number;
          docs: number;
          files?: number;
          skills?: number;
          members?: number;
        };
      }>(`/api/projects/${encodeURIComponent(p.id)}/delete-preview`);
      if (pv.blockers?.length) {
        await confirmDialog({
          title: L('目前無法刪除專案', 'Project cannot be deleted yet'),
          confirmText: L('知道了', 'Got it'),
          message: pv.blockers.join('；'),
        });
        return;
      }
      const c = pv.counts;
      const ais = pv.aisToDelete?.join('、') ?? '';
      const recoverable = pv.recoveryDays != null;
      const ok = recoverable
        ? await confirmDialog({
            title: L('刪除已封存專案？', 'Delete archived project?'),
            confirmText: L('刪除專案', 'Delete project'),
            danger: true,
            expectText: pv.name,
            message: (
              <>
                <p>
                  {pv.recoveryDays
                    ? L(
                        `可在 ${pv.recoveryDays} 天內復原為封存狀態。`,
                        `The project can be restored to archived status for ${pv.recoveryDays} days.`,
                      )
                    : L(
                        '復原期為零天，刪除後無法復原。',
                        'Recovery is set to zero days. This deletion cannot be undone.',
                      )}
                </p>
                <p>
                  {L('訊息', 'Messages')} {c.messages} · {L('卡片', 'Cards')} {c.cards} ·{' '}
                  {L('文件', 'Documents')} {c.docs}
                </p>
                {ais && (
                  <p>
                    {L('將暫停的 AI', 'AI agents that will be paused')} <span data-nt="">{ais}</span>
                  </p>
                )}
              </>
            ),
          })
        : await confirmDialog({
            title: L(`永久刪除「${pv.name}」？`, `Permanently delete "${pv.name}"?`),
            confirmText: L('永久刪除', 'Delete permanently'),
            danger: true,
            expectText: pv.name,
            message: (
              <>
                <p>{L('刪掉就救不回來。會一起刪掉：', "This can't be undone. These will be deleted too:")}</p>
                <ul className="confirm-list">
                  <li>
                    {L(
                      `訊息 ${c.messages} 則（含通知與決策紀錄）`,
                      `${c.messages} messages (including notices and decision records)`,
                    )}
                  </li>
                  <li>
                    {L(`卡片 ${c.cards} 張（含卡片紀錄）`, `${c.cards} cards (including card history)`)}
                  </li>
                  <li>
                    {L(
                      `文件 ${c.docs} 份、上傳檔 ${c.files ?? 0} 個`,
                      `${c.docs} documents and ${c.files ?? 0} uploaded files`,
                    )}
                  </li>
                  <li>{L(`技能 ${c.skills ?? 0} 個`, `${c.skills ?? 0} skills`)}</li>
                  {ais && (
                    <li>
                      {L(
                        `只屬於這個專案的 AI 會一起刪除：${ais}`,
                        `AIs that belong only to this project are deleted too: ${ais}`,
                      )}
                    </li>
                  )}
                </ul>
                <p>
                  {L(
                    `${c.members ?? 0} 位成員與 AI 的帳號會留著，只是不再屬於這個專案；跨專案頻道的訊息不動。`,
                    `${c.members ?? 0} member and AI accounts stay; they just leave this project. Cross-project channel messages are untouched.`,
                  )}
                </p>
              </>
            ),
          });
      if (!ok) return;
      await api(`/api/projects/${encodeURIComponent(p.id)}/delete`, {
        method: 'POST',
        body: { confirmName: pv.name },
      });
      await qc.invalidateQueries({ queryKey: keys.projects() });
      toast(
        pv.recoveryDays != null
          ? L('專案已移到復原區', 'Project moved to recovery')
          : L(`已永久刪除「${pv.name}」`, `Permanently deleted "${pv.name}"`),
      );
    } catch (err) {
      toast((err as Error).message);
    }
  }

  return (
    <div className="pm-projs">
      <div className="pm-card">
        <div className="pm-card-head">
          <strong>
            {isAdmin
              ? L(`專案 · ${activeCount}`, `Projects · ${activeCount}`)
              : L(`你負責的專案 · ${activeCount}`, `Projects you lead · ${activeCount}`)}
          </strong>
          <span className="grow" />
          {isAdmin && (
            <>
              <button type="button" className="btn small" data-recovery-center="" onClick={onOpenRecovery}>
                {L('復原區', 'Recovery')}
              </button>
              <button type="button" className="btn primary small" data-pm-newproj="" onClick={onNewProject}>
                {L('＋ 新增專案', '+ New project')}
              </button>
            </>
          )}
        </div>
        {list.length ? (
          <table className="pm-table pm-ptable">
            <caption className="sr-only">{L('專案列表', 'Projects')}</caption>
            <thead>
              <tr>
                <th scope="col">{L('專案', 'Project')}</th>
                <th scope="col" className="c-code">
                  {L('API 代號', 'API ID')}
                </th>
                <th scope="col" className="c-num">
                  {L('成員', 'Members')}
                </th>
                <th scope="col" className="c-num2">
                  {L('未結案卡', 'Open cards')}
                </th>
                <th scope="col" className="c-repo">
                  {L('程式庫', 'Repository')}
                </th>
                <th scope="col" className="c-more">
                  <span className="sr-only">{L('動作', 'Actions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {list.map(p => {
                const blocked = !p.archived && (p.openCards ?? 0) > 0;
                const why = L(
                  `還有 ${p.openCards ?? 0} 張未結案卡，請先結案或移到別的專案`,
                  `${p.openCards ?? 0} open cards remain`,
                );
                const repos = p.repositories ?? [];
                const repoNode =
                  repos.length > 1 ? (
                    <span className="repo-names" title={repos.map(r => r.name).join(' · ')}>
                      {repos.map((r, i) => (
                        <Fragment key={i}>
                          {i > 0 && ' · '}
                          <a
                            className="pm-url"
                            href={r.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={[r.name, r.url, r.branch].filter(Boolean).join(' · ')}
                          >
                            {r.name}
                          </a>
                        </Fragment>
                      ))}
                    </span>
                  ) : p.repo ? (
                    <>
                      <a className="pm-url" href={p.repo.url} target="_blank" rel="noopener noreferrer">
                        {p.repo.url.replace(/^https?:\/\//, '')}
                      </a>
                      {p.repo.branch && <span className="pm-sub">{p.repo.branch}</span>}
                    </>
                  ) : p.archived ? (
                    <span className="muted">—</span>
                  ) : (
                    <>
                      <span className="pm-sub">{L('未填 · ', 'Not set · ')}</span>
                      <button
                        type="button"
                        className="link small"
                        onClick={() => onOpenSettings(p.id, 'repositories')}
                      >
                        {L('設定', 'Set up')}
                      </button>
                    </>
                  );

                return (
                  <Fragment key={p.id}>
                    <tr className={`pm-prow${p.archived ? ' archived' : ''}`}>
                      <td className="c-pname">
                        <b>{projectDisplayName(p.id, p.name)}</b>
                        {p.archived && <span className="pill-tag grey">{L('已封存', 'Archived')}</span>}
                      </td>
                      <td className="c-code">{p.id}</td>
                      <td className="c-num">{p.memberCount ?? 0}</td>
                      <td className="c-num2">{p.openCards ?? 0}</td>
                      <td className="c-repo">{repoNode}</td>
                      <td className="c-more">
                        {p.archived ? (
                          <span className="pm-arch-acts">
                            <button
                              type="button"
                              className="btn small"
                              onClick={() => void unarchiveProject(p)}
                            >
                              {L('還原', 'Restore')}
                            </button>
                            {isAdmin && (
                              <button
                                type="button"
                                className="btn small danger-outline"
                                onClick={() => void purgeProject(p)}
                              >
                                {L('刪除專案…', 'Delete project…')}
                              </button>
                            )}
                          </span>
                        ) : (
                          <span className="pm-more-wrap">
                            <button
                              type="button"
                              className="btn icon pm-more"
                              aria-haspopup="menu"
                              aria-expanded={moreOpen === p.id}
                              aria-label={L(`${p.name} 的更多動作`, `More actions for ${p.name}`)}
                              onClick={() => setMoreOpen(cur => (cur === p.id ? null : p.id))}
                            >
                              ⋯
                            </button>
                            {moreOpen === p.id && (
                              <div className="pm-more-menu" role="menu">
                                {isAdmin && (
                                  <button
                                    type="button"
                                    role="menuitem"
                                    data-pp="description"
                                    onClick={() => void describeProject(p)}
                                  >
                                    {L('一句描述', 'Short description')}
                                  </button>
                                )}
                                <button type="button" role="menuitem" onClick={() => void renameProject(p)}>
                                  {L('改名', 'Rename')}
                                </button>
                                {isAdmin && (
                                  <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => {
                                      setMoreOpen(null);
                                      onEditSlug(p);
                                    }}
                                  >
                                    {L('網址英文名…', 'URL slug…')}
                                    <span className="pm-sub">/p/{p.slug || p.id}</span>
                                  </button>
                                )}
                                {isAdmin && (
                                  <button
                                    type="button"
                                    role="menuitem"
                                    data-pp="code"
                                    onClick={() => {
                                      setMoreOpen(null);
                                      setEditingCode(p);
                                    }}
                                  >
                                    {L('專案代號…', 'Project code…')}
                                    <span className="pm-sub">
                                      {p.code || ''}-1、{p.code || ''}-2…
                                    </span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={() => {
                                    setMoreOpen(null);
                                    onOpenSettings(p.id, 'repositories');
                                  }}
                                >
                                  {isAdmin
                                    ? L('程式庫設定', 'Repository settings')
                                    : L('程式庫與分支', 'Repositories & branches')}
                                </button>
                                <ProjectDmItem project={p} onPick={() => setMoreOpen(null)} />
                                {!isAdmin && (
                                  <button
                                    type="button"
                                    role="menuitem"
                                    data-pp="members"
                                    onClick={() => {
                                      setMoreOpen(null);
                                      onOpenSettings(p.id, 'membership');
                                    }}
                                  >
                                    {L('成員與本專案角色', 'Members & project roles')}
                                  </button>
                                )}
                                <button type="button" role="menuitem" onClick={() => void toggleLog(p.id)}>
                                  {L('異動紀錄', 'Activity log')}
                                </button>
                                <button
                                  type="button"
                                  role="menuitem"
                                  aria-disabled={blocked}
                                  title={blocked ? why : undefined}
                                  onClick={() => void archiveProject(p)}
                                >
                                  {isAdmin ? L('封存…', 'Archive…') : L('封存專案', 'Archive project')}
                                  {isAdmin ? (
                                    blocked && <span className="pm-sub">{why}</span>
                                  ) : (
                                    <span className="pm-sub">
                                      {blocked ? why : L('可還原', 'Can be restored')}
                                    </span>
                                  )}
                                </button>
                                {!isAdmin && (
                                  <button
                                    type="button"
                                    role="menuitem"
                                    className="pm-off"
                                    aria-disabled="true"
                                    title={L('只有管理員能永久刪除', 'Only admins can delete permanently')}
                                  >
                                    {L('永久刪除', 'Delete permanently')}
                                    <span className="pm-sub">{L('只有管理員', 'Admins only')}</span>
                                  </button>
                                )}
                              </div>
                            )}
                          </span>
                        )}
                      </td>
                    </tr>
                    {openLog === p.id && (
                      <tr className="pm-log-tr">
                        <td colSpan={6}>
                          <div className="pm-log-head">
                            <b>
                              {L('異動紀錄', 'Activity log')} · {p.name}
                            </b>
                            <button type="button" className="link small" onClick={() => setOpenLog(null)}>
                              {L('收起', 'Collapse')}
                            </button>
                          </div>
                          <ul className="pa-log">
                            {(eventsMap[p.id] ?? []).length ? (
                              (eventsMap[p.id] ?? []).map((ev, idx) => (
                                <li key={idx}>
                                  <span className="muted small">{formatDateTime(ev.at)}</span> {ev.text}
                                </li>
                              ))
                            ) : (
                              <li className="muted small">{L('還沒有紀錄', 'No records yet')}</li>
                            )}
                          </ul>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        ) : (
          <p className="muted small pm-pad">
            {L('你目前不是任何專案的負責人。', 'You are not a lead of any project yet.')}
          </p>
        )}
      </div>

      {!isAdmin && (
        <div className="pm-card pm-lead-note">
          <p className="muted small">
            {L(
              '專案負責人能做：改名、程式庫與分支、成員與本專案角色、封存（可還原）。新增專案、永久刪除、跨專案角色、邀請、帳號只有管理員能做。',
              'Project leads can rename, manage repositories and branches, members and project roles, and archive (restorable). Creating projects, permanent deletion, cross-project roles, invites and accounts are for admins only.',
            )}
          </p>
        </div>
      )}

      {promptNode}
      {editingCode && (
        <PromptModal
          title={L('專案代號', 'Project code')}
          label={L('2～5 個英文字母（例：PLAT）', '2 to 5 letters (e.g. PLAT)')}
          value={editingCode.code || ''}
          max={5}
          hint={L(
            '卡片會顯示成 <代號>-12；改了以後卡片換成新代號，舊的卡號照樣查得到。',
            'Cards show as <code>-12. Changing it renames cards; old card numbers still resolve.',
          )}
          onDone={code => void saveCode(editingCode, code)}
        />
      )}

      {isAdmin && (delsQ.data?.items?.length ?? 0) > 0 && (
        <details className="ui-fold pm-card pm-dels">
          <summary>
            {L(
              `已永久刪除的專案 · ${delsQ.data!.items.length}`,
              `Permanently deleted · ${delsQ.data!.items.length}`,
            )}
          </summary>
          <ul className="pm-dels-list">
            {delsQ.data!.items.map((d, i) => (
              <li key={i}>
                <b>{d.name}</b>
                {d.code && <span className="muted small"> {d.code}</span>}{' '}
                <span className="muted small">
                  {d.byName || ''} · {formatDateTime(d.at)}
                </span>{' '}
                <span className="muted small">
                  {L(
                    `訊息 ${d.counts?.messages ?? 0} 則、卡片 ${d.counts?.cards ?? 0} 張、文件 ${d.counts?.docs ?? 0} 份`,
                    `${d.counts?.messages ?? 0} messages, ${d.counts?.cards ?? 0} cards, ${d.counts?.docs ?? 0} docs`,
                  )}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
import { projectDisplayName } from '../../../shared/permissions/projects';
