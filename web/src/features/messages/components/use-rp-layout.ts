import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { hasFieldSizing } from '../../../shared/ui/field-sizing';
import type { RpField } from '../types';

/**
 * 量尺寸（照舊版 rpMeasure／rpGrow／rpAlign）：
 * 唯讀時超過 3 行的段落要出現「展開」；修改時輸入框跟著字長高，標題列右邊留跟捲軸一樣寬
 */
export function useRpLayout(editing: boolean) {
  const head = useRef<HTMLDivElement | null>(null);
  const body = useRef<HTMLDivElement | null>(null);
  const [long, setLong] = useState<RpField[]>([]);
  // 彈窗掛上、視窗寬度變了都要重量一次
  const [, setRound] = useState(0);
  const redraw = useCallback(() => setRound(n => n + 1), []);
  const onHead = useCallback(
    (element: HTMLDivElement | null) => {
      head.current = element;
      if (element) redraw();
    },
    [redraw],
  );
  const onBody = useCallback(
    (element: HTMLDivElement | null) => {
      body.current = element;
      if (element) redraw();
    },
    [redraw],
  );
  useEffect(() => {
    window.addEventListener('resize', redraw);
    return () => window.removeEventListener('resize', redraw);
  }, [redraw]);
  // 每次畫完都量（內容、展開、寬度都會改高度）；值沒變 setLong 不會重畫
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const content = body.current;
    const title = head.current;
    if (!content || !title) return;
    if (editing) {
      if (!hasFieldSizing) {
        for (const area of content.querySelectorAll('textarea')) {
          area.style.height = 'auto';
          area.style.height = `${area.scrollHeight + 2}px`;
        }
      }
      const pad =
        parseFloat(getComputedStyle(content).paddingRight) + content.offsetWidth - content.clientWidth;
      title.style.paddingRight = `${pad}px`;
      return;
    }
    title.style.paddingRight = '';
    const next = [...content.querySelectorAll<HTMLElement>('[data-rp-txt]')]
      .filter(el => el.scrollHeight > (parseFloat(getComputedStyle(el).lineHeight) || 22) * 3 + 2)
      .map(el => el.dataset.rpTxt as RpField);
    setLong(old => (old.join() === next.join() ? old : next));
  });
  return { head, onHead, onBody, long };
}
