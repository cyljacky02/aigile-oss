// 管理員設定 › 成員管理（照舊版 permByProjectHtml、permByMemberHtml 與底部變更列）
import { adminIdsOf } from '../../../shared/permissions/members';
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { keys } from '../../../shared/api/keys';
import { refreshProjects, useParticipants, useProjects } from '../../../shared/api/queries';
import { L, t } from '../../../shared/i18n';
import { confirmDialog } from '../../../shared/ui/confirm';
import { useLeaveGuard } from '../../../shared/ui/leave-guard';
import { SearchInput } from '../../../shared/ui/search-input';
import { toast } from '../../../shared/ui/toast';
import { useRoleTemplates } from '../../settings';
import type { AdminParticipant, AdminProject } from '../types';
import { useNarrow } from '../use-narrow';
import type { InviteOut } from './invite-modals';
import { JoinPanel, useMemberFind, type JoinSetting } from './member-tools';
import { dryRun, impactLines, readOnlyChange, saveChanges } from './members/actions';
import { AskAisModal } from './members/ask-ais';
import { MemberDetail, MemberList } from './members/by-member';
import { ProjectMembers } from './members/by-project';
import { createPerm, type Drafts, type Perm, type PermEnv } from './members/model';
import { MemberPicker } from './members/picker';
import { resetLogin } from './reset-login';

interface Props {
  meId: string;
  isAdmin: boolean;
  leadProjectIds: string[];
  onOpenInvites: () => void;
  onOpenAccounts?: () => void;
  onShowInviteLink: (out: InviteOut) => void;
}

export function AdminMembersSection(props: Props) {
  const { meId, isAdmin, leadProjectIds } = props;
  const qc = useQueryClient();
  const projData = useProjects().data;
  const partData = useParticipants().data;
  const rolesQ = useRoleTemplates();
  const narrow = useNarrow();

  const allProjects = (projData?.items ?? []) as AdminProject[];
  const projectIds = allProjects.map(p => p.id);
  const projName = (id: string) => projectDisplayName(id, allProjects.find(p => p.id === id)?.name);
  const env: PermEnv = {
    people: ((partData ?? []) as AdminParticipant[]).filter(
      p => p.status !== 'disabled' && p.status !== 'deleted' && p.memberType !== 'system',
    ),
    projectIds,
    projName,
    crossIds: projData?.crossRoleIds ?? [],
    adminIds: adminIdsOf(projData),
    meId,
    isAdmin,
    leadIds: leadProjectIds,
    leaders: projData?.leaders ?? {},
  };

  const [drafts, setDrafts] = useState<Drafts>({});
  const [view, setView] = useState<'byProject' | 'byMember'>('byProject');
  const [selProj, setSelProj] = useState('');
  const [selMem, setSelMem] = useState('');
  const [pq, setPq] = useState('');
  const [mq, setMq] = useState('');
  const [picker, setPicker] = useState(false);
  const [detail, setDetail] = useState(false); // 窄版：清單 → 內容兩層
  const [saving, setSaving] = useState(false);
  const [pendingRo, setPendingRo] = useState<{ project: string; ids: string[] } | null>(null);
  const [asking, setAsking] = useState<{ person: string; project: string } | null>(null);
  const [find, setFind] = useMemberFind();

  const perm = createPerm(env, drafts);
  const update = (change: (next: Perm) => void) =>
    setDrafts(current => {
      const copy = { ...current };
      change(createPerm(env, copy));
      return copy;
    });
  const pending = Object.keys(drafts).length;
  useLeaveGuard(pending > 0, () =>
    confirmDialog({
      title: L('還有沒儲存的變更', 'Unsaved changes'),
      confirmText: L('放棄變更並離開', 'Discard and leave'),
      danger: true,
      message: L(
        `成員管理有 ${pending} 位成員的變更還沒儲存，離開後會不見。`,
        `Member changes for ${pending} members are not saved and will be lost if you leave.`,
      ),
    }),
  );

  const permProjects = isAdmin ? projectIds : leadProjectIds;
  const project = permProjects.includes(selProj) ? selProj : (permProjects[0] ?? '');
  const person = perm.byId(selMem) ?? env.people[0];
  const shownView = isAdmin ? view : 'byProject';
  const readOnly = projData?.readOnly;
  const choicesFor = (pj: string) => [
    { value: '', label: L('未設定角色', 'No role set'), keep: true },
    ...(rolesQ.data?.items ?? [])
      .filter(r => (!r.project || r.project === pj) && r.key !== 'custom')
      .map(r => ({ value: r.role, label: r.option || r.role, keep: true })),
  ];

  const refresh = () => refreshProjects(qc);

  async function setReadOnly(p: AdminParticipant, pj: string, on: boolean) {
    try {
      const changes = readOnlyChange(readOnly, projectIds, p.participantId, pj, on);
      const dry = await dryRun(changes);
      const back = (dry.roChanges ?? []).flatMap(c => c.returnedCards);
      const name = projName(pj);
      const cards = back.join(L('、', ', '));
      const ok = await confirmDialog({
        title: on
          ? L(`把 ${p.name} 設成唯讀？`, `Set ${p.name} to view-only?`)
          : L(`把 ${p.name} 改回一般成員？`, `Restore ${p.name} to regular member?`),
        confirmText: on ? L('設成唯讀', 'Set view-only') : L('改回一般', 'Restore'),
        danger: on && back.length > 0,
        message: on ? (
          <>
            {L(
              `在「${name}」只能看：不能發訊息、回覆、建卡改卡、交接、上傳或私訊；他名下的 AI 在這個專案也跟著唯讀。`,
              `View-only in "${name}": no posting, replying, creating or editing cards, handovers, uploads or DMs. Their AI become view-only here too.`,
            )}
            {back.length > 0 && (
              <>
                <br />
                {L(
                  `他和名下 AI 負責的 ${back.length} 張卡會退回待處理：${cards}`,
                  `${back.length} cards owned by them or their AI return to the queue: ${cards}`,
                )}
              </>
            )}
          </>
        ) : (
          L(`在「${name}」恢復一般權限。`, `Restore regular permissions in "${name}".`)
        ),
      });
      if (!ok) return;
      await saveChanges(changes);
      await refresh();
      toast(on ? L('已設成唯讀', 'Set to view-only') : L('已改回一般成員', 'Restored to regular member'));
    } catch (err) {
      toast((err as Error).message);
    }
  }

  /** 挑選面板的「以唯讀加入」：加入存好後再設 */
  async function applyReadOnly(ro: { project: string; ids: string[] } | null) {
    if (!ro?.ids.length) return;
    setPendingRo(null);
    for (const id of ro.ids)
      await saveChanges(readOnlyChange(readOnly, projectIds, id, ro.project, true)).catch((err: Error) =>
        toast(err.message),
      );
  }

  async function addNow(
    ids: string[],
    pj: string,
    next: Drafts,
    ro: { project: string; ids: string[] } | null,
    myRole: string,
  ) {
    const before = ids.map(id => {
      const p = perm.byId(id)!;
      return {
        id,
        ...(perm.cross(p) ? {} : { projects: [...perm.base(p).projects] }),
        // 本來就在專案、只是沒角色的管理員：復原要把角色清掉（移出專案的人，角色伺服器會一起清）
        ...(id === meId && myRole && perm.wasIn(p, pj) ? { projectRoles: { [pj]: '' } } : {}),
      };
    });
    const changes = createPerm(env, next).changes(); // 直接加入時草稿裡只有這次勾的人
    const names = ids
      .map(id => perm.byId(id)?.name)
      .filter(Boolean)
      .join(L('、', ', '));
    const name = projName(pj);
    try {
      await saveChanges(changes);
      setDrafts({});
      await applyReadOnly(ro);
      await refresh();
      const undo = async () => {
        try {
          await saveChanges([...before].reverse());
          await refresh();
          toast(L(`已復原：${names} 不在${name}`, `Undone: ${names} not in ${name}`));
        } catch (err) {
          toast((err as Error).message);
        }
      };
      toast(L(`已加入 ${names}`, `Added ${names}`), 10_000, {
        label: L('復原', 'Undo'),
        run: () => void undo(),
      });
    } catch (err) {
      toast((err as Error).message);
    }
  }

  function pickDone(selected: string[], asReadOnly: boolean, myRole: string) {
    const ids = [...selected].sort(
      (a, b) => Number(perm.byId(a)?.memberType === 'ai') - Number(perm.byId(b)?.memberType === 'ai'),
    );
    const direct = !pending;
    const next = { ...drafts };
    const draft = createPerm(env, next);
    for (const id of ids) draft.add(draft.byId(id)!, project);
    if (myRole) draft.setRole(draft.byId(meId)!, project, myRole);
    // 管理員不能設唯讀
    const ro = asReadOnly
      ? { project, ids: ids.filter(id => perm.byId(id)?.memberType === 'human' && !(myRole && id === meId)) }
      : null;
    setPicker(false);
    setDrafts(next);
    if (direct)
      void addNow(ids, project, next, ro, myRole); // 加入沒有破壞性，直接儲存，10 秒內可復原
    else if (ro) setPendingRo(ro);
  }

  async function save() {
    setSaving(true);
    try {
      const changes = perm.changes();
      const dry = await dryRun(changes);
      const lines = impactLines(dry, projName);
      const ok = await confirmDialog({
        title: L('確定儲存這些變更？', 'Save these changes?'),
        confirmText: L('儲存', 'Save'),
        danger: !!dry.impact?.some(x => x.returnedCards.length),
        message: (
          <ul className="pm-impact">
            {lines.length ? (
              lines.map(l => <li key={l}>{l}</li>)
            ) : (
              <li>{L('沒有實際變更', 'No actual changes')}</li>
            )}
          </ul>
        ),
      });
      if (!ok) return;
      await saveChanges(changes);
      setDrafts({});
      await applyReadOnly(pendingRo);
      await refresh();
      toast(L('已儲存成員管理的變更', 'Member changes saved'));
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function reset(p: AdminParticipant) {
    const out = await resetLogin(p);
    if (!out) return;
    await qc.invalidateQueries({ queryKey: keys.participants() });
    props.onShowInviteLink(out);
  }

  /** 依成員加入專案：人類有 AI 就問一次要不要一起加入 */
  function joinProject(p: AdminParticipant, pj: string) {
    update(next => next.add(p, pj));
    const ais = env.people.filter(
      a => a.memberType === 'ai' && a.ownerParticipantId === p.participantId && !perm.inProj(a, pj),
    );
    if (p.memberType === 'human' && ais.length) setAsking({ person: p.participantId, project: pj });
  }

  const actions = {
    update,
    toggleReadOnly: (p: AdminParticipant, pj: string, on: boolean) => void setReadOnly(p, pj, on),
    reset: (p: AdminParticipant) => void reset(p),
  };

  const seg = isAdmin && (
    <div className="seg-scope full pm-view" role="group" aria-label={L('檢視方式', 'View mode')}>
      {(
        [
          ['byProject', L('依專案', 'By project')],
          ['byMember', L('依成員', 'By member')],
        ] as const
      ).map(([k, label]) => (
        <button
          key={k}
          type="button"
          data-pm-view={k}
          aria-pressed={shownView === k}
          onClick={() => {
            setView(k);
            setDetail(false);
          }}
        >
          {label}
        </button>
      ))}
    </div>
  );
  const back = (label: string) =>
    narrow && (
      <button type="button" className="ph-back pm-back" data-pm-back="" onClick={() => setDetail(false)}>
        ‹ {label}
      </button>
    );
  const picking = shownView === 'byProject' && picker;
  const layout = narrow
    ? picking
      ? ' m-pick'
      : detail
        ? ' m-detail'
        : ' m-list'
    : picking
      ? ' with-pick'
      : '';

  const q = pq.trim().toLowerCase();
  const projectList = permProjects.filter(pj => !q || projName(pj).toLowerCase().includes(q));
  const members = env.people.filter(p => perm.member(p, project));
  const admin = perm.byId(env.adminIds[0]);
  const join = (projData as { join?: Record<string, JoinSetting> } | undefined)?.join?.[project];
  const changesIn = (pj: string) =>
    Object.keys(drafts).filter(id => {
      const p = perm.byId(id);
      if (!p) return false;
      return (
        perm.wasIn(p, pj) !== perm.inProj(p, pj) ||
        perm.cur(p).leaders.has(pj) !== perm.base(p).leaders.has(pj)
      );
    }).length;
  const summary = perm.summary();
  const gotoMember = (id: string) => {
    setView('byMember');
    setSelMem(id);
    setDetail(true);
  };

  return (
    <div className="stack">
      <div className={`pm-split${layout}`}>
        <section
          className="pm-col pm-list"
          aria-label={shownView === 'byProject' ? L('專案清單', 'Projects') : L('成員清單', 'Members')}
        >
          {shownView === 'byProject' ? (
            <>
              <div className="pm-search">
                {seg}
                <SearchInput
                  id="pm-pq"
                  placeholder={L(
                    `搜尋專案（${permProjects.length} 個）`,
                    `Search projects (${permProjects.length})`,
                  )}
                  aria-label={L('搜尋專案', 'Search projects')}
                  value={pq}
                  onValue={setPq}
                />
              </div>
              {projectList.map(pj => (
                <button
                  key={pj}
                  type="button"
                  data-pm-proj={pj}
                  className={`pm-li${pj === project ? ' sel' : ''}`}
                  aria-current={pj === project}
                  onClick={() => {
                    setSelProj(pj);
                    setPicker(false);
                    setDetail(true);
                  }}
                >
                  <b data-nt="">{projName(pj)}</b>
                  {changesIn(pj) > 0 && (
                    <span className="pm-chg-tag">
                      {L(`${changesIn(pj)} 變更`, `${changesIn(pj)} changes`)}
                    </span>
                  )}
                  <span className="muted small">{env.people.filter(p => perm.member(p, pj)).length}</span>
                </button>
              ))}
              {!projectList.length && (
                <p className="muted small pm-pad">{L('找不到專案', 'No projects found')}</p>
              )}
            </>
          ) : (
            <MemberList
              perm={perm}
              selected={person?.participantId ?? ''}
              query={mq}
              seg={seg}
              onQuery={setMq}
              onSelect={id => {
                setSelMem(id);
                setDetail(true);
              }}
            />
          )}
        </section>

        {shownView === 'byProject' && project && (
          <section
            className="pm-col pm-detail"
            aria-label={L(`${projName(project)} 的成員`, `Members of ${projName(project)}`)}
          >
            {back(L('專案清單', 'Projects'))}
            <div className="pm-dhead">
              <div className="pm-dtitle">
                <strong data-nt="">{projName(project)}</strong>
                <span className="pm-sub">
                  {' '}
                  · {L('API 代號', 'API ID')} {project} ·{' '}
                  {L(`${members.length} 人`, `${members.length} members`)}
                </span>
              </div>
              <span className="grow" />
              {isAdmin && (
                <button type="button" className="btn small" onClick={props.onOpenInvites}>
                  {L('邀請新的人 ›', 'Invite ›')}
                </button>
              )}
              {perm.canEdit(project) && (
                <button
                  type="button"
                  className="btn primary small"
                  data-pm-pick=""
                  onClick={() => setPicker(true)}
                >
                  {L('＋ 加入成員', '+ Add member')}
                </button>
              )}
            </div>
            {perm.canEdit(project) && (
              <JoinPanel project={project} projectName={projName(project)} join={join} />
            )}
            {admin && perm.ghost(admin, project) && (
              <p className="muted small pm-admin-note">
                {admin.name === '管理員'
                  ? L('管理員可以看所有專案', 'Admin can see every project')
                  : L(`管理員 ${admin.name} 可以看所有專案`, `Admin ${admin.name} can see every project`)}
                {isAdmin && (
                  <>
                    {L(
                      '，在這裡沒有角色所以不列在成員裡。',
                      '; with no role here they are not listed as a member. ',
                    )}
                    <button
                      type="button"
                      className="link small"
                      data-pm-goto-mem={admin.participantId}
                      onClick={() => gotoMember(admin.participantId)}
                    >
                      {L('設定他在這個專案的角色', 'Set their role in this project')}
                    </button>
                  </>
                )}
              </p>
            )}
            <ProjectMembers
              {...actions}
              perm={perm}
              project={project}
              readOnly={readOnly}
              choices={choicesFor(project)}
              find={find}
              onFind={setFind}
              onGotoMember={gotoMember}
            />
          </section>
        )}
        {shownView === 'byMember' && person && (
          <section
            className="pm-col pm-detail"
            aria-label={L(`${person.name} 的專案與帳號`, `Projects and account of ${person.name}`)}
          >
            {back(L('成員清單', 'Members'))}
            <MemberDetail
              {...actions}
              perm={perm}
              person={person}
              readOnly={readOnly}
              choicesFor={choicesFor}
              onGotoProject={pj => {
                setView('byProject');
                setSelProj(pj);
                setDetail(true);
              }}
              onOpenAccounts={() => props.onOpenAccounts?.()}
              onJoinProject={joinProject}
            />
          </section>
        )}
        {picking && (
          <MemberPicker
            key={project}
            perm={perm}
            project={project}
            choices={choicesFor(project)}
            onCancel={() => setPicker(false)}
            onAdd={pickDone}
          />
        )}
      </div>

      {pending > 0 && (
        <div id="pm-bar" className="pm-bar" role="region" aria-label={L('未儲存的變更', 'Unsaved changes')}>
          <span className="pm-bar-text">
            {L(`${summary.length} 項變更：`, `${summary.length} changes: `)}
            {summary.slice(0, 4).join(L('；', '; '))}
            {summary.length > 4 ? '…' : ''}
          </span>
          <span className="grow" />
          <button
            type="button"
            className="btn small pm-undo"
            data-pm-act="undo"
            onClick={() => {
              setDrafts({});
              setPendingRo(null);
            }}
          >
            {L('復原', 'Undo')}
          </button>
          <button
            type="button"
            className="btn primary"
            data-pm-act="save"
            disabled={saving}
            onClick={() => void save()}
          >
            {saving ? t('儲存中…') : L('檢查並儲存', 'Review & save')}
          </button>
        </div>
      )}
      {asking && perm.byId(asking.person) && (
        <AskAisModal
          person={perm.byId(asking.person)!}
          projectName={projName(asking.project)}
          ais={env.people.filter(
            a =>
              a.memberType === 'ai' &&
              a.ownerParticipantId === asking.person &&
              !perm.inProj(a, asking.project),
          )}
          onDone={ids => {
            update(next => {
              for (const id of ids) next.add(next.byId(id)!, asking.project);
            });
            setAsking(null);
          }}
        />
      )}
    </div>
  );
}
import { projectDisplayName } from '../../../shared/permissions/projects';
