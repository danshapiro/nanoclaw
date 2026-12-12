import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import type { DeliveryPartObserver, DeliveryPartPlan } from './channels/adapter.js';
import { log } from './log.js';

/** The host writes this small ledger into inbound.db, alongside aggregate receipts. */
export function createDeliveryPartObserver(
  db: Database.Database,
  messageId: string,
  sourceContent: string,
): DeliveryPartObserver {
  const sourceHash = createHash('sha256').update(sourceContent).digest('hex');
  return {
    planned(parts: DeliveryPartPlan[]) {
      db.exec(`CREATE TABLE IF NOT EXISTS delivery_parts (
        message_out_id TEXT NOT NULL,
        part_index INTEGER NOT NULL,
        part_count INTEGER NOT NULL,
        channel_type TEXT NOT NULL,
        platform_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        source_content_sha256 TEXT NOT NULL,
        source_part_sha256 TEXT NOT NULL,
        file_count INTEGER NOT NULL,
        state TEXT NOT NULL,
        platform_message_id TEXT,
        platform_content_sha256 TEXT,
        last_error TEXT NOT NULL DEFAULT '',
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY(message_out_id, part_index)
      )`);
      db.transaction(() => {
        const previous = db
          .prepare('SELECT * FROM delivery_parts WHERE message_out_id=? ORDER BY part_index')
          .all(messageId) as Array<{
          state: string;
          source_content_sha256: string;
          source_part_sha256: string;
          thread_id: string;
          platform_id: string;
          channel_type: string;
          file_count: number;
        }>;
        if (previous.some((part) => part.state === 'accepted')) {
          throw new Error('Accepted delivery parts exist; refusing whole-message replay');
        }
        if (
          previous.length &&
          (previous.length !== parts.length ||
            previous.some(
              (part, index) =>
                part.source_content_sha256 !== sourceHash ||
                part.source_part_sha256 !== parts[index].sourcePartSha256 ||
                part.thread_id !== parts[index].threadId ||
                part.platform_id !== parts[index].platformId ||
                part.channel_type !== parts[index].channelType ||
                part.file_count !== parts[index].fileCount,
            ))
        ) {
          throw new Error('Delivery part plan changed; inspect the original delivery before replay');
        }
        const insert = db.prepare(`INSERT INTO delivery_parts
          (message_out_id,part_index,part_count,channel_type,platform_id,thread_id,source_content_sha256,
           source_part_sha256,file_count,state,updated_at_ms)
          VALUES (?,?,?,?,?,?,?,?,?,'pending',?) ON CONFLICT(message_out_id,part_index)
          DO UPDATE SET state='pending',last_error='',updated_at_ms=excluded.updated_at_ms`);
        for (const part of parts)
          insert.run(
            messageId,
            part.index,
            part.count,
            part.channelType,
            part.platformId,
            part.threadId,
            sourceHash,
            part.sourcePartSha256,
            part.fileCount,
            Date.now(),
          );
      })();
    },
    sending(index) {
      const result = db
        .prepare(
          "UPDATE delivery_parts SET state='sending',updated_at_ms=? WHERE message_out_id=? AND part_index=? AND state='pending'",
        )
        .run(Date.now(), messageId, index);
      if (result.changes !== 1) throw new Error('Delivery part is not pending; refusing send');
    },
    accepted(index, platformMessageId, platformContentSha256) {
      if (!platformMessageId) throw new Error('Discord accepted response has no message ID; inspect before replay');
      const result = db
        .prepare(
          `UPDATE delivery_parts SET state='accepted',platform_message_id=?,
        platform_content_sha256=?,updated_at_ms=? WHERE message_out_id=? AND part_index=? AND state='sending'`,
        )
        .run(platformMessageId, platformContentSha256 ?? null, Date.now(), messageId, index);
      if (result.changes !== 1) throw new Error('Could not record the accepted delivery part');
      log.info('Delivery part accepted', { messageId, partIndex: index, platformMessageId });
    },
    failed(index, error, definitelyRejected) {
      db.prepare(
        `UPDATE delivery_parts SET state=?,last_error=?,updated_at_ms=?
        WHERE message_out_id=? AND part_index=? AND state='sending'`,
      ).run(
        definitelyRejected ? 'rejected' : 'unknown',
        error instanceof Error ? error.name : 'Unknown error',
        Date.now(),
        messageId,
        index,
      );
    },
  };
}

export function recoverInterruptedDeliveryParts(db: Database.Database): void {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='delivery_parts'").get()) {
    db.prepare(
      "UPDATE delivery_parts SET state='unknown',last_error='Host process stopped during send',updated_at_ms=? WHERE state='sending'",
    ).run(Date.now());
  }
}
