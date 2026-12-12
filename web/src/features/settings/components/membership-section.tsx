import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { useParticipants, useProjects } from '../../../shared/api/queries';
import type { Participant } from '../../../shared/api/types';
import { L, lang, t } from '../../../shared/i18n';
import { confirmDialog } from '../../../shared/ui/confirm';
import { toast } from '../../../shared/ui/toast';
import './membership-section.css';
import { adminIdsOf } from '../../../shared/permissions/members';

type MemberP = Participant & {
  status?: string;
  projects?: string[];
  readOnlyIn?: string[];
  projectRoles?: Record<string, string>;
};

interface DraftState {
  included: boolean;
  readOnly: boolean;
}

export function SettingsMembershipSection({
  projectId,
  editable,
  onDirtyChange,
}: {
  projectId: string;
  editable: boolean;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const qc = useQueryClient();
  const partQ = useParticipants();
  const projQ = useProjects();
  const [draft, setDraft] = useState<Record<string, DraftState>>({});
  const [saving, setSaving] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const addRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!addOpen) return;
    const onDown = (e: MouseEvent) => {
      if (addRef.current && !addRef.current.contains(e.target as Node)) setAddOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAddOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [addOpen]);

  const projData = projQ.data;
  const allProjects = projData?.items.map(p => p.id) ?? [];
  const crossRoleIds = projData?.crossRoleIds ?? [];
  const leaders = projData?.leaders?.[projectId] ?? [];
  const adminIds = adminIdsOf(projData);

  const people = ((partQ.data ?? []) as MemberP[]).filter(
    p => p.status !== 'disabled' && p.status !== 'deleted' && p.memberType !== 'system',
  );

  const memberIn = (p: MemberP, pj: string) =>
    crossRoleIds.includes(p.participantId) || (p.projects ?? []).includes(pj);
  const roOf = (p: MemberP, pj: string) =>
    (p.readOnlyIn ?? []).includes(pj) || (projData?.readOnly?.[pj] ?? []).includes(p.participantId);

  const selected = (p: MemberP): DraftState =>
    draft[p.participantId] ?? { included: memberIn(p, projectId), readOnly: roOf(p, projectId) };

  const lockReason = (p: MemberP): string | null => {
    if (adminIds.includes(p.participantId)) return L('管理員', 'Administrator');
    if (leaders.includes(p.participantId)) return L('專案負責人', 'Project lead');
    if (crossRoleIds.includes(p.participantId)) return L('全專案成員', 'All-projects member');
    return null;
  };

  const canRemove = (p: MemberP) =>
    p.memberType === 'human' || allProjects.some(x => x !== projectId && memberIn(p, x));

  function change(p: MemberP, next: DraftState) {
    setDraft(prev => {
      const copy = { ...prev };
      if (next.included === memberIn(p, projectId) && next.readOnly === roOf(p, projectId)) {
        delete copy[p.participantId];
      } else {
        copy[p.participantId] = next;
      }
      return copy;
    });
  }

  const entries = Object.entries(draft);
  const dirty = editable && entries.length > 0;
  useEffect(() => {
    onDirtyChange(dirty);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);

  async function save() {
    if (!entries.length) return;
    setSaving(true);
    try {
      const changes = entries.map(([id, next]) => {
        const p = people.find(x => x.participantId === id)!;
        return {
          id,
          ...(next.included !== memberIn(p, projectId) ? { included: next.included } : {}),
          ...(p.memberType === 'human' && next.included && next.readOnly !== roOf(p, projectId)
            ? { readOnly: next.readOnly }
            : {}),
        };
      });
      const body = { project: projectId, changes };
      const dry = await api<{
        impact?: { returnedCards?: string[] }[];
        roChanges?: { returnedCards?: string[] }[];
      }>('/api/members/matrix', { method: 'PUT', body: { ...body, dryRun: true } });
      const returned = [
        ...new Set([...(dry.impact ?? []), ...(dry.roChanges ?? [])].flatMap(x => x.returnedCards ?? [])),
      ];
      if (returned.length) {
        const ok = await confirmDialog({
          title: L('確認更新成員名單', 'Confirm membership changes'),
          message:
            L('這些工作卡會退回待處理：', 'These cards will return to the queue: ') +
            returned.join('、') +
            L('。之後要自己再指派。', '. You will need to assign them again.'),
          confirmText: L('儲存並退回卡片', 'Save and return cards'),
          danger: true,
        });
        if (!ok) {
          setSaving(false);
          return;
        }
      }
      await api('/api/members/matrix', { method: 'PUT', body });
      setDraft({});
      await Promise.all([
        qc.invalidateQueries({ queryKey: keys.participants() }),
        qc.invalidateQueries({ queryKey: keys.projects() }),
      ]);
      toast(L('已儲存', 'Saved'));
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  // 移除先劃線留列，按儲存才真的移出；新加入的直接顯現在對應分組
  const visibleMembers = people.filter(p => memberIn(p, projectId) || selected(p).included);
  const nameCounts = new Map<string, number>();
  for (const m of visibleMembers) nameCounts.set(m.name, (nameCounts.get(m.name) ?? 0) + 1);
  const humanMembers = visibleMembers.filter(p => p.memberType === 'human');
  const aiMembers = visibleMembers.filter(p => p.memberType !== 'human');
  const choices = people.filter(p => !selected(p).included);

  const summaryItems = entries
    .map(([id, next]) => {
      const p = people.find(x => x.participantId === id);
      if (!p) return '';
      if (!next.included) return L(`${p.name} 將移除`, `${p.name} removed`);
      if (!memberIn(p, projectId)) return L(`${p.name} 將加入`, `${p.name} added`);
      return next.readOnly
        ? L(`${p.name} 改為唯讀`, `${p.name} → view only`)
        : L(`${p.name} 改為一般`, `${p.name} → standard`);
    })
    .filter(Boolean);
  const summaryText = summaryItems.slice(0, 3).join(L('、', ', ')) + (summaryItems.length > 3 ? '…' : '');

  const renderGroup = (kind: 'human' | 'ai', list: MemberP[]) => {
    const isHuman = kind === 'human';
    return (
      <section className="sm-group" aria-label={isHuman ? L('人類', 'People') : 'AI'}>
        <header className="sm-group-head">
          <span>{isHuman ? L('人類', 'People') : 'AI'}</span>
          <span className="sm-group-count">{list.length}</span>
        </header>
        <div className="sm-cols" aria-hidden="true">
          <span>{L('成員', 'Member')}</span>
          <span>{L('角色', 'Role')}</span>
          <span>{isHuman ? L('權限', 'Access') : ''}</span>
          <span className="sm-col-act">{L('動作', 'Action')}</span>
        </div>
        {list.length === 0 ? (
          <div className="sm-row">
            <span className="muted small">{L('目前沒有成員', 'No members')}</span>
          </div>
        ) : (
          list.map(p => {
            const state = selected(p);
            const wasIn = memberIn(p, projectId);
            const pendingRemove = wasIn && !state.included;
            const pendingChange = !pendingRemove && (!wasIn || state.readOnly !== roOf(p, projectId));
            const ro = state.readOnly;
            const role = isHuman
              ? p.projectRoles?.[projectId] || L('未設定', 'Unset')
              : (lang() === 'en' ? p.builtinRoleEn || p.role : p.role) || '';
            const lock = lockReason(p);
            const onlyHereAi = !lock && !canRemove(p);
            const memberLabel =
              (nameCounts.get(p.name) ?? 0) > 1 && role
                ? L(`${p.name}（${role}）`, `${p.name} (${role})`)
                : p.name;
            const rowClass = `sm-row${pendingRemove ? ' is-removed' : pendingChange ? ' is-changed' : ''}`;

            return (
              <div key={p.participantId} className={rowClass} data-member-row={p.participantId}>
                <div className="sm-member">
                  <span className={`sm-av ${isHuman ? 'human' : 'ai'}`} aria-hidden="true">
                    {isHuman ? p.name.slice(0, 1) : 'AI'}
                  </span>
                  <span className="sm-name" title={p.name}>
                    {p.name}
                  </span>
                </div>
                <span className="sm-role" title={role}>
                  {role}
                </span>
                <div className="sm-access">
                  {isHuman ? (
                    editable ? (
                      <div
                        className="sm-seg"
                        role="group"
                        aria-label={L(`${memberLabel} 的權限`, `${memberLabel} access`)}
                      >
                        <button
                          type="button"
                          className={`sm-seg-btn${!ro ? ' active-std' : ''}`}
                          aria-pressed={!ro}
                          disabled={saving || !!lock || pendingRemove}
                          onClick={() => change(p, { included: true, readOnly: false })}
                        >
                          {L('一般', 'Standard')}
                        </button>
                        <button
                          type="button"
                          className={`sm-seg-btn${ro ? ' active-ro' : ''}`}
                          data-membership-ro={p.participantId}
                          aria-pressed={ro}
                          disabled={saving || !!lock || pendingRemove}
                          onClick={() => change(p, { included: true, readOnly: !ro })}
                        >
                          {L('唯讀', 'View only')}
                        </button>
                      </div>
                    ) : (
                      <span className={`sm-ro-tag ${ro ? 'ro' : 'std'}`}>
                        {ro ? L('唯讀', 'View only') : L('一般', 'Standard')}
                      </span>
                    )
                  ) : null}
                </div>
                <div className="sm-act">
                  {editable ? (
                    pendingRemove ? (
                      <button
                        type="button"
                        className="sm-undo"
                        aria-label={L(`還原成員 ${memberLabel}`, `Undo removal of ${memberLabel}`)}
                        disabled={saving}
                        onClick={() => change(p, { included: true, readOnly: roOf(p, projectId) })}
                      >
                        {L('還原', 'Undo')}
                      </button>
                    ) : lock ? (
                      <span className="sm-lock">🔒 {lock}</span>
                    ) : onlyHereAi ? (
                      <span
                        className="sm-lock"
                        title={L(
                          '提示：AI 至少要留在一個專案',
                          'Hint: an AI must stay in at least one project',
                        )}
                      >
                        🔒 {L('只屬於本專案', 'Only in this project')}
                      </span>
                    ) : (
                      <>
                        {pendingChange && <span className="sm-unsaved">{L('待儲存', 'Unsaved')}</span>}
                        <button
                          type="button"
                          className="btn small danger-outline"
                          aria-label={L(`移除成員 ${memberLabel}`, `Remove member ${memberLabel}`)}
                          disabled={saving}
                          onClick={() => change(p, { included: false, readOnly: false })}
                        >
                          {L('移除', 'Remove')}
                        </button>
                      </>
                    )
                  ) : lock ? (
                    <span className="sm-lock">🔒 {lock}</span>
                  ) : null}
                </div>
              </div>
            );
          })
        )}
      </section>
    );
  };

  return (
    <div className="sm-wrap">
      <div className="sm-topbar">
        <div className="sm-summary">
          <span>
            {lang() === 'en' ? (
              <>
                <b>{visibleMembers.length}</b> members · people <b>{humanMembers.length}</b> · AI{' '}
                <b>{aiMembers.length}</b>
              </>
            ) : (
              <>
                {/* i18n-ok：上面 lang() 已分中英 */}
                <b>{visibleMembers.length}</b> 位成員 · 人類 <b>{humanMembers.length}</b> · AI{' '}
                <b>{aiMembers.length}</b>
              </>
            )}
          </span>
          {editable && <span className="sm-edit-badge">{L('✓ 你可以修改', '✓ You can edit')}</span>}
        </div>
        {editable && (
          <div className="sm-add-wrap" ref={addRef}>
            <button
              type="button"
              className="sm-add-btn"
              data-sm-add=""
              aria-expanded={addOpen}
              disabled={saving}
              onClick={() => setAddOpen(o => !o)}
            >
              {L('＋ 加入成員', '+ Add member')}
            </button>
            {addOpen && (
              <div className="sm-add-menu" role="menu">
                {choices.length === 0 ? (
                  <div className="sm-add-empty">{L('沒有可加入的成員', 'No members to add')}</div>
                ) : (
                  choices.map(p => (
                    <button
                      key={p.participantId}
                      type="button"
                      className="sm-add-item"
                      role="menuitem"
                      onClick={() => {
                        change(p, { included: true, readOnly: false });
                        setAddOpen(false);
                      }}
                    >
                      <span
                        className={`sm-av ${p.memberType === 'human' ? 'human' : 'ai'}`}
                        aria-hidden="true"
                      >
                        {p.memberType === 'human' ? p.name.slice(0, 1) : 'AI'}
                      </span>
                      <span className="sm-name">{p.name}</span>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {renderGroup('human', humanMembers)}
      {renderGroup('ai', aiMembers)}

      {dirty && (
        <div id="project-settings-save" className="sm-savebar">
          <div className="sm-save-summary">
            <b>{L(`${entries.length} 項變更尚未儲存`, `${entries.length} unsaved changes`)}</b>
            {summaryText && ` · ${summaryText}`}
          </div>
          <div className="row">
            <button type="button" className="btn" disabled={saving} onClick={() => setDraft({})}>
              {t('取消')}
            </button>
            <button
              type="button"
              className="btn primary"
              data-settings-save=""
              disabled={saving}
              onClick={() => void save()}
            >
              {saving ? t('儲存中…') : t('儲存')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
