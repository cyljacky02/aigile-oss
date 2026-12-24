// 個人設定 › 我的專案：所屬專案說明與清單、「我的角色」（舊版 projMineHtml、#my-roles）
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../../../../shared/api/api';
import { keys } from '../../../../shared/api/keys';
import { useParticipants, useProjects } from '../../../../shared/api/queries';
import type { Me, Participant } from '../../../../shared/api/types';
import { L } from '../../../../shared/i18n';
import { PromptModal } from '../../../../shared/ui/prompt-modal';
import { toast } from '../../../../shared/ui/toast';
import { isAdminOf } from '../../../../shared/permissions/members';

const ROLE_CHOICES = ['PO', 'PG', 'UX', 'QA', 'BA', 'SM', 'Sponsor', 'BU'];
const OTHER = '__other';
const ASK_AI = '__ai';

type Owned = Participant & { ownerParticipantId?: string; status?: string };
interface RoleDef {
  role: string;
  status?: string;
}

export function MyProjectsPane(props: {
  me: Me;
  onDirtyChange: (dirty: boolean) => void;
  onAskRole?: (projectId: string) => void;
  focusProject?: string;
}) {
  const { me } = props;
  const qc = useQueryClient();
  const projData = useProjects().data;
  const people = (useParticipants().data ?? []) as Owned[];
  const projects = projData?.items ?? [];
  const find = (id: string) => projects.find(p => p.id === id);
  const projName = (id: string) => find(id)?.name ?? id;
  const adminName = people.find(p => p.participantId === projData?.adminId)?.name ?? '';
  const rows = [
    me as unknown as Owned,
    ...people.filter(p => p.ownerParticipantId === me.participantId && p.status !== 'disabled'),
  ];
  const mine = (me.projects ?? []).filter(id => find(id));
  const [saved, setSaved] = useState<Record<string, string>>(me.projectRoles ?? {});
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [other, setOther] = useState<string | null>(null);
  const roleOf = (pj: string) => edits[pj] ?? saved[pj] ?? '';
  const canMakeRole = (pj: string) =>
    isAdminOf(projData, me.participantId) || !!projData?.leaders?.[pj]?.includes(me.participantId);

  function choose(pj: string, value: string) {
    if (value === OTHER) return setOther(pj);
    if (value === ASK_AI) return props.onAskRole?.(pj);
    const next = { ...edits, [pj]: value };
    if (value === (saved[pj] ?? '')) delete next[pj];
    setEdits(next);
    props.onDirtyChange(Object.keys(next).length > 0);
  }

  async function save() {
    try {
      const roles = Object.fromEntries(mine.map(pj => [pj, roleOf(pj)]));
      const out = await api<{ projectRoles: Record<string, string> }>(
        `/api/participants/${encodeURIComponent(me.participantId)}/project-roles`,
        { method: 'PUT', body: { roles } },
      );
      setSaved(out.projectRoles);
      setEdits({});
      props.onDirtyChange(false);
      await Promise.all([
        qc.invalidateQueries({ queryKey: keys.anyMe() }),
        qc.invalidateQueries({ queryKey: keys.participants() }),
      ]);
      toast(L('已儲存我的角色', 'My roles saved'));
    } catch (err) {
      toast((err as Error).message);
    }
  }

  return (
    <>
      <div className="field">
        <span className="field-label">{L('所屬專案', 'Your projects')}</span>
        <p className="muted small">
          {L(
            `單一專案成員只看自己專案與「全部專案」的訊息與卡片。所屬專案由群組管理員（${adminName}）在頭像選單的「成員管理」調整，這裡只能看。`,
            `Single-project members only see messages and cards of their project and "All projects". The group admin (${adminName}) manages membership under "Members" in the avatar menu; this is read-only.`,
          )}
        </p>
        <div className="proj-rows">
          {rows.map(p => (
            <div key={p.participantId} className="proj-row">
              <b>
                {p.name}
                {p.participantId === me.participantId ? L('（我）', ' (me)') : ''}
              </b>
              <span className="muted small">
                {(p.projects ?? [])
                  .filter(id => find(id))
                  .map(projName)
                  .join(L('、', ', ')) || L('尚未加入任何專案', 'Not in any project yet')}
              </span>
            </div>
          ))}
        </div>
      </div>
      {me.memberType === 'human' && mine.length > 0 && (
        <div className="field my-roles" id="my-roles">
          <span className="field-label">{L('我的角色', 'My roles')}</span>
          <p className="muted small">
            {L(
              '每個專案各一個，只能改自己的；跨專案角色在管理員設定。',
              'One per project and only your own; cross-project roles are set in admin settings.',
            )}
          </p>
          {mine.map(pj => {
            const value = roleOf(pj);
            const defs = ((find(pj) as { roles?: RoleDef[] } | undefined)?.roles ?? [])
              .filter(d => d.status !== 'disabled')
              .map(d => d.role)
              .filter(r => !ROLE_CHOICES.includes(r));
            const custom = value && !ROLE_CHOICES.includes(value) && !defs.includes(value);
            return (
              <div key={pj} className="my-role-row">
                <b className="my-role-name" title={projName(pj)}>
                  {projName(pj)}
                </b>
                <select
                  className={`role-sel${value ? '' : ' empty'}`}
                  data-myrole={pj}
                  autoFocus={pj === props.focusProject}
                  aria-label={L(`我在${projName(pj)}的角色`, `My role in ${projName(pj)}`)}
                  value={value}
                  onChange={e => choose(pj, e.target.value)}
                >
                  <option value="">{L('未設定', 'Unset')}</option>
                  {ROLE_CHOICES.map(r => (
                    <option key={r}>{r}</option>
                  ))}
                  {defs.length > 0 && (
                    <optgroup label={L('本專案角色', 'Roles in this project')}>
                      {defs.map(r => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {custom && <option value={value}>{value}</option>}
                  <option value={OTHER}>{L('其他（自己打）…', 'Other (type it)…')}</option>
                  {canMakeRole(pj) ? (
                    props.onAskRole && (
                      <option value={ASK_AI}>
                        {L('＋ 跟 AI 討論新角色…', '+ Discuss a new role with AI…')}
                      </option>
                    )
                  ) : (
                    <option disabled value="__ai_no">
                      {L('新角色請專案負責人建立', 'Ask the project lead to create new roles')}
                    </option>
                  )}
                </select>
              </div>
            );
          })}
          <div className="my-role-foot">
            <button
              type="button"
              className="btn primary small"
              id="my-roles-save"
              onClick={() => void save()}
            >
              {L('儲存角色', 'Save roles')}
            </button>
          </div>
        </div>
      )}
      {other && (
        <PromptModal
          title={L('其他角色', 'Other role')}
          label={L('角色名稱（最多 10 字）', 'Role name (up to 10 characters)')}
          value={ROLE_CHOICES.includes(roleOf(other)) ? '' : roleOf(other)}
          max={10}
          onDone={name => {
            const pj = other;
            setOther(null);
            if (name) choose(pj, name);
          }}
        />
      )}
    </>
  );
}
