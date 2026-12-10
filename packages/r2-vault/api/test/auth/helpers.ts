import type { Env } from '../../src/env.js';

export interface FakeUser {
  id: string;
  email: string;
  password_hash: string;
  password_salt: string;
  created_at: string;
  plan: 'basic' | 'plus' | 'pro' | null;
  subscription_status: 'none' | 'trialing' | 'active' | 'past_due' | 'canceled';
  stripe_customer_id: string | null;
  current_period_end: string | null;
  bytes_used: number;
}

export const TEST_PLAN_QUOTA_BYTES = {
  basic: 100 * 1024 ** 3,
  plus: 500 * 1024 ** 3,
  pro: 2 * 1024 ** 4,
} as const;

interface FakeAttempt {
  count: number;
  window_started_at: number;
}

interface FakeObjectUsage {
  user_id: string;
  object_key: string;
  size: number;
  updated_at: string;
}

interface FakeResult<T = Record<string, unknown>> {
  success: true;
  results: T[];
  meta: { changes: number };
}

function copy<T>(value: T): T {
  return structuredClone(value);
}

class FakeStatement {
  private values: unknown[] = [];

  constructor(private readonly db: FakeD1, private readonly sql: string) {}

  bind(...values: unknown[]): this {
    this.values = values;
    return this;
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const result = this.db.execute(this.sql, this.values);
    return (result.results[0] as T | undefined) ?? null;
  }

  async all<T = Record<string, unknown>>(): Promise<FakeResult<T>> {
    return this.db.execute(this.sql, this.values) as FakeResult<T>;
  }

  async run<T = Record<string, unknown>>(): Promise<FakeResult<T>> {
    return this.db.execute(this.sql, this.values) as FakeResult<T>;
  }

  get boundSql(): string {
    return this.sql;
  }

  get boundValues(): unknown[] {
    return this.values;
  }
}

export class FakeD1 {
  readonly users = new Map<string, FakeUser>();
  readonly attempts = new Map<string, FakeAttempt>();
  readonly objectUsage = new Map<string, FakeObjectUsage>();
  readonly executed: Array<{ sql: string; values: unknown[] }> = [];

  prepare(sql: string): FakeStatement {
    return new FakeStatement(this, sql);
  }

  async batch(statements: FakeStatement[]): Promise<FakeResult[]> {
    const users = copy(this.users);
    const attempts = copy(this.attempts);
    const objectUsage = copy(this.objectUsage);
    try {
      return statements.map((statement) => this.execute(statement.boundSql, statement.boundValues));
    } catch (error) {
      this.replaceMap(this.users, users);
      this.replaceMap(this.attempts, attempts);
      this.replaceMap(this.objectUsage, objectUsage);
      throw error;
    }
  }

  addUser(overrides: Partial<FakeUser> = {}): FakeUser {
    const user: FakeUser = {
      id: crypto.randomUUID(),
      email: 'user@example.test',
      password_hash: '00'.repeat(32),
      password_salt: '11'.repeat(16),
      created_at: new Date().toISOString(),
      plan: 'basic',
      subscription_status: 'active',
      stripe_customer_id: null,
      current_period_end: null,
      bytes_used: 0,
      ...overrides,
    };
    this.users.set(user.id, user);
    return user;
  }

  execute(sql: string, values: unknown[]): FakeResult {
    this.executed.push({ sql, values: [...values] });
    const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase();
    const result = (rows: Record<string, unknown>[] = [], changes = 0): FakeResult => ({
      success: true,
      results: rows,
      meta: { changes },
    });

    if (normalized.startsWith('select count, window_started_at from login_attempts')) {
      const attempt = this.attempts.get(String(values[0]));
      return result(attempt ? [{ count: attempt.count, window_started_at: attempt.window_started_at }] : []);
    }
    if (normalized.startsWith('select id, password_hash, password_salt from users where email')) {
      const user = [...this.users.values()].find((item) => item.email === values[0]);
      return result(user ? [{ id: user.id, password_hash: user.password_hash, password_salt: user.password_salt }] : []);
    }
    if (normalized.startsWith('select id, plan, subscription_status, stripe_customer_id, current_period_end from users')) {
      const user = normalized.includes('where stripe_customer_id')
        ? [...this.users.values()].find((item) => item.stripe_customer_id === values[0])
        : this.users.get(String(values[0]));
      return result(user ? [{
        id: user.id,
        plan: user.plan,
        subscription_status: user.subscription_status,
        stripe_customer_id: user.stripe_customer_id,
        current_period_end: user.current_period_end,
      }] : []);
    }
    if (normalized.startsWith('select id, email, plan, subscription_status, bytes_used from users')) {
      const user = this.users.get(String(values[0]));
      return result(user ? [{
        id: user.id,
        email: user.email,
        plan: user.plan,
        subscription_status: user.subscription_status,
        bytes_used: user.bytes_used,
      }] : []);
    }
    if (normalized.startsWith('select id, plan, subscription_status, bytes_used from users')) {
      const user = this.users.get(String(values[0]));
      return result(user ? [{
        id: user.id,
        plan: user.plan,
        subscription_status: user.subscription_status,
        bytes_used: user.bytes_used,
      }] : []);
    }
    if (normalized.startsWith('select email from users where id')) {
      const user = this.users.get(String(values[0]));
      return result(user ? [{ email: user.email }] : []);
    }
    if (normalized.startsWith('select id from users where id')) {
      const user = this.users.get(String(values[0]));
      return result(user ? [{ id: user.id }] : []);
    }
    if (normalized.startsWith('insert into users')) {
      const [id, email, passwordHash, passwordSalt, createdAt] = values.map(String);
      if ([...this.users.values()].some((user) => user.email === email)) {
        throw new Error('UNIQUE constraint failed: users.email');
      }
      this.users.set(id, {
        id,
        email,
        password_hash: passwordHash,
        password_salt: passwordSalt,
        created_at: createdAt,
        plan: null,
        subscription_status: 'none',
        stripe_customer_id: null,
        current_period_end: null,
        bytes_used: 0,
      });
      return result([], 1);
    }
    if (normalized.startsWith('insert into login_attempts')) {
      const [keyValue, insertedAt, resetAt, windowCheckAt, resetStartedAt] = values;
      const key = String(keyValue);
      const now = Number(insertedAt);
      const current = this.attempts.get(key);
      if (!current) this.attempts.set(key, { count: 1, window_started_at: now });
      else if (current.window_started_at <= Number(resetAt) - 900) {
        this.attempts.set(key, { count: 1, window_started_at: Number(resetStartedAt) });
      } else {
        this.attempts.set(key, { count: current.count + 1, window_started_at: current.window_started_at });
      }
      void windowCheckAt;
      return result([{ count: this.attempts.get(key)!.count }], 1);
    }
    if (normalized.startsWith('delete from login_attempts where window_started_at')) {
      const cutoff = Number(values[0]);
      let changes = 0;
      for (const [key, attempt] of this.attempts) {
        if (attempt.window_started_at <= cutoff) {
          this.attempts.delete(key);
          changes += 1;
        }
      }
      return result([], changes);
    }
    if (normalized.startsWith('delete from login_attempts')) {
      const changed = this.attempts.delete(String(values[0]));
      return result([], Number(changed));
    }
    if (normalized.startsWith('update users set bytes_used')) {
      const uploads = JSON.parse(String(values[0])) as Array<{ objectKey: string; size: number }>;
      const deleted = JSON.parse(String(values[1])) as string[];
      const user = this.users.get(String(values[2]));
      if (!user) return result();
      let delta = 0;
      for (const upload of uploads) {
        const prior = this.objectUsage.get(`${user.id}\0${upload.objectKey}`);
        delta += upload.size - (prior?.size ?? 0);
      }
      for (const objectKey of deleted) {
        delta -= this.objectUsage.get(`${user.id}\0${objectKey}`)?.size ?? 0;
      }
      user.bytes_used = Math.max(0, user.bytes_used + delta);
      return result([{ bytes_used: user.bytes_used, plan: user.plan }], 1);
    }
    if (normalized.startsWith('insert into object_usage')) {
      const [userId, updatedAt, uploadJson] = values;
      const uploads = JSON.parse(String(uploadJson)) as Array<{ objectKey: string; size: number }>;
      for (const upload of uploads) {
        this.objectUsage.set(`${userId}\0${upload.objectKey}`, {
          user_id: String(userId),
          object_key: upload.objectKey,
          size: upload.size,
          updated_at: String(updatedAt),
        });
      }
      return result([], uploads.length);
    }
    if (normalized.startsWith('delete from object_usage')) {
      const [userId, deletedJson] = values;
      const deleted = JSON.parse(String(deletedJson)) as string[];
      let changes = 0;
      for (const objectKey of deleted) {
        if (this.objectUsage.delete(`${userId}\0${objectKey}`)) changes += 1;
      }
      return result([], changes);
    }
    if (normalized.startsWith('delete from users where id')) {
      const id = String(values[0]);
      const changed = this.users.delete(id);
      if (changed) {
        for (const [key, usage] of this.objectUsage) {
          if (usage.user_id === id) this.objectUsage.delete(key);
        }
      }
      return result([], Number(changed));
    }
    if (normalized.startsWith('update users set ')) {
      const match = normalized.match(/^update users set (.+) where id = \?$/);
      if (!match) throw new Error(`unsupported fake SQL: ${normalized}`);
      const assignments = match[1].split(', ');
      const userId = String(values[assignments.length]);
      const user = this.users.get(userId);
      if (!user) return result();
      const columnMap: Record<string, keyof FakeUser> = {
        plan: 'plan',
        subscription_status: 'subscription_status',
        stripe_customer_id: 'stripe_customer_id',
        current_period_end: 'current_period_end',
      };
      assignments.forEach((assignment, index) => {
        const column = assignment.split(' = ')[0];
        const field = columnMap[column];
        if (field) (user[field] as unknown) = values[index];
      });
      return result([], 1);
    }

    throw new Error(`unsupported fake SQL: ${normalized}`);
  }

  seedAttempt(key: string, count: number, startedAt: number): void {
    this.attempts.set(key, { count, window_started_at: startedAt });
  }

  private replaceMap<K, V>(target: Map<K, V>, source: Map<K, V>): void {
    target.clear();
    for (const [key, value] of source) target.set(key, value);
  }
}

export class FakeBucket {
  readonly objects = new Map<string, { size: number }>();
  readonly heads: string[] = [];
  readonly deletes: string[] = [];
  readonly listPrefixes: string[] = [];

  async head(key: string): Promise<{ size: number } | null> {
    this.heads.push(key);
    const object = this.objects.get(key);
    return object ? { size: object.size } : null;
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const key of typeof keys === 'string' ? [keys] : keys) {
      this.deletes.push(key);
      this.objects.delete(key);
    }
  }

  async list(options: { prefix?: string; limit?: number; cursor?: string } = {}): Promise<{
    objects: Array<{ key: string }>;
    truncated: boolean;
    cursor?: string;
  }> {
    const prefix = options.prefix ?? '';
    this.listPrefixes.push(prefix);
    const limit = options.limit ?? 1000;
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix) && (!options.cursor || key > options.cursor)).sort();
    const objects = keys.slice(0, limit).map((key) => ({ key }));
    const truncated = keys.length > limit;
    return {
      objects,
      truncated,
      ...(truncated && objects.length ? { cursor: objects[objects.length - 1].key } : {}),
    };
  }
}

export function makeEnv(): { env: Env; db: FakeD1; bucket: FakeBucket } {
  const db = new FakeD1();
  const bucket = new FakeBucket();
  const env = {
    DB: db,
    BUCKET: bucket,
    JWT_SECRET: 'test-only-secret-that-is-not-a-real-credential',
    R2_ACCESS_KEY_ID: 'test-access-key',
    R2_SECRET_ACCESS_KEY: 'test-secret-key-not-real',
    STRIPE_SECRET_KEY: 'test-stripe-key',
    STRIPE_WEBHOOK_SECRET: 'test-webhook-key',
    ANTHROPIC_API_KEY: 'test-llm-key',
    R2_ACCOUNT_ID: 'abc123def456',
    R2_BUCKET_NAME: 'test-vault',
    APP_URL: 'https://app.example.test',
    LLM_MODEL: 'test-model',
    LLM_MONTHLY_CALL_LIMIT: '100',
    STRIPE_PRICE_BASIC: 'price-basic',
    STRIPE_PRICE_PLUS: 'price-plus',
    STRIPE_PRICE_PRO: 'price-pro',
  };
  return { env: env as unknown as Env, db, bucket };
}

export function executionContext(): ExecutionContext {
  return { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
}

export async function registerUser(env: Env, email: string, password = 'correct horse battery'): Promise<{ userId: string; token: string }> {
  const { handleAuth } = await import('../../src/auth/index.js');
  const response = await handleAuth(
    new Request('https://api.example.test/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    }),
    env,
    executionContext(),
  );
  if (!response || !response.ok) throw new Error(`test registration failed: ${response?.status}`);
  return response.json() as Promise<{ userId: string; token: string }>;
}

export function bearer(token: string): HeadersInit {
  return { Authorization: `Bearer ${token}` };
}
