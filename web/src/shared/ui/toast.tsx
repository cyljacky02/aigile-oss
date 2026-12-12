import { useSyncExternalStore } from 'react';
import { L } from '../i18n';

let message = '';
let action: ToastAction | undefined;
let timer = 0;
let remaining = 0;
let startedAt = 0;
const DEFAULT_MS = 5000;
const ACTION_MIN_MS = 8000;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach(fn => fn());
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

export interface ToastAction {
  label: string;
  run: () => void;
}

function hide() {
  clearTimeout(timer);
  timer = 0;
  remaining = 0;
  message = '';
  action = undefined;
  emit();
}

function startTimer(ms: number) {
  clearTimeout(timer);
  remaining = ms;
  startedAt = Date.now();
  timer = window.setTimeout(hide, ms);
}

function pauseTimer() {
  if (!timer || !message) return;
  clearTimeout(timer);
  timer = 0;
  remaining = Math.max(0, remaining - (Date.now() - startedAt));
}

function resumeTimer() {
  if (timer || !message || remaining <= 0) return;
  startTimer(remaining);
}

/** act：附一顆按鈕（例如復原），按了就收起提示 */
export function toast(text: string, ms = DEFAULT_MS, act?: ToastAction) {
  message = text;
  action = act;
  startTimer(act ? Math.max(ms, ACTION_MIN_MS) : ms);
  emit();
}

export function ToastHost() {
  const text = useSyncExternalStore(subscribe, () => message);
  return (
    <div
      id="toast"
      className={text ? 'toast' : 'toast is-empty'}
      role="status"
      aria-live="polite"
      aria-label={L('系統提示', 'Notifications')}
      data-testid="toast"
      onMouseEnter={pauseTimer}
      onMouseLeave={resumeTimer}
      onFocus={pauseTimer}
      onBlur={e => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) resumeTimer();
      }}
    >
      {text && (
        <>
          <span>{text}</span>
          {action && (
            <>
              {' '}
              <button
                type="button"
                className="link toast-undo"
                id="toast-act"
                onClick={() => {
                  const run = action?.run;
                  hide();
                  run?.();
                }}
              >
                {action.label}
              </button>
            </>
          )}
          <button
            type="button"
            className="toast-close"
            aria-label={L('關閉提示', 'Dismiss notification')}
            onClick={hide}
          >
            ×
          </button>
        </>
      )}
    </div>
  );
}
