import { normalizeOptions } from '../../../../src/messages/questions.ts';
import type { Participant } from '../../shared/api/types';
import { parseQuestions } from '../../shared/auth-reply/logic';
import { formatShortTime, formatTimeOnly, L } from '../../shared/i18n';
import { extractCardIds, parseMessageTag } from './logic';
import type { MsgItem } from './types';

export const MSG_VIEW_KEY = 'aigile-switch-view';

export function seenStorageKey(view: string): string {
  return `aigile-seen:${view === 'hub' || view === 'cross' ? '_all' : view}`;
}

export function tOnly(iso?: string): string {
  return formatTimeOnly(iso);
}

export function dayKey(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/** 月/日 時:分（舊版 hm） */
export function dayTime(iso?: string): string {
  return formatShortTime(iso);
}

export function dayLabel(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((today - target) / 86_400_000);
  const md = `${d.getMonth() + 1}/${d.getDate()}`;
  if (diffDays === 0) return L(`今天 ${md}`, `Today ${md}`);
  if (diffDays === 1) return L(`昨天 ${md}`, `Yesterday ${md}`);
  return d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}/${md}`;
}

export function firstSentence(text = ''): string {
  const clean = text.replace(/^\s*\[[^\]\n]{1,40}\]\s*/, '').trim();
  const line = clean.split('\n').find(Boolean) ?? '';
  return line.length > 100 ? line.slice(0, 100) + '…' : line;
}

export function stripCardKey(text: string, cid: string): string {
  const escaped = cid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const out = String(text).replace(
    new RegExp(
      `^(\\s*\\[[^\\]\\n]{1,40}\\]\\s*)?(【[^】\\n]{1,20}】\\s*)?(?:${escaped})(?![\\d])[\\s：:，,、-]*`,
    ),
    '$1$2',
  );
  return out.replace(/^(\s*\[[^\]\n]{1,40}\]\s*)?(【[^】\n]{1,20}】\s*)?$/, '').trim() ? out : text;
}

const OPT_HEAD = /^\s*(?:選項|options?)\s*[：:]?\s*$/i;
const Q_HEAD = /^\s*(?:問題|question)\s*\d+\s*[：:]/i;
const OPT_LETTER = /^\s*[A-Fa-f][.、)）]\s*\S/;
const OPT_CIRCLE = /^\s*[①②③④⑤⑥⑦⑧⑨⑩]\s*\S/;

export function stripOptions(text: string): string {
  const lines = normalizeOptions(String(text).replace(/\r\n?/g, '\n')).split('\n');
  const out: string[] = [];
  let cue = false;
  for (const l of lines) {
    if (OPT_HEAD.test(l) || Q_HEAD.test(l)) {
      cue = true;
      continue;
    }
    if (cue && (OPT_LETTER.test(l) || OPT_CIRCLE.test(l))) continue;
    if (l.trim()) cue = false;
    out.push(l);
  }
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function hasOptionButtons(msg: MsgItem): boolean {
  return /^\s*\[需確認\]/.test(msg.text ?? '') && parseQuestions(msg.text ?? '').length > 0;
}

const TAG_EN: Record<string, string> = {
  需確認: 'Confirm',
  回覆: 'Reply',
  接單: 'Accepted',
  進度: 'Progress',
  受阻: 'Blocked',
  完成: 'Done',
  通知: 'Notification',
  交接: 'Handover',
  'AI 簽到': 'Check-in',
  留言: 'Comment',
};

export function messageTagTone(tag: string): string {
  if (tag === '完成') return 'green';
  if (tag === '受阻') return 'red';
  if (tag === '需確認') return 'yellow';
  if (tag === '進度' || tag === '接單') return 'blue';
  return 'grey';
}

export function localizedTag(tag: string): string {
  return L(tag, TAG_EN[tag] ?? tag);
}

export function displayMessageTag(text?: string): string {
  if (!text) return '';
  if (/^\s*\[AI 簽到\]/.test(text)) return 'AI 簽到';
  return parseMessageTag(text);
}

export function isCheckinMessage(msg: MsgItem, people: Participant[]): boolean {
  if (msg.deletedAt) return false;
  if (displayMessageTag(msg.text) !== 'AI 簽到') return false;
  const p = people.find(x => x.participantId === msg.author?.participantId);
  const kind = p?.memberType ?? msg.author?.memberType;
  return kind === 'ai';
}

/** 文字裡的卡號要認得（舊版 isCardRef）：舊 C-xxx、載到的卡、或某專案的代號 */
export type IsCardRef = (id: string) => boolean;
export function effectiveCardId(
  msg: MsgItem,
  byId: Map<string, MsgItem>,
  isRef: IsCardRef = () => true,
): string {
  let cur: MsgItem | undefined = msg;
  let guard = 0;
  while (cur && guard++ < 4) {
    const cid = cur.cardId || extractCardIds(cur.text).find(isRef);
    if (cid) return cid;
    cur = cur.replyToMessageId ? byId.get(cur.replyToMessageId) : undefined;
  }
  return '';
}

export const FLOW_TAGS = ['接單', '交接', '通知', '進度'] as const;

export function keepFullMessage(msg: MsgItem, meId: string, people: Participant[]): boolean {
  if (msg.file || (msg.files && msg.files.length > 0)) return true;
  if (/^\s*\[需確認\]/.test(msg.text ?? '')) return true;
  const p = people.find(x => x.participantId === msg.author?.participantId);
  const kind = p?.memberType ?? msg.author?.memberType ?? 'human';
  if (kind === 'human') return true;
  const toMe =
    (msg.recipients ?? []).some(r => r.participantId === meId) || (msg.replyFrom ?? []).includes(meId);
  return toMe;
}

export function isFlowLineMessage(
  msg: MsgItem,
  meId: string,
  people: Participant[],
  opened: boolean,
): boolean {
  if (opened || msg.deletedAt) return false;
  const tag = displayMessageTag(msg.text);
  return (FLOW_TAGS as readonly string[]).includes(tag) && !keepFullMessage(msg, meId, people);
}

export function isSlimMessage(
  msg: MsgItem,
  meId: string,
  people: Participant[],
  slim: boolean,
  opened: boolean,
): boolean {
  if (!slim || opened || msg.deletedAt) return false;
  const tag = displayMessageTag(msg.text);
  return !(FLOW_TAGS as readonly string[]).includes(tag) && !keepFullMessage(msg, meId, people);
}

export type MessageBlock =
  | { kind: 'day'; key: string; label: string }
  | { kind: 'checkin'; key: string; msgs: MsgItem[] }
  | { kind: 'cgrp'; key: string; cardId: string; msgs: MsgItem[] }
  | { kind: 'flowgrp'; key: string; msgs: MsgItem[] }
  | { kind: 'single'; key: string; msg: MsgItem };

export function buildMessageBlocks(
  msgs: MsgItem[],
  byId: Map<string, MsgItem>,
  people: Participant[],
  meId = '',
  expandedIds?: Set<string>,
  isRef: IsCardRef = () => true,
): MessageBlock[] {
  const cardOf = (m: MsgItem) => effectiveCardId(m, byId, isRef);
  const blocks: MessageBlock[] = [];
  let lastDay = '';
  for (let i = 0; i < msgs.length;) {
    const dk = dayKey(msgs[i].createdAt);
    if (dk && dk !== lastDay) {
      lastDay = dk;
      blocks.push({ kind: 'day', key: `day-${dk}-${i}`, label: dayLabel(msgs[i].createdAt) });
    }
    const cid = cardOf(msgs[i]);
    if (cid) {
      let k = i;
      while (k < msgs.length && cardOf(msgs[k]) === cid) k++;
      blocks.push({ kind: 'cgrp', key: msgs[i].messageId, cardId: cid, msgs: msgs.slice(i, k) });
      i = k;
      continue;
    }
    if (isCheckinMessage(msgs[i], people)) {
      let k = i;
      while (k < msgs.length && isCheckinMessage(msgs[k], people) && dayKey(msgs[k].createdAt) === lastDay)
        k++;
      const run = msgs.slice(i, k);
      blocks.push({ kind: 'checkin', key: run[0].messageId, msgs: run });
      i = k;
      continue;
    }
    if (meId && isFlowLineMessage(msgs[i], meId, people, !!expandedIds?.has(msgs[i].messageId))) {
      let k = i;
      while (
        k < msgs.length &&
        !cardOf(msgs[k]) &&
        isFlowLineMessage(msgs[k], meId, people, !!expandedIds?.has(msgs[k].messageId))
      ) {
        k++;
      }
      if (k - i >= 3) {
        blocks.push({ kind: 'flowgrp', key: msgs[i].messageId, msgs: msgs.slice(i, k) });
        i = k;
        continue;
      }
    }
    blocks.push({ kind: 'single', key: msgs[i].messageId, msg: msgs[i] });
    i++;
  }
  return blocks;
}
