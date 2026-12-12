// 一個下拉：按鈕寫目前選了什麼（一個寫名字、多個寫幾個），勾了馬上套用、清單不收
import type { ReactNode } from 'react';
import { L } from '../../../../shared/i18n';
import { useWork } from '../../work/context';
import { setWorkState } from '../../work/store';

interface PopupProps {
  column: string;
  title: string;
  chosen: string[];
  children: ReactNode;
}

export function FilterPopup({ column, title, chosen, children }: PopupProps) {
  const { state } = useWork();
  const open = state.wfOpen === column;
  const suffix = !chosen.length
    ? ''
    : chosen.length === 1
      ? L('：', ': ') + chosen[0]
      : ' · ' + chosen.length;
  return (
    <div className="wf-dd">
      <button
        type="button"
        className={chosen.length ? 'flt-pill wf-btn on' : 'flt-pill wf-btn'}
        data-wf-open={column}
        aria-expanded={open}
        aria-controls={`wf-pop-${column}`}
        onClick={() => setWorkState({ wfOpen: open ? '' : column })}
      >
        <span>{title + suffix}</span>
        <span className="flt-caret" aria-hidden="true">
          ▾
        </span>
      </button>
      <div
        id={`wf-pop-${column}`}
        className="wf-pop"
        data-wf-pop={column}
        role="group"
        aria-label={title}
        hidden={!open}
      >
        {children}
      </div>
    </div>
  );
}

interface OptionProps {
  column: string;
  value: string;
  checked: boolean;
  count: number | '';
  radio?: boolean;
  onChange: (checked: boolean) => void;
  children: ReactNode;
}

export function FilterOption(props: OptionProps) {
  const { column, value, checked, count, radio, onChange, children } = props;
  return (
    <label className="wf-opt">
      <input
        type={radio ? 'radio' : 'checkbox'}
        name={radio ? 'wf-time' : undefined}
        data-wf={column}
        value={value}
        checked={checked}
        onChange={e => onChange(e.target.checked)}
      />
      <span className="wf-tx">{children}</span>
      <span className="wf-n">{count}</span>
    </label>
  );
}

interface PickAllProps {
  column: string;
  onAll: () => void;
  onNone: () => void;
}

export function PickAll({ column, onAll, onNone }: PickAllProps) {
  return (
    <div className="wf-foot">
      <button type="button" className="btn small" data-wf-all={column} onClick={onAll}>
        {L('全選', 'Select all')}
      </button>
      <button type="button" className="btn small" data-wf-none={column} onClick={onNone}>
        {L('清除', 'Clear')}
      </button>
    </div>
  );
}
