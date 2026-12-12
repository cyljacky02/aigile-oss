import { createPortal } from 'react-dom';
import { ImageLink } from '../../../shared/attachments/image-link';
import { downloadAttachment } from '../../../shared/attachments/download';
import { ttlLabel } from '../../../shared/ui/file-ttl';
import { FilesChevron } from './files-chevron';
import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { getToken } from '../../../shared/auth/session';
import { workspaceId } from '../../../shared/auth/store';
import { formatDateTime, L, t } from '../../../shared/i18n';
import { confirmDialog } from '../../../shared/ui/confirm';
import { toast } from '../../../shared/ui/toast';
import { fmtBytes } from '../logic';

interface AttachmentItem {
  fileId: string;
  name: string;
  ext: string;
  size: number;
  project: string;
  createdAt: string;
  expiresAt: string;
  uploader?: { participantId?: string; name?: string; memberType?: string };
}

interface FilesRes {
  enabled: boolean;
  usedBytes: number;
  limitBytes: number;
  ttlHours?: number;
  items: AttachmentItem[];
}

interface AuditItem {
  at: string;
  action: string;
  actor: { name?: string; participantId?: string };
  name?: string;
  size?: number | null;
}

export function AttachmentsTab({
  projectId,
  meId,
  defaultTtlHours,
  isAdmin,
  onGoAdminAudit,
}: {
  projectId: string | null;
  meId: string;
  defaultTtlHours?: number;
  isAdmin: boolean;
  onGoAdminAudit?: () => void;
}) {
  const qc = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [auditOpen, setAuditOpen] = useState(false);

  const q = useQuery({
    queryKey: ['files', 'attachments'],
    queryFn: () => api<FilesRes>('/api/files'),
  });

  const auditQ = useQuery({
    queryKey: ['files', 'audit-mine'],
    queryFn: () => api<{ items: AuditItem[] }>('/api/files/audit?limit=200&scope=mine'),
    enabled: auditOpen,
  });

  async function uploadFiles(files: File[]) {
    const token = getToken();
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    // 伺服器只認 X-Aigile-Workspace；送別的名字會落回自己的主工作區
    if (workspaceId && workspaceId !== 'default') headers['X-Aigile-Workspace'] = workspaceId;

    for (const f of files) {
      try {
        const params = new URLSearchParams({ name: f.name });
        if (projectId) params.set('project', projectId);
        const res = await fetch(`/api/files?${params.toString()}`, {
          method: 'POST',
          headers,
          body: f,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
      } catch (err) {
        toast((err as Error).message);
      }
    }
    await qc.invalidateQueries({ queryKey: ['files', 'attachments'] });
    toast(L('上傳完成', 'Upload complete'));
  }

  async function removeFile(f: AttachmentItem) {
    const ok = await confirmDialog({
      title: L(`刪除「${f.name}」？`, `Delete "${f.name}"?`),
      confirmText: t('刪除'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/files/${encodeURIComponent(f.fileId)}`, { method: 'DELETE' });
      await qc.invalidateQueries({ queryKey: ['files', 'attachments'] });
      toast(L('已刪除', 'Deleted'));
    } catch (err) {
      toast((err as Error).message);
    }
  }

  if (q.isLoading) return <p className="muted">{t('載入中…')}</p>;
  if (q.error) return <p className="error">{(q.error as Error).message}</p>;

  const d = q.data!;
  const items = projectId ? d.items.filter(f => f.project === projectId) : d.items;
  const pct = d.limitBytes ? Math.min(100, (d.usedBytes / d.limitBytes) * 100) : 0;

  const ttl = ttlLabel(d.ttlHours ?? defaultTtlHours);
  const topActions = !projectId ? document.getElementById('tb-act') : null;
  const upload = (desktop: boolean) => (
    <button
      type="button"
      className={desktop ? 'btn primary' : 'btn small'}
      onClick={() => fileInputRef.current?.click()}
    >
      {t('上傳')}
    </button>
  );

  return (
    <div id="files-list" className="stack">
      {topActions && createPortal(<div className="files-desktop-tools">{upload(true)}</div>, topActions)}
      <div className="files-mobile-tools row">
        <span className="muted small" data-file-ttl="sub">
          {L(`上傳 ${ttl}後自動刪除`, `Deleted automatically ${ttl} after upload`)}
        </span>
        {upload(false)}
      </div>
      <p className="muted small">
        {t('只接受 pdf、docx、xlsx、pptx、md、txt、png、jpg，單檔 2 MB 以內，禁止客戶個資。')}
        <br />
        <span className="files-ttl-note" data-file-ttl="note">
          {t(
            '保存時間由管理員設定，目前上傳 {0}後自動刪除；設定改了只影響之後上傳的檔，已上傳的照各自顯示的時間刪除。',
            { 0: ttl },
          )}
        </span>
      </p>
      <input
        id="att-file-input"
        ref={fileInputRef}
        type="file"
        multiple
        accept=".pdf,.docx,.xlsx,.pptx,.md,.txt,.png,.jpg,.jpeg"
        hidden
        onChange={e => {
          const files = [...(e.target.files ?? [])];
          e.target.value = '';
          if (files.length) void uploadFiles(files);
        }}
      />
      <div className="usage">
        <div className="usage-bar">
          <span style={{ width: `${pct.toFixed(1)}%` }} />
        </div>
        <span className="muted small">
          {L('已用', 'Used')} {fmtBytes(d.usedBytes)} / {fmtBytes(d.limitBytes)}
        </span>
      </div>
      <div className="file-list">
        {items.length ? (
          items.map(f => (
            <div key={f.fileId} className="file-row">
              <div className="file-info">
                <b className="file-name">
                  {/^(png|jpe?g|webp)$/i.test(f.ext) ? (
                    <ImageLink
                      src={`/api/files/${encodeURIComponent(f.fileId)}`}
                      name={f.name}
                      thumbnail={false}
                    >
                      {f.name}
                    </ImageLink>
                  ) : (
                    f.name
                  )}
                </b>
                <span className="muted small">
                  {fmtBytes(f.size)} · {f.uploader?.name || '?'} · {formatDateTime(f.createdAt)}
                </span>
              </div>
              <a
                className="btn small"
                href={`/api/files/${encodeURIComponent(f.fileId)}`}
                download={f.name}
                onClick={e => {
                  e.preventDefault();
                  void downloadAttachment(`/api/files/${encodeURIComponent(f.fileId)}`, f.name).catch(() =>
                    toast(L('下載失敗', 'Download failed')),
                  );
                }}
              >
                {L('下載', 'Download')}
              </a>
              {(isAdmin || f.uploader?.participantId === meId) && (
                <button type="button" className="btn small danger-outline" onClick={() => void removeFile(f)}>
                  {t('刪除')}
                </button>
              )}
            </div>
          ))
        ) : (
          <p className="muted">{t('目前沒有文件。按右上角「上傳」或輸入框旁的附件鈕。')}</p>
        )}
      </div>

      <details
        className="ui-fold audit"
        open={auditOpen}
        onToggle={e => setAuditOpen((e.target as HTMLDetailsElement).open)}
      >
        <summary>
          <FilesChevron />
          {t('稽核紀錄')}
        </summary>
        <div className="stack">
          <p className="muted small">
            {L(
              '只顯示你所屬專案的檔案紀錄與你自己的操作；',
              'Shows only file records from your projects and your own actions. ',
            )}
            {isAdmin && onGoAdminAudit ? (
              <button type="button" className="link small" onClick={onGoAdminAudit}>
                {L('全站稽核在管理員設定 ›', 'The full audit log is in Admin settings ›')}
              </button>
            ) : (
              L('全站稽核限群組管理員。', 'The full audit log is admin-only.')
            )}
          </p>
          {auditQ.isLoading ? (
            <p className="muted small">{t('載入中…')}</p>
          ) : auditQ.data?.items.length ? (
            <div className="table-scroll">
              <table className="audit-table">
                <caption className="sr-only">{t('稽核紀錄')}</caption>
                <thead>
                  <tr>
                    <th scope="col">{L('時間', 'Time')}</th>
                    <th scope="col">{L('動作', 'Action')}</th>
                    <th scope="col">{L('操作者', 'Actor')}</th>
                    <th scope="col">{L('檔名', 'File')}</th>
                  </tr>
                </thead>
                <tbody>
                  {auditQ.data.items.map((x, idx) => (
                    <tr key={idx}>
                      <td>{formatDateTime(x.at)}</td>
                      <td>{x.action}</td>
                      <td>{x.actor.name || x.actor.participantId || ''}</td>
                      <td>{x.name || ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="muted small">{L('沒有紀錄。', 'No records.')}</p>
          )}
        </div>
      </details>
    </div>
  );
}
