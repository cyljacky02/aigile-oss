// 流程編輯器「地圖」分頁：n8n 式流程圖（節點、決策點分支、平行群組、SVG 實線與退回虛線、拖曳設同時進行、AI 草稿預覽）
import { useQuery } from '@tanstack/react-query';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../../shared/api/api';
import { useParticipants } from '../../../shared/api/queries';
import { L, lang } from '../../../shared/i18n';
import {
  buildDiagramLayout,
  extractBackEdges,
  stepBriefSummary,
  stepHasApprovalLock,
  type DiagramEdge,
  type DiagramItem,
} from '../flow-diagram';
import { ownerLabel, ownerTitle } from '../owner-options';
import type { WorkflowStepConfig } from '../types';
import type { FlowAutomationResponse } from './automation/types';
import { stepNotificationLines } from './workflow-step-notifications';
import { scrollBehavior } from '../../../shared/ui/motion';

interface RectBox {
  l: number;
  t: number;
  r: number;
  bt: number;
  m: number;
  x: number;
}

interface SvgEdge {
  d: string;
  cls: 'go' | 'bk';
  tip?: string;
}

export function WorkflowMapView({
  project,
  flowId,
  steps,
  selectedStepId,
  aiPreviewSteps,
  aiPreviewHide = false,
  aiPreviewExtra = '',
  aiPreviewStepsSame = false,
  onToggleAiPreview,
  onApplyAiPreview,
  onSelectStep,
  onMakeParallel,
  onAddAfter,
  onAddFirst,
  onOpenAi,
}: {
  project?: string;
  flowId?: string;
  steps: WorkflowStepConfig[];
  selectedStepId: string | null;
  aiPreviewSteps?: WorkflowStepConfig[] | null;
  aiPreviewHide?: boolean;
  aiPreviewExtra?: string;
  aiPreviewStepsSame?: boolean;
  onToggleAiPreview?: (show: boolean) => void;
  onApplyAiPreview?: (mode: 'replace' | 'append' | 'no') => void;
  onSelectStep: (stepId: string) => void;
  onMakeParallel: (draggedId: string, targetId: string) => void;
  onAddAfter?: (afterStepId: string) => void;
  onAddFirst?: () => void;
  onOpenAi?: () => void;
}) {
  const en = lang() === 'en';
  const people = useParticipants().data ?? [];
  const { data: extData } = useQuery({
    queryKey: ['flow-ext', project ?? ''],
    queryFn: () => api<FlowAutomationResponse>(`/api/projects/${encodeURIComponent(project!)}/flow-ext`),
    enabled: !!project,
  });
  const connections = extData?.connections ?? [];
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const [fitAll, setFitAll] = useState(false);
  const [svgEdges, setSvgEdges] = useState<SvgEdge[]>([]);
  const [scaleMetrics, setScaleMetrics] = useState<{ z: number; w?: number; h?: number }>({ z: 1 });
  const [visibleRange, setVisibleRange] = useState('');
  const [needNav, setNeedNav] = useState(false);
  const [tip, setTip] = useState<{ text: string; left: number; top: number } | null>(null);

  const wrapRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<HTMLDivElement>(null);
  const stagesRef = useRef<HTMLDivElement>(null);

  const showingPreview = !!(aiPreviewSteps?.length && !aiPreviewHide && !aiPreviewStepsSame);
  const renderSteps = showingPreview ? aiPreviewSteps! : steps;

  const layout = useMemo(() => buildDiagramLayout(renderSteps), [renderSteps]);
  const backEdges = useMemo(() => extractBackEdges(renderSteps), [renderSteps]);

  const currentSignatures = useMemo(
    () =>
      new Map(
        steps.map(s => [
          s.name,
          JSON.stringify((s.text?.lines ?? []).map(l => l.text)) + '|' + (s.assignee?.id ?? ''),
        ]),
      ),
    [steps],
  );

  const indexMap = useMemo(() => {
    const m = new Map<string, number>();
    renderSteps.forEach((s, idx) => m.set(s.id, idx + 1));
    return m;
  }, [renderSteps]);

  const updateWhere = useCallback(() => {
    const map = mapRef.current;
    const stages = stagesRef.current;
    if (!map || !stages) return;
    const vr = map.getBoundingClientRect();
    const nodes = [...stages.querySelectorAll<HTMLElement>('[data-wf-node]')];
    const seen = nodes
      .map((el, i) => [i, el.getBoundingClientRect()] as const)
      .filter(([, r]) => r.left + r.width / 2 > vr.left && r.left + r.width / 2 < vr.right)
      .map(([i]) => i + 1);
    setVisibleRange(
      seen.length
        ? L(
            `第 ${Math.min(...seen)}–${Math.max(...seen)} 步／共 ${nodes.length} 步`,
            `${Math.min(...seen)}–${Math.max(...seen)} of ${nodes.length}`,
          )
        : '',
    );
  }, []);

  const measureEdges = useCallback(() => {
    const stages = stagesRef.current;
    const map = mapRef.current;
    if (!stages || !map) return;

    const wrapRect = stages.getBoundingClientRect();
    const relRect = (el: HTMLElement | null): RectBox | null => {
      if (!el) return null;
      let l = 0;
      let t = 0;
      let cur: HTMLElement | null = el;
      while (cur && cur !== stages) {
        l += cur.offsetLeft;
        t += cur.offsetTop;
        cur = cur.offsetParent as HTMLElement | null;
      }
      if (!cur && wrapRect.width > 0) {
        const r = el.getBoundingClientRect();
        l = r.left - wrapRect.left;
        t = r.top - wrapRect.top;
      }
      return {
        l,
        t,
        r: l + el.offsetWidth,
        bt: t + el.offsetHeight,
        m: t + el.offsetHeight / 2,
        x: l + el.offsetWidth / 2,
      };
    };

    const nodeRect = (id: string) =>
      relRect(stages.querySelector<HTMLElement>(`[data-wf-node="${CSS.escape(id)}"]`));
    const pillRect = (decId: string, optId: string) =>
      relRect(
        stages.querySelector<HTMLElement>(
          `[data-wf-pill="${CSS.escape(decId)}"][data-wf-opt="${CSS.escape(optId)}"]`,
        ),
      );
    const endRect = (optId: string) =>
      relRect(stages.querySelector<HTMLElement>(`[data-wf-end="${CSS.escape(optId)}"]`));

    const nextEdges: SvgEdge[] = [];
    const pushGo = (from: RectBox | null, to: RectBox | null, tipText?: string) => {
      if (!from || !to) return;
      const x0 = Math.max(from.r, to.l - 42);
      const c = Math.max(12, (to.l - x0) / 2);
      const d = `M${from.r} ${from.m} H${x0} C${x0 + c} ${from.m} ${to.l - c} ${to.m} ${to.l - 2} ${to.m}`;
      nextEdges.push({ d, cls: 'go', tip: tipText });
    };

    const edgeFrom = (edge: DiagramEdge): RectBox | null =>
      layout.root && edge.opt ? pillRect(edge.id, edge.opt) : nodeRect(edge.id);

    for (const step of renderSteps) {
      const toBox = nodeRect(step.id);
      if (!toBox) continue;
      for (const edge of layout.incomingEdges.get(step.id) ?? []) {
        pushGo(edgeFrom(edge), toBox);
      }
      if (layout.root && step.kind === 'decision' && step.decision?.options) {
        const branches = layout.root
          .flatMap(function collect(item: DiagramItem): DiagramItem[] {
            if (item.kind === 'parallel') return item.lanes.flatMap(lane => lane.flatMap(collect));
            if (item.kind === 'decision') return [item, ...item.opts.flatMap(o => o.seq.flatMap(collect))];
            return [];
          })
          .find(item => item.kind === 'decision' && item.step.id === step.id);
        for (const opt of step.decision.options) {
          pushGo(toBox, pillRect(step.id, opt.id));
          if (opt.end && branches?.kind === 'decision') {
            const b = branches.opts.find(x => x.id === opt.id);
            for (const exitEdge of b?.exits ?? []) {
              pushGo(edgeFrom(exitEdge), endRect(opt.id));
            }
          }
        }
      }
    }

    const allBoxes = renderSteps.map(s => nodeRect(s.id)).filter((b): b is RectBox => !!b);
    const mid = allBoxes.reduce((sum, b) => sum + b.m, 0) / (allBoxes.length || 1);
    let up = 0;
    let down = 0;
    for (const bk of backEdges) {
      const fromBox = nodeRect(bk.fromId);
      const toBox = nodeRect(bk.toId);
      if (!fromBox || !toBox) continue;
      const between = allBoxes.filter(b => b.x >= toBox.x - 2 && b.x <= fromBox.x + 2);
      const above =
        fromBox.m < mid - 4 ||
        (between.every(b => b.t >= fromBox.t - 4) && between.some(b => b.t > fromBox.bt));
      const y = above
        ? Math.min(...between.map(b => b.t)) - 42 - 12 * (up++ % 2)
        : Math.max(...between.map(b => b.bt)) + 20 + 14 * (down++ % 3);
      const d = above
        ? `M${fromBox.x + 56} ${fromBox.t} C${fromBox.x + 56} ${y} ${toBox.x + 16} ${y} ${toBox.x + 16} ${toBox.t - 2}`
        : `M${fromBox.x - 16} ${fromBox.bt} C${fromBox.x - 16} ${y + 10} ${toBox.x + 16} ${y + 10} ${toBox.x + 16} ${toBox.bt + 2}`;
      const label = L(
        `「${bk.fromName}」不同意退回「${bk.toName}」`,
        `"${bk.fromName}" rejected → back to "${bk.toName}"`,
      );
      nextEdges.push({ d, cls: 'bk', tip: label });
    }

    setSvgEdges(nextEdges);

    const pad = parseFloat(getComputedStyle(map).paddingLeft || '28') * 2;
    const room = map.clientWidth - pad;
    const w = stages.offsetWidth;
    const h = stages.offsetHeight;
    const over = stages.scrollWidth > room + 2 || w > room + 2;
    setNeedNav(over || fitAll);
    if (fitAll && over && w > 0) {
      const z = Math.max(0.55, Math.min(1, room / w));
      setScaleMetrics({ z, w: Math.ceil(w * z), h: Math.ceil(h * z) });
    } else {
      setScaleMetrics({ z: 1 });
    }
    updateWhere();
  }, [backEdges, fitAll, layout, renderSteps, updateWhere]);

  useLayoutEffect(() => {
    measureEdges();
    const ro = new ResizeObserver(() => measureEdges());
    if (mapRef.current) ro.observe(mapRef.current);
    if (stagesRef.current) ro.observe(stagesRef.current);
    return () => ro.disconnect();
  }, [measureEdges]);

  if (!steps.length && !showingPreview && !aiPreviewSteps?.length) {
    return (
      <div className="wf-empty-box" data-testid="workflow-map-empty">
        <b>{L('這條流程還沒有步驟', 'No steps yet')}</b>
        <div className="row wrap">
          {onOpenAi && (
            <button
              type="button"
              className="btn small primary"
              data-testid="flow-ai-empty"
              onClick={onOpenAi}
            >
              💬 {L('跟 AI 討論', 'Discuss with AI')}
            </button>
          )}
          {onAddFirst && (
            <button type="button" className="btn small" data-testid="wf-add-first" onClick={onAddFirst}>
              {L('＋ 加第一步', '＋ Add first step')}
            </button>
          )}
        </div>
      </div>
    );
  }

  const renderNode = (step: WorkflowStepConfig) => {
    const num = indexMap.get(step.id) ?? 1;
    const isDecision = step.kind === 'decision';
    const selected = !showingPreview && step.id === selectedStepId;
    const isOver = !showingPreview && overId === step.id && draggingId !== step.id;
    const sig = JSON.stringify((step.text?.lines ?? []).map(l => l.text)) + '|' + (step.assignee?.id ?? '');
    const isPropNew = showingPreview && currentSignatures.get(step.name) !== sig;
    const owner = step.auto
      ? L('自動', 'Auto')
      : step.assignee.kind === 'lead'
        ? L('@專案負責人', '@Project lead')
        : step.assignee.id
          ? `@${step.assignee.kind === 'person' ? ownerLabel(step.assignee, people) : step.assignee.id}`
          : L('未指定', 'Unassigned');
    const ownerTip = step.assignee.kind === 'person' ? ownerTitle(step.assignee, people) : undefined;
    const summary = stepBriefSummary(step, en);
    const hasLock = stepHasApprovalLock(step);
    const notifyLines = stepNotificationLines(step, flowId, connections, people);
    const bellTip = notifyLines.length
      ? `${L('🔔 這一步會送通知', '🔔 Notifications on this step')}\n${notifyLines.join('\n')}`
      : '';

    return (
      <div key={step.id} className="wf-node-wrap">
        <button
          type="button"
          draggable={!showingPreview && !!layout.root}
          className={`wf-node${isDecision ? ' dec' : ''}${selected ? ' on' : ''}${isOver ? ' drop-over' : ''}${isPropNew ? ' prop-new' : ''}`}
          data-wf-node={step.id}
          data-testid={`wf-map-node-${step.id}`}
          data-step-id={showingPreview ? undefined : step.id}
          onClick={() => {
            if (!showingPreview) onSelectStep(step.id);
          }}
          onDragStart={() => {
            if (!showingPreview) setDraggingId(step.id);
          }}
          onDragEnd={() => {
            setDraggingId(null);
            setOverId(null);
          }}
          onDragOver={e => {
            if (showingPreview) return;
            e.preventDefault();
            if (draggingId && draggingId !== step.id) setOverId(step.id);
          }}
          onDragLeave={() => {
            if (overId === step.id) setOverId(null);
          }}
          onDrop={e => {
            if (showingPreview) return;
            e.preventDefault();
            if (draggingId && draggingId !== step.id) {
              onMakeParallel(draggingId, step.id);
            }
            setDraggingId(null);
            setOverId(null);
          }}
        >
          <span className="wf-node-head">
            <span className="wf-node-title">{`${num} · ${step.name}`}</span>
            {notifyLines.length > 0 && (
              <span
                className="wf-node-bell"
                data-wf-bell={step.id}
                title={bellTip}
                aria-label={bellTip}
                onMouseEnter={e => {
                  const wrap = wrapRef.current?.getBoundingClientRect();
                  if (!wrap) return;
                  const r = e.currentTarget.getBoundingClientRect();
                  setTip({
                    text: bellTip,
                    left: r.left - wrap.left + r.width / 2,
                    top: r.top - wrap.top - 8,
                  });
                }}
                onMouseLeave={() => setTip(null)}
              >
                🔔
              </span>
            )}
          </span>
          <span className="wf-node-sub">
            <span title={ownerTip}>{owner}</span>
            {summary.length > 0 && <span>· {summary.join(' · ')}</span>}
            {isDecision && <span>· {L('決策點', 'Decision')}</span>}
          </span>
          {hasLock && <span className="wf-node-lock">🔒 {L('要同意', 'Approval')}</span>}
        </button>
        {!showingPreview && onAddAfter && (
          <button
            type="button"
            className="wf-node-plus"
            title={L('接在後面加一步', 'Add a step after')}
            aria-label={L(`在「${step.name}」後面加一步`, `Add step after "${step.name}"`)}
            onClick={e => {
              e.stopPropagation();
              onAddAfter(step.id);
            }}
          >
            ＋
          </button>
        )}
      </div>
    );
  };

  const renderSeq = (seq: DiagramItem[]): React.ReactNode => (
    <div className="wf-map-lane">
      {seq.map((item, idx) => {
        if (item.kind === 'parallel') {
          return (
            <div key={`par-${idx}`} className="wf-stage-par">
              <span className="tag">{L('同時進行，都過才往下', 'In parallel; all must pass')}</span>
              {item.lanes.map((lane, lIdx) => (
                <div key={`lane-${lIdx}`}>{renderSeq(lane)}</div>
              ))}
            </div>
          );
        }
        if (item.kind === 'decision') {
          return (
            <div key={item.step.id} className="wf-dbox">
              {renderNode(item.step)}
              <div className="wf-brs">
                {item.opts.map(opt => (
                  <div key={opt.id} className="wf-br">
                    <span
                      className="wf-pill"
                      data-wf-pill={item.step.id}
                      data-wf-opt={opt.id}
                      title={opt.label}
                    >
                      {opt.label || '？'}
                    </span>
                    {opt.seq.length > 0 && renderSeq(opt.seq)}
                    {opt.end && (
                      <span className="wf-endp" data-wf-end={opt.id}>
                        {L('結束', 'End')}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          );
        }
        return renderNode(item.step);
      })}
    </div>
  );

  return (
    <div className="wf-map stack" data-testid="workflow-map-view">
      {aiPreviewSteps && aiPreviewSteps.length > 0 && (
        <div className="wf-prop-bar" data-testid="flow-ai-preview-bar">
          {aiPreviewStepsSame ? (
            <span>
              {L(
                '步驟沒有變。按「放進流程」套用下面這項，還要儲存才生效。',
                'Steps are unchanged. Put it in, then save.',
              )}{' '}
              {aiPreviewExtra && <b>{aiPreviewExtra}</b>}
            </span>
          ) : (
            <>
              <span className="wf-seg">
                <button type="button" aria-pressed={!aiPreviewHide} onClick={() => onToggleAiPreview?.(true)}>
                  {L('看 AI 提的', 'AI draft')}
                </button>
                <button type="button" aria-pressed={aiPreviewHide} onClick={() => onToggleAiPreview?.(false)}>
                  {L('看現在的', 'Current')}
                </button>
              </span>
              <span>
                {L(
                  `AI 提了 ${aiPreviewSteps.length} 步（虛線格）；按「放進流程」才變實格，還要儲存才生效。`,
                  `${aiPreviewSteps.length} step(s) from AI (dashed). Put it in, then save.`,
                )}{' '}
                {aiPreviewExtra && <b>{aiPreviewExtra}</b>}
              </span>
            </>
          )}
          <span className="grow" />
          <button
            type="button"
            className="btn small primary"
            data-testid="flow-ai-put-replace"
            onClick={() => onApplyAiPreview?.('replace')}
          >
            {L('放進流程', 'Put it in')}
          </button>
          {!aiPreviewStepsSame && steps.length > 0 && (
            <button
              type="button"
              className="btn small"
              data-testid="flow-ai-put-append"
              onClick={() => onApplyAiPreview?.('append')}
            >
              {L('接在後面', 'Add to the end')}
            </button>
          )}
          <button
            type="button"
            className="btn small"
            data-testid="flow-ai-put-dismiss"
            onClick={() => onApplyAiPreview?.('no')}
          >
            {L('不要', 'Dismiss')}
          </button>
        </div>
      )}

      <div className="wf-map-wrap" ref={wrapRef}>
        {needNav && (
          <div className="wf-map-nav">
            {!fitAll && (
              <>
                <button
                  type="button"
                  className="btn small"
                  aria-label={L('往左', 'Scroll left')}
                  onClick={() => {
                    const m = mapRef.current;
                    if (m) m.scrollBy({ left: -m.clientWidth * 0.7, behavior: scrollBehavior() });
                  }}
                >
                  ‹
                </button>
                <button
                  type="button"
                  className="btn small"
                  aria-label={L('往右', 'Scroll right')}
                  onClick={() => {
                    const m = mapRef.current;
                    if (m) m.scrollBy({ left: m.clientWidth * 0.7, behavior: scrollBehavior() });
                  }}
                >
                  ›
                </button>
              </>
            )}
            <button
              type="button"
              className="btn small"
              data-testid="wf-map-fit"
              aria-pressed={fitAll}
              onClick={() => setFitAll(v => !v)}
            >
              {fitAll ? L('原來大小', 'Full size') : L('整條看', 'Fit all')}
            </button>
            {visibleRange && <span className="pos">{visibleRange}</span>}
          </div>
        )}

        <div
          className="wf-map-canvas"
          ref={mapRef}
          onScroll={updateWhere}
          onMouseMove={e => {
            const hit = (e.target as Element | null)?.closest?.('path.hit');
            if (!hit || !wrapRef.current) {
              if (tip) setTip(null);
              return;
            }
            const tText = hit.getAttribute('data-tip');
            if (!tText) return;
            const wr = wrapRef.current.getBoundingClientRect();
            setTip({
              text: tText,
              left: Math.min(e.clientX - wr.left + 10, Math.max(20, wr.width - 220)),
              top: Math.max(8, e.clientY - wr.top - 34),
            });
          }}
          onMouseLeave={() => setTip(null)}
        >
          <div
            className="wf-map-scale"
            style={
              scaleMetrics.w ? { width: `${scaleMetrics.w}px`, height: `${scaleMetrics.h}px` } : undefined
            }
          >
            <div
              className="wf-map-stages"
              ref={stagesRef}
              style={scaleMetrics.z < 1 ? { transform: `scale(${scaleMetrics.z})` } : undefined}
            >
              {layout.root ? (
                renderSeq(layout.root)
              ) : (
                <div className="wf-map-lane">
                  {layout.columns.map((col, idx) => (
                    <div key={idx} className="stack" style={{ gap: 20 }}>
                      {col.map(renderNode)}
                    </div>
                  ))}
                </div>
              )}
              <svg className="wf-edges" aria-hidden="true">
                <defs>
                  <marker
                    id="wf-arrow-go"
                    viewBox="0 0 8 8"
                    markerWidth="7"
                    markerHeight="7"
                    refX="7"
                    refY="4"
                    orient="auto"
                  >
                    <path d="M0 0 8 4 0 8z" fill="var(--muted)" stroke="none" />
                  </marker>
                  <marker
                    id="wf-arrow-bk"
                    viewBox="0 0 8 8"
                    markerWidth="7"
                    markerHeight="7"
                    refX="7"
                    refY="4"
                    orient="auto"
                  >
                    <path d="M0 0 8 4 0 8z" fill="#d97706" stroke="none" />
                  </marker>
                </defs>
                {svgEdges.map((edge, idx) => (
                  <g key={idx}>
                    <path className={edge.cls} d={edge.d} markerEnd={`url(#wf-arrow-${edge.cls})`} />
                    {edge.tip && <path className="hit" d={edge.d} data-tip={edge.tip} />}
                  </g>
                ))}
              </svg>
            </div>
          </div>
        </div>
        {tip && (
          <div className="wf-map-tip" style={{ left: tip.left, top: tip.top, whiteSpace: 'pre-line' }}>
            {tip.text}
          </div>
        )}
      </div>

      <div className="wf-legend">
        <span>{L('實線：往下走', 'Solid: moves on')}</span>
        <span>{L('虛線：不同意退回（滑過看退回哪一步）', 'Dashed: goes back (hover to see where)')}</span>
        <span>
          {L(
            '點方塊在右側編輯；把一步拖到另一步上可設為同時進行',
            'Click a step to edit; drag one onto another to run in parallel',
          )}
        </span>
      </div>
    </div>
  );
}
