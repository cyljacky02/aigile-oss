import { L } from '../../shared/i18n';
import type { ReleaseGroup } from './model';
import { duration, formatDate, label } from './timeline-export';

export function TimelineTextView({
  groups,
  openCard,
}: {
  groups: ReleaseGroup[];
  openCard: (id: string) => void;
}) {
  return (
    <div className="timeline-text-list" data-testid="timeline-text-view">
      {groups.map(g => (
        <section key={g.id} className="timeline-text-group">
          <div className="timeline-text-group-head">
            <span>
              {g.version
                ? `${g.version} · ${g.released ? L('已上線', 'Released') : L('進行中', 'In progress')}`
                : L('未排版本', 'Unscheduled')}
            </span>
            <span className="pill-tag">{`${g.doneCount}/${g.totalCount}`}</span>
          </div>
          {g.rows.map(row => {
            const last = row.spans.at(-1);
            const event = row.waiting ?? last;
            return (
              <details key={row.card.id} className="timeline-text-card">
                <summary>
                  <button
                    type="button"
                    className="timeline-text-card-id"
                    onClick={e => {
                      e.preventDefault();
                      openCard(row.card.id);
                    }}
                  >
                    {row.card.id}
                  </button>
                  <span>{row.card.title}</span>
                  {row.owner && <span className="timeline-text-owner">{row.owner}</span>}
                  <span className="muted small">
                    {row.waiting && row.releaseVersion
                      ? L(`已完成 · 待上線 ${row.releaseVersion}`, `Done · Release ${row.releaseVersion}`)
                      : event
                        ? `${label(event.status)} · ${duration(event.end - event.start)}`
                        : ''}
                  </span>
                </summary>
                <div className="timeline-text-spans">
                  <span>
                    {L('開始', 'Created')} {formatDate(Date.parse(row.card.createdAt), true)}
                  </span>
                  {row.spans.map((s, idx) => (
                    <span key={idx}>
                      {label(s.status)} {formatDate(s.start, true)} → {formatDate(s.end, true)}
                    </span>
                  ))}
                  {row.waiting && (
                    <span>
                      {L('等上版', 'Waiting')} {formatDate(row.waiting.start, true)} →{' '}
                      {formatDate(row.waiting.end, true)}（{L('約', '~')}{' '}
                      {duration(row.waiting.end - row.waiting.start)}）
                    </span>
                  )}
                </div>
              </details>
            );
          })}
        </section>
      ))}
    </div>
  );
}
