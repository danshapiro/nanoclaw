import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createAgentGroup } from '../db/agent-groups.js';
import { closeDb, getDb, initTestDb } from '../db/connection.js';
import { runMigrations } from '../db/migrations/index.js';
import { getMessagingGroupAgents, getMessagingGroupByPlatform } from '../db/messaging-groups.js';
import { defaultAgentMailRouteFile, resolveAgentMailRoutes } from './agentmail-config.js';
import {
  claimAgentMailMessage,
  findLatestAgentMailReplyContext,
  hasAgentMailOutboundInThread,
  isAgentMailMessageTerminal,
  markAgentMailMessageBlocked,
  markAgentMailMessageFailed,
  markAgentMailMessageRouted,
  markAgentMailMessageSuppressed,
  reconcileAgentMailRoutes,
  recordAgentMailMessageRoute,
} from './agentmail-state.js';

const SUPPRESSED_INPUT = {
  inboxId: 'yente@agentmail.to',
  messageId: 'm-suppressed',
  eventId: null,
  agentmailThreadId: 'am-thread-s',
  nanoThreadId: 'agentmail:yente:am-thread-s',
  messagingGroupId: 'mg-agentmail-yente',
  senderEmail: 'yente@agentmail.to',
  subject: 'Re: Hello',
  receivedAt: '2026-06-12T00:00:00.000Z',
  suppressedAt: '2026-06-12T00:00:01.000Z',
  reason: 'label:nanoclaw:outbound',
};

describe('AgentMail state helpers', () => {
  beforeEach(() => {
    const db = initTestDb();
    runMigrations(db);
    createAgentGroup({
      id: 'ag-main',
      name: 'Yente Aidy',
      folder: 'main',
      agent_provider: null,
      created_at: '2026-06-12T00:00:00.000Z',
    });
  });

  afterEach(() => closeDb());

  it('claims each provider message once while its processing lease is active', () => {
    expect(
      claimAgentMailMessage('yente@agentmail.to', 'm1', '2026-06-12T00:00:00.000Z', '2026-06-12T00:05:00.000Z'),
    ).toEqual({ claimed: true, status: 'processing' });
    expect(
      claimAgentMailMessage('yente@agentmail.to', 'm1', '2026-06-12T00:00:01.000Z', '2026-06-12T00:05:01.000Z'),
    ).toEqual({ claimed: false, status: 'active-lease' });
  });

  it('reclaims an unrouted provider message after its processing lease expires', () => {
    claimAgentMailMessage('yente@agentmail.to', 'm1', '2026-06-12T00:00:00.000Z', '2026-06-12T00:05:00.000Z');
    expect(
      claimAgentMailMessage('yente@agentmail.to', 'm1', '2026-06-12T00:05:01.000Z', '2026-06-12T00:10:01.000Z'),
    ).toEqual({ claimed: true, status: 'processing' });
  });

  it('records and retrieves latest reply context for a NanoClaw thread', () => {
    claimAgentMailMessage('yente@agentmail.to', 'm1', '2026-06-12T00:00:00.000Z', '2026-06-12T00:05:00.000Z');
    recordAgentMailMessageRoute({
      inboxId: 'yente@agentmail.to',
      messageId: 'm1',
      eventId: 'evt-1',
      agentmailThreadId: 'am-thread-1',
      nanoThreadId: 'agentmail:yente:am-thread-1',
      messagingGroupId: 'mg-agentmail-yente',
      senderEmail: 'person@example.com',
      subject: 'Hello',
      receivedAt: '2026-06-12T00:00:00.000Z',
    });
    markAgentMailMessageRouted('yente@agentmail.to', 'm1', '2026-06-12T00:00:01.000Z');

    const context = findLatestAgentMailReplyContext('yente@agentmail.to', 'agentmail:yente:am-thread-1');
    expect(context?.message_id).toBe('m1');
    expect(context?.agentmail_thread_id).toBe('am-thread-1');
  });

  it('marks suppressed messages terminal so catch-up skips them', () => {
    markAgentMailMessageSuppressed(SUPPRESSED_INPUT);
    expect(isAgentMailMessageTerminal('yente@agentmail.to', 'm-suppressed')).toBe(true);
  });

  it('does not downgrade an already-routed message to suppressed', () => {
    claimAgentMailMessage('yente@agentmail.to', 'm1', '2026-06-12T00:00:00.000Z', '2026-06-12T00:05:00.000Z');
    recordAgentMailMessageRoute({
      inboxId: 'yente@agentmail.to',
      messageId: 'm1',
      eventId: 'evt-1',
      agentmailThreadId: 'am-thread-1',
      nanoThreadId: 'agentmail:yente:am-thread-1',
      messagingGroupId: 'mg-agentmail-yente',
      senderEmail: 'person@example.com',
      subject: 'Hello',
      receivedAt: '2026-06-12T00:00:00.000Z',
    });
    markAgentMailMessageRouted('yente@agentmail.to', 'm1', '2026-06-12T00:00:01.000Z');

    markAgentMailMessageSuppressed({ ...SUPPRESSED_INPUT, messageId: 'm1' });

    const context = findLatestAgentMailReplyContext('yente@agentmail.to', 'agentmail:yente:am-thread-1');
    expect(context?.message_id).toBe('m1');
    expect(isAgentMailMessageTerminal('yente@agentmail.to', 'm1')).toBe(true);
  });

  it('refuses to claim a suppressed message', () => {
    markAgentMailMessageSuppressed(SUPPRESSED_INPUT);
    expect(
      claimAgentMailMessage(
        'yente@agentmail.to',
        'm-suppressed',
        '2026-06-12T00:00:02.000Z',
        '2026-06-12T00:05:02.000Z',
      ),
    ).toEqual({ claimed: false, status: 'already-suppressed' });
  });

  it('keeps failed messages non-terminal and claimable for retry', () => {
    claimAgentMailMessage('yente@agentmail.to', 'm-fail', '2026-06-12T00:00:00.000Z', '2026-06-12T00:05:00.000Z');
    markAgentMailMessageFailed('yente@agentmail.to', 'm-fail', '2026-06-12T00:00:01.000Z', 'route failed');

    expect(isAgentMailMessageTerminal('yente@agentmail.to', 'm-fail')).toBe(false);
    expect(
      claimAgentMailMessage('yente@agentmail.to', 'm-fail', '2026-06-12T00:00:02.000Z', '2026-06-12T00:05:02.000Z'),
    ).toEqual({ claimed: true, status: 'processing' });
  });

  it('reconciles the three inboxes as public, pre-wired messaging groups to main', () => {
    const routes = resolveAgentMailRoutes(defaultAgentMailRouteFile(), { AGENTMAIL_DOMAIN: 'agentmail.to' });
    reconcileAgentMailRoutes(routes, '2026-06-12T00:00:00.000Z');

    for (const route of routes) {
      const mg = getMessagingGroupByPlatform('agentmail', route.inboxId);
      expect(mg?.id).toBe(route.messagingGroupId);
      expect(mg?.unknown_sender_policy).toBe('public');
      expect(mg?.is_group).toBe(1);
      const agents = getMessagingGroupAgents(route.messagingGroupId);
      expect(agents).toHaveLength(1);
      expect(agents[0]?.agent_group_id).toBe('ag-main');
      expect(agents[0]?.engage_mode).toBe('pattern');
      expect(agents[0]?.engage_pattern).toBe('.');
      expect(agents[0]?.session_mode).toBe('per-thread');
    }
  });

  it('writes the reply-context route reason only at the terminal routed transition', () => {
    claimAgentMailMessage('yente@agentmail.to', 'm-reason', '2026-06-12T00:00:00.000Z', '2026-06-12T00:05:00.000Z');
    recordAgentMailMessageRoute({
      inboxId: 'yente@agentmail.to',
      messageId: 'm-reason',
      eventId: null,
      agentmailThreadId: 'am-thread-r',
      nanoThreadId: 'agentmail:yente:am-thread-r',
      messagingGroupId: 'mg-agentmail-yente',
      senderEmail: 'vendor@example.com',
      subject: 'Re: Reservation',
      receivedAt: '2026-06-12T00:00:00.000Z',
    });
    const read = (messageId: string) =>
      getDb()
        .prepare(`SELECT route_reason FROM agentmail_message_routes WHERE inbox_id = ? AND message_id = ?`)
        .get('yente@agentmail.to', messageId) as { route_reason: string | null };
    expect(read('m-reason').route_reason).toBeNull();

    markAgentMailMessageRouted('yente@agentmail.to', 'm-reason', '2026-06-12T00:00:01.000Z', 'reply_context_exception');
    expect(read('m-reason').route_reason).toBe('reply_context_exception');

    claimAgentMailMessage('yente@agentmail.to', 'm-ordinary', '2026-06-12T00:00:00.000Z', '2026-06-12T00:05:00.000Z');
    recordAgentMailMessageRoute({
      inboxId: 'yente@agentmail.to',
      messageId: 'm-ordinary',
      eventId: null,
      agentmailThreadId: 'am-thread-r',
      nanoThreadId: 'agentmail:yente:am-thread-r',
      messagingGroupId: 'mg-agentmail-yente',
      senderEmail: 'person@example.com',
      subject: 'Hello',
      receivedAt: '2026-06-12T00:00:00.000Z',
    });
    markAgentMailMessageRouted('yente@agentmail.to', 'm-ordinary', '2026-06-12T00:00:02.000Z');
    expect(read('m-ordinary').route_reason).toBeNull();
  });

  it('detects prior outbound mail in a provider thread for the reply-context exception', () => {
    markAgentMailMessageSuppressed(SUPPRESSED_INPUT);
    expect(hasAgentMailOutboundInThread('yente@agentmail.to', 'am-thread-s')).toBe(true);
  });

  it('accepts the provider-applied sent label as outbound provenance', () => {
    markAgentMailMessageSuppressed({ ...SUPPRESSED_INPUT, messageId: 'm-sent-label', reason: 'label:sent' });
    expect(hasAgentMailOutboundInThread('yente@agentmail.to', 'am-thread-s')).toBe(true);
  });

  it('rejects forged header-derived outbound markers as reply-context provenance', () => {
    markAgentMailMessageSuppressed({
      ...SUPPRESSED_INPUT,
      messageId: 'm-forged',
      senderEmail: 'spammer@example.com',
      reason: 'header:x-nanoclaw-outbound',
    });
    expect(hasAgentMailOutboundInThread('yente@agentmail.to', 'am-thread-s')).toBe(false);
  });

  it('rejects auto-submitted, blocked, and routed rows as outbound provenance', () => {
    markAgentMailMessageSuppressed({
      ...SUPPRESSED_INPUT,
      messageId: 'm-auto',
      senderEmail: 'noreply@example.com',
      reason: 'header:auto-submitted',
    });
    markAgentMailMessageBlocked({
      inboxId: 'yente@agentmail.to',
      messageId: 'm-blocked',
      eventId: null,
      agentmailThreadId: 'am-thread-s',
      nanoThreadId: 'agentmail:yente:am-thread-s',
      messagingGroupId: 'mg-agentmail-yente',
      senderEmail: 'spammer@example.com',
      subject: 'Cold pitch',
      receivedAt: '2026-06-12T00:00:00.000Z',
      blockedAt: '2026-06-12T00:00:00.000Z',
      reason: 'sender_not_greenlisted:spammer@example.com',
    });
    claimAgentMailMessage('yente@agentmail.to', 'm-routed', '2026-06-12T00:00:00.000Z', '2026-06-12T00:05:00.000Z');
    recordAgentMailMessageRoute({
      inboxId: 'yente@agentmail.to',
      messageId: 'm-routed',
      eventId: null,
      agentmailThreadId: 'am-thread-s',
      nanoThreadId: 'agentmail:yente:am-thread-s',
      messagingGroupId: 'mg-agentmail-yente',
      senderEmail: 'person@example.com',
      subject: 'Re: Reservation',
      receivedAt: '2026-06-12T00:00:00.000Z',
    });
    markAgentMailMessageRouted('yente@agentmail.to', 'm-routed', '2026-06-12T00:01:00.000Z');
    expect(hasAgentMailOutboundInThread('yente@agentmail.to', 'am-thread-s')).toBe(false);
  });

  it('scopes outbound provenance to the same inbox and provider thread', () => {
    markAgentMailMessageSuppressed(SUPPRESSED_INPUT);
    expect(hasAgentMailOutboundInThread('yente-qa@agentmail.to', 'am-thread-s')).toBe(false);
    expect(hasAgentMailOutboundInThread('yente@agentmail.to', 'am-thread-other')).toBe(false);
  });

  it('rejects labeled rows sent from an address other than the inbox', () => {
    markAgentMailMessageSuppressed({
      ...SUPPRESSED_INPUT,
      messageId: 'm-mislabel',
      senderEmail: 'mischief@example.com',
    });
    expect(hasAgentMailOutboundInThread('yente@agentmail.to', 'am-thread-s')).toBe(false);
  });

  it('rejects routed and blocked rows carrying the outbound label reason as outbound provenance', () => {
    claimAgentMailMessage(
      'yente@agentmail.to',
      'm-routed-label',
      '2026-06-12T00:00:00.000Z',
      '2026-06-12T00:05:00.000Z',
    );
    recordAgentMailMessageRoute({
      inboxId: 'yente@agentmail.to',
      messageId: 'm-routed-label',
      eventId: null,
      agentmailThreadId: 'am-thread-pin',
      nanoThreadId: 'agentmail:yente:am-thread-pin',
      messagingGroupId: 'mg-agentmail-yente',
      senderEmail: 'person@example.com',
      subject: 'Re: Reservation',
      receivedAt: '2026-06-12T00:00:00.000Z',
    });
    markAgentMailMessageRouted('yente@agentmail.to', 'm-routed-label', '2026-06-12T00:01:00.000Z');
    markAgentMailMessageBlocked({
      inboxId: 'yente@agentmail.to',
      messageId: 'm-blocked-label',
      eventId: null,
      agentmailThreadId: 'am-thread-pin',
      nanoThreadId: 'agentmail:yente:am-thread-pin',
      messagingGroupId: 'mg-agentmail-yente',
      senderEmail: 'spammer@example.com',
      subject: 'Cold pitch',
      receivedAt: '2026-06-12T00:00:00.000Z',
      blockedAt: '2026-06-12T00:00:00.000Z',
      reason: 'sender_not_greenlisted:spammer@example.com',
    });
    // No production write path can leave an outbound label reason on a routed
    // or blocked row; direct SQL stages that state to pin the status predicate.
    const stampOutboundLabel = (messageId: string) =>
      getDb()
        .prepare(`UPDATE agentmail_message_routes SET last_error = ? WHERE inbox_id = ? AND message_id = ?`)
        .run('label:nanoclaw:outbound', 'yente@agentmail.to', messageId);
    stampOutboundLabel('m-routed-label');
    stampOutboundLabel('m-blocked-label');
    const read = (messageId: string) =>
      getDb()
        .prepare(`SELECT status, last_error FROM agentmail_message_routes WHERE inbox_id = ? AND message_id = ?`)
        .get('yente@agentmail.to', messageId) as { status: string; last_error: string | null };
    expect(read('m-routed-label')).toEqual({ status: 'routed', last_error: 'label:nanoclaw:outbound' });
    expect(read('m-blocked-label')).toEqual({ status: 'blocked', last_error: 'label:nanoclaw:outbound' });
    expect(hasAgentMailOutboundInThread('yente@agentmail.to', 'am-thread-pin')).toBe(false);
  });
});
