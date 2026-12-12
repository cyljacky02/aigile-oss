export const hour = 60 * 60 * 1000;
export const day = 24 * hour;
export type Scale = 'hour' | 'day' | 'week';
export type SortOrder = 'newest' | 'oldest';

export interface Card {
  id: string;
  parentId: string | null;
  isRelease: boolean;
  releaseVersion: string | null;
  releaseAt: string | null;
  releaseCardId: string | null;
  canScheduleRelease: boolean;
  title: string;
  createdAt: string;
  doneAt: string | null;
  submittedAt: string | null;
  status: string;
  owner: string | null;
  developer: string | null;
  changes: { at: string; from: string; to: string }[];
}

export interface Span {
  start: number;
  end: number;
  status: string;
}

export interface Row {
  card: Card;
  depth: number;
  owner: string | null;
  spans: Span[];
  waiting: Span | null;
  releaseVersion: string | null;
  childCount: number;
  doneCount: number;
  collapsed: boolean;
  finished: boolean;
}

export interface Release {
  id: string;
  version: string;
  title: string;
  at: number;
  released: boolean;
}

export interface ReleaseGroup {
  id: string;
  version: string | null;
  title: string;
  released: boolean;
  releaseAt: number | null;
  doneCount: number;
  totalCount: number;
  start: number | null;
  end: number | null;
  rows: Row[];
}

export const closed = (card: Card) => card.status === '已完成' || card.status === '已封存';
const time = (value: string | null) => (value ? Date.parse(value) : NaN);
const finish = (card: Card, now: number) =>
  closed(card) ? (Number.isFinite(time(card.doneAt)) ? time(card.doneAt) : time(card.createdAt)) : now;

export function cardSpans(card: Card, end: number, finished: boolean): Span[] {
  const start = time(card.createdAt);
  if (finished) return [{ start, end, status: '已完成' }];
  const changes = card.changes
    .map(change => ({ ...change, at: time(change.at) }))
    .filter(change => change.at >= start && change.at < end)
    .sort((a, b) => a.at - b.at);
  const result: Span[] = [{ start, end, status: changes[0]?.from ?? card.status }];
  for (const change of changes) {
    const previous = result.at(-1)!;
    if (previous.status === change.to) continue;
    const prior = result.at(-2);
    if (prior?.status === change.to && change.at - previous.start < 10 * 60 * 1000) {
      prior.end = end;
      result.pop();
    } else {
      previous.end = change.at;
      result.push({ start: change.at, end, status: change.to });
    }
  }
  return result;
}

export function smartRange(cards: Card[], now: number): { from: number; to: number } {
  const openStarts = cards
    .filter(c => !c.isRelease && !closed(c))
    .map(c => time(c.createdAt))
    .filter(Number.isFinite);
  const earliest = openStarts.length ? Math.min(...openStarts) : localDay(now, -2);
  const clampedStart = Math.max(localDay(now, -30), Math.min(earliest, now - 2 * day));
  const spanToNow = Math.max(2 * day, now - clampedStart);
  return { from: clampedStart, to: now + Math.round(spanToNow * 0.25) };
}

export function timeline(
  cards: Card[],
  now: number,
  from: number,
  to: number,
  parentId: string,
  parentsOnly: boolean,
  folded: Record<string, boolean>,
  showArchived: boolean,
  sort: SortOrder,
) {
  const byId = new Map(cards.map(card => [card.id, card]));
  const releases: Release[] = cards.flatMap(card => {
    const at = time(card.releaseAt);
    return card.isRelease && card.releaseVersion && at >= from && at < to
      ? [{ id: card.id, version: card.releaseVersion, title: card.title, at, released: closed(card) }]
      : [];
  });
  const visibleCards = cards
    .filter(card => !card.isRelease && (showArchived || card.status !== '已封存'))
    .sort((a, b) => (sort === 'newest' ? -1 : 1) * (time(a.createdAt) - time(b.createdAt)));
  const visibleById = new Map(visibleCards.map(card => [card.id, card]));
  const children = new Map<string, Card[]>();
  const roots: Card[] = [];
  for (const card of visibleCards) {
    let parent = card.parentId;
    while (parent && !visibleById.has(parent)) parent = byId.get(parent)?.parentId ?? null;
    if (!parent) {
      roots.push(card);
      continue;
    }
    const group = children.get(parent) ?? [];
    group.push(card);
    children.set(parent, group);
  }
  const parents = visibleCards.filter(card => children.has(card.id));
  const hasSubmission = (card: Card) => !card.isRelease && Number.isFinite(time(card.submittedAt));
  const releaseCardOf = (card: Card) => byId.get(card.releaseCardId ?? '');
  const releaseEnd = (card: Card) => time(releaseCardOf(card)?.releaseAt ?? null);
  const endOf = (card: Card) =>
    hasSubmission(card) && !closed(card)
      ? Math.max(time(card.submittedAt), releaseEnd(card) || now)
      : finish(card, now);
  const result: Row[] = [];
  const visited = new Set<string>();
  function add(card: Card, depth: number) {
    if (visited.has(card.id)) return;
    visited.add(card.id);
    const group = children.get(card.id) ?? [];
    const start = time(card.createdAt);
    const submitted = hasSubmission(card) ? time(card.submittedAt) : NaN;
    const waitingUntil = Number.isFinite(submitted) ? releaseEnd(card) || (closed(card) ? NaN : now) : NaN;
    const finished = closed(card) || Number.isFinite(submitted);
    const ownEnd = Number.isFinite(submitted) ? submitted : finish(card, now);
    const solidEnd = group.reduce((end, child) => Math.max(end, endOf(child)), ownEnd);
    const visible = start < to && Math.max(solidEnd, waitingUntil || 0) >= from;
    const collapsed = parentsOnly || (folded[card.id] ?? (closed(card) && parentId !== card.id));
    if (visible && (!parentsOnly || group.length)) {
      result.push({
        card,
        depth,
        owner: (finished && card.developer) || card.owner,
        spans: group.length
          ? [{ start, end: solidEnd, status: closed(card) ? '已完成' : card.status }]
          : cardSpans(card, Math.max(start, solidEnd), finished),
        waiting: waitingUntil > submitted ? { start: submitted, end: waitingUntil, status: 'waiting' } : null,
        releaseVersion: releaseCardOf(card)?.releaseVersion ?? null,
        childCount: group.length,
        doneCount: group.filter(child => closed(child) || hasSubmission(child)).length,
        collapsed,
        finished,
      });
    }
    if (!collapsed) for (const child of group) add(child, depth + 1);
  }
  const selected = visibleById.get(parentId);
  if (selected) add(selected, 0);
  else for (const card of roots) add(card, 0);
  return { rows: result, parents, releases };
}

export function groupByRelease(rows: Row[], cards: Card[]): ReleaseGroup[] {
  const byId = new Map(cards.map(c => [c.id, c]));
  const map = new Map<string, Row[]>();
  for (const row of rows) {
    const key =
      row.card.releaseCardId && byId.has(row.card.releaseCardId) ? row.card.releaseCardId : '__unscheduled__';
    const list = map.get(key) ?? [];
    list.push(row);
    map.set(key, list);
  }
  const groups: ReleaseGroup[] = [];
  for (const [id, list] of map) {
    const rel = id === '__unscheduled__' ? undefined : byId.get(id);
    const released = rel ? closed(rel) : false;
    const releaseAt = rel && Number.isFinite(time(rel.releaseAt)) ? time(rel.releaseAt) : null;
    const starts = list.flatMap(r => r.spans.map(s => s.start)).filter(Number.isFinite);
    const ends = list
      .flatMap(r => [...r.spans.map(s => s.end), ...(r.waiting ? [r.waiting.end] : [])])
      .filter(Number.isFinite);
    groups.push({
      id,
      version: rel?.releaseVersion ?? null,
      title: rel?.title ?? '',
      released,
      releaseAt,
      doneCount: list.filter(r => r.finished).length,
      totalCount: list.length,
      start: starts.length ? Math.min(...starts) : null,
      end: ends.length ? Math.max(...ends) : null,
      rows: list,
    });
  }
  return groups.sort((a, b) => {
    const rank = (g: ReleaseGroup) => (g.id === '__unscheduled__' ? 1 : g.released ? 2 : 0);
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    return (b.releaseAt ?? 0) - (a.releaseAt ?? 0);
  });
}

export interface ReleaseLabel {
  x: number;
  lane: number;
  width: number;
  releases: Release[];
}

const maxReleaseLabelWidth = 104;
export function layoutReleases(
  releases: Release[],
  pos: (at: number) => number,
  left: number,
  right: number,
) {
  const labels: ReleaseLabel[] = [];
  for (const release of [...releases].sort((a, b) => a.at - b.at)) {
    const x = Math.max(left, Math.min(pos(release.at), right - maxReleaseLabelWidth));
    const last = labels.at(-1);
    if (last && x < last.x + last.width + 8) {
      last.releases.push(release);
      last.width = maxReleaseLabelWidth;
    } else {
      const width = Math.min(
        maxReleaseLabelWidth,
        26 + release.version.length * 8 + (release.released ? 0 : 28),
      );
      labels.push({ x, lane: 0, width, releases: [release] });
    }
  }
  return labels;
}

export function localDay(value: number, offset = 0) {
  const date = new Date(value);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset).getTime();
}

export function rangeTicks(from: number, to: number, scale: Scale) {
  const result: number[] = [];
  let at = scale === 'hour' ? from : localDay(from);
  while (at < to) {
    if (at >= from) result.push(at);
    at = scale === 'hour' ? at + hour : localDay(at, scale === 'day' ? 1 : 7);
  }
  return result;
}
