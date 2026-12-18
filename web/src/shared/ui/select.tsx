// 舊版自訂下拉（.ui-sel）：超過 8 個選項有搜尋框、可分組、上下鍵與 Enter
import * as Popover from '@radix-ui/react-popover';
import { Fragment, useRef, useState, type KeyboardEvent } from 'react';
import { L, t } from '../i18n';
import './overlays.css';
import { SearchInput } from './search-input';

export interface SelectOption {
  value: string;
  label: string;
  group?: string;
  groupTone?: string;
  desc?: string;
  disabled?: boolean;
  /** 使用者打的字（名字、專案名），不翻譯 */
  keep?: boolean;
}
interface Props {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  /** 給螢幕報讀的欄位名稱 */
  label: string;
  /** 成員清單：搜尋框文字不同、名字不翻 */
  member?: boolean;
  disabled?: boolean;
  invalid?: boolean;
  /** 選單最寬（px） */
  menuMax?: number;
  /** 按鈕左邊的短標籤（例：成員、類型、時間） */
  prefix?: string;
  className?: string;
  testId?: string;
}

const text = (o: SelectOption, member: boolean) => (o.keep || (member && o.value) ? o.label : t(o.label));

function Options({
  value,
  options,
  member,
  onPick,
}: Pick<Props, 'value' | 'options'> & { member: boolean; onPick: (value: string) => void }) {
  const [query, setQuery] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const search = options.filter(o => o.value !== '').length > 8;
  const q = query.trim().toLowerCase();
  const shown = q
    ? options.filter(o => o.label.toLowerCase().includes(q) || o.group?.toLowerCase().includes(q))
    : options;

  function onKeyDown(e: KeyboardEvent) {
    const buttons = [
      ...(list.current?.querySelectorAll<HTMLButtonElement>('.ui-sel-opt:not(:disabled)') ?? []),
    ];
    if (!buttons.length) return;
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const typing = (e.target as HTMLElement).classList.contains('ui-sel-search');
    const go = (i: number) => {
      e.preventDefault();
      buttons[Math.max(0, Math.min(i, buttons.length - 1))]!.focus();
    };
    if (e.key === 'ArrowDown') go(at + 1);
    else if (e.key === 'ArrowUp') go(at - 1);
    else if (e.key === 'Home' && !typing) go(0);
    else if (e.key === 'End' && !typing) go(buttons.length - 1);
    else if (e.key === 'Enter' && typing) {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      buttons[0]!.click();
    }
  }

  const first = options.findIndex(o => o.value === '');
  return (
    <div className="ui-sel-body" onKeyDown={onKeyDown}>
      {search && (
        <div className="ui-sel-sw">
          <SearchInput
            className="ui-sel-search"
            autoFocus
            value={query}
            onValue={setQuery}
            placeholder={member ? L('找成員…', 'Find a member…') : L('搜尋…', 'Search…')}
            aria-label={member ? L('找成員', 'Find a member') : L('搜尋選項', 'Search options')}
          />
        </div>
      )}
      <div className="ui-sel-opts" role="listbox" ref={list}>
        {shown.map((o, i) => (
          <Fragment key={o.value}>
            {o.group && o.group !== shown[i - 1]?.group && (
              <div className={`ui-sel-grp${o.groupTone ? ` tone-${o.groupTone}` : ''}`}>{o.group}</div>
            )}
            <button
              type="button"
              className="ui-sel-opt"
              role="option"
              data-value={o.value}
              aria-selected={o.value === value}
              disabled={o.disabled}
              onClick={() => onPick(o.value)}
            >
              <span className="ui-sel-chk" aria-hidden="true">
                {o.value === value ? '✓' : ''}
              </span>
              <span className="ui-sel-opt-t">
                {text(o, member)}
                {o.desc && <small className="ui-sel-desc">{o.desc}</small>}
              </span>
            </button>
            {o === options[first] && shown.length > i + 1 && <hr className="ui-sel-hr" />}
          </Fragment>
        ))}
        {!shown.length && (
          <div className="ui-sel-empty">
            {member ? L('沒有符合的成員', 'No matching members') : L('沒有符合的選項', 'No matching options')}
          </div>
        )}
      </div>
    </div>
  );
}

export function Select(props: Props) {
  const { value, options, onChange, label, member = false, menuMax = 280, prefix, className = '' } = props;
  const [open, setOpen] = useState(false);
  const current = options.find(o => o.value === value) ?? options[0];
  const shown = current ? text(current, member) : '';
  const ariaLabel = prefix
    ? L(`${prefix}：${shown}`, `${prefix}: ${shown}`)
    : shown && !shown.includes(label)
      ? `${label}: ${shown}`
      : label;

  return (
    <div className={`ui-sel ${className}`}>
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger asChild>
          <button
            type="button"
            className="ui-sel-btn"
            aria-haspopup="listbox"
            aria-label={ariaLabel}
            aria-invalid={props.invalid || undefined}
            disabled={props.disabled}
            data-testid={props.testId}
            data-value={value}
          >
            {prefix && <span className="flt-lbl">{prefix}</span>}
            <span className="ui-sel-txt">{shown}</span>
            <span className="ui-sel-caret" aria-hidden="true">
              ▾
            </span>
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            className="ui-sel-menu ui-sel-pop"
            align="start"
            sideOffset={4}
            collisionPadding={8}
            style={{
              minWidth: `clamp(174px, var(--radix-popover-trigger-width), ${menuMax}px)`,
              maxWidth: menuMax,
            }}
            onOpenAutoFocus={e => {
              e.preventDefault();
              const menu = e.currentTarget as HTMLElement;
              menu
                .querySelector<HTMLElement>(
                  '.ui-sel-search, [aria-selected="true"], .ui-sel-opt:not(:disabled)',
                )
                ?.focus();
            }}
          >
            <Options
              value={value}
              options={options}
              member={member}
              onPick={next => {
                setOpen(false);
                if (next !== value) onChange(next);
              }}
            />
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
