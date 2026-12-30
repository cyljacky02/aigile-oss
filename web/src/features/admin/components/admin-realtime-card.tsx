import { useQuery } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { L } from '../../../shared/i18n';
import { useLiveStatus } from '../../../shared/live';
import { POLL_BACKGROUND_MS, POLL_FOREGROUND_MS } from '../../../shared/live/logic';

interface RealtimeStatus {
  mode: 'sse' | 'polling';
  lastEventAt: string | null;
}

function eventTime(at: string | undefined, now: number) {
  if (!at) return L('尚未送出', 'None sent yet');
  const time = new Date(at);
  const clock = time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  const seconds = Math.max(0, Math.floor((now - time.getTime()) / 1000));
  return seconds < 2
    ? L(`${clock} （剛剛）`, `${clock} (just now)`)
    : L(`${clock} （${seconds} 秒前）`, `${clock} (${seconds}s ago)`);
}

export function AdminRealtimeCard() {
  const live = useLiveStatus();
  const query = useQuery({
    queryKey: ['admin', 'realtime'],
    queryFn: () => api<RealtimeStatus>('/api/admin/realtime'),
    refetchInterval: 10_000,
  });
  const status = query.data;
  const label = status?.mode === 'sse' ? 'SSE' : L('輪詢', 'Polling');
  const at =
    status?.mode === 'sse'
      ? ([status.lastEventAt, live.lastEventAt].filter(Boolean).sort().at(-1) ?? undefined)
      : (status?.lastEventAt ?? undefined);
  const foreground = POLL_FOREGROUND_MS / 1000;
  const background = POLL_BACKGROUND_MS / 1000;
  const interval =
    status?.mode === 'sse' && live.sseConnected
      ? L(
          `${background} 秒（即時通道連線中，斷線後前景改為 ${foreground} 秒）`,
          `${background}s while connected (falls back to ${foreground}s in the foreground)`,
        )
      : L(
          `前景 ${foreground} 秒／背景 ${background} 秒`,
          `${foreground}s foreground / ${background}s background`,
        );

  return (
    <section className="pm-card adm-rt-card">
      <div className="pm-card-head">
        <strong>{L('即時通道', 'Realtime channel')}</strong>
        <span className="grow" />
        <button
          type="button"
          className="btn small"
          data-adm-rt-reload=""
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          {L('重新整理', 'Refresh')}
        </button>
      </div>
      {query.error ? (
        <p className="error pm-pad">{query.error.message}</p>
      ) : !status ? (
        <p className="muted pm-pad">{L('載入中…', 'Loading?')}</p>
      ) : (
        <>
          <div className="adm-row">
            <div className="adm-rt">
              <span className="muted">{L('目前通道', 'Current channel')} </span>
              <b>{label}</b>
            </div>
          </div>
          {status.mode !== 'polling' && (
            <div className="adm-row">
              <div className="adm-rt">
                <span className="muted">{L('最後一次送出即時事件', 'Last realtime event sent')} </span>
                <b>{eventTime(at, Math.max(query.dataUpdatedAt, Date.parse(at ?? '') || 0))}</b>
              </div>
            </div>
          )}
          <div className="adm-row">
            <div className="adm-rt">
              <span className="muted">{L('輪詢間隔', 'Polling interval')} </span>
              <b>{interval}</b>
            </div>
          </div>
          <p className="muted small pm-note">
            {status.mode === 'polling'
              ? L(
                  `新訊息前景最多等 ${foreground} 秒。`,
                  `New messages can take up to ${foreground} seconds in the foreground.`,
                )
              : L('新訊息約 1 秒內出現。', 'New messages show up within about 1 second.')}
          </p>
        </>
      )}
    </section>
  );
}
