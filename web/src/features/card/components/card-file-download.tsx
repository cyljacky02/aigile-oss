import { useRef, useState, type ReactNode } from 'react';
import { AttachmentDownloadError, downloadAttachment } from '../../../shared/attachments/download';
import { L } from '../../../shared/i18n';
import './card-file-download.css';

type DownloadState = { kind: 'idle' | 'preparing' | 'sent' } | { kind: 'failed'; status?: number };

export function CardFileDownload({
  docId,
  name,
  url,
  metadata,
}: {
  docId: string;
  name: string;
  url: string;
  metadata?: ReactNode;
}) {
  const [state, setState] = useState<DownloadState>({ kind: 'idle' });
  const inFlight = useRef(false);
  const labels = {
    idle: L('下載', 'Download'),
    preparing: L('準備中…', 'Preparing…'),
    sent: L('重新下載', 'Download again'),
    failed: L('重試', 'Retry'),
  };
  const label = labels[state.kind];
  let message = '';
  if (state.kind === 'preparing') message = L('準備中…', 'Preparing…');
  if (state.kind === 'sent')
    message = L('已交給瀏覽器下載，請看下載列', 'Sent to your browser. Check downloads.');
  if (state.kind === 'failed') {
    const status = state.status;
    message = status
      ? L(`無法下載檔案（${status}），請再試一次`, `Could not download the file (${status}). Try again.`)
      : L('網路連線中斷，連上後再按重試', 'The connection dropped. Retry once connected.');
  }

  async function download() {
    if (inFlight.current) return;
    inFlight.current = true;
    setState({ kind: 'preparing' });
    try {
      await downloadAttachment(url, name);
      setState({ kind: 'sent' });
    } catch (error) {
      setState({
        kind: 'failed',
        status: error instanceof AttachmentDownloadError ? error.status : undefined,
      });
    } finally {
      inFlight.current = false;
    }
  }

  return (
    <div className="card-file-row card-download-row" data-state={state.kind}>
      <div className="card-download-info">
        <span aria-hidden="true">📎</span>
        <b data-nt="">{name}</b>
        {metadata}
        <span className="card-download-status" role="status" aria-atomic="true">
          {message && <span className="sr-only">{name} </span>}
          {state.kind === 'sent' && <span aria-hidden="true">✓ </span>}
          {state.kind === 'failed' && <span aria-hidden="true">⚠ </span>}
          {message}
        </span>
      </div>
      <button
        type="button"
        className={`btn small${state.kind === 'failed' ? ' primary' : ''}`}
        data-card-download={docId}
        aria-label={`${label} ${name}`}
        aria-disabled={state.kind === 'preparing'}
        onClick={() => void download()}
      >
        {label}
      </button>
    </div>
  );
}
