// 篩選列：搜尋框＋（專案）＋角色＋「顯示 x／y」；手機把篩選收進「篩選 ▾」
import { useState } from 'react';
import { L, t } from '../../../shared/i18n';
import { SearchInput } from '../../../shared/ui/search-input';
import type { FindFilter } from '../find';

interface Props {
  filter: FindFilter;
  roles: string[];
  projects: string[] | null;
  projectName: (id: string) => string;
  shown: number;
  total: number;
  /** 選字中（注音等）不送，選完字才篩 */
  onQuery: (query: string) => void;
  onFilter: (next: FindFilter) => void;
}

export function FindBar(props: Props) {
  const { filter, roles, projects, shown, total, onQuery, onFilter } = props;
  const [text, setText] = useState('');
  const change = (value: string) => {
    setText(value);
    onQuery(value);
  };
  const [open, setOpen] = useState(false);
  const on = !!(filter.role || filter.proj);
  // 有沒有條件看實際的搜尋文字、角色、專案，不看顯示幾筆（條件剛好符合全部時也要能清）
  const filtering = on || !!text.trim();
  return (
    <div className={open ? 'fb open' : 'fb'}>
      <SearchInput
        id="fb-q-myai"
        className="fb-q"
        placeholder={t('找名字、代號、角色')}
        aria-label={L('搜尋找名字、代號、角色', 'Search by name, code or role')}
        autoComplete="off"
        value={text}
        onValue={change}
      />
      <button
        type="button"
        className={on ? 'btn small fb-more on' : 'btn small fb-more'}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {t('篩選')}
        {on ? ' ·' : ''} ▾
      </button>
      <div className="fb-f">
        {projects && (
          <select
            className="fb-sel"
            aria-label={t('專案')}
            value={filter.proj}
            onChange={e => onFilter({ ...filter, proj: e.target.value })}
          >
            <option value="">{t('專案：全部')}</option>
            {projects.map(p => (
              <option key={p} value={p}>
                {props.projectName(p)}
              </option>
            ))}
          </select>
        )}
        <select
          className="fb-sel"
          aria-label={t('角色')}
          value={filter.role}
          onChange={e => onFilter({ ...filter, role: e.target.value })}
        >
          <option value="">{t('角色：全部')}</option>
          {roles.map(r => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
      </div>
      <span className="fb-cnt" aria-live="polite">
        {shown === total
          ? L(`${total} 個`, `${total}`)
          : L(`顯示 ${shown}／${total}`, `Showing ${shown}/${total}`)}
      </span>
      {filtering && (
        <button
          type="button"
          className="link small fb-clear"
          onClick={() => {
            change('');
            onFilter({ role: '', proj: '' });
            document.getElementById('fb-q-myai')?.focus(); // 按鈕清完就消失，焦點接回搜尋欄
          }}
        >
          {t('清除篩選')}
        </button>
      )}
    </div>
  );
}
