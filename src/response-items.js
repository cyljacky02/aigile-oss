import { askItems } from './approval-asks.ts';
import { parseGitAuth } from './legacy-git-approval.js';
import { parseQuestions } from './questions.ts';

/** @param {{ type: string, id: string, cardIds?: string[], stepId?: string, project?: string | null, category: string, question: string, options?: unknown[], recipientIds: string[], createdAt: string }} item */
export function responseItem({ type, id, cardIds = [], stepId, project, category, question, options = [], recipientIds, createdAt }) {
  return {
    id: `${type}:${id}`,
    source: { type, id, cardIds, ...(stepId ? { stepId } : {}) },
    project: project || null,
    category,
    question,
    options,
    recipientIds,
    createdAt,
    status: 'pending',
  };
}

export function legacyApprovalOwner(message, author) {
  if (author?.kind !== 'ai' || author.role_key !== 'PG' || !/^\s*\[需確認\]/.test(message.text)) return null;
  const { commitAsk, pushAsk } = parseGitAuth(message.text);
  return commitAsk || pushAsk ? author.owner_id : null;
}

export function messageResponseItem(message, recipientIds, cardIds, legacyOwner) {
  const approval = askItems(message.text).length > 0 || !!legacyOwner && recipientIds.includes(legacyOwner);
  const questions = approval ? [] : parseQuestions(message.text);
  return responseItem({
    type: 'message',
    id: message.id,
    cardIds,
    project: message.project,
    category: approval ? 'approve' : 'answer',
    question: String(message.text).trimStart().split('\n', 1)[0].replace(/^\[[^\]]*\]\s*/, ''),
    options: questions,
    recipientIds,
    createdAt: message.created_at,
  });
}

export function collectResponseItems({
  recipientId, human, notices, decisions, cards, steps, flow, joins, skills, reviews, suggestions, projectRequests,
}) {
  const items = new Map();
  const workflowQuestions = new Set(flow.filter(row => row.id && row.cardId && row.stepId).map(row => `${row.cardId}/${row.stepId}`));
  const reviewCards = new Set(reviews.map(row => row.cardId));
  const add = (type, id, category, row, fields = {}) => {
    if (!id) return;
    const { cardIds = row.cardId ? [row.cardId] : [], stepId, question = row.title, options } = fields;
    const item = responseItem({
      type, id, cardIds, stepId, category, question, options, project: row.project,
      recipientIds: [recipientId], createdAt: row.createdAt || row.at || row.updatedAt || row.uploadedAt,
    });
    items.set(item.id, item);
  };
  for (const notice of notices) {
    if (!notice.responseItem) continue;
    const item = notice.responseItem;
    items.set(item.id, item);
  }
  for (const decision of decisions) {
    if (!decision.responseItem) continue;
    const item = decision.responseItem;
    items.set(item.id, item);
  }
  for (const card of cards) {
    if (card.status === '已封存' || card.type === '人類紀錄') continue;
    if (card.type === '決策' && card.status === '待確認' && !card.decision?.result &&
        card.decision?.decider?.participantId === recipientId &&
        (!card.waitFor || card.waitFor.participantId === recipientId)) {
      add('decision', card.cardId, 'answer', card, { question: card.decision.question, options: card.decision.options });
    }
    if (human && !card.flow && card.type !== '決策' && card.status === '待確認' &&
        (card.waitFor?.participantId || card.owner?.participantId) === recipientId) {
      add('verification', card.cardId, 'verify', card);
    }
    const step = card.flow;
    if (!step?.waits?.some(p => p.participantId === recipientId)) continue;
    const anchor = `${card.cardId}/${step.stepId}`;
    if (['answer', 'confirm'].includes(step.act) && workflowQuestions.has(anchor)) continue;
    if (step.act === 'review' && reviewCards.has(card.cardId)) continue;
    const category = step.act === 'review' ? 'verify' : step.act === 'answer' ? 'answer'
      : { approve: 'approve', choose: 'answer', tick: 'verify', aiJudging: 'verify' }[step.kind];
    const details = steps.get(anchor);
    if (category) {
      add('step', `${anchor}/${step.kind}`, category, card, {
        stepId: step.stepId, question: details?.decision?.question || step.item || step.stepName || card.title,
        options: details?.decision?.options,
      });
      for (const notice of notices) {
        if (notice.flowAction === step.kind && notice.flowStep && notice.flowStep === step.stepName &&
            notice.cardIds?.includes(card.cardId)) items.delete(`message:${notice.messageId}`);
      }
    }
  }
  for (const row of flow) {
    const category = ['restate', 'draft'].includes(row.kind) || row.protected ? 'approve' : 'answer';
    add('workflow-question', row.id || [row.cardId, row.stepId, row.actionId].filter(Boolean).join('/'), category, row, {
      stepId: row.stepId, options: row.questions,
    });
  }
  for (const row of joins) add('join', row.id, 'approve', row, { question: row.name });
  for (const row of projectRequests) add('project-request', row.id, 'approve', row, { question: row.name });
  for (const row of skills) add('skill', row.skillId, 'approve', row, { question: row.name });
  for (const row of reviews) {
    if (row.messageId) items.delete(`message:${row.messageId}`);
    add('review', row.roundId || row.cardId, 'verify', row);
  }
  for (const row of suggestions) add('suggestion', row.suggestionId, 'answer', row, {
    cardIds: row.card?.cardId ? [row.card.cardId] : [], question: row.create?.title || row.card?.title || row.why,
  });
  return [...items.values()].sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')) || a.id.localeCompare(b.id));
}
