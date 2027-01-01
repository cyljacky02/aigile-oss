// [需確認] 的授權與快速回覆規則（訊息頁與收件匣共用），送出的字句是 AI 要讀的協定原文，不翻譯
import { parseQuestions, type Question } from '../../../../src/messages/questions.ts';
import { recommendedOptionIndex } from '../inline-answer/logic.ts';

export { parseQuestions, type Question };
export { parseGitAuth } from '../../../../src/messages/legacy-git-approval.ts';

const TAG_RE = /^\s*\[(需確認|回覆|接單|進度|受阻|完成|通知|交接)\]/;

export function parseMessageTag(text?: string): string {
  if (!text) return '';
  return TAG_RE.exec(text)?.[1] ?? '';
}

export function fileNote(text?: string): string {
  if (!text) return '';
  const matches = [...text.matchAll(/\n\[文件\] /g)];
  const idx = matches.at(-1)?.index;
  return idx !== undefined && idx > 0 ? text.slice(0, idx) : '';
}

export type GrantAct = 'commit' | 'push' | '部署' | '正式庫遷移';

export interface GrantAsk {
  act: GrantAct;
  sha: string;
  repo: string;
}

const GRANT_RE =
  /^[ \t]*(?:[-*•][ \t]*)?請同意[ \t]*(commit|push|部署|正式庫遷移)[ \t]*[:：][ \t]*`?([0-9a-f]{40}(?:[0-9a-f]{24})?)`?[ \t]*(?:[（(][ \t]*([^）)\n]{1,80}?)[ \t]*[）)])?[ \t]*$/gm;

export const GRANT_HEAD: Record<GrantAct, string> = {
  commit: '同意 commit：',
  push: '同意 push：',
  部署: '同意部署：',
  正式庫遷移: '同意正式庫遷移：',
};

export function grantAsks(text?: string): GrantAsk[] {
  const seen = new Set<string>();
  const out: GrantAsk[] = [];
  for (const x of String(text || '').matchAll(GRANT_RE)) {
    const act = x[1] as GrantAct;
    const sha = x[2]!;
    if (sha.length !== 40 && act !== 'commit') continue;
    const repo = (x[3] || '').trim();
    const k = act + sha + repo;
    if (!seen.has(k)) {
      seen.add(k);
      out.push({ act, sha, repo });
    }
  }
  return out;
}

export function grantHead(g: GrantAsk): string {
  return GRANT_HEAD[g.act];
}

export function grantLine(g: GrantAsk): string {
  return grantHead(g) + g.sha + (g.repo ? `（${g.repo}）` : '');
}

const GRANT_ACT_EN: Record<GrantAct, string> = {
  commit: 'commit',
  push: 'push',
  部署: 'deploy',
  正式庫遷移: 'production migration',
};

export function grantLabelPair(gs: GrantAsk[]): { zh: string; en: string } {
  const by = new Map<string, GrantAct[]>();
  for (const g of gs) {
    const k = (g.repo ? `${g.repo} ` : '') + g.sha.slice(0, 7);
    by.set(k, [...(by.get(k) || []), g.act]);
  }
  const zh = [...by].map(([k, acts]) => `${acts.join('＋')} ${k}`).join('、');
  const en = [...by].map(([k, acts]) => `${acts.map(a => GRANT_ACT_EN[a]).join(' + ')} ${k}`).join(', ');
  return {
    zh: '同意' + (/^(?:push|commit)/.test(zh) ? ' ' : '') + zh,
    en: 'Approve ' + en,
  };
}

const REC_LINE = /^\s*(?:我的)?建議(?:方案)?\s*[:：]\s*(\S.*)$/;
export const REC_MARK = /\s*[（(]\s*我?建議\s*[)）]/;
const Q_LINE = /^\s*問題\s*(\d+)\s*[:：]/;

/** 每一題的建議選項代號；剛好指到一個才標 */
export function questionRecs(text: string, qs: Question[]): (string | null)[] {
  const lines = text.split('\n');
  return qs.map(q => {
    let part = lines;
    if (qs.length > 1) {
      const start = q.named ? lines.findIndex(l => Number(Q_LINE.exec(l)?.[1]) === q.no) : -1;
      if (start < 0) return null;
      const end = lines.findIndex((l, i) => i > start && Q_LINE.test(l));
      part = lines.slice(start, end < 0 ? undefined : end);
    }
    const keys = new Set(q.opts.filter(o => REC_MARK.test(o.label)).map(o => o.key));
    for (const line of part) {
      const rec = REC_LINE.exec(line)?.[1];
      if (!rec) continue;
      const letter = /^(?:選\s*)?([A-Fa-f①-⑥])(?=$|[^A-Za-z0-9])/.exec(rec.trim())?.[1]?.toUpperCase();
      const byKey = q.opts.find(o => o.key === letter);
      const at = byKey
        ? -1
        : recommendedOptionIndex(
            rec,
            q.opts.map(o => o.label.replace(REC_MARK, '')),
          );
      if (byKey) keys.add(byKey.key);
      else if (at >= 0) keys.add(q.opts[at]!.key);
    }
    return keys.size === 1 ? [...keys][0]! : null;
  });
}

/** 指定誰回覆（replyFrom，沒帶就看收件人的 ask）；我不在裡面＝代答，回傳原本被問的人 */
export function proxyFor(
  message: { replyFrom?: string[]; recipients?: { participantId: string; ask?: boolean }[] },
  meId: string,
): string[] {
  const ids = message.replyFrom?.length
    ? message.replyFrom
    : (message.recipients ?? []).filter(r => r.ask).map(r => r.participantId);
  return ids.includes(meId) ? [] : ids;
}

/** 代答／代為暫緩的標記：給 AI 讀的原文，英文介面也不翻 */
export const proxyTag = (hold: boolean, name: string) => `${hold ? '代為暫緩' : '代答'}（${name}）`;

export interface QuickInput {
  text: string;
  hold: boolean;
  qs: Question[];
  picks: (string | undefined)[];
  note: string;
  /** 代答時填我的名字 */
  proxyName?: string;
}

/** 快速回覆實際送出的字；題目沒選完回傳 null */
export function quickReplyText({ text, hold, qs, picks, note, proxyName }: QuickInput): string | null {
  const more = note.trim();
  const textOnly = !hold && qs.length === 1 && !picks[0] && !!more;
  if (!hold && !textOnly && qs.some((_, i) => !picks[i])) return null;
  const proxy = proxyName === undefined ? '' : `${proxyTag(hold, proxyName)}：`;
  if (textOnly) return `[回覆] ${proxy}${more}`;
  const grants = hold || qs.length ? [] : grantAsks(text);
  let head = '同意照辦';
  if (hold) head = '暫緩處理';
  else if (grants.length) head = grants.map(grantLine).join('\n');
  else if (qs.length === 1 && !qs[0]!.named) head = `選 ${picks[0]}`;
  else if (qs.length) head = qs.map((q, i) => `問題${q.no} 選 ${picks[i]}`).join('；');
  return `[回覆] ${proxy}${head}${more ? (grants.length ? '\n' : '。') + more : ''}`;
}
