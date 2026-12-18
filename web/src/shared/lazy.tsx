// 延後載入：頁面與彈窗的程式等用到才下載，第一次開網頁只載外框（npm run web:build 的檔案大小）
// - lazyPage：整頁畫面。載入中與出錯由外框 #page-work 那一層統一處理（換頁時舊畫面留著，等新畫面好了才換）
// - lazyModal：彈窗、抽屜、面板。自己帶一層，載入中什麼都不畫，不會讓底下的頁面變空白
// 第一個畫面出來後，閒置時把其餘畫面依序先抓好（preloadWhenIdle），之後換頁不用等網路
import { lazy, Suspense, type ComponentProps, type ComponentType, type LazyExoticComponent } from 'react';
import { LoadBoundary } from './ui/load-boundary';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyComponent = ComponentType<any>;
type Preload = { preload: () => Promise<unknown> };

const loaders: (() => Promise<unknown>)[] = [];

/** idle: false＝不在閒置時預抓（只有裝起來的 app 才用得到的外框，用瀏覽器開網站的人不該下載）；.preload() 照樣可以用 */
export function lazyPage<T extends AnyComponent>(
  load: () => Promise<T>,
  { idle = true }: { idle?: boolean } = {},
): LazyExoticComponent<T> & Preload {
  if (idle) loaders.push(load);
  return Object.assign(
    lazy(() => load().then(c => ({ default: c }))),
    { preload: load },
  );
}

export function lazyModal<T extends AnyComponent>(
  load: () => Promise<T>,
  recovery?: 'section' | ((props: ComponentProps<T>) => { open: boolean; onClose: () => void }),
): ComponentType<ComponentProps<T>> & Preload {
  // 彈窗只在打開時載入，避免閒置預抓把少用的編輯器也下載下來。
  const Lazy = lazy(() => load().then(c => ({ default: c }))) as unknown as AnyComponent;
  function LazyModal(props: ComponentProps<T>) {
    const drawer = typeof recovery === 'function' ? recovery(props) : undefined;
    return (
      <LoadBoundary kind={recovery === 'section' ? 'section' : 'overlay'} drawer={drawer}>
        <Suspense fallback={null}>
          <Lazy {...props} />
        </Suspense>
      </LoadBoundary>
    );
  }
  return Object.assign(LazyModal, { preload: load });
}

interface NetworkInfo {
  saveData?: boolean;
  effectiveType?: string;
}

let started = false;
/** 第一個畫面出來後呼叫：瀏覽器閒下來時一個一個抓；省流量模式、2G 不抓 */
export function preloadWhenIdle() {
  if (started || typeof window === 'undefined') return;
  started = true;
  const net = (navigator as Navigator & { connection?: NetworkInfo }).connection;
  if (net?.saveData || /2g/.test(net?.effectiveType ?? '')) return;
  // Safari 沒有 requestIdleCallback：等 2 秒再抓
  const idle = (fn: () => void) =>
    typeof window.requestIdleCallback === 'function'
      ? window.requestIdleCallback(fn, { timeout: 5000 })
      : setTimeout(fn, 2000);
  let i = 0;
  const next = () => {
    const load = loaders[i++];
    if (!load) return;
    load().then(
      () => idle(next),
      () => idle(next), // 抓不到就算了，真的打開時再由 LoadBoundary 處理
    );
  };
  idle(next);
}
