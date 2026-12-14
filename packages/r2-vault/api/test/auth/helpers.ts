import { DEFAULT_LLM_MODEL } from 'r2-vault-contracts';
import type { Env } from '../../src/env.js';

export interface FakeUser {
  id: string;
  email: string;
  password_hash: string;
  password_salt: string;
  created_at: string;
  plan: 'free' | 'plus' | 'pro' | 'ultra' | null;
  ai_addon: number;
  subscription_status: 'none' | 'trialing' | 'active' | 'past_due' | 'canceled';
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  current_period_end: string | null;
  ai_budget_period_end: string | null;
  ai_budget_granted_microusd: number;
  bytes_used: number;
  deletion_started_at: string | null;
  storage_commit_id?: string;
  tokens_valid_after: number | null;
}

export const TEST_PLAN_QUOTA_BYTES = {
  free: 5 * 1024 ** 3,
  plus: 100 * 1024 ** 3,
  pro: 500 * 1024 ** 3,
  ultra: 2 * 1024 ** 4,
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

interface FakeLlmUsage {
  monthly_cost_microusd: number;
  minute_key: string;
  minute_count: number;
  updated_at: number;
}

interface FakeAiBudgetLedgerRow {
  user_id: string;
  invoice_id: string;
  period_end: string;
  paid_jpy: number;
  granted_microusd: number;
  created_at: string;
}

export interface FakeMultipartUploadRow {
  upload_id: string;
  user_id: string;
  object_key: string;
  size: number;
  part_size: number;
  part_count: number;
  status: 'pending' | 'completed' | 'aborted';
  created_at: string;
  upload_ops_reserved?: number;
}

interface FakeMultipartPart {
  etag: string;
  size: number;
}

interface FakeR2Multipart {
  key: string;
  parts: Map<number, FakeMultipartPart>;
  aborted: boolean;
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
  readonly cronLeases = new Map<string, { holder: string; expiresAt: number }>();
  readonly checkoutLeases = new Map<string, { user_id: string; expires_at: number }>();
  readonly stripeCustomerLocks = new Map<string, { event_id: string; locked_at: number }>();
  readonly objectUsage = new Map<string, FakeObjectUsage>();
  readonly multipartUploads = new Map<string, FakeMultipartUploadRow>();
  readonly llmUsage = new Map<string, FakeLlmUsage>();
  readonly aiBudgetLedger = new Map<string, FakeAiBudgetLedgerRow>();
  readonly syncUsage = new Map<string, number>();
  readonly uploadOpsUsage = new Map<string, number>();
  readonly manifestUploadOpsUsage = new Map<string, number>();
  readonly multipartUploadOps = new Map<string, unknown>();
  readonly llmCache = new Set<string>();
  lifecycleSweepState = {
    user_cursor: null as string | null,
    active_user_id: null as string | null,
    active_user_object_cursor: null as string | null,
    deleted_prefix_cursor: null as string | null,
    active_deleted_prefix: null as string | null,
    active_deleted_object_cursor: null as string | null,
  };
  readonly executed: Array<{ sql: string; values: unknown[] }> = [];

  prepare(sql: string): FakeStatement {
    return new FakeStatement(this, sql);
  }

  async batch(statements: FakeStatement[]): Promise<FakeResult[]> {
    const users = copy(this.users);
    const attempts = copy(this.attempts);
    const checkoutLeases = copy(this.checkoutLeases);
    const stripeCustomerLocks = copy(this.stripeCustomerLocks);
    const objectUsage = copy(this.objectUsage);
    const multipartUploads = copy(this.multipartUploads);
    const llmUsage = copy(this.llmUsage);
    const aiBudgetLedger = copy(this.aiBudgetLedger);
    const syncUsage = copy(this.syncUsage);
    try {
      return statements.map((statement) => this.execute(statement.boundSql, statement.boundValues));
    } catch (error) {
      this.replaceMap(this.users, users);
      this.replaceMap(this.attempts, attempts);
      this.replaceMap(this.checkoutLeases, checkoutLeases);
      this.replaceMap(this.stripeCustomerLocks, stripeCustomerLocks);
      this.replaceMap(this.objectUsage, objectUsage);
      this.replaceMap(this.multipartUploads, multipartUploads);
      this.replaceMap(this.llmUsage, llmUsage);
      this.replaceMap(this.aiBudgetLedger, aiBudgetLedger);
      this.replaceMap(this.syncUsage, syncUsage);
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
      plan: 'plus',
      ai_addon: 0,
      subscription_status: 'active',
      stripe_customer_id: null,
      stripe_subscription_id: null,
      current_period_end: null,
      ai_budget_period_end: null,
      ai_budget_granted_microusd: 0,
      bytes_used: 0,
      deletion_started_at: null,
      tokens_valid_after: null,
      ...overrides,
    };
    this.users.set(user.id, user);
    return user;
  }

  syncUsageKey(userId: string, monthKey = new Date().toISOString().slice(0, 7)): string {
    return `${userId}\0${monthKey}`;
  }

  syncsUsed(userId: string, monthKey = new Date().toISOString().slice(0, 7)): number {
    return this.syncUsage.get(this.syncUsageKey(userId, monthKey)) ?? 0;
  }

  recordSync(userId: string, monthKey = new Date().toISOString().slice(0, 7)): void {
    const key = this.syncUsageKey(userId, monthKey);
    this.syncUsage.set(key, (this.syncUsage.get(key) ?? 0) + 1);
  }

  execute(sql: string, values: unknown[]): FakeResult {
    this.executed.push({ sql, values: [...values] });
    const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase();
    const result = (rows: Record<string, unknown>[] = [], changes = 0): FakeResult => ({
      success: true,
      results: rows,
      meta: { changes },
    });

    if (normalized.startsWith('with requested as materialized')) {
      const requests = JSON.parse(String(values[0])) as Array<{ key: string; limit: number }>;
      const now = Number(values[1]);
      if (requests.some(({ key, limit }) => {
        const prior = this.attempts.get(key);
        return prior && prior.window_started_at > now - 900 && prior.count >= limit;
      })) return result();
      for (const { key } of requests) {
        const prior = this.attempts.get(key);
        this.attempts.set(key, prior && prior.window_started_at > now - 900
          ? { ...prior, count: prior.count + 1 }
          : { count: 1, window_started_at: now });
      }
      return result([], requests.length);
    }

    if (normalized.startsWith('select count, window_started_at from login_attempts')) {
      const attempt = this.attempts.get(String(values[0]));
      return result(attempt ? [{ count: attempt.count, window_started_at: attempt.window_started_at }] : []);
    }
    const countRegistrations = (lower: unknown, upper: unknown, since: unknown) =>
      [...this.attempts].filter(([key, attempt]) =>
        key >= String(lower) && key < String(upper) && attempt.window_started_at > Number(since)).length;
    if (normalized.startsWith('select count(*) as count from login_attempts')) {
      const [lower, upper, since] = values;
      return result([{ count: countRegistrations(lower, upper, since) }]);
    }
    if (normalized.startsWith('select key from login_attempts')) {
      return result([...this.attempts.keys()].map((key) => ({ key })));
    }
    if (normalized === 'select id, password_hash, password_salt, tokens_valid_after from users where email = ?') {
      const user = [...this.users.values()].find((item) => item.email === values[0]);
      return result(user ? [{
        id: user.id,
        password_hash: user.password_hash,
        password_salt: user.password_salt,
        tokens_valid_after: user.tokens_valid_after,
      }] : []);
    }
    if (normalized.startsWith('select id, plan, ai_addon, subscription_status, stripe_customer_id, current_period_end, ai_budget_period_end, ai_budget_granted_microusd, stripe_subscription_id from users')) {
      const user = normalized.includes('where stripe_customer_id')
        ? [...this.users.values()].find((item) => item.stripe_customer_id === values[0])
        : this.users.get(String(values[0]));
      return result(user ? [{
        id: user.id,
        plan: user.plan,
        ai_addon: user.ai_addon,
        subscription_status: user.subscription_status,
        stripe_customer_id: user.stripe_customer_id,
        current_period_end: user.current_period_end,
        ai_budget_period_end: user.ai_budget_period_end,
        ai_budget_granted_microusd: user.ai_budget_granted_microusd,
        stripe_subscription_id: user.stripe_subscription_id,
      }] : []);
    }
    if (normalized.startsWith('select id, email, plan, ai_addon, subscription_status, stripe_customer_id, current_period_end, ai_budget_period_end, ai_budget_granted_microusd, bytes_used from users')) {
      const user = this.users.get(String(values[0]));
      return result(user ? [{
        id: user.id,
        email: user.email,
        plan: user.plan,
        ai_addon: user.ai_addon,
        subscription_status: user.subscription_status,
        stripe_customer_id: user.stripe_customer_id,
        current_period_end: user.current_period_end,
        ai_budget_period_end: user.ai_budget_period_end,
        ai_budget_granted_microusd: user.ai_budget_granted_microusd,
        bytes_used: user.bytes_used,
      }] : []);
    }
    if (normalized.startsWith('select sync_count from sync_usage where user_id = ?')) {
      const userId = String(values[0]);
      const count = this.syncsUsed(userId);
      return result(count > 0 ? [{ sync_count: count }] : []);
    }
    if (normalized.startsWith('select used from upload_ops_usage')
      || normalized.startsWith('select used from manifest_upload_ops_usage')) {
      const usage = normalized.includes('manifest_upload_ops_usage') ? this.manifestUploadOpsUsage : this.uploadOpsUsage;
      const used = usage.get(`${values[0]}\0${values[1]}`);
      return result(used === undefined ? [] : [{ used }]);
    }
    if (normalized.startsWith('with requested as (')) {
      const [requestedJson, userId, limit, currentMonth, manifestLimit] = values;
      const requested = JSON.parse(String(requestedJson)) as Array<{ month: string; operations: number }>;
      const kind = currentMonth === undefined ? 'manifest' : 'data';
      const usage = kind === 'manifest' ? this.manifestUploadOpsUsage : this.uploadOpsUsage;
      const totals = requested.map(({ month, operations }) => {
        const key = `${userId}\0${month}`;
        return { month, key, used: usage.get(key) ?? 0, operations };
      });
      const blockedByKind = totals.find(({ used, operations }) => used + operations > Number(limit));
      const manifestUsed = this.manifestUploadOpsUsage.get(`${userId}\0${currentMonth}`) ?? 0;
      const blocked = kind === 'data' && manifestUsed >= Number(manifestLimit)
        ? { month: String(currentMonth), used: manifestUsed, scope: 'manifest' }
        : blockedByKind && { ...blockedByKind, scope: kind };
      if (normalized.endsWith('order by blocked.month_key, blocked.limit_scope desc limit 1')) {
        return result(blocked ? [{
          month_key: blocked.month, used: blocked.used, limit_scope: blocked.scope,
          data_used: this.uploadOpsUsage.get(`${userId}\0${blocked.month}`) ?? 0,
        }] : []);
      }
      if (blocked) return result();
      for (const { key, used, operations } of totals) usage.set(key, used + operations);
      return result([], totals.length);
    }
    if (normalized.startsWith('insert into multipart_upload_ops')) {
      const [operation, attemptedAt, uploadId] = values;
      const upload = this.multipartUploads.get(String(uploadId));
      const key = `${uploadId}\0${operation}`;
      if (upload?.status !== 'pending' || upload.upload_ops_reserved !== 1 || this.multipartUploadOps.has(key)) return result();
      this.multipartUploadOps.set(key, attemptedAt);
      return result([], 1);
    }
    if (normalized.startsWith('select attempted_at from multipart_upload_ops')) {
      const attemptedAt = this.multipartUploadOps.get(`${values[0]}\0${0}`);
      return result(attemptedAt === undefined ? [] : [{ attempted_at: attemptedAt }]);
    }
    if (normalized.startsWith('select id, plan, subscription_status, bytes_used, deletion_started_at from users')) {
      const user = this.users.get(String(values[0]));
      return result(user ? [{
        id: user.id,
        plan: user.plan,
        subscription_status: user.subscription_status,
        bytes_used: user.bytes_used,
        deletion_started_at: user.deletion_started_at,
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
    if (normalized === 'select tokens_valid_after from users where id = ?') {
      const user = this.users.get(String(values[0]));
      return result(user ? [{ tokens_valid_after: user.tokens_valid_after }] : []);
    }
    if (normalized === 'select email, password_hash, password_salt, tokens_valid_after from users where id = ?') {
      const user = this.users.get(String(values[0]));
      return result(user ? [{
        email: user.email,
        password_hash: user.password_hash,
        password_salt: user.password_salt,
        tokens_valid_after: user.tokens_valid_after,
      }] : []);
    }
    if (normalized === 'select deletion_started_at from users where id = ?') {
      const user = this.users.get(String(values[0]));
      return result(user ? [{ deletion_started_at: user.deletion_started_at }] : []);
    }
    if (normalized.startsWith('select email from users where id')) {
      const user = this.users.get(String(values[0]));
      return result(user ? [{ email: user.email }] : []);
    }
    if (normalized.startsWith('insert into checkout_in_progress')) {
      const [leaseId, expiresAt, userId, now] = values;
      const user = this.users.get(String(userId));
      if (!user || user.deletion_started_at !== null) return result();
      if (normalized.includes('coalesce(stripe_subscription_id') && user.stripe_subscription_id &&
          ['active', 'trialing', 'past_due'].includes(user.subscription_status)) {
        return result();
      }
      if ([...this.checkoutLeases.values()].some((lease) =>
        lease.user_id === userId && lease.expires_at > Number(now))) return result();
      this.checkoutLeases.set(String(leaseId), { user_id: user.id, expires_at: Number(expiresAt) });
      return result([], 1);
    }
    if (normalized.startsWith('update checkout_in_progress set expires_at')) {
      const [expiresAt, userId, leaseId, now] = values;
      const user = this.users.get(String(userId));
      const lease = this.checkoutLeases.get(String(leaseId));
      if (!lease || lease.user_id !== userId || lease.expires_at <= Number(now) ||
        !user || user.deletion_started_at !== null ||
        (user.stripe_subscription_id && ['active', 'trialing', 'past_due'].includes(user.subscription_status))) {
        return result();
      }
      lease.expires_at = Number(expiresAt);
      return result([], 1);
    }
    if (normalized.startsWith('select 1 as in_progress from checkout_in_progress')) {
      const [userId, now] = values;
      return result([...this.checkoutLeases.values()].some((lease) =>
        lease.user_id === userId && lease.expires_at > Number(now)) ? [{ in_progress: 1 }] : []);
    }
    if (normalized.startsWith('delete from checkout_in_progress')) {
      const [userId, condition] = values;
      let changes = 0;
      for (const [id, lease] of this.checkoutLeases) {
        const matches = normalized.includes('expires_at <= ?') ? lease.expires_at <= Number(condition) : id === condition;
        if (lease.user_id === userId && matches && this.checkoutLeases.delete(id)) changes++;
      }
      return result([], changes);
    }
    if (normalized.startsWith('insert into stripe_customer_locks')) {
      const [customerId, eventId, now, cutoff] = values;
      const lock = this.stripeCustomerLocks.get(String(customerId));
      if (lock && lock.event_id !== eventId && lock.locked_at >= Number(cutoff)) return result();
      this.stripeCustomerLocks.set(String(customerId), { event_id: String(eventId), locked_at: Number(now) });
      return result([], 1);
    }
    if (normalized.startsWith('delete from stripe_customer_locks where event_id')) {
      let changes = 0;
      for (const [id, lock] of this.stripeCustomerLocks) {
        if (lock.event_id === values[0] && this.stripeCustomerLocks.delete(id)) changes++;
      }
      return result([], changes);
    }
    if (normalized.startsWith('select 1 as ready from users where') ||
        normalized.startsWith('update users set ai_addon = ?7')) {
      const [userId, subscriptionId, customerId, plan, leaseId, now, enabled] = values;
      const user = this.users.get(String(userId));
      const lease = this.checkoutLeases.get(String(leaseId));
      if (!user || user.stripe_subscription_id !== subscriptionId || user.stripe_customer_id !== customerId ||
          user.plan !== plan || user.deletion_started_at !== null || !['active', 'trialing'].includes(user.subscription_status) ||
          !lease || lease.user_id !== userId || lease.expires_at <= Number(now)) return result();
      if (normalized.startsWith('select')) return result([{ ready: 1 }]);
      user.ai_addon = Number(enabled);
      return result([], 1);
    }
    if (normalized.startsWith('select stripe_customer_id, stripe_subscription_id from users where id')) {
      const user = this.users.get(String(values[0]));
      return result(user ? [{
        stripe_customer_id: user.stripe_customer_id,
        stripe_subscription_id: user.stripe_subscription_id,
      }] : []);
    }
    if (normalized.startsWith('select stripe_subscription_id from users where id')) {
      const user = this.users.get(String(values[0]));
      return result(user ? [{ stripe_subscription_id: user.stripe_subscription_id }] : []);
    }
    if (normalized.startsWith('insert into ai_budget_ledger')) {
      const [lineId, userId, invoiceId, periodEnd, paidJpy, grantedMicroUsd, createdAt] = values.map(String);
      if (!this.users.has(userId!) || this.aiBudgetLedger.has(lineId!)) return result();
      this.aiBudgetLedger.set(lineId!, {
        user_id: userId!,
        invoice_id: invoiceId!,
        period_end: periodEnd!,
        paid_jpy: Number(paidJpy),
        granted_microusd: Number(grantedMicroUsd),
        created_at: createdAt!,
      });
      return result([], 1);
    }
    if (normalized.startsWith('update users set ai_budget_period_end = case')) {
      const [userId, cap] = values;
      const user = this.users.get(String(userId));
      if (!user || user.deletion_started_at !== null) return result();
      const rows = [...this.aiBudgetLedger.values()].filter((row) =>
        row.user_id === user.id && row.period_end === user.current_period_end);
      if (rows.length > 0 && user.current_period_end !== null) {
        user.ai_budget_period_end = user.current_period_end;
        user.ai_budget_granted_microusd = Math.min(
          rows.reduce((sum, row) => sum + row.granted_microusd, 0),
          Number(cap),
        );
      }
      return result([], 1);
    }
    if (normalized.startsWith('delete from ai_budget_ledger where user_id =')) {
      let changes = 0;
      for (const [lineId, row] of this.aiBudgetLedger) {
        if (row.user_id === values[0] && this.aiBudgetLedger.delete(lineId)) changes++;
      }
      return result([], changes);
    }
    if (normalized.startsWith('select id from users where id')) {
      const user = this.users.get(String(values[0]));
      return result(user ? [{ id: user.id }] : []);
    }
    if (normalized.startsWith('select id from users where (? is null or id > ?)')) {
      const cursor = values[0] === null ? null : String(values[0]);
      const next = [...this.users.keys()].sort().find((id) => cursor === null || id > cursor);
      return result(next ? [{ id: next }] : []);
    }
    if (normalized.startsWith('insert into cron_lease')) {
      const [name, holder, expiresAt, now] = values;
      const current = this.cronLeases.get(String(name));
      if (current && current.expiresAt > Number(now)) return result();
      this.cronLeases.set(String(name), { holder: String(holder), expiresAt: Number(expiresAt) });
      return result([], 1);
    }
    if (normalized.startsWith('delete from cron_lease')) {
      const [name, holder] = values.map(String);
      if (this.cronLeases.get(name)?.holder !== holder) return result();
      return result([], Number(this.cronLeases.delete(name)));
    }
    if (normalized.startsWith('select user_cursor, active_user_id, active_user_object_cursor')) {
      return result([{ ...this.lifecycleSweepState }]);
    }
    if (normalized.startsWith('update lifecycle_sweep_state')) {
      const [userCursor, activeUserId, activeObjectCursor, deletedPrefixCursor, activeDeletedPrefix, activeDeletedObjectCursor] = values;
      const [name, holder, now] = values.slice(6);
      const current = this.cronLeases.get(String(name));
      if (!current || current.holder !== holder || current.expiresAt <= Number(now)) return result();
      this.lifecycleSweepState = {
        user_cursor: userCursor === null ? null : String(userCursor),
        active_user_id: activeUserId === null ? null : String(activeUserId),
        active_user_object_cursor: activeObjectCursor === null ? null : String(activeObjectCursor),
        deleted_prefix_cursor: deletedPrefixCursor === null ? null : String(deletedPrefixCursor),
        active_deleted_prefix: activeDeletedPrefix === null ? null : String(activeDeletedPrefix),
        active_deleted_object_cursor: activeDeletedObjectCursor === null ? null : String(activeDeletedObjectCursor),
      };
      return result([], 1);
    }
    if (normalized.startsWith('select (select count(*) from multipart_uploads where user_id = ? and status =')) {
      const userId = String(values[0]);
      const countCutoff = String(values[1]);
      const bytesUserId = String(values[2]);
      const cutoff = String(values[3]);
      const allPending = [...this.multipartUploads.values()].filter((upload) =>
        upload.user_id === userId && upload.status === 'pending' && upload.created_at >= countCutoff,
      );
      const reserved = [...this.multipartUploads.values()].filter((upload) =>
        upload.user_id === bytesUserId && upload.status === 'pending' && upload.created_at >= cutoff,
      );
      return result([{ pending_count: allPending.length, pending_bytes: reserved.reduce((sum, upload) => sum + upload.size, 0) }]);
    }
    if (normalized.startsWith('select upload_id, user_id, object_key, size, part_size, part_count, status, created_at from multipart_uploads where upload_id = ? and user_id = ? and object_key = ?')) {
      const upload = this.multipartUploads.get(String(values[0]));
      return result(upload && upload.user_id === values[1] && upload.object_key === values[2] && upload.status === 'pending'
        ? [copy(upload) as unknown as Record<string, unknown>]
        : []);
    }
    if (normalized.startsWith('select upload_id, user_id, object_key, size, part_size, part_count, status, created_at from multipart_uploads where upload_id = ?')) {
      const upload = this.multipartUploads.get(String(values[0]));
      return result(upload ? [copy(upload) as unknown as Record<string, unknown>] : []);
    }
    if (normalized.startsWith('select upload_id, object_key from multipart_uploads where user_id = ? and status =')) {
      const userId = String(values[0]);
      const uploads = [...this.multipartUploads.values()]
        .filter((upload) => upload.user_id === userId && upload.status === 'pending')
        .map(({ upload_id, object_key }) => ({ upload_id, object_key }));
      return result(uploads);
    }
    if (normalized.startsWith("select upload_id, user_id, object_key from multipart_uploads where status = 'pending' and created_at <=")) {
      const cutoff = String(values[0]);
      const limit = Number(values[1]);
      const uploads = [...this.multipartUploads.values()]
        .filter((upload) => upload.status === 'pending' && upload.created_at <= cutoff)
        .sort((left, right) => left.created_at.localeCompare(right.created_at))
        .slice(0, limit)
        .map(({ upload_id, user_id, object_key }) => ({ upload_id, user_id, object_key }));
      return result(uploads);
    }
    if (normalized.startsWith('insert into multipart_uploads')) {
      const [uploadId, userId, objectKey, size, partSize, partCount, createdAt, guardUserId, addedSize,
        sumUserId, cutoff, quota, countUserId, countCutoff, maxPending] = values;
      const user = this.users.get(String(guardUserId));
      const active = [...this.multipartUploads.values()].filter((upload) =>
        upload.user_id === String(sumUserId) && upload.status === 'pending' && upload.created_at >= String(cutoff),
      );
      const activeCount = [...this.multipartUploads.values()].filter((upload) =>
        upload.user_id === String(countUserId) && upload.status === 'pending' && upload.created_at >= String(countCutoff),
      ).length;
      if (!user || user.deletion_started_at !== null || user.bytes_used + Number(addedSize) + active.reduce((sum, upload) => sum + upload.size, 0) > Number(quota) || activeCount >= Number(maxPending)) {
        return result();
      }
      const id = String(uploadId);
      if (this.multipartUploads.has(id)) throw new Error('UNIQUE constraint failed: multipart_uploads.upload_id');
      this.multipartUploads.set(id, {
        upload_id: id,
        user_id: String(userId),
        object_key: String(objectKey),
        size: Number(size),
        part_size: Number(partSize),
        part_count: Number(partCount),
        status: 'pending',
        created_at: String(createdAt),
      });
      return result([], 1);
    }
    if (normalized.startsWith('update multipart_uploads set status =')) {
      const status = normalized.includes("status = 'completed'") ? 'completed' : 'aborted';
      const [uploadId, userId] = values;
      const upload = this.multipartUploads.get(String(uploadId));
      if (!upload || upload.user_id !== userId || upload.status !== 'pending') return result();
      upload.status = status;
      return result([], 1);
    }
    if (normalized.startsWith('delete from multipart_uploads where user_id =')) {
      const userId = String(values[0]);
      let changes = 0;
      for (const [uploadId, upload] of this.multipartUploads) {
        if (upload.user_id === userId) {
          this.multipartUploads.delete(uploadId);
          changes += 1;
        }
      }
      return result([], changes);
    }
    if (normalized.startsWith("delete from multipart_uploads where upload_id = ? and status = 'pending' and created_at <= ?")) {
      const [uploadId, cutoff] = values.map(String);
      const upload = this.multipartUploads.get(uploadId!);
      if (!upload || upload.status !== 'pending' || upload.created_at > cutoff!) return result();
      this.multipartUploads.delete(uploadId!);
      return result([], 1);
    }
    if (normalized.startsWith('insert into users')) {
      const [id, email, passwordHash, passwordSalt, createdAt] = values.map(String);
      const [, , , , , lower, upper, since, max] = values;
      if (normalized.includes('select count(*) as count from login_attempts') &&
        countRegistrations(lower, upper, since) >= Number(max)) return result();
      if ([...this.users.values()].some((user) => user.email === email)) {
        throw new Error('UNIQUE constraint failed: users.email');
      }
      this.users.set(id, {
        id,
        email,
        password_hash: passwordHash,
        password_salt: passwordSalt,
        created_at: createdAt,
        plan: 'free',
        ai_addon: 0,
        subscription_status: 'active',
        stripe_customer_id: null,
        stripe_subscription_id: null,
        current_period_end: null,
        ai_budget_period_end: null,
        ai_budget_granted_microusd: 0,
        bytes_used: 0,
        deletion_started_at: null,
        tokens_valid_after: null,
      });
      return result([], 1);
    }
    if (normalized.startsWith('insert into login_attempts')) {
      if (normalized.includes('where exists (select 1 from users')) {
        const [key, now, userId] = values;
        if (!this.users.has(String(userId))) return result();
        this.attempts.set(String(key), { count: 1, window_started_at: Number(now) });
        return result([], 1);
      }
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
        const isRegistration = key >= 'register:' && key < 'register;';
        if (normalized.includes("and key >= 'register:'") && !isRegistration) continue;
        if (values.length > 1 && isRegistration && attempt.window_started_at > Number(values[1])) continue;
        if (attempt.window_started_at <= cutoff) {
          this.attempts.delete(key);
          changes += 1;
        }
      }
      return result([], changes);
    }
    if (normalized.startsWith('delete from llm_usage where user_id')) {
      const prefix = `${String(values[0])}\0`;
      let changes = 0;
      for (const key of this.llmUsage.keys()) {
        if (key.startsWith(prefix) && this.llmUsage.delete(key)) changes += 1;
      }
      return result([], changes);
    }
    if (normalized.startsWith('delete from llm_cache where cache_key like')) {
      const prefix = String(values[0]).replace(/%$/, '');
      let changes = 0;
      for (const key of this.llmCache) {
        if (key.startsWith(prefix)) {
          this.llmCache.delete(key);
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
      const deleted = JSON.parse(String(values[1])) as Array<Pick<FakeObjectUsage, 'object_key' | 'size' | 'updated_at'>>;
      const [, , , commitId, userId, inactive, hasNew, plan, used] = values;
      const user = this.users.get(String(userId));
      const allowInactive = Number(inactive) === 1;
      if (
        !user || (Number(hasNew) === 1 && (user.plan !== plan || user.bytes_used !== used)) ||
        (normalized.includes('deletion_started_at is null') && user.deletion_started_at !== null) ||
        (normalized.includes("subscription_status in ('active', 'trialing')")
          && user.subscription_status !== 'active' && user.subscription_status !== 'trialing' && !allowInactive)
      ) return result();
      let delta = 0;
      for (const upload of uploads) {
        const prior = this.objectUsage.get(`${user.id}\0${upload.objectKey}`);
        if (!prior) delta += upload.size;
      }
      for (const generation of deleted) {
        const prior = this.objectUsage.get(`${user.id}\0${generation.object_key}`);
        if (prior?.size === generation.size && prior.updated_at === generation.updated_at) delta -= prior.size;
      }
      user.bytes_used = Math.max(0, user.bytes_used + delta);
      user.storage_commit_id = String(commitId);
      return result([{ bytes_used: user.bytes_used, plan: user.plan }], 1);
    }
    if (normalized.startsWith('insert into object_usage')) {
      const [userId, updatedAt, uploadJson] = values;
      const guardUser = this.users.get(String(values[3]));
      if (!guardUser || guardUser.storage_commit_id !== values[4]) return result();
      const uploads = JSON.parse(String(uploadJson)) as Array<{ objectKey: string; size: number }>;
      let inserted = 0;
      for (const upload of uploads) {
        if (this.objectUsage.has(`${userId}\0${upload.objectKey}`)) continue;
        inserted += 1;
        this.objectUsage.set(`${userId}\0${upload.objectKey}`, {
          user_id: String(userId),
          object_key: upload.objectKey,
          size: upload.size,
          updated_at: String(updatedAt),
        });
      }
      return result([], inserted);
    }
    if (normalized.startsWith('delete from object_usage')) {
      const [userId, deletedJson] = values;
      const guardUser = this.users.get(String(values[2]));
      if (!guardUser || guardUser.storage_commit_id !== values[3]) return result();
      const deleted = JSON.parse(String(deletedJson)) as Array<Pick<FakeObjectUsage, 'object_key' | 'size' | 'updated_at'>>;
      const removed = deleted.flatMap((generation) => {
        const key = `${userId}\0${generation.object_key}`;
        const prior = this.objectUsage.get(key);
        if (prior?.size !== generation.size || prior.updated_at !== generation.updated_at) return [];
        this.objectUsage.delete(key);
        return [generation.object_key];
      });
      return result(removed.map((object_key) => ({ object_key })), removed.length);
    }
    if (normalized.startsWith('delete from users where id')) {
      const id = String(values[0]);
      const changed = this.users.delete(id);
      if (changed) {
        for (const [leaseId, lease] of this.checkoutLeases) {
          if (lease.user_id === id) this.checkoutLeases.delete(leaseId);
        }
        for (const [key, usage] of this.objectUsage) {
          if (usage.user_id === id) this.objectUsage.delete(key);
        }
        for (const [uploadId, upload] of this.multipartUploads) {
          if (upload.user_id === id) this.multipartUploads.delete(uploadId);
        }
        for (const key of this.syncUsage.keys()) {
          if (key.startsWith(`${id}\0`)) this.syncUsage.delete(key);
        }
        for (const [lineId, row] of this.aiBudgetLedger) {
          if (row.user_id === id) this.aiBudgetLedger.delete(lineId);
        }
      }
      return result([], Number(changed));
    }
    if (normalized.startsWith('update users set tokens_valid_after = ?, deletion_started_at = coalesce')) {
      const [cutoff, startedAt, userId, iat] = values;
      const user = this.users.get(String(userId));
      if (!user || (user.tokens_valid_after !== null && Number.isInteger(user.tokens_valid_after)
        && user.tokens_valid_after > Number(iat))) return result();
      user.tokens_valid_after = Number(cutoff);
      user.deletion_started_at ??= String(startedAt);
      return result([], 1);
    }
    if (normalized.startsWith('update users set deletion_started_at = null where id = ? and deletion_started_at = ?')) {
      const [userId, startedAt] = values.map(String);
      const user = this.users.get(userId!);
      if (!user || user.deletion_started_at !== startedAt) return result();
      user.deletion_started_at = null;
      return result([], 1);
    }
    if (normalized.startsWith('update users set password_hash')) {
      const [passwordHash, passwordSalt, userId] = values.map(String);
      const user = this.users.get(userId);
      if (!user) return result();
      user.password_hash = passwordHash;
      user.password_salt = passwordSalt;
      return result([], 1);
    }
    if (normalized.startsWith('update users set plan = coalesce(?1, plan)')) {
      const [plan, status, subscriptionId, customerId, periodEnd, aiAddon, userId, expectedId, budgetCap] = values;
      const user = this.users.get(String(userId));
      if (!user || user.deletion_started_at !== null || user.stripe_subscription_id !== expectedId) return result();
      if (plan !== null) user.plan = plan as FakeUser['plan'];
      user.subscription_status = status as FakeUser['subscription_status'];
      user.stripe_subscription_id = subscriptionId as string | null;
      if (customerId !== null && (subscriptionId !== null || user.stripe_customer_id === null)) {
        user.stripe_customer_id = String(customerId);
      }
      user.current_period_end = periodEnd as string | null;
      if (aiAddon !== null) user.ai_addon = Number(aiAddon);
      const ledgerRows = user.current_period_end === null ? [] : [...this.aiBudgetLedger.values()]
        .filter((row) => row.user_id === user.id && row.period_end === user.current_period_end);
      if (ledgerRows.length > 0) {
        user.ai_budget_period_end = user.current_period_end;
        user.ai_budget_granted_microusd = Math.min(
          ledgerRows.reduce((sum, row) => sum + row.granted_microusd, 0),
          Number(budgetCap),
        );
      }
      return result([], 1);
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
        ai_addon: 'ai_addon',
        subscription_status: 'subscription_status',
        stripe_customer_id: 'stripe_customer_id',
        stripe_subscription_id: 'stripe_subscription_id',
        current_period_end: 'current_period_end',
        tokens_valid_after: 'tokens_valid_after',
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
  readonly objects = new Map<string, { size: number; uploaded?: Date }>();
  readonly heads: string[] = [];
  readonly deletes: string[] = [];
  readonly listPrefixes: string[] = [];
  readonly multipartUploads = new Map<string, FakeR2Multipart>();
  readonly abortedUploadIds: string[] = [];
  readonly completedUploadIds: string[] = [];
  readonly abortFailures = new Set<string>();
  readonly missingMultipartUploadIds = new Set<string>();
  readonly completeSizeOverrides = new Map<string, number>();
  private nextUploadId = 1;

  async createMultipartUpload(key: string): Promise<{ uploadId: string }> {
    const uploadId = `fake-upload-${this.nextUploadId++}`;
    this.multipartUploads.set(uploadId, { key, parts: new Map(), aborted: false });
    return { uploadId };
  }

  resumeMultipartUpload(key: string, uploadId: string) {
    const multipart = this.multipartUploads.get(uploadId);
    const requireMultipart = () => {
      if (!multipart || multipart.key !== key || multipart.aborted) throw new Error('multipart upload not found');
      return multipart;
    };
    return {
      uploadPart: async (partNumber: number, body: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob) => {
        const upload = requireMultipart();
        const size = await this.bodyLength(body);
        const etag = `fake-etag-${uploadId}-${partNumber}-${size}`;
        upload.parts.set(partNumber, { etag, size });
        return { partNumber, etag };
      },
      complete: async (parts: Array<{ partNumber: number; etag: string }>) => {
        const upload = requireMultipart();
        let size = 0;
        for (const part of parts) {
          const stored = upload.parts.get(part.partNumber);
          if (!stored || stored.etag !== part.etag) throw new Error('invalid multipart parts');
          size += stored.size;
        }
        const actualSize = this.completeSizeOverrides.get(uploadId) ?? size;
        this.objects.set(key, { size: actualSize, uploaded: new Date() });
        this.completedUploadIds.push(uploadId);
        this.multipartUploads.delete(uploadId);
        return { size: actualSize };
      },
      abort: async () => {
        if (this.abortFailures.has(uploadId)) throw new Error('simulated R2 abort failure');
        if (this.missingMultipartUploadIds.has(uploadId)) throw new Error('NoSuchUpload: multipart upload does not exist (10024)');
        if (!multipart || multipart.key !== key) return;
        multipart.aborted = true;
        this.abortedUploadIds.push(uploadId);
      },
    };
  }

  private async bodyLength(body: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob): Promise<number> {
    if (typeof body === 'string') return new TextEncoder().encode(body).byteLength;
    if (body instanceof ArrayBuffer) return body.byteLength;
    if (ArrayBuffer.isView(body)) return body.byteLength;
    if (body instanceof Blob) return body.size;
    let size = 0;
    const reader = body.getReader();
    try {
      while (true) {
        const item = await reader.read();
        if (item.done) break;
        size += item.value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    return size;
  }

  async head(key: string) {
    this.heads.push(key);
    const object = this.objects.get(key);
    if (!object) return null;
    const uploaded = object.uploaded ?? new Date(0);
    return { key, size: object.size, uploaded, etag: String(object.size), version: String(uploaded.getTime()) };
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const key of typeof keys === 'string' ? [keys] : keys) {
      this.deletes.push(key);
      this.objects.delete(key);
    }
  }

  async list(options: { prefix?: string; limit?: number; cursor?: string; delimiter?: string; startAfter?: string } = {}): Promise<{
    objects: Array<{ key: string; uploaded: Date; etag: string; version: string }>;
    delimitedPrefixes: string[];
    truncated: boolean;
    cursor?: string;
  }> {
    const prefix = options.prefix ?? '';
    this.listPrefixes.push(prefix);
    const limit = options.limit ?? 1000;
    const after = options.cursor ?? options.startAfter;
    if (options.delimiter) {
      const allKeys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
      const prefixes = [...new Set(allKeys.flatMap((key) => {
        const remainder = key.slice(prefix.length);
        const delimiterIndex = remainder.indexOf(options.delimiter!);
        return delimiterIndex < 0 ? [] : [`${prefix}${remainder.slice(0, delimiterIndex + 1)}`];
      }))].filter((item) => !after || item > after).sort();
      const delimitedPrefixes = prefixes.slice(0, limit);
      return {
        objects: [],
        delimitedPrefixes,
        truncated: prefixes.length > limit,
        ...(prefixes.length > limit && delimitedPrefixes.length > 0 ? { cursor: delimitedPrefixes[delimitedPrefixes.length - 1] } : {}),
      };
    }
    const keys = [...this.objects.keys()]
      .filter((key) => key.startsWith(prefix) && (!after || key > after))
      .sort();
    const pageKeys = keys.slice(0, limit);
    const objects = pageKeys.map((key) => {
      const object = this.objects.get(key)!;
      const uploaded = object.uploaded ?? new Date(0);
      return { key, uploaded, etag: String(object.size), version: String(uploaded.getTime()) };
    });
    const truncated = keys.length > limit;
    return {
      objects,
      delimitedPrefixes: [],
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
    OPENAI_API_KEY: 'test-llm-key',
    R2_ACCOUNT_ID: 'abc123def456',
    R2_BUCKET_NAME: 'test-vault',
    APP_URL: 'https://app.example.test',
    LLM_MODEL: DEFAULT_LLM_MODEL,
    STRIPE_PRICE_PLUS: 'price-plus',
    STRIPE_PRICE_PRO: 'price-pro',
    STRIPE_PRICE_ULTRA: 'price-ultra',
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
