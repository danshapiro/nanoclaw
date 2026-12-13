import type Database from 'better-sqlite3';
import type { Session } from '../../types.js';
import fs from 'node:fs';

export function readApprovalPointer(path: string) {
  try {
    return JSON.parse(fs.readFileSync(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return null;
  }
}
export interface ApprovalRequester {
  userId: string;
  channelType: string;
  platformId: string;
  threadId: string | null;
  messagingGroupId: string | null;
  isGroup: 0 | 1 | null;
}
export function resolveApprovalRequester(
  db: Database.Database,
  session: Session,
  request: { hostInputId: string; routeKey: string },
  pointer: { inputId?: unknown; routeKey?: unknown; sessionId?: unknown } | null,
): ApprovalRequester {
  if (
    pointer &&
    (pointer.sessionId !== session.id ||
      pointer.inputId !== request.hostInputId ||
      pointer.routeKey !== request.routeKey)
  ) {
    throw new Error('Approval requires the current host input and route.');
  }
  if (!pointer) {
    const latest = db
      .prepare(
        `SELECT host_accepted_input_id AS inputId, host_accepted_route_key AS routeKey, host_accepted_at AS acceptedAt FROM messages_in WHERE host_accepted_input_id IS NOT NULL AND kind IN ('chat','chat-sdk') AND channel_type='discord' AND trigger=1 ORDER BY host_accepted_at DESC, seq DESC LIMIT 1`,
      )
      .get() as { inputId: string; routeKey: string; acceptedAt: string } | undefined;
    if (
      !latest ||
      latest.inputId !== request.hostInputId ||
      latest.routeKey !== request.routeKey ||
      !Number.isFinite(Date.parse(latest.acceptedAt)) ||
      Date.now() - Date.parse(latest.acceptedAt) > 600000
    )
      throw new Error('Approval requires the current recently host-accepted human request.');
  }
  const rows = db
    .prepare(
      `SELECT content, channel_type, platform_id, thread_id, messaging_group_id, is_group, host_acceptance_ended_at, host_accepted_at FROM messages_in
    WHERE host_accepted_input_id = ? AND host_accepted_route_key = ?
      AND kind IN ('chat', 'chat-sdk') AND channel_type = 'discord' AND trigger = 1 ORDER BY seq DESC`,
    )
    .all(request.hostInputId, request.routeKey) as Array<{
    content: string;
    channel_type: string;
    platform_id: string;
    thread_id: string | null;
    messaging_group_id: string | null;
    is_group: 0 | 1 | null;
    host_acceptance_ended_at: string | null;
    host_accepted_at: string | null;
  }>;
  for (const row of rows) {
    if (
      row.host_acceptance_ended_at &&
      (!row.host_accepted_at || Date.now() - Date.parse(row.host_accepted_at) > 600000)
    )
      continue;
    const body = JSON.parse(row.content) as { senderId?: unknown; author?: { isMe?: boolean; isBot?: boolean } };
    if (typeof body.senderId !== 'string' || !body.senderId || body.author?.isMe || body.author?.isBot) continue;
    return {
      userId: body.senderId,
      channelType: row.channel_type,
      platformId: row.platform_id,
      threadId: row.thread_id,
      messagingGroupId: row.messaging_group_id,
      isGroup: row.is_group,
    };
  }
  throw new Error(
    'Approval requires a live host-accepted human Discord request. Scheduled or agent messages cannot approve requests.',
  );
}
