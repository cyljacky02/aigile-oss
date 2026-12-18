import { useEffect, useId, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../shared/api/api';
import { useProjects } from '../../shared/api/queries';
import { store } from '../../shared/auth/store';
import { L } from '../../shared/i18n';
import { DatePicker } from '../../shared/ui/date-picker';
import { toast } from '../../shared/ui/toast';
import {
  closed,
  day,
  groupByRelease,
  hour,
  layoutReleases,
  localDay,
  rangeTicks,
  smartRange,
  timeline,
  type Card,
  type Release,
  type ReleaseGroup,
  type Row,
  type Scale,
  type SortOrder,
} from './model';
import {
  dateHeight,
  duration,
  exportTimelinePng,
  fieldDate,
  fill,
  formatDate,
  formatTickDate,
  label,
  labelWidth,
  legend,
  releaseRowHeight,
  rowHeight,
  tailWidth,
  trimLabel,
} from './timeline-export';
import { TimelineClusterButtons, TimelineClusterMenu } from './timeline-cluster-menu';
import { TimelineTextView } from './timeline-text-view';
import './timeline.css';

type Preset = 'smart' | 3 | 14 | 0;
type ViewMode = 'chart' | 'text';

interface Props {
  project: string;
  meId: string;
  openCard: (id: string) => void;
  projectControl?: React.ReactNode;
}

type FlatItem = { kind: 'group'; group: ReleaseGroup; collapsed: boolean } | { kind: 'row'; row: Row };

export function TimelinePage({ project, meId, openCard, projectControl }: Props) {
  const name = useProjects().data?.items.find(item => item.id === project)?.name || project;
  const [now] = useState(Date.now);
  const [preset, setPreset] = useState<Preset>('smart');
  const [customRange, setCustomRange] = useState(() => ({
    from: localDay(now, -2),
    to: localDay(now, 1),
  }));
  const [scale, setScale] = useState<Scale>('hour');
  const [scaleManual, setScaleManual] = useState(false);
  const [dayZoom, setDayZoom] = useState<{
    dayAt: number;
    prevPreset: Preset;
    prevRange: { from: number; to: number };
    prevScale: Scale;
  } | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>('chart');
  const [hoveredReleaseId, setHoveredReleaseId] = useState<string | null>(null);
  const [openCluster, setOpenCluster] = useState<{
    key: string;
    x: number;
    releases: Release[];
  } | null>(null);
  const clusterBtnRef = useRef<HTMLButtonElement | null>(null);
  const clusterMenuRef = useRef<HTMLDivElement | null>(null);

  const [pan, setPan] = useState(0);
  const [parent, setParent] = useState('');
  const [parentSearch, setParentSearch] = useState('');
  const [parentsOnly, setParentsOnly] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const sortKey = `aigile-timeline-sort:${meId}`;
  const [sort, setSort] = useState<SortOrder>(() => (store.get(sortKey) === 'oldest' ? 'oldest' : 'newest'));
  const storageKey = `aigile-timeline-folded:${project}`;
  const [folded, setFolded] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(store.get(storageKey) || '{}') || {};
    } catch {
      return {};
    }
  });
  const [groupFolded, setGroupFolded] = useState<Record<string, boolean>>({});
  const chart = useRef<SVGSVGElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const id = useId();

  const fetchRange = preset === 'smart' ? { from: localDay(now, -30), to: localDay(now, 7) } : customRange;
  const query = useQuery({
    queryKey: ['project-timeline', project, fetchRange.from, fetchRange.to],
    queryFn: () =>
      api<{ items: Card[] }>(
        `/api/projects/${encodeURIComponent(project)}/timeline?from=${new Date(fetchRange.from).toISOString()}&to=${new Date(fetchRange.to).toISOString()}`,
      ),
  });

  const items = query.data?.items ?? [];
  const effectiveRange = preset === 'smart' ? smartRange(items, now) : customRange;
  const autoScale: Scale =
    effectiveRange.to - effectiveRange.from <= 4 * day
      ? 'hour'
      : effectiveRange.to - effectiveRange.from <= 20 * day
        ? 'day'
        : 'week';
  const activeScale = scaleManual ? scale : autoScale;

  const { rows, parents, releases } = timeline(
    items,
    now,
    effectiveRange.from,
    effectiveRange.to,
    parent,
    parentsOnly,
    folded,
    showArchived,
    sort,
  );
  const groups = groupByRelease(rows, items);
  const isGroupCollapsed = (g: ReleaseGroup) => groupFolded[g.id] ?? g.released;
  const flatItems: FlatItem[] = [];
  for (const group of groups) {
    const collapsed = isGroupCollapsed(group);
    flatItems.push({ kind: 'group', group, collapsed });
    if (!collapsed) for (const row of group.rows) flatItems.push({ kind: 'row', row });
  }

  const ticks = rangeTicks(effectiveRange.from, effectiveRange.to, activeScale);
  const dayOptions = rangeTicks(effectiveRange.from, effectiveRange.to, 'day');
  const density = activeScale === 'hour' ? 28 / hour : activeScale === 'day' ? 96 / day : 20 / day;
  const width = Math.max(510, Math.round((effectiveRange.to - effectiveRange.from) * density));
  const pos = (at: number) =>
    labelWidth + ((at - effectiveRange.from) / (effectiveRange.to - effectiveRange.from)) * width;
  const releaseLabels = layoutReleases(releases, pos, labelWidth, labelWidth + width + tailWidth);
  const headerHeight = dateHeight + releaseRowHeight;
  const height = headerHeight + Math.max(flatItems.length, 1) * rowHeight;
  const within = (at: number) => at >= effectiveRange.from && at < effectiveRange.to;
  const todayX = pos(now);

  useEffect(() => {
    if (scroll.current && todayX > labelWidth && todayX < labelWidth + width) {
      scroll.current.scrollLeft = Math.max(0, todayX - scroll.current.clientWidth + tailWidth);
    }
  }, [todayX, width, query.isSuccess]);

  useEffect(() => {
    if (!openCluster) return;
    clusterMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        clusterMenuRef.current &&
        !clusterMenuRef.current.contains(target) &&
        !clusterBtnRef.current?.contains(target)
      ) {
        setOpenCluster(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpenCluster(null);
        clusterBtnRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [openCluster]);

  const choosePreset = (next: Preset) => {
    setDayZoom(null);
    setPreset(next);
    setScaleManual(false);
    if (next === 3) {
      setCustomRange({ from: localDay(now, -2), to: localDay(now, 1) });
      setScale('hour');
    } else if (next === 14) {
      setCustomRange({ from: localDay(now, -13), to: localDay(now, 1) });
      setScale('day');
    }
  };

  const enterDay = (at: number) => {
    const dayStart = localDay(at);
    setDayZoom({
      dayAt: dayStart,
      prevPreset: preset,
      prevRange: effectiveRange,
      prevScale: activeScale,
    });
    setPreset(0);
    setCustomRange({ from: dayStart, to: localDay(dayStart, 1) });
    setScale('hour');
    setScaleManual(true);
  };

  const exitDay = () => {
    if (!dayZoom) return;
    setPreset(dayZoom.prevPreset);
    setCustomRange(dayZoom.prevRange);
    setScale(dayZoom.prevScale);
    setScaleManual(false);
    setDayZoom(null);
  };

  const chooseParent = (card: Card | undefined) => {
    setDayZoom(null);
    setParent(card?.id ?? '');
    if (!card) return;
    const start = Date.parse(card.createdAt);
    const end = closed(card) && card.doneAt ? Date.parse(card.doneAt) : now;
    setCustomRange({ from: localDay(start), to: localDay(end, 1) });
    setPreset(0);
    setScaleManual(true);
    setScale(end - start <= 2 * day ? 'hour' : end - start <= 16 * day ? 'day' : 'week');
  };

  const setDates = (from: string, to: string) => {
    const start = Date.parse(`${from}T00:00:00`);
    const end = Date.parse(`${to || from}T00:00:00`);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return;
    const next = { from: Math.min(start, end), to: localDay(Math.max(start, end), 1) };
    if (next.from >= next.to || next.to - next.from > 366 * day) {
      toast(L('請選擇一年內的有效日期範圍', 'Choose a valid range of at most one year'));
      return;
    }
    setDayZoom(null);
    setCustomRange(next);
  };

  const allCollapsed = groups.length > 0 && groups.every(isGroupCollapsed);
  const toggleAllGroups = () => {
    const nextVal = !allCollapsed;
    const next: Record<string, boolean> = {};
    for (const g of groups) next[g.id] = nextVal;
    setGroupFolded(next);
  };

  const prevZoomLabel =
    dayZoom?.prevPreset === 3
      ? L('3 天', '3 days')
      : dayZoom?.prevPreset === 14
        ? L('2 週', '2 weeks')
        : L('原範圍', 'previous range');

  return (
    <section className="timeline-page" data-testid="timeline-page">
      <h1>{L('時程', 'Timeline')}</h1>
      <div className="timeline-controls">
        {projectControl}
        <div className="timeline-group">
          {(
            [
              [3, L('近 3 天', 'Last 3 days')],
              ['smart', L('智慧', 'Smart')],
              [14, L('近 2 週', 'Last 2 weeks')],
              [0, L('自訂…', 'Custom…')],
            ] as const
          ).map(([key, text]) => (
            <button
              type="button"
              key={String(key)}
              aria-pressed={preset === key && !dayZoom}
              onClick={() => (key === 0 ? (setDayZoom(null), setPreset(0)) : choosePreset(key))}
            >
              {text}
            </button>
          ))}
        </div>
        {preset === 0 && !dayZoom && (
          <DatePicker
            mode="range"
            maxDate="today"
            presets="none"
            from={fieldDate(effectiveRange.from)}
            to={fieldDate(effectiveRange.to - 1)}
            ariaLabel={L('日期範圍', 'Date range')}
            onRangeChange={setDates}
          />
        )}
        <div className="timeline-group">
          {(['hour', 'day', 'week'] as const).map(mode => (
            <button
              type="button"
              key={mode}
              aria-pressed={mode === activeScale}
              onClick={() => {
                setScaleManual(true);
                setScale(mode);
              }}
            >
              {{ hour: L('時', 'Hour'), day: L('日', 'Day'), week: L('週', 'Week') }[mode]}
            </button>
          ))}
        </div>
        {dayOptions.length > 0 && (
          <select
            aria-label={L('查看這天', 'Inspect day')}
            value={dayZoom ? String(dayZoom.dayAt) : ''}
            onChange={e => {
              const v = Number(e.target.value);
              if (Number.isFinite(v) && v > 0) enterDay(v);
            }}
          >
            <option value="">{L('查看這天 ▾', 'Inspect day ▾')}</option>
            {dayOptions.map(d => (
              <option key={d} value={String(d)}>
                {formatTickDate(d)}
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          onClick={() => {
            if (!within(now)) choosePreset('smart');
            else
              scroll.current?.scrollTo({
                left: Math.max(0, todayX - scroll.current.clientWidth + tailWidth),
              });
          }}
        >
          {L('今天', 'Today')}
        </button>
        {groups.length > 0 && (
          <button type="button" onClick={toggleAllGroups}>
            {allCollapsed ? L('全部展開', 'Expand all') : L('全部收起', 'Collapse all')}
          </button>
        )}
        <div className="timeline-group" role="group" aria-label={L('顯示模式', 'View mode')}>
          <button type="button" aria-pressed={viewMode === 'chart'} onClick={() => setViewMode('chart')}>
            {L('圖', 'Chart')}
          </button>
          <button type="button" aria-pressed={viewMode === 'text'} onClick={() => setViewMode('text')}>
            {L('文字', 'Text')}
          </button>
        </div>
        <details className="timeline-parent">
          <summary>
            {L('母卡', 'Parent')} · {parents.find(card => card.id === parent)?.title ?? L('全部', 'All')}
          </summary>
          <div>
            <input
              aria-label={L('搜尋母卡', 'Search parent cards')}
              value={parentSearch}
              onChange={e => setParentSearch(e.target.value)}
            />
            <button
              type="button"
              onClick={e => {
                chooseParent(undefined);
                e.currentTarget.closest('details')?.removeAttribute('open');
              }}
            >
              {L('全部卡片', 'All cards')}
            </button>
            {parents
              .filter(card =>
                `${card.id} ${card.title}`.toLowerCase().includes(parentSearch.trim().toLowerCase()),
              )
              .map(card => (
                <button
                  type="button"
                  key={card.id}
                  onClick={e => {
                    chooseParent(card);
                    e.currentTarget.closest('details')?.removeAttribute('open');
                  }}
                >
                  {card.id} · {card.title}
                </button>
              ))}
          </div>
        </details>
        <label className="timeline-check">
          <input type="checkbox" checked={parentsOnly} onChange={e => setParentsOnly(e.target.checked)} />
          {L('只看母卡', 'Parents only')}
        </label>
        <div className="timeline-group">
          <label className="timeline-check">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={e => {
                const show = e.target.checked;
                setShowArchived(show);
                if (!show && items.find(card => card.id === parent)?.status === '已封存') {
                  chooseParent(undefined);
                }
              }}
            />
            {L('顯示封存', 'Show archived')}
          </label>
          <select
            aria-label={L('排序', 'Sort')}
            value={sort}
            onChange={e => {
              const next = e.target.value === 'oldest' ? 'oldest' : 'newest';
              setSort(next);
              store.set(sortKey, next);
            }}
          >
            <option value="newest">{L('新的在上', 'Newest first')}</option>
            <option value="oldest">{L('舊的在上', 'Oldest first')}</option>
          </select>
        </div>
        <span className="timeline-range-meta">
          {L('範圍：', 'Range: ')}
          {formatDate(effectiveRange.from, true)} – {formatDate(effectiveRange.to, true)}
          {preset === 'smart' && L('（依資料自動，今天落在約 80%）', ' (auto, today ~80%)')}
        </span>
        <button
          type="button"
          className="btn primary timeline-export"
          disabled={viewMode !== 'chart' || (!rows.length && !releases.length)}
          onClick={() => {
            if (chart.current)
              exportTimelinePng(
                chart.current,
                `${name} · ${L('時程', 'Timeline')}`,
                effectiveRange.from,
                effectiveRange.to,
                now,
                toast,
              );
          }}
        >
          {L('匯出圖片', 'Export PNG')}
        </button>
      </div>

      {dayZoom && (
        <div className="timeline-subbar">
          <button type="button" className="btn small" onClick={exitDay}>
            ‹ {L(`回到 ${prevZoomLabel}`, `Back to ${prevZoomLabel}`)}
          </button>
          <span role="status" aria-live="polite" className="muted">
            {L(
              `已顯示 ${formatTickDate(dayZoom.dayAt)}（小時）`,
              `Showing ${formatTickDate(dayZoom.dayAt)} (hour)`,
            )}
          </span>
        </div>
      )}

      <div className="timeline-legend">
        {legend.map(status => (
          <span key={status}>
            <i
              style={
                status === 'waiting'
                  ? { borderColor: fill(status), borderStyle: 'dotted' }
                  : { background: fill(status) }
              }
            />
            {status === 'waiting'
              ? L('完成後等上版（點線接到那一版）', 'Done, awaiting release (dotted line)')
              : label(status)}
          </span>
        ))}
      </div>

      {query.isPending ? (
        <p role="status">{L('載入中…', 'Loading…')}</p>
      ) : query.isError ? (
        <p role="alert">
          {query.error.message}{' '}
          <button type="button" onClick={() => void query.refetch()}>
            {L('重試', 'Retry')}
          </button>
        </p>
      ) : !rows.length && !releases.length ? (
        <p>{L('這段期間沒有卡片', 'No cards in this range')}</p>
      ) : viewMode === 'text' ? (
        <TimelineTextView groups={groups} openCard={openCard} />
      ) : (
        <div className="timeline-canvas-wrap">
          <div className="timeline-scroll" ref={scroll} onScroll={e => setPan(e.currentTarget.scrollLeft)}>
            <svg
              ref={chart}
              width={labelWidth + width + tailWidth}
              height={height}
              xmlns="http://www.w3.org/2000/svg"
              fontFamily="system-ui, sans-serif"
              fontSize="13"
              fill="var(--text, #172338)"
              aria-label={L('卡片時程', 'Card timeline')}
            >
              <defs>
                <clipPath id={id}>
                  <rect
                    data-timeline-clip
                    x={labelWidth + pan}
                    y={0}
                    width={width + tailWidth}
                    height={height}
                  />
                </clipPath>
              </defs>
              <rect width="100%" height="100%" fill="var(--surface, #ffffff)" />
              <rect width="100%" height={dateHeight} fill="var(--surface-2, #eef2f8)" />
              <rect y={dateHeight} width="100%" height={releaseRowHeight} fill="var(--surface, #ffffff)" />
              <line x1={0} x2="100%" y1={headerHeight} y2={headerHeight} stroke="#a4afbf" opacity=".4" />
              <g data-timeline-label transform={`translate(${pan} 0)`}>
                <rect width={labelWidth} height={dateHeight} fill="var(--surface-2, #eef2f8)" />
                <rect
                  y={dateHeight}
                  width={labelWidth}
                  height={releaseRowHeight}
                  fill="var(--surface, #ffffff)"
                />
                <text x={16} y={27} fontWeight="600">
                  {L('卡片', 'Card')}
                </text>
                <text x={253} y={27} fontWeight="600">
                  {L('負責人', 'Assignee')}
                </text>
                <text x={16} y={dateHeight + 21} fontWeight="600">
                  {L('版本', 'Releases')}
                </text>
                <text x={84} y={dateHeight + 21} fontSize="11" fill="var(--muted, #64748b)">
                  {L('每版一個菱形', 'One diamond each')}
                </text>
              </g>
              <g clipPath={`url(#${id})`}>
                {ticks.map((at, index) => {
                  const date = new Date(at);
                  const show = activeScale !== 'hour' || date.getHours() % 3 === 0;
                  const weekend = date.getDay() === 6 || date.getDay() === 0;
                  const isMidnight = activeScale !== 'hour' || date.getHours() === 0;
                  return (
                    <g key={at}>
                      {weekend && activeScale !== 'week' && (
                        <rect
                          x={pos(at)}
                          y={headerHeight}
                          width={pos(ticks[index + 1] ?? effectiveRange.to) - pos(at)}
                          height={height - headerHeight}
                          fill="#8998ad"
                          opacity=".07"
                        />
                      )}
                      {isMidnight && (
                        <line
                          x1={pos(at)}
                          x2={pos(at)}
                          y1={headerHeight}
                          y2={height}
                          stroke="#a4afbf"
                          opacity=".35"
                        />
                      )}
                      {show &&
                        (activeScale !== 'hour' ? (
                          <g
                            className="timeline-tick-btn"
                            role="button"
                            tabIndex={0}
                            aria-label={L(
                              `查看 ${formatTickDate(at)} 小時時程`,
                              `Inspect ${formatTickDate(at)} by hour`,
                            )}
                            onClick={() => enterDay(at)}
                            onKeyDown={e => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                enterDay(at);
                              }
                            }}
                          >
                            <rect x={pos(at) + 2} y={8} width={88} height={28} rx={6} fill="transparent" />
                            <text x={pos(at) + 6} y={27} fontWeight="600">
                              {formatTickDate(at)}
                            </text>
                          </g>
                        ) : (
                          <text x={pos(at) + 5} y={27} fontWeight="600">
                            {date.getHours() === 0
                              ? formatTickDate(at)
                              : `${String(date.getHours()).padStart(2, '0')}:00`}
                          </text>
                        ))}
                    </g>
                  );
                })}
              </g>

              {flatItems.map((item, index) => {
                const y = headerHeight + index * rowHeight;
                if (item.kind === 'group') {
                  const g = item.group;
                  const gTitle = g.version
                    ? `${g.version} ${
                        g.released
                          ? `${L('已上線', 'Released')} ${g.releaseAt ? formatDate(g.releaseAt, true) : ''}`
                          : L('進行中', 'In progress')
                      }`
                    : L('未排版本 · 還沒決定上哪一版', 'Unscheduled · Not assigned to a release');
                  const sx = g.start != null ? pos(Math.max(effectiveRange.from, g.start)) : null;
                  const ex = g.end != null ? pos(Math.min(effectiveRange.to, g.end)) : null;
                  return (
                    <g key={`grp-${g.id}`} className="timeline-row">
                      <rect
                        x={0}
                        y={y}
                        width="100%"
                        height={rowHeight}
                        fill="var(--surface-2, #f8fafc)"
                        opacity=".65"
                      />
                      <g
                        data-timeline-label
                        transform={`translate(${pan} 0)`}
                        role="button"
                        tabIndex={0}
                        aria-expanded={!item.collapsed}
                        aria-label={gTitle}
                        onClick={() => setGroupFolded(prev => ({ ...prev, [g.id]: !item.collapsed }))}
                        onKeyDown={e => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setGroupFolded(prev => ({ ...prev, [g.id]: !item.collapsed }));
                          }
                        }}
                      >
                        <rect
                          x={0}
                          y={y}
                          width={labelWidth}
                          height={rowHeight}
                          fill="var(--surface-2, #f8fafc)"
                        />
                        <text x={12} y={y + 23} fontWeight="700">
                          {item.collapsed ? '▸' : '▾'} {trimLabel(gTitle, 28)}
                        </text>
                        <rect x={294} y={y + 8} width={44} height={20} rx={10} fill="#377cf3" opacity=".12" />
                        <text
                          x={316}
                          y={y + 22}
                          textAnchor="middle"
                          fill="#255ee8"
                          fontSize="12"
                          fontWeight="700"
                        >
                          {g.doneCount}/{g.totalCount}
                        </text>
                      </g>
                      <g clipPath={`url(#${id})`}>
                        {sx != null && ex != null && ex > sx && (
                          <path
                            d={`M${sx},${y + 22} V${y + 26} H${ex} V${y + 22}`}
                            fill="none"
                            stroke="#94a3b8"
                            strokeWidth={1.5}
                          />
                        )}
                      </g>
                      <line
                        x1={0}
                        x2="100%"
                        y1={y + rowHeight}
                        y2={y + rowHeight}
                        stroke="#a4afbf"
                        opacity=".32"
                      />
                    </g>
                  );
                }

                const row = item.row;
                const last = row.spans.at(-1);
                const event = row.waiting ?? last;
                const details = [
                  `${row.card.id} ${row.card.title}`,
                  `${L('開卡', 'Created')} ${formatDate(Date.parse(row.card.createdAt), true)}`,
                  ...(row.finished && last
                    ? [`${L('完成', 'Completed')} ${formatDate(last.end, true)}`]
                    : []),
                  `${L('負責人', 'Assignee')} ${row.owner ?? '—'}`,
                  ...[...row.spans, ...(row.waiting ? [row.waiting] : [])].map(
                    span => `${label(span.status)}: ${duration(span.end - span.start)}`,
                  ),
                ].join('\n');
                const tail =
                  event &&
                  within(event.end) &&
                  (!row.finished || (row.waiting && row.waiting.end === now)) &&
                  !row.waiting
                    ? `${label(event.status)} · ${duration(event.end - event.start)}`
                    : '';
                const waitX1 = row.waiting ? pos(Math.max(effectiveRange.from, row.waiting.start)) : 0;
                const waitX2 = row.waiting ? pos(Math.min(effectiveRange.to, row.waiting.end)) : 0;
                const waitLabel = row.releaseVersion
                  ? L(`待上線 ${row.releaseVersion}`, `Release ${row.releaseVersion}`)
                  : L('待上線', 'Pending release');
                const waitPillW = Math.max(82, waitLabel.length * 9 + 16);
                return (
                  <g key={row.card.id} className="timeline-row">
                    <g data-timeline-label transform={`translate(${pan} 0)`}>
                      <rect
                        x={0}
                        y={y}
                        width={labelWidth}
                        height={rowHeight}
                        fill="var(--surface, #ffffff)"
                      />
                    </g>
                    <line
                      x1={0}
                      x2="100%"
                      y1={y + rowHeight}
                      y2={y + rowHeight}
                      stroke="#a4afbf"
                      opacity=".32"
                    />
                    {row.childCount > 0 && !parentsOnly && (
                      <g
                        data-timeline-label
                        transform={`translate(${pan} 0)`}
                        role="button"
                        tabIndex={0}
                        aria-label={
                          row.collapsed
                            ? L('展開子卡', 'Expand children')
                            : L('收合子卡', 'Collapse children')
                        }
                        aria-expanded={!row.collapsed}
                        onClick={() => {
                          const next = { ...folded, [row.card.id]: !row.collapsed };
                          setFolded(next);
                          store.set(storageKey, JSON.stringify(next));
                        }}
                        onKeyDown={e => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            e.currentTarget.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                          }
                        }}
                      >
                        <rect x={6 + row.depth * 14} y={y + 6} width={23} height={24} fill="transparent" />
                        <text x={13 + row.depth * 14} y={y + 23}>
                          {row.collapsed ? '▸' : '▾'}
                        </text>
                      </g>
                    )}
                    <g
                      role="button"
                      tabIndex={0}
                      aria-label={`${row.card.id} ${row.card.title}`}
                      onClick={() => openCard(row.card.id)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          openCard(row.card.id);
                        }
                      }}
                    >
                      <title>{details}</title>
                      <g data-timeline-label transform={`translate(${pan} 0)`}>
                        <rect x={26} y={y} width={labelWidth - 26} height={rowHeight} fill="transparent" />
                        <text x={28 + row.depth * 14} y={y + 23}>
                          {trimLabel(`${row.card.id}  ${row.card.title}`, Math.max(5, 21 - row.depth))}
                        </text>
                        {row.owner && (
                          <rect
                            x={250}
                            y={y + 8}
                            width={92}
                            height={21}
                            rx={10}
                            fill="#377cf3"
                            opacity=".12"
                          />
                        )}
                        <text x={257} y={y + 23} fill="#377cf3">
                          {trimLabel(row.owner ?? '—', 6)}
                        </text>
                      </g>
                      <g clipPath={`url(#${id})`}>
                        <rect x={labelWidth} y={y} width={width} height={rowHeight} fill="transparent" />
                        {row.spans
                          .filter(span => span.end >= effectiveRange.from && span.start < effectiveRange.to)
                          .map((span, i) => {
                            const x = pos(Math.max(effectiveRange.from, span.start));
                            const w = Math.max(6, pos(Math.min(effectiveRange.to, span.end)) - x);
                            return (
                              <rect
                                key={i}
                                x={x}
                                y={y + 10}
                                width={w}
                                height={row.childCount && !row.collapsed ? 10 : 16}
                                rx={4}
                                fill={fill(span.status)}
                                stroke={row.childCount ? fill(span.status) : undefined}
                              />
                            );
                          })}
                        {row.waiting && waitX2 > waitX1 && (
                          <g>
                            <line
                              x1={waitX1}
                              x2={waitX2}
                              y1={y + 18}
                              y2={y + 18}
                              stroke="#137c3d"
                              strokeWidth={2}
                              strokeDasharray="2 3"
                            />
                            {waitX2 - waitX1 >= 44 && (
                              <>
                                <rect
                                  x={(waitX1 + waitX2) / 2 - waitPillW / 2}
                                  y={y + 8}
                                  width={waitPillW}
                                  height={20}
                                  rx={10}
                                  fill="var(--surface, #ffffff)"
                                  stroke="#137c3d"
                                />
                                <text
                                  x={(waitX1 + waitX2) / 2}
                                  y={y + 22}
                                  textAnchor="middle"
                                  fill="#137c3d"
                                  fontSize="11"
                                  fontWeight="600"
                                >
                                  {waitLabel}
                                </text>
                              </>
                            )}
                          </g>
                        )}
                        {row.childCount > 0 && row.collapsed && last && (
                          <text
                            x={pos(Math.max(effectiveRange.from, last.start)) + 5}
                            y={y + 22}
                            fill="#172338"
                            fontWeight="700"
                          >
                            {row.doneCount}/{row.childCount}
                          </text>
                        )}
                        {row.finished && !row.childCount && last && within(last.end) && (
                          <text
                            x={Math.max(pos(last.start), pos(last.end) - 14)}
                            y={y + 23}
                            fill="#137c3d"
                            fontWeight="700"
                          >
                            ✓
                          </text>
                        )}
                        {tail && event && (
                          <text
                            x={pos(event.end) + 8}
                            y={y + 23}
                            fill={
                              event.status === '待處理' || event.status === '待整理'
                                ? 'var(--muted, #475569)'
                                : fill(event.status)
                            }
                            fontWeight="600"
                          >
                            {tail}
                          </text>
                        )}
                      </g>
                    </g>
                  </g>
                );
              })}

              <line
                data-timeline-label
                transform={`translate(${pan} 0)`}
                x1={labelWidth}
                x2={labelWidth}
                y1={0}
                y2={height}
                stroke="#a4afbf"
                opacity=".48"
              />
              <g clipPath={`url(#${id})`} pointerEvents="none">
                {hoveredReleaseId &&
                  releases
                    .filter(r => r.id === hoveredReleaseId)
                    .map(release => (
                      <line
                        key={release.id}
                        x1={pos(release.at)}
                        x2={pos(release.at)}
                        y1={headerHeight}
                        y2={height}
                        stroke="#377cf3"
                        strokeWidth={1.5}
                        strokeDasharray="4 3"
                      />
                    ))}
                {within(now) && (
                  <g>
                    <line
                      x1={todayX}
                      x2={todayX}
                      y1={dateHeight}
                      y2={height}
                      stroke="#e3222b"
                      strokeWidth={2}
                    />
                    <rect
                      x={Math.min(labelWidth + width + tailWidth - 88, todayX - 42)}
                      y={24}
                      width={86}
                      height={20}
                      rx={4}
                      fill="#e3222b"
                    />
                    <text
                      x={Math.min(labelWidth + width + tailWidth - 45, todayX + 1)}
                      y={38}
                      textAnchor="middle"
                      fill="#ffffff"
                      fontSize="11"
                      fontWeight="700"
                    >
                      {L('今天', 'Today')} {formatDate(now, true).split(' ').at(-1)}
                    </text>
                  </g>
                )}
              </g>
              <g clipPath={`url(#${id})`}>
                {releaseLabels
                  .filter(item => item.releases.length === 1)
                  .map(({ x, releases: group }) => {
                    const rel = group[0];
                    const cy = dateHeight + 16;
                    const dx = Math.max(
                      labelWidth + 10,
                      Math.min(pos(rel.at), labelWidth + width + tailWidth - 10),
                    );
                    const details = `${rel.title} · ${formatDate(rel.at, true)}`;
                    return (
                      <g
                        key={rel.id}
                        data-timeline-release-label
                        role="button"
                        aria-label={details}
                        tabIndex={0}
                        onMouseEnter={() => setHoveredReleaseId(rel.id)}
                        onMouseLeave={() => setHoveredReleaseId(null)}
                        onFocus={() => setHoveredReleaseId(rel.id)}
                        onBlur={() => setHoveredReleaseId(null)}
                      >
                        <title>{details}</title>
                        <polygon
                          points={`${dx},${cy - 6} ${dx + 6},${cy} ${dx},${cy + 6} ${dx - 6},${cy}`}
                          fill={rel.released ? '#137c3d' : 'var(--surface, #ffffff)'}
                          stroke="#137c3d"
                          strokeWidth={2}
                        />
                        <text
                          x={Math.max(dx + 10, x + 10)}
                          y={cy + 4}
                          fill={rel.released ? '#137c3d' : 'var(--text, #172338)'}
                          fontSize="12"
                          fontWeight="700"
                        >
                          {rel.version}
                          {!rel.released ? ` ${L('預計', 'Planned')}` : ''}
                        </text>
                      </g>
                    );
                  })}
              </g>
            </svg>
          </div>

          <TimelineClusterButtons
            releaseLabels={releaseLabels}
            pan={pan}
            openClusterKey={openCluster?.key ?? null}
            btnRef={clusterBtnRef}
            onToggle={setOpenCluster}
          />

          {openCluster && (
            <TimelineClusterMenu
              openCluster={openCluster}
              menuRef={clusterMenuRef}
              btnRef={clusterBtnRef}
              onClose={() => setOpenCluster(null)}
              onSelect={rel => {
                setHoveredReleaseId(rel.id);
                setGroupFolded(prev => ({ ...prev, [rel.id]: false }));
                if (scroll.current) {
                  scroll.current.scrollLeft = Math.max(0, pos(rel.at) - labelWidth - 160);
                }
                setOpenCluster(null);
              }}
            />
          )}
        </div>
      )}
    </section>
  );
}
