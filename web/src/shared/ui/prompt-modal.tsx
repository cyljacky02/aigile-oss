// 單一欄位的小視窗（舊版 promptName）
import { useCallback, useState, type ReactNode } from 'react';
import { t } from '../i18n';
import { Modal } from './modal';

export function PromptModal(props: {
  title: string;
  label: string;
  value: string;
  max: number;
  hint?: string;
  onDone: (value: string | null) => void;
}) {
  const [value, setValue] = useState(props.value);
  const done = () => props.onDone(value.trim());
  return (
    <Modal
      title={props.title}
      size="narrow"
      onClose={() => props.onDone(null)}
      foot={
        <>
          <button className="btn" type="button" onClick={() => props.onDone(null)}>
            {t('取消')}
          </button>
          <button className="btn primary" type="button" data-pn="1" onClick={done}>
            {t('確定')}
          </button>
        </>
      }
    >
      <label className="field">
        <span className="field-label">{props.label}</span>
        <input
          id="pn-input"
          autoFocus
          maxLength={props.max}
          value={value}
          onChange={e => setValue(e.target.value)}
          onFocus={e => e.target.select()}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) done();
          }}
        />
        <span className="field-hint pn-count" aria-hidden="true">
          {value.length} / {props.max}
        </span>
        {props.hint && <span className="field-hint">{props.hint}</span>}
      </label>
    </Modal>
  );
}

export interface PromptOptions {
  title: string;
  label: string;
  value: string;
  max: number;
  hint?: string;
}

/** 開著小視窗等使用者填完（取消回 null）；關掉後焦點回到原按鈕，選單裡的按鈕就回選單的 ⋯ */
export function usePrompt(): readonly [(options: PromptOptions) => Promise<string | null>, ReactNode] {
  const [state, setState] = useState<{
    options: PromptOptions;
    resolve: (value: string | null) => void;
    origin: HTMLElement | null;
  } | null>(null);
  const ask = useCallback(
    (options: PromptOptions) =>
      new Promise<string | null>(resolve => {
        const active = document.activeElement;
        const from = active instanceof HTMLElement ? active : null;
        const origin = from?.closest('.pm-more-menu')
          ? (from.closest('.pm-more-wrap')?.querySelector<HTMLElement>('.pm-more') ?? null)
          : from;
        setState({ options, resolve, origin });
      }),
    [],
  );
  const node = state ? (
    <PromptModal
      {...state.options}
      onDone={value => {
        const { origin, resolve } = state;
        setState(null);
        resolve(value);
        requestAnimationFrame(() => {
          if (origin?.isConnected) origin.focus();
        });
      }}
    />
  ) : null;
  return [ask, node] as const;
}
