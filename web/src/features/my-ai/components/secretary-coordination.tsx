import { useQuery } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { t } from '../../../shared/i18n';
import type { MyProjects } from '../../../shared/permissions/projects';

type Monitor = 'notAccepted' | 'blocked' | 'decisionStall' | 'contradiction';
type Stage = 'asked' | 'replied' | 'accepted' | 'awaiting_owner' | 'no_response' | 'resolved' | 'stopped';
interface Person {
  participantId: string;
  name: string | null;
}
interface Anomaly {
  anomalyId: string;
  monitor: Monitor;
  project: string;
  cardId: string;
  since: string;
  responsible: Person | null;
}
interface Ask {
  askId: string;
  monitor: Monitor;
  project: string;
  cardId: string;
  responsible: Person;
  stage: Stage;
  askedAt: string;
  replied: { at: string } | null;
  accepted: { at: string } | null;
  awaitingOwnerApproval: { approvalId: string } | null;
  ownerReminded: string | null;
}
interface Coordination {
  paused: boolean;
  anomalies: Anomaly[];
  asks: Ask[];
  gaps: { project: string; reason: string }[];
}

const monitorName = {
  notAccepted: '未接單',
  blocked: '受阻',
  decisionStall: '決策停滯',
  contradiction: '資訊矛盾',
};
const stageName = {
  asked: '已詢問，等待回覆',
  replied: '已回覆',
  accepted: '已接單',
  awaiting_owner: '等待你核准',
  no_response: '沒有回應，已提醒你',
  resolved: '已正式解除，不再催辦',
  stopped: '已停止',
};
const time = (at: string | null | undefined) => (at ? new Date(at).toLocaleString() : '—');

// What the monitors found and the questions the secretary asked. Reply,
// acceptance and a pending owner approval are separate facts, shown apart.
export function SecretaryCoordination({ id, projects }: { id: string; projects: MyProjects }) {
  const query = useQuery({
    queryKey: [...keys.myAis(), id, 'coordination'],
    queryFn: () => api<Coordination>(`/api/my-ais/${encodeURIComponent(id)}/secretary/coordination`),
  });
  if (query.error) return <p role="alert">{query.error.message}</p>;
  const data = query.data;
  if (!data) return null;
  const empty = !data.anomalies.length && !data.asks.length;
  return (
    <div className="stack" data-testid="secretary-coordination">
      <div>
        <b>{t('異常與協調')}</b>
        {data.paused && <> · {t('祕書已暫停')}</>}
      </div>
      {empty && (
        <div className="muted small">
          {data.gaps.length ? t('部分資料不能分享，不能確認沒有異常') : t('開啟的監控目前沒有發現異常')}
        </div>
      )}
      {data.anomalies.length > 0 && (
        <ul className="plain-list">
          {data.anomalies.slice(0, 10).map(a => (
            <li key={a.anomalyId} data-testid="coordination-anomaly">
              {a.cardId} · {projects.name(a.project)} · {t(monitorName[a.monitor])} · {t('負責人')}：
              {a.responsible?.name ?? '—'} · {t('自')} {time(a.since)}
            </li>
          ))}
        </ul>
      )}
      {data.asks.length > 0 && (
        <ul className="plain-list">
          {data.asks.slice(0, 10).map(a => (
            <li key={a.askId} data-testid="coordination-ask">
              {a.cardId} · {t(monitorName[a.monitor])} · {t('詢問')} {a.responsible.name ?? '—'}{' '}
              {time(a.askedAt)} · {t(stageName[a.stage])}
              <span data-testid="ask-accepted">
                {' '}
                · {t('接單')}：{time(a.accepted?.at)}
              </span>
              <span data-testid="ask-replied">
                {' '}
                · {t('回覆')}：{time(a.replied?.at)}
              </span>
              <span data-testid="ask-approval">
                {' '}
                · {t('待你核准')}：{a.awaitingOwnerApproval ? t('是') : '—'}
              </span>
              {a.ownerReminded && (
                <span>
                  {' '}
                  · {t('已提醒你')} {time(a.ownerReminded)}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
