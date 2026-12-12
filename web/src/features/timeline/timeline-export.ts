import { L, lang } from '../../shared/i18n';
import { statusName } from '../board/work/context';

export const labelWidth = 350;
export const tailWidth = 158;
export const dateHeight = 46;
export const releaseRowHeight = 32;
export const rowHeight = 36;

const colors: Record<string, string> = {
  進行中: '#377cf3',
  待確認: '#f59e0b',
  受阻: '#ef4444',
  已完成: '#9ad9b4',
  已封存: '#9ad9b4',
  waiting: '#137c3d',
};

export const fill = (status: string) => colors[status] ?? '#c7d0dd';

export const label = (status: string) =>
  status === 'waiting' ? L('等上版', 'Awaiting release') : statusName(status);

export const formatDate = (at: number, time = false) =>
  new Intl.DateTimeFormat(lang() === 'en' ? 'en-US' : 'zh-TW', {
    month: 'numeric',
    day: 'numeric',
    ...(time ? { hour: '2-digit', minute: '2-digit', hour12: false } : {}),
  }).format(at);

export const formatTickDate = (at: number) =>
  new Intl.DateTimeFormat(lang() === 'en' ? 'en-US' : 'zh-TW', {
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
  }).format(at);

export const duration = (ms: number) => {
  const minutes = Math.max(0, Math.floor(ms / 60000));
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days) return L(`${days} 天 ${hours % 24} 時`, `${days}d ${hours % 24}h`);
  return hours ? L(`${hours} 小時`, `${hours}h`) : L(`${minutes} 分`, `${minutes}m`);
};

export const fieldDate = (at: number) => {
  const d = new Date(at);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, '0')).join('-');
};

export const trimLabel = (value: string, max: number) => {
  const chars = [...value];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : value;
};

export const legend = ['進行中', '待確認', '受阻', '待處理', '已完成', 'waiting'];

export function exportTimelinePng(
  svg: SVGSVGElement,
  title: string,
  from: number,
  to: number,
  now: number,
  onError: (msg: string) => void,
) {
  const ns = 'http://www.w3.org/2000/svg';
  const outer = document.createElementNS(ns, 'svg');
  const width = svg.width.baseVal.value;
  const height = svg.height.baseVal.value;
  outer.setAttribute('width', String(width));
  outer.setAttribute('height', String(height + 106));
  outer.setAttribute('font-family', 'system-ui, sans-serif');
  outer.setAttribute('fill', '#172338');
  const bg = document.createElementNS(ns, 'rect');
  bg.setAttribute('width', '100%');
  bg.setAttribute('height', '100%');
  bg.setAttribute('fill', 'white');
  outer.append(bg);
  const addText = (x: number, y: number, message: string, size: number, color = '#172338') => {
    const node = document.createElementNS(ns, 'text');
    node.setAttribute('x', String(x));
    node.setAttribute('y', String(y));
    node.setAttribute('font-size', String(size));
    node.setAttribute('fill', color);
    node.textContent = message;
    outer.append(node);
  };
  addText(16, 25, title, 20);
  addText(16, 46, `${formatDate(from)} – ${formatDate(to - 1)}`, 13);
  legend.forEach((status, i) => addText(16 + i * 115, 68, `■ ${label(status)}`, 12, fill(status)));
  const chart = svg.cloneNode(true) as SVGSVGElement;
  chart.setAttribute('y', '78');
  chart.querySelectorAll('[data-timeline-label]').forEach(node => node.removeAttribute('transform'));
  chart.querySelector('[data-timeline-clip]')?.setAttribute('x', String(labelWidth));
  outer.append(chart);
  addText(16, height + 97, `Aigile · ${formatDate(now, true)}`, 12);
  const url = URL.createObjectURL(
    new Blob([new XMLSerializer().serializeToString(outer)], { type: 'image/svg+xml;charset=utf-8' }),
  );
  const picture = new Image();
  picture.onload = () => {
    URL.revokeObjectURL(url);
    const canvas = document.createElement('canvas');
    const ratio = Math.min(
      1,
      8192 / Math.max(width, height + 106),
      Math.sqrt(28_000_000 / (width * (height + 106))),
    );
    canvas.width = Math.ceil(width * ratio);
    canvas.height = Math.ceil((height + 106) * ratio);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(picture, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(blob => {
      if (!blob) return onError(L('無法匯出時程', 'Could not export the timeline'));
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = `${title}-${fieldDate(from)}-${fieldDate(to - 1)}.png`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
    }, 'image/png');
  };
  picture.onerror = () => {
    URL.revokeObjectURL(url);
    onError(L('無法匯出時程', 'Could not export the timeline'));
  };
  picture.src = url;
}
