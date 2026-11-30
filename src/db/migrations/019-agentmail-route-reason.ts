import type { Migration } from './index.js';

export const migration019: Migration = {
  version: 19,
  name: '019-agentmail-route-reason',
  up(db) {
    // PRAGMA-guarded additive ALTER, per migration 012/015 policy: 016 already
    // created this table on live databases, so the column must be added here.
    const columns = db.prepare('PRAGMA table_info(agentmail_message_routes)').all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'route_reason')) {
      db.exec('ALTER TABLE agentmail_message_routes ADD COLUMN route_reason TEXT');
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_agentmail_message_routes_provider_thread
        ON agentmail_message_routes(inbox_id, agentmail_thread_id)
    `);
  },
};
