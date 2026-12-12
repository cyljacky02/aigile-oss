// 卡片時間統計區塊與專案時間統計報表
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import '../../../../../public/card-timing.js';
import { api } from '../../../shared/api/api';
import { useCardsCache } from '../../../shared/cards';
import { formatDateTime, L, t } from '../../../shared/i18n';
import { Select } from '../../../shared/ui/select';
import type { CardDetail } from '../types';

interface TimingPhase {
  id: string;
  from: number | null;
  to: number | null;
  ms: number | null;
  live: boolean;
  spans: Array<{ from: number; to: number }>;
}

declare global {
  var AigileCardTiming: {
    cardTiming(
      card: CardDetail,
      now: number,
    ): {
      elapsed: TimingPhase;
      phases: TimingPhase[];
      returned: Array<{ at: string; reason: string }>;
    };
    closed: Set<string>;
    time(value: unknown): number | null;
  };
}

function phaseLabel(id: string) {
  return L(...(STAGE_LABELS[id] ?? [id, id]));
}

function PhaseTrack({ elapsed, phases }: { elapsed: TimingPhase; phases: TimingPhase[] }) {
  const { from, to, ms } = elapsed;
  if (from === null || to === null || ms === null || ms <= 0) return null;
  const spans = phases
    .flatMap(phase =>
      phase.spans.map(span => ({
        id: phase.id,
        from: Math.max(from, span.from),
        to: Math.min(to, span.to),
      })),
    )
    .filter(span => span.from < span.to);
  const edges = [...new Set([from, to, ...spans.flatMap(span => [span.from, span.to])])].sort(
    (a, b) => a - b,
  );
  return (
    <div className="ct-track" aria-hidden="true">
      {edges.slice(1).map((end, index) => {
        const start = edges[index]!;
        const active = spans.filter(span => span.from <= start && span.to >= end);
        const id = active.find(span => span.id === 'approval')?.id ?? active.at(-1)?.id;
        return (
          <i
            key={start}
            className={`ct-segment ct-${id ?? 'gap'}`}
            style={{ width: `${((end - start) / ms) * 100}%` }}
            title={`${id ? phaseLabel(id) : formatDuration(null)} · ${formatDuration(end - start)}`}
          />
        );
      })}
    </div>
  );
}

function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || ms < 0) return L('沒有紀錄', 'No record');
  const minutes = Math.floor(ms / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  if (days) {
    return L(`${days} 天${hours ? ` ${hours} 小時` : ''}`, `${days}d${hours ? ` ${hours}h` : ''}`);
  }
  if (hours) {
    return L(
      `${hours} 小時${minutes % 60 ? ` ${minutes % 60} 分` : ''}`,
      `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`,
    );
  }
  return minutes ? L(`${minutes} 分`, `${minutes}m`) : L('少於 1 分', '<1m');
}

function formatStamp(iso: string | number | null | undefined): string {
  if (iso == null) return '—';
  return formatDateTime(iso) || '—';
}

export function CardTimingSection({ card }: { card: CardDetail }) {
  const [now] = useState(() => Date.now());
  const { data } = useCardsCache();
  if (!['工作', '阻塞', '決策'].includes(card.type)) return null;

  const { cardTiming, closed, time } = AigileCardTiming;
  const { elapsed, phases, returned } = cardTiming(card, now);
  const who = card.claim?.by?.participantId;
  const overlap =
    who && !closed.has(card.status)
      ? Object.values(data?.byId ?? {}).filter(
          other =>
            other.cardId !== card.cardId &&
            other.project === card.project &&
            !closed.has(other.status) &&
            other.claim?.by?.participantId === who &&
            time(other.claim.at) !== null,
        )
      : [];
  const detailPhase = phases.some(phase => phase.id === 'submit') ? 'submit' : 'claim';

  return (
    <details className="ct-card" data-testid="card-timing-section">
      <summary>
        <strong>◷ {L('時間', 'Timing')}</strong>
        <span>
          {formatDuration(elapsed.ms)}
          {elapsed.live ? ` · ${L('計時中', 'In progress')}` : ''}
        </span>
      </summary>
      <div className="ct-body">
        <p className="ct-note">
          {L(
            '這是經過的時間，不是 AI 真正動手的時間。',
            'This is elapsed time, not time the AI spent actively working.',
          )}
        </p>
        <PhaseTrack elapsed={elapsed} phases={phases} />
        <div className="ct-table">
          <table>
            <caption className="sr-only">{L('卡片各階段時間', 'Card stage timings')}</caption>
            <thead>
              <tr>
                <th scope="col">{L('階段', 'Stage')}</th>
                <th scope="col">{L('開始', 'Start')}</th>
                <th scope="col">{L('結束', 'End')}</th>
                <th scope="col">{L('經過', 'Elapsed')}</th>
                <th scope="col">{L('備註', 'Notes')}</th>
              </tr>
            </thead>
            <tbody>
              {[elapsed, ...phases].map(phase => (
                <tr key={phase.id}>
                  <th scope="row">
                    <i className={`ct-key ct-${phase.id}`} aria-hidden="true" />
                    {phaseLabel(phase.id)}
                  </th>
                  <td>{formatStamp(phase.from)}</td>
                  <td>{phase.live ? '—' : formatStamp(phase.to)}</td>
                  <td>
                    {formatDuration(phase.ms)}
                    {phase.live ? ` · ${L('計時中', 'In progress')}` : ''}
                  </td>
                  <td className="ct-stage-note">
                    {phase.id === 'approval' && L('含晚上和週末', 'Includes nights and weekends')}
                    {phase.id === detailPhase && returned.length > 0 && (
                      <details className="ct-returns">
                        <summary>{L(`退回 ${returned.length} 次`, `Returns ${returned.length}`)}</summary>
                        <ul>
                          {returned.map((row, i) => (
                            <li key={`${row.at}-${i}`}>
                              <time dateTime={row.at}>{formatStamp(row.at)}</time> {row.reason}
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                    {phase.id === detailPhase && overlap.length > 0 && (
                      <details className="ct-overlap">
                        <summary>
                          {L(`同時接 ${overlap.length + 1} 張`, `${overlap.length + 1} concurrent cards`)}
                        </summary>
                        <ul>
                          {overlap.map(other => (
                            <li key={other.cardId}>
                              {other.cardId} {other.title}
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </details>
  );
}

interface TimingReportResponse {
  from: string;
  until: string;
  flows?: Array<{ id: string; name: string }>;
  current: {
    count: number;
    completed: number;
    returns: number;
    returnedCards: number;
    incomplete: number;
    stages: Array<{ id: string; median?: number; min?: number; max?: number; count: number }>;
  };
  stuck?: Array<{ cardId?: string; title: string; step: string }>;
  items?: Array<{
    cardId?: string;
    title: string;
    timing: {
      elapsed: { ms: number | null; live?: boolean };
      returned: Array<{ at: string; reason: string }>;
      incomplete?: boolean;
    };
  }>;
}

const STAGE_LABELS: Record<string, [string, string]> = {
  total: ['整張卡', 'Overall'],
  claim: ['開卡到接單', 'Created to claimed'],
  submit: ['接單到提交', 'Claimed to submitted'],
  approval: ['等人同意（含晚上／週末）', 'Waiting for approval'],
  acceptance: ['驗收', 'Acceptance'],
  release: ['測試部署', 'Testing and deployment'],
};

export function ProjectTimingReport({
  project,
  onOpenCard,
}: {
  project: string;
  onOpenCard?: (cardId: string) => void;
}) {
  const [days, setDays] = useState('30');
  const [type, setType] = useState('');
  const [flow, setFlow] = useState('');

  const { data, isLoading, error } = useQuery({
    queryKey: ['project-timing', project, days, type, flow] as const,
    queryFn: () => {
      const qs = new URLSearchParams({ days, ...(type ? { type } : {}), ...(flow ? { flow } : {}) });
      return api<TimingReportResponse>(`/api/projects/${encodeURIComponent(project)}/card-timing?${qs}`);
    },
    staleTime: 30_000,
  });

  return (
    <section className="ct-report stack" data-testid="project-timing-report">
      <div className="ct-filters row">
        <label>
          {L('期間', 'Period')}
          <Select
            label={L('期間', 'Period')}
            value={days}
            options={[
              { value: '7', label: L('近 7 天', 'Last 7 days'), keep: true },
              { value: '30', label: L('近 30 天', 'Last 30 days'), keep: true },
              { value: '90', label: L('近 90 天', 'Last 90 days'), keep: true },
            ]}
            onChange={setDays}
          />
        </label>
        <label>
          {L('卡片類型', 'Card type')}
          <Select
            label={L('卡片類型', 'Card type')}
            value={type}
            options={[
              { value: '', label: L('全部', 'All'), keep: true },
              { value: '工作', label: L('工作', 'Work'), keep: true },
              { value: '阻塞', label: L('阻塞', 'Blocker'), keep: true },
              { value: '決策', label: L('決策', 'Decision'), keep: true },
            ]}
            onChange={setType}
          />
        </label>
        {(data?.flows?.length ?? 0) > 0 && (
          <label>
            {L('流程', 'Workflow')}
            <Select
              label={L('流程', 'Workflow')}
              value={flow}
              options={[
                { value: '', label: L('全部', 'All'), keep: true },
                ...(data?.flows ?? []).map(f => ({ value: f.id, label: f.name, keep: true })),
              ]}
              onChange={setFlow}
            />
          </label>
        )}
      </div>

      <p className="ct-note">
        {L(
          '這是經過的時間，不是 AI 真正動手的時間。',
          'This is elapsed time, not time the AI spent actively working.',
        )}
      </p>

      {isLoading && <p className="muted">{t('載入中…')}</p>}
      {error && <p className="error">{(error as Error).message}</p>}

      {data && (
        <>
          <p className="ct-period">
            {formatStamp(data.from)} – {formatStamp(data.until)}
          </p>
          <dl className="ct-counts">
            <div>
              <dt>{L('結案／進行中', 'Closed / in progress')}</dt>
              <dd>
                {data.current.completed} / {data.current.count - data.current.completed}
              </dd>
            </div>
            <div>
              <dt>{L('退回次數／受影響卡片', 'Returns / cards affected')}</dt>
              <dd>
                {data.current.returns} / {data.current.returnedCards}
              </dd>
            </div>
            <div>
              <dt>{L('紀錄不齊', 'Incomplete records')}</dt>
              <dd>{data.current.incomplete}</dd>
            </div>
          </dl>

          {data.current.stages.length > 0 && (
            <div className="ct-table">
              <table>
                <caption className="sr-only">
                  {L('專案各階段時間統計', 'Project stage timing statistics')}
                </caption>
                <thead>
                  <tr>
                    <th scope="col">{L('階段', 'Stage')}</th>
                    <th scope="col">{L('中位數', 'Median')}</th>
                    <th scope="col">{L('區間', 'Range')}</th>
                    <th scope="col">{L('樣本', 'Samples')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.current.stages.map(s => (
                    <tr key={s.id}>
                      <th scope="row">
                        {STAGE_LABELS[s.id] ? L(STAGE_LABELS[s.id]![0], STAGE_LABELS[s.id]![1]) : s.id}
                      </th>
                      <td>{formatDuration(s.median)}</td>
                      <td>
                        {formatDuration(s.min)} – {formatDuration(s.max)}
                      </td>
                      <td>{s.count}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <h3>{L('等待最久的卡片', 'Longest-waiting cards')}</h3>
          {(data.stuck?.length ?? 0) > 0 ? (
            <ul className="ct-items">
              {(data.stuck ?? []).map((c, idx) => (
                <li key={c.cardId ?? idx}>
                  {c.cardId ? (
                    <button type="button" className="link" onClick={() => onOpenCard?.(c.cardId!)}>
                      {c.cardId} {c.title}
                    </button>
                  ) : (
                    <span>{c.title}</span>
                  )}{' '}
                  <small>{c.step}</small>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted small">{L('沒有可列的等待步驟。', 'No recorded waiting steps.')}</p>
          )}
        </>
      )}
    </section>
  );
}

export function MemberTimingReport({
  participantId,
  project: initialProject,
  projects,
  onOpenCard,
}: {
  participantId: string;
  project: string;
  projects: Array<{ id: string; name: string }>;
  onOpenCard?: (cardId: string) => void;
}) {
  const [days, setDays] = useState('30');
  const [project, setProject] = useState(initialProject);

  const { data, isLoading, error } = useQuery({
    queryKey: ['member-timing', participantId, days, project] as const,
    queryFn: () => {
      const qs = new URLSearchParams({ days, project });
      return api<TimingReportResponse>(
        `/api/participants/${encodeURIComponent(participantId)}/card-timing?${qs}`,
      );
    },
    staleTime: 30_000,
  });

  return (
    <section className="ct-report stack" data-testid="member-timing-report">
      <div className="ct-filters row">
        <label>
          {L('期間', 'Period')}
          <Select
            label={L('期間', 'Period')}
            value={days}
            options={[
              { value: '7', label: L('近 7 天', 'Last 7 days'), keep: true },
              { value: '30', label: L('近 30 天', 'Last 30 days'), keep: true },
              { value: '90', label: L('近 90 天', 'Last 90 days'), keep: true },
            ]}
            onChange={setDays}
          />
        </label>
        {projects.length > 0 && (
          <label>
            {L('專案', 'Project')}
            <Select
              label={L('專案', 'Project')}
              value={project}
              options={projects.map(p => ({ value: p.id, label: p.name, keep: true }))}
              onChange={setProject}
            />
          </label>
        )}
      </div>

      <p className="ct-note">
        {L(
          '這是經過的時間，不是 AI 真正動手的時間。',
          'This is elapsed time, not time the AI spent actively working.',
        )}
      </p>
      <p className="muted small">
        {L('只看自己的變化，不跟別隻比。', 'Track this AI over time without comparing it to other AIs.')}
      </p>

      {isLoading && <p className="muted">{t('載入中…')}</p>}
      {error && <p className="error">{(error as Error).message}</p>}

      {data && (
        <>
          <p className="ct-period">
            {formatStamp(data.from)} – {formatStamp(data.until)}
          </p>
          <dl className="ct-counts">
            <div>
              <dt>{L('結案／進行中', 'Closed / in progress')}</dt>
              <dd>
                {data.current.completed} / {data.current.count - data.current.completed}
              </dd>
            </div>
            <div>
              <dt>{L('退回次數／受影響卡片', 'Returns / cards affected')}</dt>
              <dd>
                {data.current.returns} / {data.current.returnedCards}
              </dd>
            </div>
            <div>
              <dt>{L('紀錄不齊', 'Incomplete records')}</dt>
              <dd>{data.current.incomplete}</dd>
            </div>
          </dl>

          {data.current.stages.length > 0 && (
            <div className="ct-table">
              <table>
                <caption className="sr-only">
                  {L('專案各階段時間統計', 'Project stage timing statistics')}
                </caption>
                <thead>
                  <tr>
                    <th scope="col">{L('階段', 'Stage')}</th>
                    <th scope="col">{L('中位數', 'Median')}</th>
                    <th scope="col">{L('區間', 'Range')}</th>
                    <th scope="col">{L('樣本', 'Samples')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.current.stages.map(s => (
                    <tr key={s.id}>
                      <th scope="row">
                        {STAGE_LABELS[s.id] ? L(STAGE_LABELS[s.id]![0], STAGE_LABELS[s.id]![1]) : s.id}
                      </th>
                      <td>{formatDuration(s.median)}</td>
                      <td>
                        {formatDuration(s.min)} – {formatDuration(s.max)}
                      </td>
                      <td>{s.count}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {(data.items?.length ?? 0) > 0 && (
            <ul className="ct-items">
              {(data.items ?? []).map((item, idx) => (
                <li key={item.cardId ?? idx}>
                  {item.cardId ? (
                    <button type="button" className="link" onClick={() => onOpenCard?.(item.cardId!)}>
                      {item.cardId} {item.title}
                    </button>
                  ) : (
                    <span>{item.title}</span>
                  )}{' '}
                  <small>
                    {formatDuration(item.timing.elapsed.ms)}
                    {item.timing.elapsed.live ? ` · ${L('計時中', 'In progress')}` : ''}
                    {item.timing.returned.length
                      ? ` · ${L(`退回 ${item.timing.returned.length} 次`, `Returns ${item.timing.returned.length}`)}`
                      : ''}
                    {item.timing.incomplete ? ` · ${L('紀錄不齊', 'Incomplete')}` : ''}
                  </small>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
