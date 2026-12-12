import type { RefObject } from 'react';
import { L } from '../../shared/i18n';
import type { Release, ReleaseLabel } from './model';
import { dateHeight, formatDate, labelWidth, releaseRowHeight } from './timeline-export';

export function TimelineClusterButtons({
  releaseLabels,
  pan,
  openClusterKey,
  btnRef,
  onToggle,
}: {
  releaseLabels: ReleaseLabel[];
  pan: number;
  openClusterKey: string | null;
  btnRef: RefObject<HTMLButtonElement | null>;
  onToggle: (next: { key: string; x: number; releases: Release[] } | null) => void;
}) {
  return (
    <>
      {releaseLabels
        .filter(item => item.releases.length > 1)
        .map(({ x, releases: group }) => {
          const key = group.map(r => r.id).join(',');
          const leftPx = Math.max(labelWidth + 4, x - pan);
          const isOpen = openClusterKey === key;
          return (
            <button
              key={key}
              ref={el => {
                if (isOpen) btnRef.current = el;
              }}
              type="button"
              className="timeline-cluster-btn"
              style={{ left: `${leftPx}px`, top: `${dateHeight + 4}px` }}
              aria-expanded={isOpen}
              aria-haspopup="menu"
              aria-label={L(
                `${group.length} 個版本，按 Enter 展開`,
                `${group.length} releases, press Enter to expand`,
              )}
              onClick={e => {
                btnRef.current = e.currentTarget;
                onToggle(isOpen ? null : { key, x: leftPx, releases: group });
              }}
            >
              +{group.length} {L('個版本', 'releases')} ▾
            </button>
          );
        })}
    </>
  );
}

export function TimelineClusterMenu({
  openCluster,
  menuRef,
  btnRef,
  onSelect,
  onClose,
}: {
  openCluster: { key: string; x: number; releases: Release[] };
  menuRef: RefObject<HTMLDivElement | null>;
  btnRef: RefObject<HTMLButtonElement | null>;
  onSelect: (rel: Release) => void;
  onClose: () => void;
}) {
  return (
    <div
      ref={menuRef}
      className="timeline-cluster-menu"
      role="menu"
      style={{
        left: `${Math.max(labelWidth + 4, openCluster.x)}px`,
        top: `${dateHeight + releaseRowHeight + 2}px`,
      }}
      onKeyDown={e => {
        const btns = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
        const idx = btns.indexOf(document.activeElement as HTMLButtonElement);
        if (e.key === 'Escape') {
          e.preventDefault();
          onClose();
          btnRef.current?.focus();
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          btns[(idx + 1) % btns.length]?.focus();
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          btns[(idx - 1 + btns.length) % btns.length]?.focus();
        }
      }}
    >
      <div className="timeline-cluster-head">
        {L(
          `範圍內 ${openCluster.releases.length} 個版本`,
          `${openCluster.releases.length} releases in range`,
        )}
      </div>
      {openCluster.releases.map(rel => (
        <button
          key={rel.id}
          type="button"
          role="menuitem"
          className="timeline-cluster-item"
          onClick={() => onSelect(rel)}
        >
          <b>{rel.version}</b>
          <span className="muted small">{formatDate(rel.at, true)}</span>
          <span className={rel.released ? 'is-done' : 'is-plan'}>
            {rel.released ? L('已上線', 'Released') : L('預計', 'Planned')}
          </span>
        </button>
      ))}
    </div>
  );
}
