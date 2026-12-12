import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';

it('applies the ordered migrations to an empty SQLite database with foreign keys enabled', () => {
  const migrations = new URL('../migrations/', import.meta.url);
  const files = readdirSync(migrations).filter((file) => /^\d{4}_.*\.sql$/.test(file)).sort();
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON');
    for (const file of files) {
      const sql = readFileSync(new URL(file, migrations), 'utf8');
      db.exec(`BEGIN;\n${sql}\nCOMMIT;`);
    }

    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    for (const table of [
      'object_usage', 'multipart_uploads', 'upload_reservations', 'manifest_state', 'checkout_in_progress', 'sync_usage',
    ]) {
      expect(db.prepare('SELECT * FROM pragma_foreign_key_list(?)').all(table)).toMatchObject([
        { table: 'users', from: 'user_id', to: 'id', on_delete: 'CASCADE' },
      ]);
    }

    const indexes = db.prepare("SELECT name, tbl_name AS owner FROM sqlite_schema WHERE type = 'index'").all();
    expect(indexes).toEqual(expect.arrayContaining([
      { name: 'multipart_uploads_user_status_created_idx', owner: 'multipart_uploads' },
      { name: 'upload_reservations_expires_at_idx', owner: 'upload_reservations' },
      { name: 'upload_reservations_user_expires_at_idx', owner: 'upload_reservations' },
      { name: 'upload_reservations_id_idx', owner: 'upload_reservations' },
      { name: 'checkout_in_progress_expiry', owner: 'checkout_in_progress' },
      { name: 'sync_usage_month_key_idx', owner: 'sync_usage' },
      { name: 'idx_llm_usage_month', owner: 'llm_usage' },
    ]));

    const userId = '00000000-0000-4000-8000-000000000001';
    db.prepare(`INSERT INTO users (id, email, password_hash, password_salt, created_at, plan, subscription_status)
      VALUES (?, 'migration@example.test', 'dummy-hash', 'dummy-salt', '2026-12-01T00:00:00Z', 'free', 'active')`).run(userId);
    db.prepare('INSERT INTO manifest_state (user_id, version) VALUES (?, 1)').run(userId);
    db.prepare('UPDATE manifest_state SET version = 2 WHERE user_id = ?').run(userId);
    expect(db.prepare('SELECT COALESCE(SUM(sync_count), 0) AS total FROM sync_usage WHERE user_id = ?')
      .get(userId)).toEqual({ total: 2 });

    db.prepare(`INSERT INTO llm_usage (user_id, month_key, minute_key, updated_at)
      VALUES (?, '2026-12', '2026-12-01T00:00', 1)`).run(userId);
    expect(db.prepare('SELECT monthly_cost_microusd FROM llm_usage WHERE user_id = ?').get(userId))
      .toEqual({ monthly_cost_microusd: 0 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    db.close();
  }
});
