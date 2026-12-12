/**
 * Outbound message delivery.
 * Polls session outbound DBs for undelivered messages, delivers through channel adapters.
 *
 * Two-DB architecture:
 *   - Reads messages_out from outbound.db (container-owned, opened read-only)
 *   - Tracks delivery in inbound.db's `delivered` table (host-owned)
 *   - Never writes to outbound.db — preserves single-writer-per-file invariant
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'path';

import { getRunningSessions, getActiveSessions, createPendingQuestion, getSession } from './db/sessions.js';
import { getAgentGroup } from './db/agent-groups.js';
import { getDb, hasTable } from './db/connection.js';
import { getMessagingGroupByPlatform, isAgentChannelWired } from './db/messaging-groups.js';
import {
  getDueOutboundMessages,
  getDeliveredIds,
  isHotJournalError,
  markDelivered,
  markDeliveryFailed,
  migrateDeliveredTable,
} from './db/session-db.js';
import { log } from './log.js';
import {
  DeliveryUnavailableError,
  extractHttpStatusFromError,
  extractRateLimitDelayMs,
  isNonRetryableDeliveryError,
} from './delivery-errors.js';
import { normalizeOptions } from './channels/ask-question.js';
import { clearOutbox, openInboundDb, openOutboundDb, readOutboxFiles, sessionsBaseDir } from './session-manager.js';
import {
  applyStoredDiscordTypingActivity,
  pauseTypingRefreshAfterDelivery,
  setTypingAdapter,
  stopTypingGrace,
} from './modules/typing/index.js';
import type { DeliveryPartObserver, OutboundFile } from './channels/adapter.js';
import { createDeliveryPartObserver, recoverInterruptedDeliveryParts } from './delivery-parts.js';
import type { Session } from './types.js';

const ACTIVE_POLL_MS = 1000;
const SWEEP_POLL_MS = 60_000;
const MAX_DELIVERY_ATTEMPTS = 3;
const SCHEDULING_ACTIONS = new Set(['schedule_task', 'cancel_task', 'pause_task', 'resume_task', 'update_task']);
const SUBAGENT_CHANNEL_BLOCKED_MESSAGE =
  'Subagents report to the caller/parent, not directly to the user. Only the primary channel-wired agent is authorized to communicate with user channels.';

/**
 * The host owns this ledger, not the container. `sending` is written before a
 * platform request; surviving process death means the outcome is unknown, so
 * never blindly replay it. `retry` is reserved for failures known to have
 * made no request. `unknown` requires operator reconciliation.
 */
function ensureDeliveryAttempts(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS delivery_attempts (
    message_out_id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_ms INTEGER NOT NULL DEFAULT 0,
    last_error TEXT NOT NULL DEFAULT '',
    updated_at_ms INTEGER NOT NULL DEFAULT 0,
    first_attempt_ms INTEGER NOT NULL DEFAULT 0
  )`);
  const columns = db.prepare('PRAGMA table_info(delivery_attempts)').all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'updated_at_ms')) {
    db.exec('ALTER TABLE delivery_attempts ADD COLUMN updated_at_ms INTEGER NOT NULL DEFAULT 0');
  }
  if (!columns.some((column) => column.name === 'first_attempt_ms')) {
    db.exec('ALTER TABLE delivery_attempts ADD COLUMN first_attempt_ms INTEGER NOT NULL DEFAULT 0');
  }
}

type DeliveryAttempt = { state: string; attempts: number; next_attempt_ms: number };
function getDeliveryAttempt(db: Database.Database, id: string): DeliveryAttempt | undefined {
  return db
    .prepare('SELECT state, attempts, next_attempt_ms FROM delivery_attempts WHERE message_out_id = ?')
    .get(id) as DeliveryAttempt | undefined;
}
function setDeliveryAttempt(
  db: Database.Database,
  id: string,
  state: string,
  attempts: number,
  next: number,
  reason: string,
): void {
  db.prepare(
    `INSERT INTO delivery_attempts (message_out_id, state, attempts, next_attempt_ms, last_error, updated_at_ms, first_attempt_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(message_out_id) DO UPDATE SET
    state=excluded.state, attempts=excluded.attempts, next_attempt_ms=excluded.next_attempt_ms,
    last_error=excluded.last_error, updated_at_ms=excluded.updated_at_ms,
    first_attempt_ms=CASE WHEN delivery_attempts.first_attempt_ms=0 THEN excluded.first_attempt_ms ELSE delivery_attempts.first_attempt_ms END`,
  ).run(id, state, attempts, next, reason.slice(0, 500), Date.now(), Date.now());
}
function errorSummary(err: unknown): string {
  // Provider exception text can contain message content or secrets.
  return err instanceof DeliveryUnavailableError ? err.message : err instanceof Error ? err.name : 'Unknown error';
}
function retryDelayMs(attempts: number): number {
  return Math.min(60_000, Math.round(1000 * 2 ** Math.min(attempts - 1, 6) * (0.8 + Math.random() * 0.4)));
}

/**
 * Sessions whose outbound queue is currently being drained.
 *
 * The active poll (1s, running sessions) and the sweep poll (60s, all
 * active sessions) both call deliverSessionMessages, and a running session
 * is in *both* result sets. Without this guard, the two timer chains can
 * race on the same outbound row: both read it as undelivered, both call
 * the channel adapter, both markDelivered (idempotent in the DB via
 * INSERT OR IGNORE — but the user has already seen the message twice).
 *
 * Skipping (vs. queueing) is correct: any message left over when the
 * second caller skips will be picked up on the next poll tick (~1s).
 */
const inflightDeliveries = new Map<string, Promise<number>>();
const inflightOutboundDbs = new Map<string, Database.Database>();
const typingReadFailures = new Set<string>();

// Both reads can overlap a runner commit. Never wait synchronously for a
// writer. The initial poll can retry the whole read and report a persistent
// lock, while an in-flight refresh must leave the platform send alone.
function readOutboundState(session: Session, db: Database.Database, mode: 'typing' | 'queue') {
  const timeout = db.pragma('busy_timeout', { simple: true }) as number;
  try {
    db.pragma('busy_timeout = 0');
    try {
      const row = db.prepare("SELECT value FROM session_state WHERE key = 'discord_typing_activity'").get() as
        | { value: string }
        | undefined;
      if (row) applyStoredDiscordTypingActivity(session.id, session.agent_group_id, row.value);
      typingReadFailures.delete(session.id);
    } catch (err) {
      if (mode === 'queue' && isSqliteBusyError(err)) throw err;
      if (!typingReadFailures.has(session.id))
        log.warn('Could not read Discord typing activity', { sessionId: session.id, err });
      typingReadFailures.add(session.id);
    }
    return mode === 'queue' ? getDueOutboundMessages(db) : [];
  } finally {
    db.pragma(`busy_timeout = ${timeout}`);
  }
}

const deliveryContentionStreaks = new Map<string, number>();
const DELIVERY_CONTENTION_ERROR_THRESHOLD = 3;
const suppressedSessionOutbound = new Set<string>();

export interface ChannelDeliveryAdapter {
  deliver(
    channelType: string,
    platformId: string,
    threadId: string | null,
    kind: string,
    content: string,
    files?: OutboundFile[],
    deliveryParts?: DeliveryPartObserver,
  ): Promise<string | undefined>;
  setTyping?(channelType: string, platformId: string, threadId: string | null): Promise<void>;
  /**
   * Open a platform thread hanging off an already-delivered message and
   * return its thread id, or null when the platform refused. Present only on
   * channels that model threads (Discord); absent everywhere else.
   */
  openThread?(channelType: string, platformId: string, anchorMessageId: string, name: string): Promise<string | null>;
  /**
   * Whether this channel type can open threads at all. Asked before anything
   * is posted, so a caller never leaves an anchor message stranded on a
   * platform that was never going to thread under it.
   */
  canOpenThread?(channelType: string): boolean;
}

/**
 * What a thread resolver gets to decide where a user-visible channel message
 * lands. `inDb`/`outDb` are the session's already-open handles; `adapter` is
 * the live delivery adapter, so a resolver can post its own anchor message
 * before the message it was asked about.
 */
export interface OutboundThreadContext {
  session: Session;
  message: {
    id: string;
    kind: string;
    inReplyTo: string | null;
    channelType: string;
    platformId: string;
  };
  inDb: Database.Database;
  outDb: Database.Database;
  adapter: ChannelDeliveryAdapter;
}

/**
 * Chooses a thread for an outbound message that carries none, or returns null
 * to leave it in the channel. Registered by modules (scheduling uses it for
 * per-run result threads); without a resolver the message stays in the channel.
 * Resolver errors are quarantined because an anchor may already have been sent.
 */
export type OutboundThreadResolver = (ctx: OutboundThreadContext) => Promise<string | null>;

let outboundThreadResolver: OutboundThreadResolver | null = null;

export function registerOutboundThreadResolver(resolver: OutboundThreadResolver): void {
  if (outboundThreadResolver) log.warn('Outbound thread resolver overwritten');
  outboundThreadResolver = resolver;
}

export function clearOutboundThreadResolverForTest(): void {
  outboundThreadResolver = null;
}

let deliveryAdapter: ChannelDeliveryAdapter | null = null;
let activePolling = false;
let sweepPolling = false;
let startupRecovery: Promise<void> | null = null;

/**
 * Callbacks fired when the delivery adapter is first set (and again if it's
 * replaced). Lets modules that need the adapter at boot (e.g. approvals →
 * OneCLI handler) hook in without core calling into the module directly.
 *
 * Not a general-purpose registry — narrow lifecycle hook only.
 */
type AdapterReadyCallback = (adapter: ChannelDeliveryAdapter) => void | Promise<void>;
const adapterReadyCallbacks: AdapterReadyCallback[] = [];

/** Current delivery adapter or null if not yet set. Modules use this in live
 *  message-flow handlers where the adapter is guaranteed to be set. For
 *  boot-time setup (before the adapter is ready), use onDeliveryAdapterReady. */
export function getDeliveryAdapter(): ChannelDeliveryAdapter | null {
  return deliveryAdapter;
}

export function onDeliveryAdapterReady(cb: AdapterReadyCallback): void {
  adapterReadyCallbacks.push(cb);
  if (deliveryAdapter) {
    // Already set — fire immediately so late registrations still run.
    void Promise.resolve()
      .then(() => cb(deliveryAdapter as ChannelDeliveryAdapter))
      .catch((err) => log.error('onDeliveryAdapterReady callback threw', { err }));
  }
}

export function setDeliveryAdapter(adapter: ChannelDeliveryAdapter): void {
  deliveryAdapter = adapter;
  // Forward to the typing module so it can fire setTyping on its own
  // interval. Direct call, not a registry — typing is a default module.
  setTypingAdapter(adapter);
  for (const cb of adapterReadyCallbacks) {
    void Promise.resolve()
      .then(() => cb(adapter))
      .catch((err) => log.error('onDeliveryAdapterReady callback threw', { err }));
  }
}

export function clearDeliveryAdapterForTest(): void {
  deliveryAdapter = null;
  setTypingAdapter({});
}

/**
 * At daemon start no platform call from a prior process can still be in this
 * process. Recover interrupted sends in every retained session, including
 * inactive ones excluded by the normal active-session sweeper. Unreadable DBs
 * remain visible as stale `sending` rows to the host monitor.
 */
export async function recoverInterruptedDeliveries(): Promise<void> {
  const root = sessionsBaseDir();
  if (!fs.existsSync(root)) return;
  let examined = 0;
  for (const group of fs.readdirSync(root, { withFileTypes: true })) {
    if (!group.isDirectory()) continue;
    const groupDir = path.join(root, group.name);
    let sessions: fs.Dirent[];
    try {
      sessions = fs.readdirSync(groupDir, { withFileTypes: true });
    } catch (err) {
      log.error('Unable to inspect group sessions at startup', { agentGroupId: group.name, err });
      continue;
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      const dbPath = path.join(groupDir, session.name, 'inbound.db');
      if (!fs.existsSync(dbPath)) continue;
      // Releasing the event loop keeps channel startup and shutdown responsive
      // even on machines with thousands of retained sessions. The normal poll
      // loops wait for the entire scan; direct concurrent drains are skipped.
      if (++examined % 16 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      if (inflightDeliveries.has(session.name)) continue;
      let db: Database.Database | undefined;
      try {
        db = new Database(dbPath, { fileMustExist: true, timeout: 0 });
        const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='delivery_attempts'").get();
        recoverInterruptedDeliveryParts(db);
        if (!table) continue;
        ensureDeliveryAttempts(db);
        const result = db
          .prepare("UPDATE delivery_attempts SET state='unknown', updated_at_ms=?, last_error=? WHERE state='sending'")
          .run(Date.now(), 'Process stopped during send; reconcile before replay');
        if (result.changes)
          log.error('Interrupted outbound delivery requires reconciliation', {
            agentGroupId: group.name,
            sessionId: session.name,
            count: result.changes,
          });
      } catch (err) {
        log.error('Unable to inspect session delivery attempts at startup', {
          agentGroupId: group.name,
          sessionId: session.name,
          err,
        });
      } finally {
        db?.close();
      }
    }
  }
}

/** Pollers share one recovery and never race it when dispatching platform calls. */
function afterStartupRecovery(start: () => void): void {
  startupRecovery ??= recoverInterruptedDeliveries().catch((err) => {
    log.error('Unable to complete startup delivery recovery', { err });
  });
  void startupRecovery.then(start);
}

/** Start the active container poll loop (~1s). */
export function startActiveDeliveryPoll(): void {
  if (activePolling) return;
  activePolling = true;
  afterStartupRecovery(() => {
    if (activePolling) void pollActive();
  });
}

/** Start the sweep poll loop (~60s). */
export function startSweepDeliveryPoll(): void {
  if (sweepPolling) return;
  sweepPolling = true;
  afterStartupRecovery(() => {
    if (sweepPolling) void pollSweep();
  });
}

async function pollActive(): Promise<void> {
  if (!activePolling) return;
  setTimeout(pollActive, ACTIVE_POLL_MS);

  try {
    const sessions = getRunningSessions();
    await Promise.all(sessions.map((session) => deliverSessionMessages(session)));
  } catch (err) {
    log.error('Active delivery poll error', { err });
  }
}

async function pollSweep(): Promise<void> {
  if (!sweepPolling) return;

  try {
    const sessions = getActiveSessions();
    for (const session of sessions) {
      await deliverSessionMessages(session);
    }
  } catch (err) {
    log.error('Sweep delivery poll error', { err });
  }

  setTimeout(pollSweep, SWEEP_POLL_MS);
}

export async function deliverSessionMessages(session: Session): Promise<void> {
  // Reject re-entry from a concurrent poll on the same session — see the
  // comment on inflightDeliveries above.
  if (inflightDeliveries.has(session.id)) {
    const db = inflightOutboundDbs.get(session.id);
    if (db) readOutboundState(session, db, 'typing');
    return;
  }

  const delivery = drainSession(session);
  inflightDeliveries.set(session.id, delivery);
  try {
    await delivery;
    deliveryContentionStreaks.delete(session.id);
    // eslint-disable-next-line no-catch-all/no-catch-all -- deliberate R9 containment: pollActive/pollSweep wrap the whole session loop in one try, so an escaped error would starve every later session each tick; contain per session (transient defers WARN/ERROR, the rest log.error)
  } catch (err) {
    if (isSqliteBusyError(err) || isHotJournalError(err)) {
      const streak = (deliveryContentionStreaks.get(session.id) ?? 0) + 1;
      deliveryContentionStreaks.set(session.id, streak);
      const context = {
        sessionId: session.id,
        agentGroupId: session.agent_group_id,
        consecutiveDeferrals: streak,
      };
      if (streak >= DELIVERY_CONTENTION_ERROR_THRESHOLD) {
        log.error('Session delivery repeatedly deferred by SQLite contention', context);
      } else {
        log.warn('Session delivery deferred by transient SQLite contention', context);
      }
    } else {
      // R9: pollActive/pollSweep wrap the WHOLE session loop in one try — a
      // rethrow here starves every session ordered after this one, every tick.
      log.error('Session delivery failed', {
        sessionId: session.id,
        agentGroupId: session.agent_group_id,
        err,
      });
    }
  } finally {
    if (inflightDeliveries.get(session.id) === delivery) {
      inflightDeliveries.delete(session.id);
    }
  }
}

function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== 'object' || !('code' in err)) return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && code.startsWith('SQLITE_BUSY');
}

export async function dropInactiveSessionOutbound(sessionId: string, reason: string): Promise<number> {
  const session = getSession(sessionId);
  if (!session || session.status === 'active') return 0;
  return drainSession(session, { inactiveOnly: true, staleReason: reason, requireDbOpen: true });
}

export async function suppressSessionOutbound(sessionId: string, reason: string): Promise<number> {
  suppressedSessionOutbound.add(sessionId);

  const activeDelivery = inflightDeliveries.get(sessionId);
  if (activeDelivery) {
    await activeDelivery.catch((err) => {
      log.warn('In-flight delivery failed while suppressing session outbound', {
        sessionId,
        reason,
        err,
      });
    });
  }

  return dropInactiveSessionOutbound(sessionId, reason);
}

export async function quiesceSessionDelivery(sessionId: string, reason: string): Promise<void> {
  suppressedSessionOutbound.add(sessionId);
  const activeDelivery = inflightDeliveries.get(sessionId);
  if (activeDelivery) {
    await activeDelivery.catch((err) => {
      log.warn('In-flight delivery failed while quiescing session', {
        sessionId,
        reason,
        err,
      });
    });
  }
}

type DrainSessionOptions = {
  inactiveOnly?: boolean;
  staleReason?: string;
  requireDbOpen?: boolean;
};

function isSessionActive(sessionId: string): boolean {
  return getSession(sessionId)?.status === 'active';
}

function shouldDropSessionOutbound(sessionId: string): boolean {
  return suppressedSessionOutbound.has(sessionId) || !isSessionActive(sessionId);
}

function markOutboundDropped(inDb: Database.Database, messageId: string): void {
  inDb
    .prepare(
      "INSERT OR IGNORE INTO delivered (message_out_id, platform_message_id, status, delivered_at) VALUES (?, NULL, 'dropped', datetime('now'))",
    )
    .run(messageId);
}

function shouldPreserveQuarantined(db: Database.Database, messageId: string, sessionId: string): boolean {
  const attempt = getDeliveryAttempt(db, messageId);
  if (attempt?.state === 'retry') {
    // An archived session is no longer polled. Keep a visible terminal
    // incident and the outbox rather than silently discarding a pending retry.
    setDeliveryAttempt(db, messageId, 'failed', attempt.attempts, 0, 'Session archived while delivery was pending');
    markDeliveryFailed(db, messageId);
    log.error('Pending outbound delivery quarantined after session archived', { messageId, sessionId });
    return true;
  }
  return attempt?.state === 'sending' || attempt?.state === 'unknown' || attempt?.state === 'failed';
}

function shouldPreserveForSchedulerDrain(msg: { kind: string; content: string }): boolean {
  if (msg.kind !== 'system') return false;
  try {
    const content = JSON.parse(msg.content) as Record<string, unknown>;
    return typeof content.action === 'string' && SCHEDULING_ACTIONS.has(content.action);
  } catch (err) {
    if (err instanceof SyntaxError) return false;
    throw err;
  }
}

function logStaleOutboundDropped(session: Session, count: number, reason: string): void {
  if (count === 0) return;
  log.info('Dropped outbound rows from inactive session', {
    sessionId: session.id,
    agentGroupId: session.agent_group_id,
    count,
    reason,
  });
}

async function drainSession(session: Session, options: DrainSessionOptions = {}): Promise<number> {
  if (options.inactiveOnly && isSessionActive(session.id)) return 0;

  const agentGroup = getAgentGroup(session.agent_group_id);
  if (!agentGroup) {
    if (options.requireDbOpen) {
      throw new Error(
        `Cannot inspect outbound for session ${session.id}: agent group ${session.agent_group_id} is missing`,
      );
    }
    return 0;
  }

  let outDb: Database.Database | null = null;
  let inDb: Database.Database | null = null;
  try {
    outDb = openOutboundDb(agentGroup.id, session.id);
    inDb = openInboundDb(agentGroup.id, session.id);
  } catch (err) {
    outDb?.close();
    inDb?.close();
    if (options.requireDbOpen) {
      throw new Error(`Cannot inspect outbound for inactive session ${session.id}`, { cause: err });
    }
    return 0; // DBs might not exist yet
  }
  if (!outDb || !inDb) return 0;

  try {
    inflightOutboundDbs.set(session.id, outDb);
    ensureDeliveryAttempts(inDb);
    let allDue;
    try {
      allDue = readOutboundState(session, outDb, 'queue');
    } catch (err) {
      if (!isSqliteBusyError(err)) throw err;
      await delay(25);
      if (options.inactiveOnly && isSessionActive(session.id)) return 0;
      allDue = readOutboundState(session, outDb, 'queue');
    }
    if (allDue.length === 0) return 0;

    // Filter out already-delivered messages using inbound.db's delivered table
    const delivered = getDeliveredIds(inDb);
    const undelivered = allDue.filter((m) => !delivered.has(m.id));
    if (undelivered.length === 0) return 0;

    // Ensure platform_message_id column exists (migration for existing sessions)
    migrateDeliveredTable(inDb);

    if (shouldDropSessionOutbound(session.id)) {
      let staleDropCount = 0;
      for (const msg of undelivered) {
        if (shouldPreserveForSchedulerDrain(msg) || shouldPreserveQuarantined(inDb, msg.id, session.id)) continue;
        markOutboundDropped(inDb, msg.id);
        staleDropCount++;
      }
      logStaleOutboundDropped(session, staleDropCount, options.staleReason ?? 'inactive-session-delivery');
      return staleDropCount;
    }

    let staleDropCount = 0;
    for (const msg of undelivered) {
      if (shouldDropSessionOutbound(session.id)) {
        if (shouldPreserveForSchedulerDrain(msg) || shouldPreserveQuarantined(inDb, msg.id, session.id)) continue;
        markOutboundDropped(inDb, msg.id);
        staleDropCount++;
        continue;
      }

      const previous = getDeliveryAttempt(inDb, msg.id);
      if (previous?.state === 'unknown' || previous?.state === 'failed') continue;
      if (previous?.state === 'sending') {
        setDeliveryAttempt(
          inDb,
          msg.id,
          'unknown',
          previous.attempts,
          0,
          'Process stopped during send; reconcile before replay',
        );
        log.error('Outbound delivery outcome unknown after interrupted send; reconcile before replay', {
          messageId: msg.id,
          sessionId: session.id,
        });
        continue;
      }
      if (previous?.state === 'retry' && previous.next_attempt_ms > Date.now()) continue;

      // Agent smoke reads its own reply directly from messages_out. Do not send
      // that reply through the terminal adapter or create a failed send receipt.
      if (
        msg.kind !== 'system' &&
        msg.channel_type === 'cli' &&
        msg.thread_id === null &&
        (msg.platform_id === 'cli-smoke' || msg.platform_id?.startsWith('cli-smoke:')) &&
        session.messaging_group_id?.startsWith('mg-cli-smoke-') &&
        getMessagingGroupByPlatform('cli', msg.platform_id)?.id === session.messaging_group_id
      ) {
        inDb.transaction(() => {
          markOutboundDropped(inDb, msg.id);
          inDb.prepare('DELETE FROM delivery_attempts WHERE message_out_id = ?').run(msg.id);
        })();
        log.info('Capture-only CLI smoke reply retained in session outbox', {
          messageId: msg.id,
          sessionId: session.id,
        });
        continue;
      }

      try {
        const platformMsgId = await deliverMessage(msg, session, inDb, outDb);
        // A receipt must be durable before deleting files. If it fails, the
        // persisted sending state stops automatic replay after restart.
        inDb.transaction(() => {
          markDelivered(inDb, msg.id, platformMsgId ?? null);
          inDb.prepare('DELETE FROM delivery_attempts WHERE message_out_id = ?').run(msg.id);
        })();
        if (msg.kind !== 'system' && msg.channel_type !== 'agent') {
          log.info('Message delivered', {
            id: msg.id,
            channelType: msg.channel_type,
            platformId: msg.platform_id,
            platformMsgId,
          });
          clearOutbox(session.agent_group_id, session.id, msg.id);
        }

        // Pause the typing indicator after a real user-facing message
        // lands on the user's screen, so the client has time to visually
        // clear the indicator before the next heartbeat tick brings it
        // back. Skip the pause for internal traffic (system actions,
        // agent-to-agent routing) — the user doesn't see those and
        // shouldn't get a gap in their typing indicator for them.
        if (msg.kind !== 'system' && msg.channel_type !== 'agent') {
          pauseTypingRefreshAfterDelivery(session.id);
          try {
            const content = JSON.parse(msg.content) as {
              stopTypingFor?: Array<{ platformId?: unknown; threadId?: unknown; inputId?: unknown }>;
            };
            for (const target of Array.isArray(content.stopTypingFor) ? content.stopTypingFor : []) {
              if (
                target &&
                typeof target.platformId === 'string' &&
                typeof target.inputId === 'string' &&
                (typeof target.threadId === 'string' || target.threadId === null)
              ) {
                stopTypingGrace(session.id, 'discord', target.platformId, target.threadId, target.inputId);
              }
            }
            // Cancellation may have landed after this poll's initial activity read.
            // Re-read the current value so a newer request is preserved as well.
            if (Array.isArray(content.stopTypingFor)) readOutboundState(session, outDb, 'typing');
          } catch {
            // Delivery already handles malformed content; this optional marker is best effort.
          }
        }
      } catch (err) {
        const current = getDeliveryAttempt(inDb, msg.id);
        const attempts = (previous?.attempts ?? 0) + 1;
        const unavailable = err instanceof DeliveryUnavailableError ? err : null;
        // Once an adapter was called, an arbitrary exception may mean the
        // provider accepted all or part of a request. Do not send it twice.
        // Explicit unavailable errors are raised by the bridge before a call.
        // A reaction without files is one operation. An explicit 429 rejects
        // that operation, so use the bounded retry path. A multi-part send may
        // already have accepted earlier parts before its rate-limit response.
        const rateLimitedReaction = isReactionOutbound(msg) && extractHttpStatusFromError(err) === 429;
        const cosmeticRejection = isReactionOutbound(msg) && (isNonRetryableDeliveryError(err) || rateLimitedReaction);
        if (current?.state === 'sending' && !unavailable && !cosmeticRejection) {
          setDeliveryAttempt(inDb, msg.id, 'unknown', attempts, 0, errorSummary(err));
          log.error('Outbound delivery outcome unknown; reconcile before replay', {
            messageId: msg.id,
            sessionId: session.id,
            err,
          });
        } else if (unavailable?.retryable) {
          const next = Date.now() + retryDelayMs(attempts);
          setDeliveryAttempt(inDb, msg.id, 'retry', attempts, next, errorSummary(err));
          log.warn('Channel unavailable; delivery retained for retry', {
            messageId: msg.id,
            sessionId: session.id,
            attempts,
            nextAttempt: new Date(next).toISOString(),
            err,
          });
        } else if (unavailable || isNonRetryableDeliveryError(err) || attempts >= MAX_DELIVERY_ATTEMPTS) {
          const details = { messageId: msg.id, sessionId: session.id, attempts, err };
          if (isReactionOutbound(msg)) log.warn('Message delivery failed permanently, giving up', details);
          else log.error('Message delivery failed permanently, giving up', details);
          setDeliveryAttempt(inDb, msg.id, 'failed', attempts, 0, errorSummary(err));
          markDeliveryFailed(inDb, msg.id);
        } else {
          const providerDelay = rateLimitedReaction ? (extractRateLimitDelayMs(err) ?? 0) : 0;
          const next = Date.now() + Math.max(retryDelayMs(attempts), providerDelay);
          setDeliveryAttempt(inDb, msg.id, 'retry', attempts, next, errorSummary(err));
          log.warn('Message delivery failed before sending; retained for retry', {
            messageId: msg.id,
            sessionId: session.id,
            attempts,
            nextAttempt: new Date(next).toISOString(),
            err,
          });
        }
      }
    }
    logStaleOutboundDropped(session, staleDropCount, options.staleReason ?? 'inactive-session-delivery');
    return staleDropCount;
  } finally {
    if (inflightOutboundDbs.get(session.id) === outDb) inflightOutboundDbs.delete(session.id);
    outDb.close();
    inDb.close();
  }
}

/**
 * True when the outbound row is an emoji reaction. A permanently failed
 * reaction is cosmetic noise, not an incident -- log it at WARN, not ERROR.
 */
function isReactionOutbound(msg: { content: string }): boolean {
  try {
    const content = JSON.parse(msg.content) as {
      operation?: unknown;
      messageId?: unknown;
      emoji?: unknown;
      files?: unknown;
    };
    return (
      content.operation === 'reaction' &&
      typeof content.messageId === 'string' &&
      content.messageId.trim().length > 0 &&
      typeof content.emoji === 'string' &&
      content.emoji.trim().length > 0 &&
      (content.files === undefined || (Array.isArray(content.files) && content.files.length === 0))
    );
  } catch {
    return false;
  }
}

/**
 * Thread this message should be delivered into: the one it already carries,
 * or one a registered resolver opens for it. A resolver can post an anchor;
 * an exception is therefore ambiguous and must not cause a blind replay.
 */
async function resolveOutboundThread(
  msg: {
    id: string;
    kind: string;
    in_reply_to?: string | null;
    platform_id: string | null;
    channel_type: string | null;
    thread_id: string | null;
  },
  session: Session,
  inDb: Database.Database,
  outDb: Database.Database,
  content: { operation?: unknown },
  onPlatformOperation: () => void,
): Promise<string | null> {
  if (msg.thread_id) return msg.thread_id;
  if (!outboundThreadResolver || !deliveryAdapter) return null;
  if (!msg.channel_type || !msg.platform_id) return null;
  // Edits and reactions name a message that already lives somewhere.
  if (content.operation === 'edit' || content.operation === 'reaction') return null;

  let resolverSent = false;
  const underlying = deliveryAdapter;
  const resolverAdapter: ChannelDeliveryAdapter = {
    ...underlying,
    async deliver(...args) {
      const result = await underlying.deliver(...args);
      resolverSent = true;
      onPlatformOperation();
      return result;
    },
    ...(underlying.openThread
      ? {
          async openThread(...args: Parameters<NonNullable<ChannelDeliveryAdapter['openThread']>>) {
            const result = await underlying.openThread!(...args);
            resolverSent = true;
            onPlatformOperation();
            return result;
          },
        }
      : {}),
  };
  try {
    return await outboundThreadResolver({
      session,
      message: {
        id: msg.id,
        kind: msg.kind,
        inReplyTo: msg.in_reply_to ?? null,
        channelType: msg.channel_type,
        platformId: msg.platform_id,
      },
      inDb,
      outDb,
      adapter: resolverAdapter,
    });
  } catch (err) {
    log.warn('Outbound thread resolver failed; outcome requires reconciliation', { messageId: msg.id, err });
    if (resolverSent && err instanceof DeliveryUnavailableError) {
      throw new Error('Thread resolver failed after a platform operation', { cause: err });
    }
    throw err;
  }
}

async function deliverMessage(
  msg: {
    id: string;
    kind: string;
    in_reply_to?: string | null;
    platform_id: string | null;
    channel_type: string | null;
    thread_id: string | null;
    content: string;
  },
  session: Session,
  inDb: Database.Database,
  outDb: Database.Database,
): Promise<string | undefined> {
  const content = JSON.parse(msg.content);

  // System actions — handle internally (schedule_task, cancel_task, etc.)
  if (msg.kind === 'system') {
    await handleSystemAction(content, session, inDb, msg.id);
    return;
  }

  // Agent-to-agent — route to target session via the agent-to-agent module.
  // Guarded by the channel_type check. If the module isn't installed the
  // `agent_destinations` table won't exist and `routeAgentMessage`'s permission
  // check will throw, which falls into the normal retry → mark-failed path.
  if (msg.channel_type === 'agent') {
    if (!hasTable(getDb(), 'agent_destinations')) {
      throw new Error(`agent-to-agent module not installed — cannot route message ${msg.id}`);
    }
    const { routeAgentMessage } = await import('./modules/agent-to-agent/agent-route.js');
    await routeAgentMessage(msg, session);
    return;
  }

  // Permission check: only channel-wired primary agents may deliver to user
  // channels. Subagents report to their caller/parent through agent routing.
  // Once that invariant passes, the source agent must be allowed to deliver to
  // this specific channel destination. Two ways it passes:
  //
  //   1. The target is the session's own origin chat (session.messaging_group_id
  //      matches). A primary channel-wired agent can always reply to the chat
  //      it was spawned from; requiring a destinations row for the obvious case
  //      is a footgun.
  //
  //   2. Otherwise, the agent must have an explicit agent_destinations row
  //      targeting that messaging group. createMessagingGroupAgent() inserts
  //      these automatically when wiring, so an operator wiring additional
  //      chats to the agent doesn't need a separate ACL step.
  //
  // Failures throw — unlike a silent `return`, an Error falls into the retry
  // path in deliverSessionMessages and eventually marks the message as failed
  // (instead of marking it delivered when nothing was actually delivered,
  // which was the pre-refactor bug).
  if (msg.channel_type && msg.platform_id) {
    const mg = getMessagingGroupByPlatform(msg.channel_type, msg.platform_id);
    if (!mg) {
      throw new DeliveryUnavailableError(
        `unknown messaging group for ${msg.channel_type}/${msg.platform_id} (message ${msg.id})`,
        false,
      );
    }
    if (!isAgentChannelWired(session.agent_group_id)) {
      log.warn('subagent_channel_delivery_blocked', {
        agentGroupId: session.agent_group_id,
        sessionId: session.id,
        messageOutId: msg.id,
        channelType: msg.channel_type,
        platformId: msg.platform_id,
        threadId: msg.thread_id,
      });
      throw new DeliveryUnavailableError(SUBAGENT_CHANNEL_BLOCKED_MESSAGE, false);
    }
    const isOriginChat = session.messaging_group_id === mg.id;
    // Guarded: without the agent-to-agent module, `agent_destinations`
    // doesn't exist and we permit all non-origin channel sends (the
    // origin-chat case is always allowed regardless). Inlined SQL instead
    // of importing `hasDestination` so core doesn't depend on the module.
    if (!isOriginChat && hasTable(getDb(), 'agent_destinations')) {
      const row = getDb()
        .prepare(
          'SELECT 1 FROM agent_destinations WHERE agent_group_id = ? AND target_type = ? AND target_id = ? LIMIT 1',
        )
        .get(session.agent_group_id, 'channel', mg.id);
      if (!row) {
        throw new DeliveryUnavailableError(
          `unauthorized channel destination: ${session.agent_group_id} cannot send to ${mg.channel_type}/${mg.platform_id}`,
          false,
        );
      }
    }
  }

  // Channel delivery
  if (!msg.channel_type || !msg.platform_id) {
    throw new DeliveryUnavailableError(`Message ${msg.id} is missing channel routing fields`, false);
  }
  if (!deliveryAdapter) {
    throw new DeliveryUnavailableError('Delivery bridge is not configured yet', true);
  }

  if (content.files !== undefined && !Array.isArray(content.files)) {
    throw new DeliveryUnavailableError(`Message ${msg.id} has an invalid file list`, false);
  }
  if (
    Array.isArray(content.files) &&
    content.files.length > 0 &&
    (content.operation === 'reaction' || content.operation === 'edit' || content.type === 'ask_question')
  ) {
    throw new DeliveryUnavailableError(`Message ${msg.id} has attachments on an unsupported operation`, false);
  }

  // Read file attachments from outbox if the content declares files.
  // File I/O lives in session-manager.ts (symmetric with inbound
  // extractAttachmentFiles) — delivery just hands buffers to the adapter.
  const files =
    Array.isArray(content.files) && content.files.length > 0
      ? readOutboxFiles(session.agent_group_id, session.id, msg.id, content.files as string[])
      : undefined;

  const priorAttempt = getDeliveryAttempt(inDb, msg.id);
  setDeliveryAttempt(inDb, msg.id, 'sending', priorAttempt?.attempts ?? 0, 0, '');
  // A registered resolver may place this message in a thread it opens on the
  // fly (scheduling uses it to collect a whole run under one headline). Only
  // for messages that carry no thread of their own and address a real
  // conversation: edits and reactions name a message that already lives
  // somewhere, and retargeting those would break them.
  let resolverSent = false;
  const threadId = await resolveOutboundThread(msg, session, inDb, outDb, content, () => {
    resolverSent = true;
  });

  // Track pending questions for ask_user_question flow.
  // Guarded: without the interactive module, `pending_questions` doesn't
  // exist and we skip persistence — the card still delivers to the user,
  // but the response path has nowhere to land and will log unclaimed.
  if (content.type === 'ask_question' && content.questionId && hasTable(getDb(), 'pending_questions')) {
    const title = content.title as string | undefined;
    const rawOptions = content.options as unknown;
    if (!title || !Array.isArray(rawOptions)) {
      log.error('ask_question missing required title/options — not persisting', {
        questionId: content.questionId,
      });
    } else {
      const inserted = createPendingQuestion({
        question_id: content.questionId,
        session_id: session.id,
        message_out_id: msg.id,
        platform_id: msg.platform_id,
        channel_type: msg.channel_type,
        thread_id: threadId,
        title,
        options: normalizeOptions(rawOptions as never),
        created_at: new Date().toISOString(),
      });
      if (inserted) {
        log.info('Pending question created', { questionId: content.questionId, sessionId: session.id });
      }
    }
  }

  let platformMsgId: string | undefined;
  try {
    platformMsgId = await deliveryAdapter.deliver(
      msg.channel_type,
      msg.platform_id,
      threadId,
      msg.kind,
      msg.content,
      files,
      ...(msg.channel_type === 'discord' ? [createDeliveryPartObserver(inDb, msg.id, msg.content)] : []),
    );
  } catch (err) {
    if (resolverSent && err instanceof DeliveryUnavailableError) {
      throw new Error('Delivery failed after a thread resolver platform operation', { cause: err });
    }
    throw err;
  }
  log.info('Platform accepted message; recording delivery receipt', {
    id: msg.id,
    channelType: msg.channel_type,
    platformId: msg.platform_id,
    threadId,
    platformMsgId,
    fileCount: files?.length,
  });

  return platformMsgId;
}

/**
 * Delivery action registry.
 *
 * Modules register handlers for system-kind outbound message actions via
 * `registerDeliveryAction`. Unknown actions fail visibly and are quarantined
 * rather than being acknowledged as delivered.
 */
export type DeliveryActionHandler = (
  content: Record<string, unknown>,
  session: Session,
  inDb: Database.Database,
  sourceMessageId: string,
) => Promise<void>;

const actionHandlers = new Map<string, DeliveryActionHandler>();

export function registerDeliveryAction(action: string, handler: DeliveryActionHandler): void {
  if (actionHandlers.has(action)) {
    log.warn('Delivery action handler overwritten', { action });
  }
  actionHandlers.set(action, handler);
}

/**
 * Handle system actions from the container agent.
 * These are written to messages_out because the container can't write to inbound.db.
 * The host applies them to inbound.db here.
 */
async function handleSystemAction(
  content: Record<string, unknown>,
  session: Session,
  inDb: Database.Database,
  sourceMessageId: string,
): Promise<void> {
  const action = content.action as string;
  log.info('System action from agent', { sessionId: session.id, action, sourceMessageId });

  const registered = actionHandlers.get(action);
  if (registered) {
    await registered(content, session, inDb, sourceMessageId);
    return;
  }

  throw new DeliveryUnavailableError(`Unknown system action: ${action ?? '(missing)'}`, false);
}

export function stopDeliveryPolls(): void {
  activePolling = false;
  sweepPolling = false;
}
