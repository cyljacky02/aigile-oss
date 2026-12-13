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
    surface: Surface | 'backup' | null;
  };
  surfaces: {
    subscriptionId: string;
    surface: Surface;
    delivery: 'pending' | 'sending' | 'notified' | 'failed';
    readAt: string | null;
  }[];
}
interface Recovery {
  totals: {
    events: number;
    delivered: number;
    readBack: number;
    results: Partial<Record<RecoveryResult, number>>;
  };
  items: {
    kind: 'alert' | 'rule_run';
    itemId: string;
    project: string;
    cardId?: string;
    result: RecoveryResult;
    reason: string | null;
    renotified: number;
    ownerRemindedAt: string | null;
    evidence?: string | null;
  }[];
}
type RecoveryResult =
  | 'completed'
  | 'recovered'
  | 'failed'
  | 'resolved'
  | 'stopped'
  | 'expired'
  | 'timed_out'
  | 'missed'
  | 'awaiting_owner'
  | 'open';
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
const surfaceName = { work: 'Web Work', dot: 'dots', unknown: '未知執行端', backup: '雲端備援' };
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
// A delivered reminder is not handled work; catch-up completions are shown apart from normal ones.
const recoveryResult: Record<RecoveryResult, string> = {
  completed: '正常完成',
  recovered: '補查完成',
  failed: '處理失敗',
  resolved: '已解除，不再催辦',
  stopped: '已停止',
  expired: '逾時結束',
  timed_out: '逾時已通知你',
  missed: '已錯過',
  awaiting_owner: '待你決定',
  open: '未完成',
};
const recoveryReason: Record<string, string> = {
  not_delivered: '通知未送達',
  no_follow_up: '已送達但沒有後續動作',
  read_no_result: '已查回但沒有處理結果',
  claim_expired: '處理中斷',
  in_progress: '處理中',
  awaiting_owner: '等你決定',
  paused: '祕書已暫停',
  revoked: '權限已撤銷',
  tracking_ended: '追蹤已停止',
  tracking_stopped: '追蹤已停止',
  agent_unreachable: '事件訂閱已過期',
  backup: '雲端備援處理中',
  backup_failed: '雲端備援未能完成',
  missed: '規則未按時執行',
  rule_stopped: '規則已停止',
};

function SecretaryRecovery({ id, projects }: { id: string; projects: MyProjects }) {
  const query = useQuery({
    queryKey: [...keys.myAis(), id, 'recovery'],
    queryFn: () => api<Recovery>(`/api/my-ais/${encodeURIComponent(id)}/secretary/recovery`),
  });
  const data = query.data;
  if (!data || !data.totals.events) return null;
  const { totals } = data;
  const done = (totals.results.completed ?? 0) + (totals.results.recovered ?? 0);
  return (
    <div className="stack" data-testid="secretary-recovery">
      <div>
        {t('補查與逾時（近 7 天）')}：{t('事件')} {totals.events} · {t('已送達')} {totals.delivered} ·{' '}
        {t('已查回')} {totals.readBack} · {t('正常完成')} {totals.results.completed ?? 0} · {t('補查完成')}{' '}
        {totals.results.recovered ?? 0} · {t('尚未完成')} {totals.events - done}
      </div>
      <ul className="plain-list">
        {data.items.slice(0, 10).map(item => (
          <li key={item.itemId} data-testid="recovery-item">
            {item.cardId ?? t('規則工作')} · {projects.name(item.project)} · {t(recoveryResult[item.result])}
            {item.reason && recoveryReason[item.reason] ? `（${t(recoveryReason[item.reason])}）` : ''}
            {item.evidence === 'backup' ? ` · ${t('已由備援完成')}` : ''}
            {item.renotified > 0 ? ` · ${t('已重新通知祕書')}` : ''}
            {item.ownerRemindedAt ? ` · ${t('已提醒你')} ${time(item.ownerRemindedAt)}` : ''}
          </li>
        ))}
      </ul>
    </div>
  );
}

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
      <SecretaryRecovery id={id} projects={projects} />
    </div>
  );
}
