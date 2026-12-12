import { AdminRealtimeCard } from './admin-realtime-card';
import { AttachmentRetentionSettings } from './attachment-retention-settings';
import { BackupExportCard } from './admin-backup';
import { RestoreCard } from './admin-restore';
import { UpdateCard } from './admin-update';
import { PlatformRecoverySettings } from './platform-recovery-settings';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { useProjects } from '../../../shared/api/queries';
import { formatDateTime, L, lang, t } from '../../../shared/i18n';
import { confirmDialog } from '../../../shared/ui/confirm';
import { Select } from '../../../shared/ui/select';
import { toast } from '../../../shared/ui/toast';

interface AuditFileItem {
  at: string;
  action: string;
  actor: { name?: string; participantId?: string; memberType?: string };
  name?: string;
  size?: number | null;
  sha256?: string;
  declared?: boolean | null;
  detail?: string;
}

interface FileTtlRes {
  hours: number;
  defaultHours: number;
  choices: number[];
  log?: Array<{ at: string; text?: string; by?: string; byName?: string; from?: number; to?: number }>;
}

interface DemoStatusRes {
  loaded?: boolean;
  projectName?: string;
}

function fmtBytes(n: number) {
  if (!n) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

export function AdminAuditSection({
  onOpenManagementAudit,
  onOpenRecovery,
  onOpenDeletePolicy,
}: {
  onOpenManagementAudit: () => void;
  onOpenRecovery: () => void;
  onOpenDeletePolicy: () => void;
}) {
  const qc = useQueryClient();
  const projQ = useProjects();
  const firstProj = projQ.data?.items[0]?.id;

  const q = useQuery({
    queryKey: ['admin', 'audit-bundle', firstProj],
    queryFn: async () => {
      const [a, f, d, ttl] = await Promise.all([
        api<{ items: AuditFileItem[] }>('/api/files/audit?limit=200'),
        api<{ enabled: boolean; usedBytes: number; limitBytes: number }>('/api/files').catch(() => null),
        firstProj
          ? api<{ enabled: boolean; usedBytes: number; limitBytes: number }>(
              `/api/projects/${encodeURIComponent(firstProj)}/docs?limit=1`,
            ).catch(() => null)
          : null,
        api<FileTtlRes>('/api/file-ttl').catch(() => null),
      ]);
      return { a, f, d, ttl };
    },
  });

  const [ttlOverride, setTtlOverride] = useState<string | null>(null);
  const [savingTtl, setSavingTtl] = useState(false);

  if (q.isLoading) return <p className="muted pm-pad">{t('載入中…')}</p>;
  if (q.error) return <p className="error pm-pad">{(q.error as Error).message}</p>;

  const { a, f, d, ttl } = q.data!;
  const ttlVal = ttlOverride ?? (ttl ? String(ttl.hours) : '24');

  async function saveTtl() {
    setSavingTtl(true);
    try {
      await api('/api/file-ttl', { method: 'PUT', body: { hours: Number(ttlVal) } });
      await qc.invalidateQueries({ queryKey: ['admin', 'audit-bundle'] });
      toast(L('已儲存', 'Saved'));
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setSavingTtl(false);
    }
  }

  return (
    <div className="pm-projs stack">
      <div className="pm-card adm-store">
        <div className="pm-card-head">
          <strong>{L('儲存空間', 'Storage')}</strong>
        </div>
        {d && (
          <div className="adm-row">
            <span className="adm-rico" aria-hidden="true">
              🗄️
            </span>
            <div className="adm-rt">
              <b>
                {L('專案文件區', 'Project docs')}:{' '}
                {d.enabled ? L('已開通', 'Enabled') : L('未開通', 'Not enabled')}
              </b>
              <span className="muted small">
                {d.enabled
                  ? `${fmtBytes(d.usedBytes)} / ${fmtBytes(d.limitBytes)}`
                  : L('開通前不能上傳專案文件', 'Enable storage before uploading docs')}
              </span>
            </div>
          </div>
        )}
        {f && (
          <div className="adm-row">
            <span className="adm-rico" aria-hidden="true">
              📎
            </span>
            <div className="adm-rt">
              <b>
                {L('訊息附件', 'Message attachments')}:{' '}
                {f.enabled ? L('已開通', 'Enabled') : L('未開通', 'Not enabled')}
              </b>
              <span className="muted small">
                {f.enabled
                  ? `${fmtBytes(f.usedBytes)} / ${fmtBytes(f.limitBytes)}`
                  : L('開通前不能上傳訊息附件', 'Enable storage before uploading attachments')}{' '}
                ·{' '}
                {L(
                  `上傳 ${ttl?.hours ?? 24} 小時後自動刪除`,
                  `Auto-deleted ${ttl?.hours ?? 24}h after upload`,
                )}
              </span>
            </div>
          </div>
        )}
      </div>

      {ttl && (
        <div className="pm-card adm-ttl stack">
          <div className="pm-setrow">
            <label htmlFor="adm-ttl" className="field-label">
              {L('訊息附件保存時間', 'Attachment retention')}
            </label>
            <select
              id="adm-ttl"
              className="ui-sel-native"
              hidden
              value={ttlVal}
              onChange={e => setTtlOverride(e.target.value)}
            >
              {ttl.choices.map(h => (
                <option key={h} value={String(h)}>
                  {h}h
                </option>
              ))}
            </select>
            <Select
              label={L('訊息附件保存時間', 'Attachment retention')}
              value={ttlVal}
              options={ttl.choices.map(h => ({ value: String(h), label: `${h}h`, keep: true }))}
              onChange={setTtlOverride}
            />
            <button
              type="button"
              className="btn small primary"
              data-pp="filettl"
              disabled={savingTtl}
              onClick={() => void saveTtl()}
            >
              {t('儲存')}
            </button>
          </div>
          <div className="stack" data-retention-pair="">
            <AttachmentRetentionSettings platform />
            <AttachmentRetentionSettings />
          </div>
          <p className="muted small">
            {L(
              '只影響之後上傳的訊息附件。已上傳的附件沿用原有期限，專案文件和知識庫不會因這項設定自動刪除。',
              'Only affects future message attachments. Existing attachments keep their original expiry. Project documents and the knowledge base are unaffected.',
            )}
          </p>
          {ttl.log && ttl.log.length > 0 && (
            <details className="ui-fold adm-ttl-log">
              <summary>{L('異動紀錄', 'Change log')}</summary>
              <ul className="docs-log">
                {ttl.log.map((x, idx) => (
                  <li key={idx}>
                    {formatDateTime(x.at)}{' '}
                    {x.text ||
                      L(
                        `${x.byName || x.by || ''} 把保存時間從 ${x.from ?? 24} 小時 改成 ${x.to} 小時`,
                        `${x.byName || x.by || ''} changed retention from ${x.from ?? 24}h to ${x.to}h`,
                      )}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}

      <div className="pm-card pm-pad">
        <div className="row wrap">
          <button type="button" className="btn" data-management-audit="" onClick={onOpenManagementAudit}>
            {L('管理稽核', 'Management audit')}
          </button>
          <button type="button" className="btn" data-recovery-center onClick={onOpenRecovery}>
            {L('復原區', 'Recovery')}
          </button>
          <button type="button" className="btn" data-recovery-policy onClick={onOpenDeletePolicy}>
            {L('復原期限設定', 'Recovery settings')}
          </button>
        </div>
      </div>

      <div className="pm-card adm-audit">
        <div className="pm-card-head">
          <strong>{L('全站稽核紀錄', 'Site-wide file audit log')}</strong>
          <span className="grow" />
          <button
            type="button"
            className="btn small"
            onClick={() => void qc.invalidateQueries({ queryKey: ['admin', 'audit-bundle'] })}
          >
            {L('重新整理', 'Refresh')}
          </button>
        </div>
        {a.items.length ? (
          <div className="table-scroll">
            <table className="audit-table">
              <caption className="sr-only">{L('全站稽核紀錄', 'Site-wide file audit log')}</caption>
              <thead>
                <tr>
                  <th scope="col">{L('時間', 'Time')}</th>
                  <th scope="col">{L('動作', 'Action')}</th>
                  <th scope="col">{L('操作者', 'Actor')}</th>
                  <th scope="col">{L('檔名', 'File')}</th>
                  <th scope="col">{L('大小', 'Size')}</th>
                  <th scope="col">SHA-256</th>
                </tr>
              </thead>
              <tbody>
                {a.items.map((x, idx) => (
                  <tr key={idx}>
                    <td>{formatDateTime(x.at)}</td>
                    <td>{x.action}</td>
                    <td>{x.actor.name || x.actor.participantId || ''}</td>
                    <td>{x.name || ''}</td>
                    <td>{x.size == null ? '' : fmtBytes(x.size)}</td>
                    <td>{x.sha256 ? `${x.sha256.slice(0, 12)}…` : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted small pm-pad">{L('沒有紀錄。', 'No records.')}</p>
        )}
      </div>
    </div>
  );
}

export function AdminSystemSection({ platform = false }: { platform?: boolean }) {
  const qc = useQueryClient();
  const demoQ = useQuery({
    queryKey: ['admin', 'demo-status'],
    queryFn: () => api<DemoStatusRes>('/api/admin/demo'),
  });
  const [busy, setBusy] = useState(false);

  async function toggleDemo() {
    setBusy(true);
    try {
      if (demoQ.data?.loaded) {
        const ok = await confirmDialog({
          title: L('清除示範資料？', 'Clear demo data?'),
          confirmText: L('清除', 'Clear'),
          danger: true,
        });
        if (!ok) {
          setBusy(false);
          return;
        }
        await api('/api/admin/demo', { method: 'DELETE' });
        toast(L('已清除示範資料', 'Demo data cleared'));
      } else {
        // 英文介面載英文示範
        await api('/api/admin/demo', { method: 'POST', body: { lang: lang() } });
        toast(L('已載入示範資料', 'Demo data loaded'));
      }
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['admin', 'demo-status'] }),
        qc.invalidateQueries({ queryKey: keys.projects() }),
      ]);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="pm-projs stack">
      {platform && (
        <section className="pm-card pm-pad">
          <strong>{L('平台預設與設定', 'Platform defaults')}</strong>
          <p className="muted small">
            {L('目前工作區已連接平台系統設定。', 'Connected to platform system settings.')}
          </p>
          <AttachmentRetentionSettings platform />
        </section>
      )}

      {platform && <PlatformRecoverySettings />}

      <UpdateCard />
      {!platform && <AdminRealtimeCard />}

      <div className="pm-card pm-pad stack">
        <strong>{L('示範資料', 'Demo data')}</strong>
        <p className="muted small">
          {demoQ.data?.loaded
            ? L(
                `已載入示範專案「${demoQ.data.projectName || 'Demo'}」`,
                `Demo project "${demoQ.data.projectName || 'Demo'}" is loaded.`,
              )
            : L(
                '建立虛構的示範專案，包含不同狀態的卡片、人類與 AI 的對話，以及一張等你決定的決策卡。看完可以清除。',
                'Create a fictional project with cards in different states, a conversation between humans and AIs, and a decision card waiting for you. You can clear it afterward.',
              )}
        </p>
        <div>
          <button
            type="button"
            className="btn small"
            data-demo={demoQ.data?.loaded ? 'clear' : 'load'}
            disabled={busy || demoQ.isLoading}
            onClick={() => void toggleDemo()}
          >
            {demoQ.data?.loaded ? L('清除示範資料', 'Clear demo data') : L('載入示範資料', 'Load demo data')}
          </button>
        </div>
      </div>

      <BackupExportCard />

      <RestoreCard />
    </div>
  );
}
