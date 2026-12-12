import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { useProjects } from '../../../shared/api/queries';
import type { Health } from '../../../shared/api/types';
import { useRoleTemplates } from '../../settings';
import { L, t } from '../../../shared/i18n';
import { copyText } from '../../../shared/ui/copy';
import { Modal } from '../../../shared/ui/modal';
import { Select } from '../../../shared/ui/select';
import { toast } from '../../../shared/ui/toast';
import { QrCode } from '../../../shared/ui/qr-code';
import type { InviteItem } from '../types';

export interface InviteOut {
  url: string;
  invite: InviteItem;
}

const invTtls = (): [string, string][] => [
  ['15m', L('15 分鐘', '15 minutes')],
  ['1h', L('1 小時', '1 hour')],
  ['24h', L('24 小時（預設）', '24 hours (default)')],
  ['7d', L('7 天', '7 days')],
];

const INV_RISK = L(
  '7 天連結在過期前任何人拿到都能用；建議優先用 24 小時，並避免貼在公開群組。',
  'A 7-day link works for anyone who obtains it until it expires; prefer 24 hours and do not post in public channels.',
);

const ACCESS: Record<string, [string, string]> = {
  admin: ['管理員', 'Admin'],
  member: ['成員', 'Member'],
  viewer: ['唯讀', 'Viewer'],
  none: ['無', 'None'],
};

/** 清單上每個專案：名稱 · 專案權限 · 角色職稱（重設登入不寫權限） */
function inviteProjects(iv: InviteItem, projName: (id: string) => string) {
  const text = iv.projects.map(pj => {
    const access =
      iv.presets?.find(p => p.project === pj)?.role || (iv.readOnly?.includes(pj) ? 'viewer' : 'member');
    const label = iv.kind === 'reset' ? '' : ACCESS[access] ? L(...ACCESS[access]) : access;
    return [projName(pj), label, iv.roles?.[pj] || (!iv.roles ? iv.role : '')].filter(Boolean).join(' · ');
  });
  return text.join('、') || (iv.kind === 'reset' ? '—' : L('還沒有專案', 'No projects yet'));
}

function formatCountdown(ms: number) {
  if (ms <= 0) return L('已過期', 'Expired');
  const mins = Math.floor(ms / 60000);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  const s = Math.floor((ms % 60000) / 1000);
  return h > 0 ? `${h}h ${m}m` : `${m}m ${s}s`;
}

export function InviteLinkModal({ initial, onClose }: { initial: InviteOut; onClose: () => void }) {
  const qc = useQueryClient();
  const projQ = useProjects();
  const projects = projQ.data?.items ?? [];
  const [data, setData] = useState(initial);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);

  const iv = data.invite;
  const reset = iv.kind === 'reset';
  const expired = Date.parse(iv.expiresAt) - now <= 0;

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const projName = (id: string) => projects.find(p => p.id === id)?.name ?? id;

  async function regen() {
    setBusy(true);
    try {
      const out = await api<InviteOut>(`/api/invites/${encodeURIComponent(iv.id)}/regenerate`, {
        method: 'POST',
        body: {},
      });
      setData(out);
      await qc.invalidateQueries({ queryKey: ['admin', 'invites'] });
      toast(L('已重新產生連結', 'Link regenerated'));
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    setBusy(true);
    try {
      await api(`/api/invites/${encodeURIComponent(iv.id)}/cancel`, { method: 'POST', body: {} });
      await qc.invalidateQueries({ queryKey: ['admin', 'invites'] });
      toast(L('已作廢邀請', 'Invite revoked'));
      onClose();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      onClose={onClose}
      title={reset ? L(`重設登入：${iv.name}`, `Reset sign-in: ${iv.name}`) : L('邀請連結', 'Invite link')}
      size="narrow"
    >
      <div className="stack">
        <p>
          {reset
            ? L(
                `已登出 ${iv.name} 的所有裝置、舊登入碼已作廢、帳號密碼已清掉。把這個連結傳給他，打開就能重新登入。`,
                `Signed out all devices for ${iv.name}. Send this link so they can sign in again.`,
              )
            : L(
                `把連結傳給 ${iv.name}${iv.role ? `（${iv.role}）` : ''}，對方打開確認名字就能加入。`,
                `Send this link to ${iv.name} so they can join.`,
              )}
        </p>
        <p className="muted small">
          {L('專案：', 'Projects: ')}
          {iv.projects.length ? iv.projects.map(projName).join('、') : L('還沒有', 'None yet')} ·{' '}
          {L('只能用一次', 'Single use')}
        </p>
        <div className="copy-row">
          <code id="inv-url" className={`val inv-url${expired ? ' expired' : ''}`}>
            {data.url}
          </code>
          <button
            type="button"
            className="btn small"
            onClick={() =>
              void copyText(data.url).then(ok =>
                toast(ok ? L('已複製', 'Copied') : L('複製失敗', 'Copy failed')),
              )
            }
          >
            {L('複製', 'Copy')}
          </button>
        </div>
        <QrCode
          text={data.url}
          size={200}
          fallback={
            <p className="muted small">
              {L(
                'QR Code 元件載入失敗（可能離線），請改用「複製」。',
                'Could not load the QR Code component (maybe offline); use "Copy" instead.',
              )}
            </p>
          }
        />
        <p className="inv-count">
          {expired ? (
            <b className="bad">{L('已過期', 'Expired')}</b>
          ) : (
            <span>
              {L('剩 ', 'Expires in ')}
              <b>{formatCountdown(Date.parse(iv.expiresAt) - now)}</b>
            </span>
          )}
        </p>
        <div className="row inv-acts">
          <button type="button" className="btn" disabled={busy} onClick={() => void regen()}>
            {expired ? L('重發', 'Resend') : L('重新產生', 'Regenerate')}
          </button>
          <button type="button" className="btn danger-outline" disabled={busy} onClick={() => void cancel()}>
            {L('作廢', 'Revoke')}
          </button>
        </div>
        {iv.ttl === '7d' && <p className="inv-ttl-warn">⚠ {INV_RISK}</p>}
      </div>
    </Modal>
  );
}

export function AdminInviteModal({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (out: InviteOut) => void;
}) {
  const qc = useQueryClient();
  const projQ = useProjects();
  const healthQ = useQuery({
    queryKey: keys.health(),
    queryFn: () => api<Health>('/api/health'),
  });
  const rolesQ = useRoleTemplates();
  const projects = (projQ.data?.items ?? []).filter(p => !p.archived);
  const roleItems = (rolesQ.data?.items ?? []).filter(r => !r.project && r.key !== 'custom');

  const [name, setName] = useState('');
  const [dirLogin, setDirLogin] = useState('');
  const [ttl, setTtl] = useState('24h');
  const [selected, setSelected] = useState<Record<string, { access: string; title: string }>>({});
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setSaving(true);
    try {
      const presets = Object.entries(selected).map(([project, cfg]) => ({
        project,
        role: cfg.access,
        title: cfg.title,
      }));
      const out = await api<InviteOut>('/api/invites', {
        method: 'POST',
        body: {
          name: name.trim(),
          projects: presets,
          ...(dirLogin.trim() ? { directoryLogin: dirLogin.trim() } : {}),
          ttl,
        },
      });
      await qc.invalidateQueries({ queryKey: ['admin', 'invites'] });
      onCreated(out);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal onClose={onClose} title={L('＋ 邀請', '+ Invite')} size="narrow">
      <form id="inv-new" className="stack" onSubmit={e => void submit(e)}>
        <label className="field">
          {L('名字', 'Name')}
          <input
            name="name"
            required
            maxLength={40}
            autoComplete="off"
            placeholder={L('例如：王小明', 'e.g. Alex')}
            value={name}
            onChange={e => setName(e.target.value)}
          />
        </label>
        {healthQ.data?.directorySignIn && (
          <label className="field">
            {L('公司收件人帳號（選填）', 'Company recipient login (optional)')}
            <input
              name="directoryLogin"
              maxLength={254}
              autoComplete="off"
              value={dirLogin}
              onChange={e => setDirLogin(e.target.value)}
            />
          </label>
        )}
        <fieldset className="field inv-projs">
          <legend className="field-label">{L('專案與角色', 'Projects & roles')}</legend>
          {projects.map(pj => {
            const cfg = selected[pj.id];
            return (
              <div key={pj.id} className="inv-proj-row">
                <label className="chk">
                  <input
                    type="checkbox"
                    name="projects"
                    value={pj.id}
                    checked={!!cfg}
                    onChange={e =>
                      setSelected(prev => {
                        const next = { ...prev };
                        if (e.target.checked) next[pj.id] = { access: 'member', title: '' };
                        else delete next[pj.id];
                        return next;
                      })
                    }
                  />
                  {pj.name}
                </label>
                {cfg && (
                  <div className="row wrap">
                    <Select
                      label={L('專案角色', 'Project role')}
                      testId={`inv-access-${pj.id}`}
                      value={cfg.access}
                      options={[
                        { value: 'member', label: L('成員', 'Member'), keep: true },
                        { value: 'viewer', label: L('唯讀', 'Viewer'), keep: true },
                        { value: 'admin', label: L('管理員', 'Admin'), keep: true },
                      ]}
                      onChange={v =>
                        setSelected(prev => ({
                          ...prev,
                          [pj.id]: { ...prev[pj.id]!, access: v },
                        }))
                      }
                    />
                    <Select
                      label={L('角色', 'Role')}
                      testId={`inv-role-${pj.id}`}
                      value={cfg.title}
                      options={[
                        { value: '', label: L('未設定', 'Unset'), keep: true },
                        ...roleItems.map(r => ({ value: r.role, label: r.option || r.role, keep: true })),
                      ]}
                      onChange={v =>
                        setSelected(prev => ({
                          ...prev,
                          [pj.id]: { ...prev[pj.id]!, title: v },
                        }))
                      }
                    />
                  </div>
                )}
              </div>
            );
          })}
          <span className="muted small">
            {L(
              '每個專案各自一個角色；不勾＝還沒有專案，之後再指派',
              'One role per project; leave unchecked to assign later.',
            )}
          </span>
        </fieldset>
        <fieldset className="field inv-ttl">
          <legend className="field-label">{L('有效時間', 'Expiration')}</legend>
          <div className="inv-ttl-opts">
            {invTtls().map(([k, label]) => (
              <label key={k} className="chk">
                <input type="radio" name="ttl" value={k} checked={ttl === k} onChange={() => setTtl(k)} />
                {label}
              </label>
            ))}
          </div>
          <span className="muted small">
            {L('只能用一次；對方用掉或你作廢就失效。', 'Single use; expires once used or revoked.')}
          </span>
          {ttl === '7d' && <p className="inv-ttl-warn">⚠ {INV_RISK}</p>}
        </fieldset>
        {error && (
          <p className="error" id="inv-new-err" role="alert">
            {error}
          </p>
        )}
        <div className="row">
          <button type="button" className="btn" onClick={onClose}>
            {t('取消')}
          </button>
          <button type="submit" className="btn primary" disabled={saving}>
            {L('產生邀請連結', 'Create invite link')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function AdminInvitesSection({
  onOpenInvite,
  onShowLink,
}: {
  onOpenInvite: () => void;
  onShowLink: (out: InviteOut) => void;
}) {
  const qc = useQueryClient();
  const projQ = useProjects();
  const projects = projQ.data?.items ?? [];
  const q = useQuery({
    queryKey: ['admin', 'invites'],
    queryFn: () => api<{ items: InviteItem[] }>('/api/invites'),
  });
  const [busyId, setBusyId] = useState<string | null>(null);

  const projName = (id: string) => projects.find(p => p.id === id)?.name ?? id;

  async function regen(id: string) {
    setBusyId(id);
    try {
      const out = await api<InviteOut>(`/api/invites/${encodeURIComponent(id)}/regenerate`, {
        method: 'POST',
        body: {},
      });
      await qc.invalidateQueries({ queryKey: ['admin', 'invites'] });
      onShowLink(out);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusyId(null);
    }
  }

  async function cancel(id: string) {
    setBusyId(id);
    try {
      await api(`/api/invites/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {} });
      await qc.invalidateQueries({ queryKey: ['admin', 'invites'] });
      toast(L('已作廢', 'Revoked'));
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusyId(null);
    }
  }

  if (q.isLoading) return <p className="muted pm-pad">{t('載入中…')}</p>;
  const items = q.data?.items ?? [];

  return (
    <div className="pm-projs">
      <div className="pm-card">
        <div className="pm-card-head">
          <strong>{L('最近 7 天的邀請', 'Invites from the last 7 days')}</strong>
          <span className="muted small">
            {L(
              '連結只能用一次，有效時間在產生時選（預設 24 小時）；過期可以「重發」，不需要就「作廢」',
              'Links are single-use; expired links can be resent.',
            )}
          </span>
          <span className="grow" />
          <button
            type="button"
            className="btn small"
            onClick={() => void qc.invalidateQueries({ queryKey: ['admin', 'invites'] })}
          >
            {L('重新整理', 'Refresh')}
          </button>
          <button type="button" className="btn primary small" data-pm-invite="" onClick={onOpenInvite}>
            {L('＋ 邀請新的人', '+ Invite someone')}
          </button>
        </div>
        {items.length ? (
          <table className="pm-table pm-itable">
            <caption className="sr-only">{L('邀請列表', 'Invitations')}</caption>
            <thead>
              <tr>
                <th scope="col">{L('名字', 'Name')}</th>
                <th scope="col" className="c-proj">
                  {L('專案與角色', 'Projects & roles')}
                </th>
                <th scope="col" className="c-st">
                  {L('狀態', 'Status')}
                </th>
                <th scope="col" className="c-iact">
                  <span className="sr-only">{L('動作', 'Actions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map(iv => {
                const statusColor = iv.status === '有效' ? 'green' : iv.status === '已使用' ? 'blue' : 'grey';
                const projText = inviteProjects(iv, projName);
                return (
                  <tr key={iv.id} className="pm-irow">
                    <td className="c-name">
                      <b>{iv.name}</b>
                      {iv.kind === 'reset' && (
                        <span className="pill-tag yellow">{L('重設登入', 'Reset login')}</span>
                      )}
                    </td>
                    <td className="c-proj">{projText}</td>
                    <td className="c-st">
                      <span className={`inv-st ${statusColor}`}>{iv.status}</span>
                    </td>
                    <td className="c-iact">
                      {iv.status === '有效' ? (
                        <>
                          <button
                            type="button"
                            className="btn small"
                            disabled={busyId === iv.id}
                            onClick={() => void regen(iv.id)}
                          >
                            {L('重新產生', 'Regenerate')}
                          </button>
                          <button
                            type="button"
                            className="btn small"
                            disabled={busyId === iv.id}
                            onClick={() => void cancel(iv.id)}
                          >
                            {L('作廢', 'Revoke')}
                          </button>
                        </>
                      ) : iv.status === '已使用' ? null : (
                        <button
                          type="button"
                          className="btn small primary"
                          disabled={busyId === iv.id}
                          onClick={() => void regen(iv.id)}
                        >
                          {L('重發', 'Resend')}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : (
          <p className="muted small pm-pad">
            {L('最近 7 天沒有邀請。按「＋ 邀請新的人」邀請新成員。', 'No invites in the last 7 days.')}
          </p>
        )}
      </div>
    </div>
  );
}
