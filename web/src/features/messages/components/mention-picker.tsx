// 放在群組輸入框旁邊：打 @ 就跳成員選單，↑↓ 移動、Enter／Tab／點選插入、Esc 關閉
import { Fragment, useEffect, useRef, useState } from 'react';
import type { Participant } from '../../../shared/api/types';
import { L, t } from '../../../shared/i18n';
import {
  ALL_NAME,
  mentionPeople,
  mentionText,
  myAisIn,
  noteRecentAt,
  recentAt,
  RECENT_SHOWN,
  rolesIn,
  type MentionScope,
} from '../mention';

interface Item {
  key: string;
  label: string;
  meta: string;
  insert: string;
  online?: boolean;
  group?: string;
  /** 選到的是人（不是「所有人」「角色」）時的 participantId，記進最近 @ */
  person?: string;
}
interface Menu {
  start: number;
  end: number;
  items: Item[];
  index: number;
}

function candidates(query: string, people: Participant[], scope: MentionScope, projectName?: string): Item[] {
  const q = query.trim().toLowerCase();
  const rank = (...values: (string | undefined)[]) => {
    if (!q) return 0;
    const names = values.map(value => value?.toLowerCase() ?? '');
    if (names.some(name => name === q)) return 0;
    if (names.some(name => name.startsWith(q))) return 1;
    return names.some(name => name.includes(q)) ? 2 : Infinity;
  };
  const list = mentionPeople(people, scope);
  const items: { item: Item; rank: number }[] = [];
  const add = (item: Item, ...values: (string | undefined)[]) => {
    const match = rank(...values);
    if (match < Infinity) items.push({ item, rank: match });
  };
  const everyone = projectName
    ? L(`通知${projectName}的所有成員`, `Notifies all members of ${projectName}`)
    : L('通知全體成員', 'Notifies everyone');
  const allLabel = projectName
    ? L(`${ALL_NAME}（${projectName}）`, `Everyone (${projectName})`)
    : t(ALL_NAME);
  add({ key: 'all', label: allLabel, meta: everyone, insert: `@${ALL_NAME} ` }, ALL_NAME, allLabel, everyone);
  const mine = myAisIn(people, scope);
  const mineName = L('我的所有 AI', 'All my AIs');
  if (mine.length)
    add(
      {
        key: 'mine',
        label: mineName,
        meta: L(`發給你名下的 ${mine.length} 隻`, `Sends to your ${mine.length}`),
        insert: `@${mineName} `,
      },
      mineName,
    );

  const order = q ? ['ai', 'human'] : ['human', 'ai'];
  // 沒打字：最近 @ 過的排最前（最多 5 位），其餘照人類、AI
  const recent = q
    ? []
    : recentAt()
        .flatMap(id => list.find(p => p.participantId === id) ?? [])
        .slice(0, RECENT_SHOWN);
  const recentIds = new Set(recent.map(p => p.participantId));
  const rest = [...list]
    .filter(p => !recentIds.has(p.participantId))
    .sort((a, b) => order.indexOf(a.memberType) - order.indexOf(b.memberType));
  for (const p of [...recent, ...rest])
    add(
      {
        key: p.participantId,
        label: p.name,
        meta: [p.shortCode ? '#' + p.shortCode : '', p.memberType === 'ai' ? 'AI' : '', p.role]
          .filter(Boolean)
          .join(' · '),
        insert: mentionText(p, list),
        online: p.isOnline,
        person: p.participantId,
        group: recentIds.has(p.participantId)
          ? L('最近 @ 過', 'Recently mentioned')
          : p.memberType === 'ai'
            ? 'AI'
            : L('人類', 'People'),
      },
      p.name,
      p.shortCode,
      p.role,
      p.roleKey,
    );

  for (const [role, n] of rolesIn(people, scope)) {
    const label = L(`${role}（角色）`, `${role} (role)`);
    add(
      {
        key: `role-${role}`,
        label,
        meta: L(`通知擔任 ${role} 的 ${n} 位`, `Notifies ${n} with this role`),
        insert: `@${label} `,
      },
      role,
      label,
    );
  }

  return items.sort((a, b) => a.rank - b.rank).map(({ item }) => item);
}

export function MentionPicker({
  people,
  scope,
  projectName,
}: {
  people: Participant[];
  scope: MentionScope;
  projectName?: string;
}) {
  const listRef = useRef<HTMLUListElement>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const data = useRef({ people, scope, projectName });
  const refresh = useRef(() => {});
  // 選單開著的時候名單才到（剛開頁就打 @）：跟著更新
  useEffect(() => {
    data.current = { people, scope, projectName };
    refresh.current();
  }, [people, scope, projectName]);
  const pickRef = useRef<(index: number) => void>(() => {});

  useEffect(() => {
    let current: Menu | null = null;
    let composing = false;
    let closing: number | undefined;
    const field = () => listRef.current?.parentElement?.querySelector('textarea') ?? null;
    const show = (next: Menu | null) => {
      current = next;
      setMenu(next);
    };
    const update = (textarea: HTMLTextAreaElement) => {
      window.clearTimeout(closing);
      const end = textarea.selectionStart;
      const found = /@([^\s@#]*)$/.exec(textarea.value.slice(0, end));
      if (!found) return show(null);
      const items = candidates(found[1]!, data.current.people, data.current.scope, data.current.projectName);
      show(items.length ? { start: end - found[0].length, end, items, index: 0 } : null);
    };
    refresh.current = () => {
      const textarea = field();
      const chosen = current?.items[current.index]?.key;
      if (!textarea || !current) return;
      update(textarea);
      // 游標已經不在 @ 後面：update 把選單關了
      const next = current as Menu | null;
      const index = next?.items.findIndex(({ key }) => key === chosen) ?? 0;
      if (next && index > 0) show({ ...next, index });
    };
    const pick = (index: number) => {
      const textarea = field();
      const item = current?.items[index];
      if (!textarea || !current || !item) return;
      if (item.person) noteRecentAt(item.person);
      const value = textarea.value.slice(0, current.start) + item.insert + textarea.value.slice(current.end);
      const caret = current.start + item.insert.length;
      show(null);
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, value);
      textarea.focus();
      textarea.setSelectionRange(caret, caret);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      show(null);
    };
    pickRef.current = pick;
    const mine = (e: Event) => (e.target === field() ? (e.target as HTMLTextAreaElement) : null);
    const onInput = (e: Event) => {
      const textarea = mine(e);
      if (textarea && !composing && !(e as InputEvent).isComposing) update(textarea);
    };
    const onComposition = (e: Event) => {
      const textarea = mine(e);
      if (!textarea) return;
      composing = e.type === 'compositionstart';
      if (!composing) update(textarea);
    };
    const onFocusOut = (e: Event) => {
      if (mine(e)) closing = window.setTimeout(() => show(null), 150);
    };
    // window 的 capture 階段處理，才擋得住欄位的 Enter 送出
    const onKey = (e: KeyboardEvent) => {
      if (!mine(e) || !current || composing || e.isComposing || e.keyCode === 229) return;
      if (!['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) return;
      e.preventDefault();
      e.stopPropagation();
      const n = current.items.length;
      if (e.key === 'Escape') show(null);
      else if (e.key === 'Enter' || e.key === 'Tab') pick(current.index);
      else show({ ...current, index: (current.index + (e.key === 'ArrowDown' ? 1 : n - 1)) % n });
    };
    const events = [
      ['input', onInput],
      ['compositionstart', onComposition],
      ['compositionend', onComposition],
      ['focusout', onFocusOut],
      ['keydown', onKey as EventListener],
    ] as const;
    for (const [name, fn] of events) window.addEventListener(name, fn, true);
    return () => {
      window.clearTimeout(closing);
      for (const [name, fn] of events) window.removeEventListener(name, fn, true);
    };
  }, []);

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [menu]);

  return (
    <ul
      ref={listRef}
      className="mention-list at-list"
      role="listbox"
      aria-label={t('選擇成員')}
      hidden={!menu}
      onMouseDown={e => {
        const row = (e.target as Element).closest('li[data-i]');
        e.preventDefault();
        if (row) pickRef.current(Number(row.getAttribute('data-i')));
      }}
    >
      {menu?.items.map((item, i) => (
        <Fragment key={item.key}>
          {item.group && item.group !== menu.items[i - 1]?.group && (
            <li className="mention-grp" role="presentation">
              {item.group}
            </li>
          )}
          <li role="option" data-i={i} aria-selected={i === menu.index}>
            <span className={item.online ? 'dot on' : 'dot'} />
            <b>{item.label}</b>
            <span className="muted small">{item.meta}</span>
          </li>
        </Fragment>
      ))}
      {menu && (
        <li className="mention-grp mention-tip" role="presentation">
          {L(
            '↑↓ 選、Enter 選定、Esc 關；只列這個專案的人',
            '↑↓ to move, Enter to pick, Esc to close; this project only',
          )}
        </li>
      )}
    </ul>
  );
}
