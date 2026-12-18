// 別的地方按「@ 提及」：畫面換到訊息頁後，把 @名字 接在輸入框草稿後面
// 訊息頁的程式可能還在下載：輸入框還沒出現就先記著，輸入框掛上時（takePendingMention）再接上；30 秒內有效
const PENDING_TTL = 30_000;
let pending: { tag: string; at: number } | null = null;

function append(field: HTMLTextAreaElement, tag: string) {
  const sep = field.value && !/\s$/.test(field.value) ? ' ' : '';
  const next = `${field.value}${sep}@${tag} `;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, next);
  field.focus();
  field.setSelectionRange(next.length, next.length);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

export function insertMentionInComposer(tag: string) {
  const field = document.getElementById('input') as HTMLTextAreaElement | null;
  if (field) {
    pending = null;
    append(field, tag);
    return;
  }
  pending = { tag, at: Date.now() };
}

/** 訊息輸入框掛上時呼叫：有等著接的 @ 提及就接上 */
export function takePendingMention(field: HTMLTextAreaElement | null) {
  const p = pending;
  if (!p || !field) return;
  pending = null;
  if (Date.now() - p.at <= PENDING_TTL) append(field, p.tag);
}
