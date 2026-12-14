import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';

const migrations = new URL('../migrations/', import.meta.url);
const files = readdirSync(migrations).filter((file) => /^\d{4}_.*\.sql$/.test(file)).sort();

function migration(file: string): string {
  return readFileSync(new URL(file, migrations), 'utf8');
}

function applyMigrations(db: DatabaseSync, selectedFiles: string[]): void {
  for (const file of selectedFiles) db.exec(`BEGIN;\n${migration(file)}\nCOMMIT;`);
}

it('applies the ordered migrations to an empty SQLite database with foreign keys enabled', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON');
    applyMigrations(db, files);

    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    for (const table of [
      'object_usage', 'multipart_uploads', 'upload_reservations', 'manifest_state', 'checkout_in_progress', 'sync_usage', 'manifest_adoptions', 'ai_budget_ledger', 'upload_ops_usage', 'manifest_upload_ops_usage',
    ]) {
      expect(db.prepare('SELECT * FROM pragma_foreign_key_list(?)').all(table)).toMatchObject([
        { table: 'users', from: 'user_id', to: 'id', on_delete: 'CASCADE' },
      ]);
    }

    expect(db.prepare("SELECT * FROM pragma_foreign_key_list('multipart_upload_ops')").all()).toMatchObject([
      { table: 'multipart_uploads', from: 'upload_id', to: 'upload_id', on_delete: 'CASCADE' },
    ]);
    const indexes = db.prepare("SELECT name, tbl_name AS owner FROM sqlite_schema WHERE type = 'index'").all();
    expect(indexes).toEqual(expect.arrayContaining([
      { name: 'multipart_uploads_user_status_created_idx', owner: 'multipart_uploads' },
      { name: 'upload_reservations_expires_at_idx', owner: 'upload_reservations' },
      { name: 'upload_reservations_user_expires_at_idx', owner: 'upload_reservations' },
      { name: 'upload_reservations_id_idx', owner: 'upload_reservations' },
      { name: 'checkout_in_progress_expiry', owner: 'checkout_in_progress' },
      { name: 'sync_usage_month_key_idx', owner: 'sync_usage' },
      { name: 'idx_llm_usage_month', owner: 'llm_usage' },
      { name: 'ai_budget_ledger_user_period_idx', owner: 'ai_budget_ledger' },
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
    const ledgerInsert = db.prepare(`INSERT INTO ai_budget_ledger
      (line_id, user_id, invoice_id, period_end, paid_jpy, granted_microusd, created_at)
      VALUES ('line-1', ?, 'invoice-1', '2027-01-01T00:00:00.000Z', 300, 1000000, '2026-12-01T00:00:00.000Z')`);
    ledgerInsert.run(userId);
    expect(() => ledgerInsert.run(userId)).toThrow(/UNIQUE/);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    db.close();
  }
});

const oldAccounts = [
  { plan: null, status: 'none', nextPlan: 'free', nextStatus: 'active' },
  { plan: 'basic', status: 'active', nextPlan: 'plus', nextStatus: 'active' },
  { plan: 'plus', status: 'trialing', nextPlan: 'pro', nextStatus: 'trialing' },
  { plan: 'pro', status: 'past_due', nextPlan: 'ultra', nextStatus: 'past_due' },
  { plan: null, status: 'canceled', nextPlan: null, nextStatus: 'canceled' },
];
const childTables = ['object_usage', 'multipart_uploads', 'upload_reservations', 'manifest_state', 'checkout_in_progress'];
const migratedTables = [...childTables, 'llm_usage'];

function seedLegacySchema(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON');
  applyMigrations(db, files.filter((file) => file.slice(0, 4) <= '0013'));
  const timestamp = '2026-12-01T00:00:00Z';
  const expires = '2026-12-02T00:00:00Z';
  for (const [index, { plan, status }] of oldAccounts.entries()) {
    const userId = `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
    db.prepare(`INSERT INTO users (
      id, email, password_hash, password_salt, created_at, plan, subscription_status, stripe_customer_id,
      current_period_end, bytes_used, stripe_subscription_id, deletion_started_at, tokens_valid_after, storage_commit_id
    ) VALUES (?, ?, 'fixture-hash', 'fixture-salt', ?, ?, ?, ?, ?, 42, ?, ?, 123, ?)`).run(
      userId, `legacy${index}@example.test`, timestamp, plan, status, plan && `customer-${index}`,
      plan && expires, plan && `subscription-${index}`, status === 'canceled' ? timestamp : null, `commit-${index}`,
    );
    db.prepare('INSERT INTO object_usage VALUES (?, ?, 30, ?)').run(userId, 'data.enc', timestamp);
    db.prepare('INSERT INTO multipart_uploads VALUES (?, ?, ?, 20, 10, 2, ?, ?)').run(
      `upload-${index}`, userId, 'pending.enc', 'pending', timestamp,
    );
    db.prepare('INSERT INTO upload_reservations VALUES (?, ?, 12, ?, ?, ?, ?, ?)').run(
      userId, 'staged.enc', timestamp, expires, `reservation-${index}`, timestamp, timestamp,
    );
    db.prepare('INSERT INTO manifest_state VALUES (?, 3, ?, 12)').run(userId, 'manifest-abcdefghijklmnop.enc');
    db.prepare('INSERT INTO checkout_in_progress VALUES (?, ?, 1234)').run(userId, `lease-${index}`);
    db.prepare('INSERT INTO llm_usage VALUES (?, ?, 2, ?, 1, 123, 50)').run(userId, '2026-12', '2026-12-01T00:00');
  }
}

it('migrates populated 0013 data through 0014 and 0015 and defaults legacy registration to Free', () => {
  const db = new DatabaseSync(':memory:');
  try {
    seedLegacySchema(db);
    const users = db.prepare('SELECT * FROM users ORDER BY id').all();
    const expectedChildren = migratedTables.map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY user_id`).all());

    applyMigrations(db, ['0014_plans_free_ultra.sql', '0015_llm_budget_microusd.sql']);
    expect(db.prepare('SELECT * FROM users ORDER BY id').all()).toEqual(users.map((row, index) => ({
      ...row, plan: oldAccounts[index].nextPlan, ai_addon: 0,
      subscription_status: oldAccounts[index].nextStatus, manifest_deletion_epoch: 0,
      ai_budget_period_end: null, ai_budget_granted_microusd: 0,
    })));
    const newUserId = '00000000-0000-4000-8000-000000000099';
    db.prepare('INSERT INTO users (id, email, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(newUserId, 'new@example.test', 'fixture-hash', 'fixture-salt', '2026-12-01T00:00:00Z');
    expect(db.prepare('SELECT plan, ai_addon, subscription_status FROM users WHERE id = ?').get(newUserId))
      .toEqual({ plan: 'free', ai_addon: 0, subscription_status: 'active' });
    for (const [index, table] of migratedTables.entries()) {
      const rows = expectedChildren[index];
      expect(db.prepare(`SELECT * FROM ${table} ORDER BY user_id`).all())
        .toEqual(table === 'llm_usage' ? rows.map((row) => ({ ...row, monthly_cost_microusd: 0 })) : rows);
    }
    expect(db.prepare('SELECT * FROM sync_usage').all()).toEqual([]);
    expect(db.prepare('SELECT user_id, version, object_key FROM manifest_adoptions ORDER BY user_id').all())
      .toEqual(users.map(({ id }) => ({ user_id: id, version: 3, object_key: 'manifest-abcdefghijklmnop.enc' })));
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    db.prepare('DELETE FROM users WHERE id = ?').run(users[0].id);
    expect(db.prepare('SELECT version FROM manifest_adoptions WHERE user_id = ?').get(users[0].id)).toBeUndefined();
    for (const [index, table] of childTables.entries()) {
      expect(db.prepare(`SELECT * FROM ${table} ORDER BY user_id`).all()).toEqual(expectedChildren[index].slice(1));
    }
  } finally {
    db.close();
  }
});

it('normalizes a canceled paid user without deletion in progress to Free but keeps the Stripe customer id', () => {
  const db = new DatabaseSync(':memory:');
  try {
    seedLegacySchema(db);
    const userId = '00000000-0000-4000-8000-0000000000c1';
    // A legacy paid user who canceled (but never started account deletion) still carries Stripe ids.
    db.prepare(`INSERT INTO users (
      id, email, password_hash, password_salt, created_at, plan, subscription_status, stripe_customer_id,
      current_period_end, bytes_used, stripe_subscription_id, deletion_started_at, tokens_valid_after, storage_commit_id
    ) VALUES (?, 'canceled-paid@example.test', 'fixture-hash', 'fixture-salt', '2026-12-01T00:00:00Z',
      'pro', 'canceled', 'customer-canceled', '2027-01-01T00:00:00Z', 42, 'subscription-canceled', NULL, 123, NULL)`)
      .run(userId);

    applyMigrations(db, ['0014_plans_free_ultra.sql', '0015_llm_budget_microusd.sql']);
    expect(db.prepare('SELECT * FROM users WHERE id = ?').get(userId)).toMatchObject({
      plan: 'free',
      subscription_status: 'active',
      ai_addon: 0,
      stripe_customer_id: 'customer-canceled',
      stripe_subscription_id: null,
      current_period_end: null,
      ai_budget_period_end: null,
      ai_budget_granted_microusd: 0,
    });

    // A canceled user whose deletion already started keeps the pre-migration representation.
    const deleting = db.prepare("SELECT * FROM users WHERE subscription_status = 'canceled'").all() as Array<Record<string, unknown>>;
    expect(deleting.length).toBeGreaterThan(0);
    for (const row of deleting) {
      expect(row.deletion_started_at).not.toBeNull();
    }
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    db.close();
  }
});

it('restricts ai_addon to 0 or 1 and preserves opt-in through the LLM budget migration', () => {
  const db = new DatabaseSync(':memory:');
  try {
    seedLegacySchema(db);
    applyMigrations(db, ['0014_plans_free_ultra.sql']);
    const setAddon = db.prepare("UPDATE users SET ai_addon = ? WHERE plan = 'plus'");
    setAddon.run(1);
    expect(() => setAddon.run(null)).toThrow(/NOT NULL/);
    expect(() => setAddon.run(2)).toThrow(/CHECK/);
    applyMigrations(db, ['0015_llm_budget_microusd.sql']);
    expect(db.prepare("SELECT ai_addon FROM users WHERE plan = 'plus'").get()).toEqual({ ai_addon: 1 });
  } finally {
    db.close();
  }
});

it('rolls back 0014 with all legacy rows intact if a statement fails after the old users table is dropped', () => {
  const db = new DatabaseSync(':memory:');
  try {
    seedLegacySchema(db);
    const schema = db.prepare('SELECT * FROM sqlite_schema ORDER BY name').all();
    const tables = ['users', ...migratedTables];
    const expected = tables.map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all());
    const broken = migration('0014_plans_free_ultra.sql').replace(
      'DROP TABLE users_before_plans;', 'DROP TABLE users_before_plans;\nSELECT * FROM nonexistent_migration_fixture;',
    );
    expect(() => db.exec(`BEGIN;\n${broken}\nCOMMIT;`)).toThrow(/nonexistent_migration_fixture/);
    db.exec('ROLLBACK');

    expect(db.prepare('SELECT * FROM sqlite_schema ORDER BY name').all()).toEqual(schema);
    expect(tables.map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all())).toEqual(expected);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    db.close();
  }
});
