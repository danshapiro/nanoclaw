import fs from 'fs';
import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  createMessagingGroupAgent,
  getDb,
  initTestDb,
  runMigrations,
} from '../../db/index.js';
import { updateSession } from '../../db/sessions.js';
import { acquireRuntimeLock, releaseRuntimeLock, withRuntimeLock } from '../../db/runtime-locks.js';
import { clearDeliveryAdapterForTest } from '../../delivery.js';
import {
  initSessionFolder,
  openInboundDb,
  resolveSession,
  sessionDir,
  type SessionMode,
} from '../../session-manager.js';
import { createOrReplaceScheduledTask, getScheduledTask } from './ledger.js';
import { repairSchedulerProjections } from './repair.js';

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-scheduler-repair' };
});

const TEST_DIR = '/tmp/nanoclaw-test-scheduler-repair';

function now(): string {
  return new Date().toISOString();
}

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  clearDeliveryAdapterForTest();
  const db = initTestDb();
  runMigrations(db);
  seedRoute();
});

afterEach(() => {
  vi.restoreAllMocks();
  clearDeliveryAdapterForTest();
  closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('repairSchedulerProjections', () => {
  it('defers a busy mutator without an incident and projects the task exactly once on later sweeps', async () => {
    const { session } = resolveSession('ag-yente', 'mg-discord', 'thread-1', 'per-thread');
    await seedCentralTask('task-busy', session.id);

    await repairWhileContended();

    expect(incidentKeys()).toEqual([]);
    expect(projectedRows(session.id)).toEqual([]);
    expect(getScheduledTask('ag-yente', 'task-busy')).toMatchObject({
      status: 'pending',
      projected_session_id: null,
      projected_message_id: null,
    });

    await repairSchedulerProjections();
    await repairSchedulerProjections();

    expect(projectedRows(session.id)).toEqual([{ id: 'task-task-busy-g1', series_id: 'task-busy', status: 'pending' }]);
    expect(getScheduledTask('ag-yente', 'task-busy')).toMatchObject({
      projected_session_id: session.id,
      projected_message_id: 'task-task-busy-g1',
    });
    expect(incidentKeys()).toEqual([]);
  });

  it('lets the current lock owner finish before attempting another active session', async () => {
    const { session: first } = resolveSession('ag-yente', 'mg-discord', 'thread-1', 'per-thread');
    const { session: second } = resolveSession('ag-yente', 'mg-discord', 'thread-2', 'per-thread');
    await seedCentralTask('task-a', first.id, 'thread-1');
    await seedCentralTask('task-b', second.id, 'thread-2');

    await repairWhileContended();

    expect([...projectedRows(first.id), ...projectedRows(second.id)]).toHaveLength(1);
    await repairSchedulerProjections();
    expect(projectedRows(first.id)).toMatchObject([{ series_id: 'task-a' }]);
    expect(projectedRows(second.id)).toMatchObject([{ series_id: 'task-b' }]);
    expect(incidentKeys()).toEqual([]);
  });

  it('reports a real projection write failure and leaves its incident intact through contention and recovery', async () => {
    const { session } = resolveSession('ag-yente', 'mg-discord', 'thread-1', 'per-thread');
    await seedCentralTask('task-blocked', session.id);
    const inDb = openInboundDb('ag-yente', session.id);
    try {
      inDb.exec(`CREATE TRIGGER reject_projection BEFORE INSERT ON messages_in
                 BEGIN SELECT RAISE(ABORT, 'projection write rejected'); END`);
      await repairSchedulerProjections();
      expect(incidentKeys()).toEqual([`repair:${session.id}`]);
      expect(incidentDetails()).toMatchObject({ err: 'projection write rejected' });
      expect(projectedRows(session.id)).toEqual([]);
      inDb.exec('DROP TRIGGER reject_projection');
    } finally {
      inDb.close();
    }

    getDb()
      .prepare("UPDATE scheduler_incidents SET status = 'reported' WHERE dedupe_key = ?")
      .run(`repair:${session.id}`);
    const incidents = getDb().prepare('SELECT * FROM scheduler_incidents');
    const original = incidents.all();
    const stderr = vi.spyOn(process.stderr, 'write');
    await repairWhileContended();
    await repairSchedulerProjections();

    expect(stderr.mock.calls.map(([line]) => String(line)).join('')).not.toMatch(/ERROR|scheduler_incident_deduped/);
    expect(incidents.all()).toEqual(original);
    expect(projectedRows(session.id)).toHaveLength(1);
  });

  it('projects central live tasks into the active session', async () => {
    const { session } = resolveSession('ag-yente', 'mg-discord', 'thread-1', 'per-thread');
    await seedCentralTask('task-live', session.id);

    await repairSchedulerProjections();

    expect(projectedRows(session.id)).toEqual([{ id: 'task-task-live-g1', series_id: 'task-live', status: 'pending' }]);
    expect(getScheduledTask('ag-yente', 'task-live')).toMatchObject({
      projected_session_id: session.id,
      projected_message_id: 'task-task-live-g1',
    });
  });

  it('skips stale active session rows when the session directory is missing', async () => {
    const { session } = resolveSession('ag-yente', 'mg-discord', 'thread-1', 'per-thread');
    fs.rmSync(sessionDir(session.agent_group_id, session.id), { recursive: true, force: true });

    await repairSchedulerProjections();

    expect(incidentKeys()).toEqual([]);
  });

  it('does not resurrect archived live rows when central task state is terminal', async () => {
    const archived = archivedSessionWithLegacyTask('task-terminal');
    const { session: active } = resolveSession('ag-yente', 'mg-discord', 'thread-1', 'per-thread');
    await seedCentralTask('task-terminal', archived.id);
    getDb()
      .prepare(
        `UPDATE scheduled_tasks
            SET status = 'completed',
                completed_at = ?,
                projected_session_id = NULL,
                projected_message_id = NULL
          WHERE agent_group_id = 'ag-yente'
            AND series_id = 'task-terminal'`,
      )
      .run(now());

    await repairSchedulerProjections();

    expect(projectedRows(active.id)).toEqual([]);
    expect(incidentKeys()).toEqual([]);
  });

  it('reports archived live task rows without central proof and does not project them', async () => {
    archivedSessionWithLegacyTask('task-orphan');
    const { session: active } = resolveSession('ag-yente', 'mg-discord', 'thread-1', 'per-thread');

    await repairSchedulerProjections();

    expect(projectedRows(active.id)).toEqual([]);
    expect(incidentKeys()).toEqual([expect.stringMatching(/^legacy-archived:/)]);
    expect(getScheduledTask('ag-yente', 'task-orphan')).toMatchObject({
      status: 'cancelled',
      last_error: expect.stringContaining('Auto-tombstoned'),
    });
  });

  it('does not re-report or dedupe-log tombstoned archived rows on subsequent passes', async () => {
    archivedSessionWithLegacyTask('task-orphan');
    resolveSession('ag-yente', 'mg-discord', 'thread-1', 'per-thread');

    await repairSchedulerProjections();
    expect(incidentKeys()).toEqual([expect.stringMatching(/^legacy-archived:/)]);
    expect(getScheduledTask('ag-yente', 'task-orphan')).toMatchObject({ status: 'cancelled' });

    const stderrSpy = vi.spyOn(process.stderr, 'write');
    await repairSchedulerProjections();

    expect(incidentKeys()).toEqual([expect.stringMatching(/^legacy-archived:/)]);
    const dedupeLogs = stderrSpy.mock.calls.filter((call) => String(call[0]).includes('scheduler_incident_deduped'));
    expect(dedupeLogs).toEqual([]);
    stderrSpy.mockRestore();
  });

  it('reports resetting-session live rows without tombstoning them', async () => {
    archivedSessionWithLegacyTask('task-resetting', { sessionStatus: 'resetting' });
    const { session: active } = resolveSession('ag-yente', 'mg-discord', 'thread-1', 'per-thread');

    await repairSchedulerProjections();

    expect(projectedRows(active.id)).toEqual([]);
    expect(incidentKeys()).toEqual([expect.stringMatching(/^legacy-archived:/)]);
    expect(getScheduledTask('ag-yente', 'task-resetting')).toBeUndefined();
  });

  it('reports archived completed recurring rows without central proof', async () => {
    archivedSessionWithLegacyTask('task-orphan-recurring', {
      status: 'completed',
      recurrence: '0 9 * * *',
      processAfter: '2025-12-31T17:00:00.000Z',
    });
    const { session: active } = resolveSession('ag-yente', 'mg-discord', 'thread-1', 'per-thread');

    await repairSchedulerProjections();

    expect(projectedRows(active.id)).toEqual([]);
    expect(incidentKeys()).toEqual([expect.stringMatching(/^legacy-archived:/)]);
    expect(incidentDetails()).toMatchObject({
      status: 'completed',
      recurrence: '0 9 * * *',
      reason: 'archived-live-task-without-central-proof',
    });
    expect(getScheduledTask('ag-yente', 'task-orphan-recurring')).toMatchObject({
      status: 'cancelled',
      last_error: expect.stringContaining('Auto-tombstoned'),
    });
  });

  it('lets central live task proof drive projection instead of trusting the archived row', async () => {
    const archived = archivedSessionWithLegacyTask('task-proven');
    const { session: active } = resolveSession('ag-yente', 'mg-discord', 'thread-1', 'per-thread');
    await seedCentralTask('task-proven', archived.id);

    await repairSchedulerProjections();

    expect(projectedRows(active.id)).toEqual([
      { id: 'task-task-proven-g1', series_id: 'task-proven', status: 'pending' },
    ]);
    expect(incidentKeys()).toEqual([]);
  });
});

function seedRoute(sessionMode: SessionMode = 'per-thread'): void {
  createAgentGroup({
    id: 'ag-yente',
    name: 'Yente',
    folder: 'yente',
    agent_provider: null,
    created_at: now(),
  });
  createMessagingGroup({
    id: 'mg-discord',
    channel_type: 'discord',
    platform_id: 'channel',
    name: 'Yente Test',
    is_group: 1,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  createMessagingGroupAgent({
    id: 'mga-yente',
    messaging_group_id: 'mg-discord',
    agent_group_id: 'ag-yente',
    engage_mode: 'pattern',
    engage_pattern: '.',
    sender_scope: 'all',
    ignored_message_policy: 'drop',
    session_mode: sessionMode,
    priority: 0,
    created_at: now(),
  });
}

async function repairWhileContended(): Promise<void> {
  const blocker = acquireRuntimeLock('scheduler-mutator', 120_000);
  const released = setImmediate().then(() => releaseRuntimeLock(blocker));
  await Promise.all([repairSchedulerProjections(), released]);
}

async function seedCentralTask(seriesId: string, sessionId: string, threadId = 'thread-1'): Promise<void> {
  await withRuntimeLock('scheduler-mutator', 120_000, (owner) => {
    createOrReplaceScheduledTask(
      {
        seriesId,
        agentGroupId: 'ag-yente',
        messagingGroupId: 'mg-discord',
        threadId,
        platformId: 'channel',
        channelType: 'discord',
        isGroup: 1,
        processAfter: '2026-06-06T12:00:00.000Z',
        recurrence: null,
        content: JSON.stringify({ prompt: 'heartbeat', script: null }),
        sessionId,
        sourceMessageId: `seed-${seriesId}`,
      },
      owner,
    );
  });
}

function archivedSessionWithLegacyTask(
  seriesId: string,
  overrides: Partial<{
    status: string;
    processAfter: string | null;
    recurrence: string | null;
    sessionStatus: 'archived' | 'resetting';
  }> = {},
): { id: string } {
  const row = {
    status: 'pending',
    processAfter: '2026-06-06T12:00:00.000Z',
    recurrence: null,
    ...overrides,
  };
  const { session } = resolveSession('ag-yente', 'mg-discord', 'thread-1', 'per-thread');
  updateSession(session.id, { status: overrides.sessionStatus ?? 'archived', container_status: 'stopped' });
  initSessionFolder(session.agent_group_id, session.id);
  const inDb = openInboundDb(session.agent_group_id, session.id);
  try {
    inDb
      .prepare(
        `INSERT INTO messages_in (
           id,
           seq,
           kind,
           timestamp,
           status,
           process_after,
           recurrence,
           trigger,
           platform_id,
           channel_type,
           thread_id,
           messaging_group_id,
           is_group,
           content,
           series_id
         ) VALUES (
           @id,
           2,
           'task',
           @timestamp,
           @status,
           @processAfter,
           @recurrence,
           1,
           'channel',
           'discord',
           'thread-1',
           'mg-discord',
           1,
           @content,
           @seriesId
         )`,
      )
      .run({
        id: `legacy-${seriesId}`,
        timestamp: now(),
        status: row.status,
        processAfter: row.processAfter,
        recurrence: row.recurrence,
        content: JSON.stringify({ prompt: 'legacy heartbeat', script: null }),
        seriesId,
      });
  } finally {
    inDb.close();
  }
  return { id: session.id };
}

function projectedRows(sessionId: string): Array<{ id: string; series_id: string; status: string }> {
  const inDb = openInboundDb('ag-yente', sessionId);
  try {
    return inDb
      .prepare("SELECT id, series_id, status FROM messages_in WHERE kind = 'task' ORDER BY id")
      .all() as Array<{ id: string; series_id: string; status: string }>;
  } finally {
    inDb.close();
  }
}

function incidentKeys(): string[] {
  return (
    getDb().prepare('SELECT dedupe_key FROM scheduler_incidents ORDER BY dedupe_key').all() as Array<{
      dedupe_key: string;
    }>
  ).map((row) => row.dedupe_key);
}

function incidentDetails(): Record<string, unknown> {
  const row = getDb().prepare('SELECT details_json FROM scheduler_incidents ORDER BY created_at, id LIMIT 1').get() as
    | { details_json: string }
    | undefined;
  if (!row) throw new Error('Missing scheduler incident');
  return JSON.parse(row.details_json) as Record<string, unknown>;
}
