import { resetLogin } from './reset-login';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { useProjects } from '../../../shared/api/queries';
import { adminIdsOf } from '../../../shared/permissions/members';
import { L, t } from '../../../shared/i18n';
import { confirmDialog } from '../../../shared/ui/confirm';
import { useLeaveGuard } from '../../../shared/ui/leave-guard';
import { toast } from '../../../shared/ui/toast';
import type { AdminParticipant } from '../types';
import type { InviteOut } from './invite-modals';

interface DisabledParticipant {
  participantId: string;
  name: string;
}

export function AdminAccountsSection({
  meId,
  onShowInviteLink,
}: {
  meId: string;
  onShowInviteLink: (out: InviteOut) => void;
}) {
  const qc = useQueryClient();
  const projQ = useProjects();
  const { data: roster } = useQuery({
    queryKey: [...keys.participants(), 'account-roster'],
    queryFn: () => api<{ members: AdminParticipant[]; can: { manageAccounts: boolean } }>('/api/roster'),
  });
  const canManageAccounts = roster?.can.manageAccounts;
  const disabledQ = useQuery({
    queryKey: ['admin', 'disabled-participants'],
    queryFn: () => api<{ items: DisabledParticipant[] }>('/api/participants/disabled'),
    enabled: canManageAccounts === true,
  });

  const adminIds = adminIdsOf(projQ.data);
  const onlyOneAdmin = adminIds.length <= 1;
  const crossRoleIds = projQ.data?.crossRoleIds ?? [];
  const people = roster?.members ?? [];
  const humans = people.filter(p => p.memberType === 'human');
  const ais = people.filter(p => p.memberType === 'ai');

  const [crossDraft, setCrossDraft] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);

  const pending = Object.keys(crossDraft).length;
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

  const isCross = (p: AdminParticipant) =>
    crossDraft[p.participantId] ?? crossRoleIds.includes(p.participantId);

  function toggleCross(p: AdminParticipant) {
    if (saving || (p.participantId === meId && crossRoleIds.includes(meId))) return;
    const base = crossRoleIds.includes(p.participantId);
    const next = !isCross(p);
    setCrossDraft(prev => {
      const copy = { ...prev };
      if (next === base) delete copy[p.participantId];
      else copy[p.participantId] = next;
      return copy;
    });
  }

  async function saveCross() {
    const entries = Object.entries(crossDraft);
    if (!entries.length) return;
    setSaving(true);
    try {
      const changes = entries.map(([id, crossRole]) => ({ id, crossRole }));
      await api('/api/members/matrix', { method: 'PUT', body: { changes } });
      setCrossDraft({});
      await Promise.all([
        qc.invalidateQueries({ queryKey: keys.projects() }),
        qc.invalidateQueries({ queryKey: keys.participants() }),
      ]);
      toast(L('已儲存', 'Saved'));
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
    onShowInviteLink(out);
  }

  async function disablePerson(p: AdminParticipant) {
    const ok = await confirmDialog({
      title: L(`停用 ${p.name}？`, `Disable ${p.name}?`),
      confirmText: L('停用', 'Disable'),
      danger: true,
      message: L(
        '他和他的 AI 都登不進來，訊息、卡片留著。',
        'They and their AIs will lose access; messages and cards remain.',
      ),
    });
    if (!ok) return;
    try {
      await api(`/api/participants/${encodeURIComponent(p.participantId)}/disable`, {
        method: 'POST',
        body: {},
      });
      await Promise.all([
        qc.invalidateQueries({ queryKey: keys.participants() }),
        qc.invalidateQueries({ queryKey: ['admin', 'disabled-participants'] }),
      ]);
      toast(L('已停用', 'Disabled'));
    } catch (err) {
      toast((err as Error).message);
    }
  }

  async function restorePerson(d: DisabledParticipant) {
    try {
      await api(`/api/participants/${encodeURIComponent(d.participantId)}/enable`, {
        method: 'POST',
        body: {},
      });
      await Promise.all([
        qc.invalidateQueries({ queryKey: keys.participants() }),
        qc.invalidateQueries({ queryKey: ['admin', 'disabled-participants'] }),
      ]);
      toast(L('已恢復帳號', 'Account restored'));
    } catch (err) {
      toast((err as Error).message);
    }
  }

  /** 設為／取消管理員：先確認，再由 api() 跳再驗證框，通過才生效 */
  async function setAdmin(p: AdminParticipant, grant: boolean) {
    const self = p.participantId === meId;
    const others = adminIds.filter(id => id !== p.participantId).length;
    const ok = await confirmDialog(
      grant
        ? {
            title: L(`把 ${p.name} 設為管理員？`, `Make ${p.name} an admin?`),
            confirmText: L('設為管理員', 'Make admin'),
            message: L(
              '工作區管理員可管理這個工作區的成員、專案與設定。他會收到通知。',
              'Workspace admins can manage members, projects and settings in this workspace. They will be notified.',
            ),
          }
        : self
          ? {
              title: L('取消你自己的管理員？', 'Remove your own admin role?'),
              confirmText: L('取消我的管理員', 'Remove my admin role'),
              danger: true,
              message: L(
                `取消後你會變成一般成員，不能再管理成員與設定，也不能自己再設回來。群組目前還有 ${others} 位其他管理員。`,
                `You will become a regular member, lose access to member and settings management, and cannot make yourself admin again. The group still has ${others} other admin(s).`,
              ),
            }
          : {
              title: L(`取消 ${p.name} 的管理員？`, `Remove ${p.name} as admin?`),
              confirmText: L('取消管理員', 'Remove admin'),
              danger: true,
              message: L(
                '他會變成一般成員，不能再管理成員與設定。他會收到通知。',
                'They become a regular member and can no longer manage members or settings. They will be notified.',
              ),
            },
    );
    if (!ok) return;
    try {
      await api(`/api/participants/${encodeURIComponent(p.participantId)}/workspace-role`, {
        method: 'PUT',
        body: { role: grant ? 'admin' : 'member' },
      });
      await Promise.all([
        qc.invalidateQueries({ queryKey: keys.projects() }),
        qc.invalidateQueries({ queryKey: keys.participants() }),
      ]);
      toast(
        grant
          ? L(`已設 ${p.name} 為管理員，他會收到通知。`, `${p.name} is now an admin and will be notified.`)
          : self
            ? L('你已不是管理員。', 'You are no longer an admin.')
            : L(`已取消 ${p.name} 的管理員。`, `${p.name} is no longer an admin.`),
      );
    } catch (err) {
      toast((err as Error).message);
    }
  }

  function renderRow(p: AdminParticipant) {
    const isAdm = adminIds.includes(p.participantId);
    const self = p.participantId === meId;
    const cross = isCross(p);
    return (
      <tr key={p.participantId} className="pm-tr">
        <th scope="row" className="c-name">
          <b>{p.name}</b>
          {isAdm && <span className="pill-tag blue">{L('管理員', 'Admin')}</span>}
          {self && <span className="pill-tag">{L('你', 'You')}</span>}
          {p.needsLogin && <span className="pill-tag red">{L('要重設登入', 'Needs login reset')}</span>}
          <span className="pm-sub"> · {p.memberType === 'ai' ? 'AI' : L('人類', 'Human')}</span>
        </th>
        <td className="c-cross">
          <button
            type="button"
            className="pm-sw"
            role="switch"
            data-pm-cross={p.participantId}
            aria-checked={cross}
            aria-disabled={saving || (self && crossRoleIds.includes(meId)) || undefined}
            aria-label={`${p.name} ${L('跨專案角色', 'Cross-project role')}`}
            onClick={() => toggleCross(p)}
          />
        </td>
        <td className="c-reset">
          <span className="adm-acts">
            {p.memberType !== 'human' ? (
              <span className="muted small">{L('AI 不能當管理員', 'AI cannot be an admin')}</span>
            ) : (
              <>
                {!self && (
                  <>
                    {p.canResetLogin ? (
                      <button
                        type="button"
                        className="btn small danger-outline"
                        onClick={() => void reset(p)}
                      >
                        {L('重設登入…', 'Reset sign-in…')}
                      </button>
                    ) : (
                      <span className="muted small">
                        {L(
                          '重設登入請洽平台管理員或公司帳號管理員。',
                          'Contact a platform or directory admin to reset sign-in.',
                        )}
                      </span>
                    )}
                    {canManageAccounts && (
                      <button
                        type="button"
                        className="btn small danger-outline"
                        onClick={() => void disablePerson(p)}
                      >
                        {L('停用…', 'Disable…')}
                      </button>
                    )}
                  </>
                )}
                {isAdm ? (
                  <button
                    type="button"
                    className="btn small"
                    data-adm-revoke={p.participantId}
                    disabled={onlyOneAdmin}
                    onClick={() => void setAdmin(p, false)}
                  >
                    {L('取消管理員…', 'Remove admin…')}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn small"
                    data-adm-grant={p.participantId}
                    onClick={() => void setAdmin(p, true)}
                  >
                    {L('設為管理員…', 'Make admin…')}
                  </button>
                )}
                {isAdm && onlyOneAdmin && (
                  <span className="muted small">
                    {L(
                      '群組至少要有一位管理員，所以不能取消。再設一位管理員後才能取消。',
                      'A group needs at least one admin. Make someone else an admin first.',
                    )}
                  </span>
                )}
              </>
            )}
          </span>
        </td>
      </tr>
    );
  }

  return (
    <div className="pm-projs stack">
      <div className="pm-card">
        <div className="pm-card-head">
          <strong>{L('每個人的帳號', 'Accounts')}</strong>
          <span className="muted small">
            {L(
              '開啟後，成員會自動加入此工作區現有和新建的非私密專案。關閉後保留已加入的專案。',
              'Members automatically join existing and new non-private projects in this workspace. Turning this off keeps current memberships.',
            )}
          </span>
        </div>
        <table className="pm-table adm-acc">
          <caption className="sr-only">{L('帳號管理', 'Accounts')}</caption>
          <thead>
            <tr>
              <th scope="col">{L('成員', 'Member')}</th>
              <th scope="col" className="c-cross">
                {L('跨專案角色', 'Cross-project')}
              </th>
              <th scope="col" className="c-reset">
                {L('帳號動作', 'Account actions')}
              </th>
            </tr>
          </thead>
          <tbody>
            {humans.length > 0 && (
              <>
                <tr className="pm-grp-tr">
                  <td colSpan={3}>{L(`人類 · ${humans.length}`, `Humans · ${humans.length}`)}</td>
                </tr>
                {humans.map(renderRow)}
              </>
            )}
            {ais.length > 0 && (
              <>
                <tr className="pm-grp-tr">
                  <td colSpan={3}>{`AI · ${ais.length}`}</td>
                </tr>
                {ais.map(renderRow)}
              </>
            )}
          </tbody>
        </table>
      </div>

      {Object.keys(crossDraft).length > 0 && (
        <div className="pm-bar">
          <span className="pm-bar-text">
            {L('跨專案角色有未儲存變更', 'Unsaved cross-project role changes')}
          </span>
          <span className="grow" />
          <button type="button" className="btn small" onClick={() => setCrossDraft({})}>
            {L('復原', 'Undo')}
          </button>
          <button type="button" className="btn primary" disabled={saving} onClick={() => void saveCross()}>
            {saving ? t('儲存中…') : L('儲存', 'Save')}
          </button>
        </div>
      )}

      {canManageAccounts && (disabledQ.data?.items?.length ?? 0) > 0 && (
        <div className="pm-card pm-pad stack">
          <strong>{L('已停用的帳號', 'Disabled accounts')}</strong>
          {disabledQ.data!.items.map(d => (
            <div key={d.participantId} className="settings-detail">
              <b>{d.name}</b>
              <button type="button" className="btn small" onClick={() => void restorePerson(d)}>
                {L('恢復', 'Restore')}
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="pm-card adm-rescue" id="adm-rescue">
        <div className="pm-card-head">
          <strong>
            {L('救援指令（管理員自己登不進來時）', 'Rescue command (when admin is locked out)')}
          </strong>
        </div>
        <p className="small">
          {L(
            '管理員自己完全登不進來時，請有主機權限的人在程式資料夾執行：',
            'If the admin is completely locked out, run this on the server:',
          )}
        </p>
        <pre className="adm-cmd">
          <code>APP_URL=https://your-domain npm run admin-rescue</code>
        </pre>
        <p className="muted small">
          {L(
            '連結只能使用一次，15 分鐘內有效。只在這台主機上用 http://localhost:3000 開啟時，改用下方指令。若有設定 DATABASE_URL，沿用同一個 PostgreSQL 連線設定。',
            'The link works once and expires in 15 minutes. If you only open the site on this machine at http://localhost:3000, use the command below. If DATABASE_URL is set, it uses that PostgreSQL connection.',
          )}
        </p>
        <pre className="adm-cmd">
          <code>npm run admin-rescue -- --local</code>
        </pre>
      </div>
    </div>
  );
}
