import { randomUUID } from 'node:crypto';
import { deleteHostQuestionRender, setHostQuestionRender } from '../../channels/ask-question.js';
import { registerDeliveryAction } from '../../delivery.js';
import { log } from '../../log.js';
import {
  registerPlatformActionPreflight,
  registerResponseHandler,
  RejectedPlatformAction,
  type ResponsePayload,
} from '../../response-registry.js';
import { hostCorrelationPath } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { notifyAgent } from '../approvals/primitive.js';
import { readApprovalPointer, resolveApprovalRequester, type ApprovalRequester } from '../approvals/requester.js';
import { isOwner } from '../permissions/db/user-roles.js';
import { choices, postReview, finishReview } from './discord.js';
import { reviewGmailDraft, ReviewRefused, type Draft } from './gmail.js';

const prefix = 'email-';
const lifetime = 3 * 60 * 60 * 1000;
type Pending = {
  draft: Draft;
  revision: string;
  channelId: string;
  userId: string;
  messageId: string;
  session: Session;
  requester: ApprovalRequester;
  deadline: number;
  timer: NodeJS.Timeout;
};
const pending = new Map<string, Pending>();
const activeDrafts = new Set<string>();
const key = (draft: Draft) => draft.account + ':' + draft.draftId;
const id = (value: string) => value.split(':').at(-1)!;

registerDeliveryAction('request_email_review', async (content, session, inDb) => {
  let requester: ApprovalRequester | undefined;
  try {
    const { account, draftId, hostInputId, routeKey } = content;
    if (
      (account !== 'personal' && account !== 'glowforge') ||
      typeof draftId !== 'string' ||
      !draftId ||
      typeof hostInputId !== 'string' ||
      typeof routeKey !== 'string'
    )
      throw new Error('Invalid email review request');
    const pointer = readApprovalPointer(hostCorrelationPath(session.agent_group_id, session.id));
    requester = resolveApprovalRequester(inDb, session, { hostInputId, routeKey }, pointer);
    const userId = id(requester.userId);
    if (!isOwner('discord:' + userId)) throw new ReviewRefused('Only the Discord owner can request email review.');
    const channelId = id(requester.threadId ?? requester.platformId);
    const draft: Draft = { account, draftId };
    if (activeDrafts.has(key(draft))) throw new ReviewRefused('This draft already has a review in progress.');
    activeDrafts.add(key(draft));
    const questionId = prefix + randomUUID();
    try {
      const preview = await reviewGmailDraft({ ...draft, action: 'inspect' });
      const messageId = await postReview(channelId, userId, questionId, account, preview);
      setHostQuestionRender(questionId, {
        title: 'Review email',
        preserveEmbed: true,
        options: choices.map(({ label, value }) => ({ label, value, selectedLabel: 'You chose ' + label + '.' })),
      });
      const timer = setTimeout(() => {
        void complete(questionId, 'expired');
      }, lifetime);
      timer.unref();
      pending.set(questionId, {
        session,
        requester,
        draft,
        revision: preview.revision,
        channelId,
        userId,
        messageId,
        deadline: Date.now() + lifetime,
        timer,
      });
      log.info('Email review posted', { questionId, sessionId: session.id, account });
    } catch (error) {
      activeDrafts.delete(key(draft));
      throw error;
    }
  } catch (error) {
    log.warn('Email review unavailable', {
      sessionId: session.id,
      error: error instanceof SyntaxError ? 'Malformed response' : error instanceof Error ? error.message : 'unknown',
    });
    const reason =
      error instanceof ReviewRefused ? error.message : 'Could not show the complete email review in Discord.';
    notifyAgent(session, reason + ' No email sent by this request. Leave the draft in Gmail.', requester);
  }
});

function authorized(payload: ResponsePayload) {
  const state = pending.get(payload.questionId);
  const receipt = payload.transportReceipt;
  return (
    !!state &&
    Date.now() < state.deadline &&
    payload.channelType === 'discord' &&
    receipt?.source === 'discord-component' &&
    receipt.channelId === state.channelId &&
    receipt.messageId === state.messageId &&
    id(payload.userId ?? '') === state.userId &&
    choices.some((c) => c.value === payload.value)
  );
}

registerPlatformActionPreflight((p) => (p.questionId.startsWith(prefix) ? authorized(p) : undefined));
registerResponseHandler(async (p) => {
  if (!p.questionId.startsWith(prefix)) return false;
  if (!authorized(p)) throw new RejectedPlatformAction('Email review is no longer available for this click.');
  await complete(p.questionId, p.value);
  return true;
});

async function complete(questionId: string, choice: string) {
  const state = pending.get(questionId);
  if (!state) return;
  // Consume before any network I/O. Neither a duplicate click nor a timeout may replay a send.
  pending.delete(questionId);
  clearTimeout(state.timer);
  deleteHostQuestionRender(questionId);
  let outcome = choice === 'expired' ? 'Review expired. Left in drafts.' : 'Left in drafts.';
  try {
    if (choice === 'send-yente' || choice === 'send-dan') {
      const mode = choice === 'send-yente' ? 'yente' : 'dan';
      await reviewGmailDraft({ ...state.draft, action: 'send', mode, revision: state.revision });
      outcome = mode === 'yente' ? 'Email sent (Yente).' : 'Email sent (Dan).';
    } else if (choice === 'discard') {
      await reviewGmailDraft({ ...state.draft, action: 'discard', revision: state.revision });
      outcome = 'Draft discarded.';
    }
    log.info('Email review completed', { questionId, choice });
  } catch (error) {
    outcome =
      error instanceof ReviewRefused
        ? error.message
        : 'Could not confirm the result. Check Gmail Sent and Drafts before trying again.';
    log.warn('Email decision failed', {
      questionId,
      choice,
      error: error instanceof SyntaxError ? 'Malformed response' : error instanceof Error ? error.message : 'unknown',
    });
  } finally {
    activeDrafts.delete(key(state.draft));
  }
  try {
    await finishReview(state.channelId, state.messageId, outcome);
  } catch {
    log.warn('Could not update Discord email review', { questionId });
    notifyAgent(state.session, outcome + ' Report this result to Dan. Do not retry.', state.requester);
  }
}
