import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDeliveryPartObserver, recoverInterruptedDeliveryParts } from './delivery-parts.js';
import type { DeliveryPartPlan } from './channels/adapter.js';

let db: Database.Database;
let root: string;
const plan: DeliveryPartPlan[] = [0, 1, 2].map((index) => ({
  index,
  count: 3,
  channelType: 'discord',
  platformId: 'parent',
  threadId: 'exact-thread',
  sourcePartSha256: 'part-' + index,
  fileCount: 0,
}));
beforeEach(() => {
  fs.mkdirSync('.test-tmp', { recursive: true });
  root = fs.mkdtempSync(path.resolve('.test-tmp/delivery-parts-'));
  db = new Database(path.join(root, 'inbound.db'));
});
afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});
const rows = () =>
  db.prepare('SELECT part_index,state,platform_message_id FROM delivery_parts ORDER BY part_index').all();

describe('durable per-part receipts', () => {
  it('preserves the accepted prefix and distinguishes an uncertain send from an unattempted tail across restart', () => {
    const observer = createDeliveryPartObserver(db, 'outbound', 'original raw content');
    observer.planned(plan);
    observer.sending(0);
    observer.accepted(0, 'platform-first', 'actual-platform-hash');
    observer.sending(1);
    db.close();
    db = new Database(path.join(root, 'inbound.db'));
    recoverInterruptedDeliveryParts(db);
    expect(rows()).toEqual([
      { part_index: 0, state: 'accepted', platform_message_id: 'platform-first' },
      { part_index: 1, state: 'unknown', platform_message_id: null },
      { part_index: 2, state: 'pending', platform_message_id: null },
    ]);
    expect(db.prepare('SELECT thread_id,platform_content_sha256 FROM delivery_parts WHERE part_index=0').get()).toEqual(
      { thread_id: 'exact-thread', platform_content_sha256: 'actual-platform-hash' },
    );
    expect(() => createDeliveryPartObserver(db, 'outbound', 'original raw content').planned(plan)).toThrow(
      'Accepted delivery parts exist',
    );
  });

  it('does not overwrite evidence when the source or the planned route changes', () => {
    createDeliveryPartObserver(db, 'outbound', 'original').planned(plan);
    const original = db.prepare('SELECT * FROM delivery_parts').all();
    expect(() => createDeliveryPartObserver(db, 'outbound', 'changed').planned(plan)).toThrow('plan changed');
    expect(() =>
      createDeliveryPartObserver(db, 'outbound', 'original').planned(
        plan.map((part) => ({ ...part, threadId: 'other' })),
      ),
    ).toThrow('plan changed');
    expect(db.prepare('SELECT * FROM delivery_parts').all()).toEqual(original);
  });

  it('retains an explicit rejection without declaring a network error safe to replay', () => {
    const observer = createDeliveryPartObserver(db, 'outbound', 'original');
    observer.planned(plan);
    observer.sending(0);
    observer.failed(0, new Error('private payload must not be persisted'), true);
    observer.sending(1);
    observer.failed(1, new TypeError('sensitive URL'), false);
    expect(db.prepare('SELECT state,last_error FROM delivery_parts ORDER BY part_index').all()).toEqual([
      { state: 'rejected', last_error: 'Error' },
      { state: 'unknown', last_error: 'TypeError' },
      { state: 'pending', last_error: '' },
    ]);
  });

  it('keeps the sending guard if a successful platform response has no message ID', () => {
    const observer = createDeliveryPartObserver(db, 'outbound', 'original');
    observer.planned(plan);
    observer.sending(0);
    expect(() => observer.accepted(0, undefined)).toThrow('no message ID');
    expect(rows()[0]).toMatchObject({ state: 'sending', platform_message_id: null });
  });
});
