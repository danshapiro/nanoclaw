import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb } from '../connection.js';
import { migration019 } from './019-agentmail-route-reason.js';
import { runMigrations } from './index.js';

function tableColumns(table: string): Set<string> {
  return new Set(
    (getDb().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name),
  );
}

function indexNames(table: string): Set<string> {
  return new Set(
    (
      getDb().prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?`).all(table) as Array<{
        name: string;
      }>
    ).map((row) => row.name),
  );
}

describe('migration 019: agentmail route reason and provider-thread index', () => {
  beforeEach(() => {
    const db = initTestDb();
    runMigrations(db);
  });

  afterEach(() => closeDb());

  it('adds a nullable route_reason column to agentmail_message_routes', () => {
    expect(tableColumns('agentmail_message_routes')).toContain('route_reason');
  });

  it('adds an index for provider-thread lookups on agentmail_message_routes', () => {
    expect(indexNames('agentmail_message_routes')).toContain('idx_agentmail_message_routes_provider_thread');
  });

  it('is idempotent when re-applied', () => {
    expect(() => migration019.up(getDb())).not.toThrow();
  });
});
