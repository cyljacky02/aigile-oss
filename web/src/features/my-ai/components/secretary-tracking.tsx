import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { t } from '../../../shared/i18n';
import type { MyProjects } from '../../../shared/permissions/projects';

type Surface = 'work' | 'dot' | 'unknown';
interface Subscription {
  id: string;
  surface: Surface;
  projects: string[];
  state: 'active' | 'expired' | 'ended';
  endReason: string | null;
  startedAt: string;
  renewedAt: string;
  refreshBefore: string;
  lastSentAt: string | null;
  lastStatus: number | null;
}
interface Alert {
  alertId: string;
  project: string;
  cardId: string;
  state: 'pending' | 'failed' | 'delivered' | 'processed' | 'resolved' | 'stopped';
  blockedSince: string;
  acceptedAt: string | null;
  readAt: string | null;
  resolvedAt: string | null;
  task: {
    state: 'pending' | 'in_progress' | 'awaiting_owner' | 'completed' | 'failed';
    surface: Surface | null;
  };
  surfaces: {
    subscriptionId: string;
    surface: Surface;
    delivery: 'pending' | 'sending' | 'notified' | 'failed';
    readAt: string | null;
  }[];
}
interface Tracking {
  query: { available: boolean; verifiedAt: string | null };
  tracking: { available: boolean; active: number; paused: boolean };
  subscriptions: Subscription[];
  alerts: Alert[];
}

const subState = {
  active: '追蹤中',
  expired: '已過期，等待 ChatGPT 續期',
  ended: '已停止',
};
const endReasons: Record<string, string> = {
  owner: '由你停止',
  unsubscribed: 'ChatGPT 已取消',
  disconnected: '連線已解除',
  revoked: '權限已撤銷',
};
const alertState = {
  pending: '待投遞',
  failed: '投遞失敗，將重試',
  delivered: '已送達，祕書尚未查回',
  processed: '祕書已查回最新狀態',
  resolved: '已解除，不再催辦',
  stopped: '已停止追蹤',
};
// Labels from client hints only; an unknown surface stays unknown.
const surfaceName = { work: 'Web Work', dot: 'dots', unknown: '未知執行端' };
const taskState = {
  pending: '待處理',
  in_progress: '處理中',
  awaiting_owner: '待你決定',
  completed: '已完成',
  failed: '處理失敗',
};
const deliveryState = {
  pending: '待通知',
  sending: '通知中',
  notified: '已通知',
  failed: '通知失敗',
};
const time = (at: string | null) => (at ? new Date(at).toLocaleString() : '—');

// Query and tracking are separate capabilities: a working lookup does not mean
// background tracking runs, and a delivered event does not mean it was handled.
export function SecretaryTracking({ id, projects }: { id: string; projects: MyProjects }) {
  const path = `/api/my-ais/${encodeURIComponent(id)}/secretary/tracking`;
  const client = useQueryClient();
  const query = useQuery({
    queryKey: [...keys.myAis(), id, 'tracking'],
    queryFn: () => api<Tracking>(path),
  });
  const stop = useMutation({
    mutationFn: (subId: string) => api(`${path}/${encodeURIComponent(subId)}`, { method: 'DELETE' }),
    onSuccess: () => client.invalidateQueries({ queryKey: [...keys.myAis(), id, 'tracking'] }),
  });
  if (query.error) return <p role="alert">{query.error.message}</p>;
  const data = query.data;
  if (!data) return null;
  const names = (list: string[]) => list.map(projects.name).join('、') || '—';
  let summary = t('事件追蹤：未授權');
  if (data.tracking.available) {
    summary = data.tracking.paused
      ? t('事件追蹤：祕書已暫停')
      : data.tracking.active
        ? t('事件追蹤：追蹤中')
        : t('事件追蹤：尚未訂閱');
  }
  return (
    <div className="stack" data-testid="secretary-tracking">
      <div>
        {t('查詢能力')}：
        {data.query.available
          ? `${t('可查詢')} · ${t('最近驗證')} ${time(data.query.verifiedAt)}`
          : t('未連接')}
      </div>
      <div>
        {t('追蹤能力')}：{summary}
      </div>
      {data.subscriptions.length > 0 && (
        <ul className="plain-list">
          {data.subscriptions.map(s => (
            <li key={s.id} data-testid="tracking-subscription">
              {t('受阻卡追蹤')} · {t(surfaceName[s.surface] ?? surfaceName.unknown)} · {names(s.projects)} ·{' '}
              {t(subState[s.state])}
              {s.state === 'ended' && s.endReason && endReasons[s.endReason]
                ? `（${t(endReasons[s.endReason])}）`
                : ''}
              {s.state !== 'ended' && (
                <>
                  {' '}
                  · {t('續期期限')} {time(s.refreshBefore)}
                </>
              )}{' '}
              · {t('最近投遞')} {time(s.lastSentAt)}
              {s.state !== 'ended' && (
                <>
                  {' '}
                  <button
                    className="btn small"
                    type="button"
                    disabled={stop.isPending}
                    onClick={() => stop.mutate(s.id)}
                  >
                    {t('停止追蹤')}
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {data.alerts.length > 0 && (
        <ul className="plain-list">
          {data.alerts.slice(0, 10).map(a => (
            <li key={a.alertId} data-testid="tracking-alert">
              {a.cardId} · {projects.name(a.project)} · {t('受阻於')} {time(a.blockedSince)} ·{' '}
              {t(alertState[a.state])} · {t('任務')}：{t(taskState[a.task.state])}
              {a.task.surface ? `（${t(surfaceName[a.task.surface])}）` : ''}
              {a.surfaces.map(s => (
                <span key={s.subscriptionId} data-testid="tracking-surface">
                  {' '}
                  · {t(surfaceName[s.surface] ?? surfaceName.unknown)}：{t(deliveryState[s.delivery])}
                  {s.readAt ? `、${t('已讀')}` : ''}
                </span>
              ))}
            </li>
          ))}
        </ul>
      )}
      {stop.error && <p role="alert">{stop.error.message}</p>}
    </div>
  );
}
