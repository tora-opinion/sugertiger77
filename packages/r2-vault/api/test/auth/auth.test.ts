import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AI_ADDON_MONTHLY_BUDGET_MICROUSD } from 'r2-vault-contracts';
import { cancelStripeSubscriptionsForAccount } from '../../src/billing/index.js';
import { authenticate, createAuthHandler, createSubscriptionStore, handleAuth } from '../../src/auth/index.js';
import { handleStorage } from '../../src/storage/index.js';
import {
  bearer,
  executionContext,
  makeEnv,
  registerUser,
  TEST_PLAN_QUOTA_BYTES,
  type FakeD1,
} from './helpers.js';
import { createSqliteD1 } from './sqlite.js';

const PASSWORD = 'correct horse battery';

function seedLlmUsage(db: FakeD1, userId: string, month: string): string {
  const key = `${userId}\0${month}`;
  db.llmUsage.set(key, {
    monthly_cost_microusd: 100,
    minute_key: `${month}-01T00:00`,
    minute_count: 1,
    updated_at: 1,
  });
  return key;
}

function authRequest(path: string, init: RequestInit = {}): Request {
  return new Request(`https://api.example.test${path}`, init);
}

async function postAuth(env: ReturnType<typeof makeEnv>['env'], path: string, body: unknown, headers: HeadersInit = {}) {
  return handleAuth(authRequest(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }), env, executionContext());
}

function deleteAccountRequest(token: string, body = JSON.stringify({ password: PASSWORD }), ip?: string): Request {
  const headers = new Headers(bearer(token));
  headers.set('Content-Type', 'application/json');
  if (ip) headers.set('CF-Connecting-IP', ip);
  return authRequest('/v1/account', { method: 'DELETE', headers, body });
}

function base64url(text: string): string {
  return btoa(text).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function signedJwt(secret: string, header: unknown, payload: unknown): Promise<string> {
  const head = base64url(JSON.stringify(header));
  const body = base64url(JSON.stringify(payload));
  const input = `${head}.${body}`;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(input));
  let binary = '';
  for (const byte of new Uint8Array(signature)) binary += String.fromCharCode(byte);
  return `${input}.${btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')}`;
}

describe('auth endpoints', () => {
  let setup: ReturnType<typeof makeEnv>;

  beforeEach(() => {
    setup = makeEnv();
  });

  it('registers with normalized email, random salt, PBKDF2 hash, and a usable JWT', async () => {
    const response = await postAuth(setup.env, '/v1/auth/register', { email: '  User@Example.Test ', password: PASSWORD });
    expect(response?.status).toBe(201);
    const body = await response!.json() as { userId: string; token: string };
    const row = setup.db.users.get(body.userId)!;
    expect(row.plan).toBe('free');
    expect(row.ai_addon).toBe(0);
    expect(row.subscription_status).toBe('active');
    expect(row.email).toBe('user@example.test');
    expect(row.password_salt).toMatch(/^[0-9a-f]{32}$/);
    expect(row.password_hash).toMatch(/^pbkdf2-sha256\$100000\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    const salt = Uint8Array.from(row.password_salt.match(/../g)!, (byte) => Number.parseInt(byte, 16));
    const passwordKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(PASSWORD), 'PBKDF2', false, ['deriveBits']);
    const expectedHash = new Uint8Array(await crypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: new Uint8Array(salt), iterations: 100_000 },
      passwordKey,
      256,
    ));
    expect(row.password_hash).toBe(`pbkdf2-sha256$100000$${row.password_salt}$${Array.from(expectedHash, (byte) => byte.toString(16).padStart(2, '0')).join('')}`);
    const payloadPart = body.token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const tokenPayload = JSON.parse(atob(payloadPart + '='.repeat((4 - payloadPart.length % 4) % 4))) as { iat: number; exp: number };
    expect(tokenPayload.exp - tokenPayload.iat).toBe(7 * 24 * 60 * 60);
    expect(await authenticate(authRequest('/v1/me', { headers: bearer(body.token) }), setup.env)).toEqual({ userId: body.userId });
    const profile = await handleAuth(authRequest('/v1/me', { headers: bearer(body.token) }), setup.env, executionContext());
    expect(await profile!.json()).toMatchObject({
      plan: 'free',
      usage: { bytesUsed: 0, quotaBytes: 5 * 1024 ** 3 },
      limits: { monthlySyncLimit: 1, syncsUsedThisMonth: 0, aiAddon: false, llmEnabled: false },
    });

    const duplicate = await postAuth(setup.env, '/v1/auth/register', { email: 'USER@example.test', password: PASSWORD });
    expect(duplicate?.status).toBe(400);
    expect(await duplicate!.json()).toEqual({ error: { code: 'invalid_request', message: 'unable to register account' } });
  });

  it('logs in and makes unknown-email and wrong-password failures indistinguishable', async () => {
    const registered = await registerUser(setup.env, 'login@example.test', PASSWORD);
    const correct = await postAuth(setup.env, '/v1/auth/login', { email: 'LOGIN@example.test', password: PASSWORD });
    expect(correct?.status).toBe(200);
    expect((await correct!.json() as { userId: string }).userId).toBe(registered.userId);

    const unknown = await postAuth(setup.env, '/v1/auth/login', { email: 'missing@example.test', password: PASSWORD }, { 'CF-Connecting-IP': '192.0.2.9' });
    const wrong = await postAuth(setup.env, '/v1/auth/login', { email: 'login@example.test', password: 'incorrect password' }, { 'CF-Connecting-IP': '192.0.2.9' });
    expect(unknown?.status).toBe(401);
    expect(wrong?.status).toBe(401);
    expect(await unknown!.json()).toEqual(await wrong!.json());
  });

  it('limits successful registrations per IP over a rolling 24 hours, including concurrent requests', async () => {
    const { binding, sqlite } = createSqliteD1();
    const env = { ...setup.env, DB: binding };
    const ip = { 'CF-Connecting-IP': '2001:db8::1' };
    const register = (name: string, headers = ip) =>
      postAuth(env, '/v1/auth/register', { email: `${name}@example.test`, password: PASSWORD }, headers);
    const start = Date.UTC(2027, 0, 1);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
    try {
      expect((await register('first'))?.status).toBe(201);
      expect((await register('first'))?.status).toBe(400);
      vi.setSystemTime(start + 16 * 60_000);
      expect((await postAuth(env, '/v1/auth/login', { email: 'first@example.test', password: PASSWORD }, ip))?.status).toBe(200);

      const concurrent = await Promise.all(Array.from({ length: 5 }, (_, index) => register(`candidate-${index}`)));
      expect(concurrent.map((response) => response?.status).sort()).toEqual([201, 201, 429, 429, 429]);
      const denied = concurrent.find((response) => response?.status === 429)!;
      expect(await denied.json()).toMatchObject({ error: { code: 'rate_limited' } });
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM users WHERE plan = 'free'").get()).toEqual({ count: 3 });
      expect((await register('another-ip', { 'CF-Connecting-IP': '2001:db8::1:2' }))?.status).toBe(201);

      vi.setSystemTime(start + 24 * 60 * 60_000 - 1_000);
      expect((await register('too-early'))?.status).toBe(429);
      vi.setSystemTime(start + 24 * 60 * 60_000);
      expect((await register('one-slot-reopened'))?.status).toBe(201);
      expect((await register('still-limited'))?.status).toBe(429);
    } finally {
      vi.useRealTimers();
      sqlite.close();
    }
  });

  it('limits after five failed attempts, resets on success, and starts a new window after expiry', async () => {
    await registerUser(setup.env, 'limit@example.test', PASSWORD);
    const headers = { 'CF-Connecting-IP': '203.0.113.14' };
    for (let i = 0; i < 5; i += 1) {
      const failure = await postAuth(setup.env, '/v1/auth/login', { email: 'limit@example.test', password: 'wrong password' }, headers);
      expect(failure?.status).toBe(401);
    }
    const sixth = await postAuth(setup.env, '/v1/auth/login', { email: 'limit@example.test', password: 'wrong password' }, headers);
    expect(sixth?.status).toBe(429);
    expect(setup.db.attempts.get('email:limit@example.test')?.count).toBe(5);
    const correctSixth = await postAuth(setup.env, '/v1/auth/login', { email: 'limit@example.test', password: PASSWORD }, headers);
    expect(correctSixth?.status).toBe(429);

    const differentIp = { 'CF-Connecting-IP': '203.0.113.15' };
    expect((await postAuth(setup.env, '/v1/auth/login', { email: 'limit@example.test', password: 'wrong password' }, differentIp))?.status).toBe(401);
    const success = await postAuth(setup.env, '/v1/auth/login', { email: 'limit@example.test', password: PASSWORD }, differentIp);
    expect(success?.status).toBe(200);
    const loginKeys = [...setup.db.attempts.keys()].filter((key) => !key.startsWith('register:'));
    expect(loginKeys).toHaveLength(4); // success resets only its pair counter

    const staleStartedAt = Math.floor(Date.now() / 1000) - 901;
    const key = JSON.stringify(['limit@example.test', '203.0.113.14']);
    setup.db.seedAttempt(key, 6, staleStartedAt);
    const newWindow = await postAuth(setup.env, '/v1/auth/login', { email: 'limit@example.test', password: 'wrong password' }, headers);
    expect(newWindow?.status).toBe(401);
    expect(setup.db.attempts.get(key)).toMatchObject({ count: 1 });
  });

  it('limits an email across IPs and an IP across emails', async () => {
    for (let index = 0; index < 10; index += 1) {
      const response = await postAuth(
        setup.env,
        '/v1/auth/login',
        { email: 'email-limit@example.test', password: 'wrong password' },
        { 'CF-Connecting-IP': `198.51.100.${index + 1}` },
      );
      expect(response?.status).toBe(401);
    }
    expect((await postAuth(
      setup.env,
      '/v1/auth/login',
      { email: 'email-limit@example.test', password: 'wrong password' },
      { 'CF-Connecting-IP': '198.51.100.50' },
    ))?.status).toBe(429);

    setup = makeEnv();
    for (let index = 0; index < 30; index += 1) {
      const response = await postAuth(
        setup.env,
        '/v1/auth/login',
        { email: `ip-limit-${index}@example.test`, password: 'wrong password' },
        { 'CF-Connecting-IP': '203.0.113.77' },
      );
      expect(response?.status).toBe(401);
    }
    expect((await postAuth(
      setup.env,
      '/v1/auth/login',
      { email: 'ip-limit-final@example.test', password: 'wrong password' },
      { 'CF-Connecting-IP': '203.0.113.77' },
    ))?.status).toBe(429);
  });

  it('accepts legacy raw hashes and upgrades them after a successful login', async () => {
    const user = setup.db.addUser({ email: 'legacy@example.test' });
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(PASSWORD), 'PBKDF2', false, ['deriveBits']);
    const hash = new Uint8Array(await crypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100_000 },
      key,
      256,
    ));
    user.password_salt = Array.from(salt, (byte) => byte.toString(16).padStart(2, '0')).join('');
    user.password_hash = Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');

    const response = await postAuth(setup.env, '/v1/auth/login', { email: user.email, password: PASSWORD });

    expect(response?.status).toBe(200);
    expect(user.password_hash).toMatch(/^pbkdf2-sha256\$100000\$/);
    expect(user.password_salt).toMatch(/^[0-9a-f]{32}$/);
  });

  it('rejects malformed auth input and returns null for unowned route/method pairs', async () => {
    const malformed = await postAuth(setup.env, '/v1/auth/register', { email: 'not-an-email', password: 'short' });
    expect(malformed?.status).toBe(400);
    expect(await handleAuth(authRequest('/v1/auth/login', { method: 'GET' }), setup.env, executionContext())).toBeNull();
    expect(await handleAuth(authRequest('/v1/nope'), setup.env, executionContext())).toBeNull();
  });

  it('returns the user profile and quota', async () => {
    const user = setup.db.addUser({ plan: 'plus', bytes_used: 1234, subscription_status: 'trialing' });
    setup.db.recordSync(user.id);
    const registeredToken = await signedJwt(setup.env.JWT_SECRET, { alg: 'HS256', typ: 'JWT' }, {
      sub: user.id,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const response = await handleAuth(authRequest('/v1/me', { headers: bearer(registeredToken) }), setup.env, executionContext());
    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual({
      userId: user.id,
      email: user.email,
      plan: 'plus',
      subscriptionStatus: 'trialing',
      usage: { bytesUsed: 1234, quotaBytes: TEST_PLAN_QUOTA_BYTES.plus },
      uploadOps: { used: 0, limit: 150_000, resetsAt: expect.stringMatching(/^\d{4}-\d{2}-01T00:00:00\.000Z$/) },
      manifestUploadOps: { used: 0, limit: 10_000, resetsAt: expect.stringMatching(/^\d{4}-\d{2}-01T00:00:00\.000Z$/) },
      billing: { portalAvailable: false },
      limits: { monthlySyncLimit: null, syncsUsedThisMonth: 1, aiAddon: false, llmEnabled: false },
    });

    user.plan = 'pro';
    user.ai_addon = 1;
    // llmEnabled additionally requires a paid-up billing period with granted AI budget.
    user.current_period_end = '2099-01-01T00:00:00.000Z';
    user.ai_budget_period_end = '2099-01-01T00:00:00.000Z';
    user.ai_budget_granted_microusd = AI_ADDON_MONTHLY_BUDGET_MICROUSD;
    const proProfile = await handleAuth(authRequest('/v1/me', { headers: bearer(registeredToken) }), setup.env, executionContext());
    expect(await proProfile!.json()).toMatchObject({
      usage: { quotaBytes: TEST_PLAN_QUOTA_BYTES.pro },
      limits: { monthlySyncLimit: null, syncsUsedThisMonth: 1, aiAddon: true, llmEnabled: true },
    });

    user.subscription_status = 'past_due';
    const pastDue = await handleAuth(authRequest('/v1/me', { headers: bearer(registeredToken) }), setup.env, executionContext());
    expect(await pastDue!.json()).toMatchObject({
      subscriptionStatus: 'past_due',
      limits: { monthlySyncLimit: null, syncsUsedThisMonth: 1, aiAddon: true, llmEnabled: false },
    });

    user.plan = null;
    user.ai_addon = 0;
    const noPlan = await handleAuth(authRequest('/v1/me', { headers: bearer(registeredToken) }), setup.env, executionContext());
    expect(await noPlan!.json()).toMatchObject({
      plan: null,
      usage: { quotaBytes: 0 },
      limits: { monthlySyncLimit: null, syncsUsedThisMonth: 0, aiAddon: false, llmEnabled: false },
    });
  });

  it('reports whether the billing portal is available from the linked Stripe customer', async () => {
    const { userId, token } = await registerUser(setup.env, 'portal-availability@example.test', PASSWORD);
    const user = setup.db.users.get(userId)!;
    const portalAvailable = async () => {
      const response = await handleAuth(authRequest('/v1/me', { headers: bearer(token) }), setup.env, executionContext());
      const body = await response!.json() as { billing?: { portalAvailable?: boolean } };
      return body.billing?.portalAvailable;
    };

    expect(await portalAvailable()).toBe(false);
    user.stripe_customer_id = 'cus_linked';
    expect(await portalAvailable()).toBe(true);
    user.stripe_customer_id = '';
    expect(await portalAvailable()).toBe(false);
  });

  it('blocks new uploads above the Free cap after cancellation and still lets the user download and delete', async () => {
    const { binding, sqlite } = createSqliteD1();
    const env = { ...setup.env, DB: binding };
    try {
      const { userId, token } = await registerUser(env, 'return-to-free@example.test', PASSWORD);
      const bytes = 6 * 1024 ** 3;
      const objectKey = 'existing.enc';
      const bucketKey = `u/${userId}/${objectKey}`;
      sqlite.prepare("UPDATE users SET plan = 'pro', ai_addon = 1, stripe_subscription_id = 'sub_ended', bytes_used = ? WHERE id = ?")
        .run(bytes, userId);
      sqlite.prepare('INSERT INTO object_usage (user_id, object_key, size, updated_at) VALUES (?, ?, ?, ?)')
        .run(userId, objectKey, bytes, '2026-12-01');
      setup.bucket.objects.set(bucketKey, { size: bytes });

      await createSubscriptionStore(env).applyStripeSubscription(userId, 'sub_ended', {
        status: 'canceled', aiAddon: true, currentPeriodEnd: null, stripeCustomerId: null,
      }, 'sub_ended');
      const profile = await handleAuth(authRequest('/v1/me', { headers: bearer(token) }), env, executionContext());
      expect(await profile!.json()).toMatchObject({
        plan: 'free', subscriptionStatus: 'active', limits: { aiAddon: false, llmEnabled: false },
      });
      const storage = (path: string, body: unknown) => handleStorage(authRequest(`/v1/storage/${path}`, {
        method: 'POST',
        headers: { ...bearer(token), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }), env, executionContext());
      const upload = await storage('upload-urls', { objects: [{ objectKey: 'new.enc', size: 1 }] });
      expect(upload?.status).toBe(413);
      expect(await upload!.json()).toMatchObject({ error: { code: 'quota_exceeded' } });
      expect(setup.bucket.objects.has(bucketKey)).toBe(true);
      const download = await storage('download-urls', { objectKeys: [objectKey] });
      expect(download?.status).toBe(200);
      expect(await download!.json()).toMatchObject({ urls: [{ objectKey, url: expect.any(String) }] });
      const deletion = await storage('commit', { uploaded: [], deleted: [objectKey] });
      expect(deletion?.status).toBe(200);
      expect(await deletion!.json()).toMatchObject({ usage: { bytesUsed: 0, quotaBytes: 5 * 1024 ** 3 } });
      expect(setup.bucket.objects.has(bucketKey)).toBe(false);
    } finally {
      sqlite.close();
    }
  });

  it('strictly validates JWT signature, expiry, algorithm, claims, and revocation', async () => {
    const user = setup.db.addUser();
    const now = Math.floor(Date.now() / 1000);
    const good = await signedJwt(setup.env.JWT_SECRET, { alg: 'HS256', typ: 'JWT' }, { sub: user.id, iat: now, exp: now + 3600 });
    const request = (token: string) => authRequest('/v1/me', { headers: bearer(token) });
    expect(await authenticate(request(good), setup.env)).toEqual({ userId: user.id });

    const [header, , signature] = good.split('.');
    const tampered = `${header}.${base64url(JSON.stringify({ sub: user.id, iat: now, exp: now + 3700 }))}.${signature}`;
    expect(await authenticate(request(tampered), setup.env)).toBeNull();

    const expired = await signedJwt(setup.env.JWT_SECRET, { alg: 'HS256', typ: 'JWT' }, { sub: user.id, iat: now - 7200, exp: now - 3600 });
    expect(await authenticate(request(expired), setup.env)).toBeNull();
    const oldLifetime = await signedJwt(setup.env.JWT_SECRET, { alg: 'HS256' }, { sub: user.id, iat: now, exp: now + 30 * 24 * 60 * 60 });
    expect(await authenticate(request(oldLifetime), setup.env)).toBeNull();
    const unsigned = `${base64url(JSON.stringify({ alg: 'none' }))}.${base64url(JSON.stringify({ sub: user.id, iat: now, exp: now + 3600 }))}.`;
    expect(await authenticate(request(unsigned), setup.env)).toBeNull();
    const wrongAlgorithm = await signedJwt(setup.env.JWT_SECRET, { alg: 'HS512', typ: 'JWT' }, { sub: user.id, iat: now, exp: now + 3600 });
    expect(await authenticate(request(wrongAlgorithm), setup.env)).toBeNull();
    const missingClaims = await signedJwt(setup.env.JWT_SECRET, { alg: 'HS256' }, { sub: user.id, exp: now + 3600 });
    expect(await authenticate(request(missingClaims), setup.env)).toBeNull();

    user.tokens_valid_after = now + 0.5;
    expect(await authenticate(request(good), setup.env)).toEqual({ userId: user.id });
    user.tokens_valid_after = now + 1;
    expect(await authenticate(request(good), setup.env)).toBeNull();
    user.tokens_valid_after = now;
    expect(await authenticate(request(good), setup.env)).toEqual({ userId: user.id });

    setup.db.users.delete(user.id);
    expect(await authenticate(request(good), setup.env)).toBeNull();
  });

  it('requires a valid password body before changing account or storage state', async () => {
    const { userId, token } = await registerUser(setup.env, 'reauth@example.test', PASSWORD);
    const cancelStripeSubscriptions = vi.fn();
    const handler = createAuthHandler({ cancelStripeSubscriptions });
    const noBody = authRequest('/v1/account', { method: 'DELETE', headers: bearer(token) });
    const malformed = ['{', '{}', '{"password":7}', '{"password":"short"}', JSON.stringify({ password: 'incorrect fixture password' })];
    for (const request of [noBody, ...malformed.map((body) => deleteAccountRequest(token, body))]) {
      const response = await handler(request, setup.env, executionContext());
      expect(response?.status).toBe(401);
      expect(await response!.json()).toEqual({ error: { code: 'unauthorized', message: 'unauthorized' } });
    }
    expect(setup.db.users.get(userId)).toMatchObject({ deletion_started_at: null, tokens_valid_after: null });
    expect(cancelStripeSubscriptions).not.toHaveBeenCalled();
    expect(setup.bucket.listPrefixes).toHaveLength(0);
  });

  it('shares deletion password failures and all three limits with login', async () => {
    const email = 'delete-limit@example.test';
    const ip = '192.0.2.44';
    const { token } = await registerUser(setup.env, email, PASSWORD);
    const handler = createAuthHandler();
    const wrong = JSON.stringify({ password: 'incorrect fixture password' });
    const now = Math.floor(Date.now() / 1000);
    const pair = JSON.stringify([email, ip]);
    for (let i = 0; i < 5; i += 1) {
      expect((await handler(deleteAccountRequest(token, wrong, ip), setup.env, executionContext()))?.status).toBe(401);
    }
    for (const key of [pair, `email:${email}`, `ip:${ip}`]) {
      expect(setup.db.attempts.get(key)?.count).toBe(5);
    }
    expect((await handler(deleteAccountRequest(token, wrong, ip), setup.env, executionContext()))?.status).toBe(429);
    expect((await postAuth(setup.env, '/v1/auth/login', { email, password: PASSWORD }, { 'CF-Connecting-IP': ip }))?.status).toBe(429);

    setup.db.seedAttempt(`email:${email}`, 10, now);
    expect((await handler(deleteAccountRequest(token, wrong, '192.0.2.45'), setup.env, executionContext()))?.status).toBe(429);
    setup.db.attempts.delete(`email:${email}`);
    setup.db.attempts.delete(pair);
    setup.db.seedAttempt(`ip:${ip}`, 30, now);
    expect((await handler(deleteAccountRequest(token, wrong, ip), setup.env, executionContext()))?.status).toBe(429);
  });

  it('reserves deletion attempts before PBKDF2 under concurrent requests', async () => {
    const { token } = await registerUser(setup.env, 'parallel-deletion@example.test', PASSWORD);
    const handler = createAuthHandler();
    const wrong = JSON.stringify({ password: 'incorrect fixture password' });
    const deriveBits = vi.spyOn(crypto.subtle, 'deriveBits');
    try {
      const responses = await Promise.all(Array.from({ length: 12 }, () =>
        handler(deleteAccountRequest(token, wrong, '192.0.2.51'), setup.env, executionContext()),
      ));
      expect(responses.filter((response) => response?.status === 401)).toHaveLength(5);
      expect(responses.filter((response) => response?.status === 429)).toHaveLength(7);
      expect(deriveBits).toHaveBeenCalledTimes(5);
    } finally {
      deriveBits.mockRestore();
    }
  });

  it('runs dummy PBKDF2 for invalid stored hashes and missing accounts', async () => {
    const { userId, token } = await registerUser(setup.env, 'dummy@example.test', PASSWORD);
    setup.db.users.get(userId)!.password_hash = 'invalid simulated hash';
    const handler = createAuthHandler();
    const deriveBits = vi.spyOn(crypto.subtle, 'deriveBits');
    try {
      const invalidHash = await handler(deleteAccountRequest(token), setup.env, executionContext());
      setup.db.users.delete(userId);
      const missingUser = await handler(deleteAccountRequest(token), setup.env, executionContext());
      expect(invalidHash?.status).toBe(401);
      expect(missingUser?.status).toBe(401);
      expect(await invalidHash!.json()).toEqual(await missingUser!.json());
      expect(deriveBits).toHaveBeenCalledTimes(2);
      for (const [params] of deriveBits.mock.calls) {
        expect(params).toMatchObject({ name: 'PBKDF2', iterations: 100_000 });
      }
    } finally {
      deriveBits.mockRestore();
    }
  });

  it('deletes every own R2 page and account row while preserving another tenant', async () => {
    const { userId, token } = await registerUser(setup.env, 'delete@example.test', PASSWORD);
    const own = setup.db.users.get(userId)!;
    const other = setup.db.addUser({ email: 'other@example.test' });
    for (let i = 0; i < 1001; i += 1) setup.bucket.objects.set(`u/${own.id}/key_${i}`, { size: i });
    setup.bucket.objects.set(`u/${other.id}/keep`, { size: 10 });
    const pending = await setup.bucket.createMultipartUpload(`u/${own.id}/pending.enc`);
    setup.db.multipartUploads.set(pending.uploadId, {
      upload_id: pending.uploadId,
      user_id: own.id,
      object_key: 'pending.enc',
      size: 12,
      part_size: 4,
      part_count: 3,
      status: 'pending',
      created_at: new Date().toISOString(),
    });

    const ownEmailPairKey = JSON.stringify([own.email, '192.0.2.99']);
    setup.db.seedAttempt(ownEmailPairKey, 2, Math.floor(Date.now() / 1000));
    setup.db.attempts.set(`email:${own.email}`, { count: 2, window_started_at: Math.floor(Date.now() / 1000) });
    seedLlmUsage(setup.db, own.id, '2026-11');
    seedLlmUsage(setup.db, own.id, '2026-12');
    const otherUsageKey = seedLlmUsage(setup.db, other.id, '2026-12');
    setup.db.llmCache.add(`u:${own.id}:deadbeef`);
    setup.db.llmCache.add(`u:${other.id}:deadbeef`);

    const response = await handleAuth(deleteAccountRequest(token), setup.env, executionContext());
    expect(response?.status).toBe(204);
    const me = await handleAuth(authRequest('/v1/me', { headers: bearer(token) }), setup.env, executionContext());
    expect(me?.status).toBe(401);
    expect(setup.db.users.has(own.id)).toBe(false);
    expect(setup.db.users.has(other.id)).toBe(true);
    expect(setup.bucket.deletes).toHaveLength(1001);
    expect(setup.bucket.deletes.every((key) => key.startsWith(`u/${own.id}/`))).toBe(true);
    expect(setup.bucket.objects.has(`u/${other.id}/keep`)).toBe(true);
    expect(setup.bucket.listPrefixes).toEqual([`u/${own.id}/`, `u/${own.id}/`]);
    expect(setup.bucket.abortedUploadIds).toEqual([pending.uploadId]);
    expect(setup.db.multipartUploads.size).toBe(0);
    expect([...setup.db.llmUsage.keys()]).toEqual([otherUsageKey]);
    expect([...setup.db.llmCache]).toEqual([`u:${other.id}:deadbeef`]);
    expect(setup.db.attempts.has(ownEmailPairKey)).toBe(false);
    expect(setup.db.attempts.has(`email:${own.email}`)).toBe(false);
  }, 15_000);

  it('cancels Stripe before account deletion and preserves all data if cancellation fails', async () => {
    const { userId, token } = await registerUser(setup.env, 'stripe@example.test', PASSWORD);
    const own = setup.db.users.get(userId)!;
    setup.bucket.objects.set(`u/${own.id}/keep`, { size: 7 });
    seedLlmUsage(setup.db, own.id, '2026-12');

    let cancellationCalled = false;
    const successfulHandler = createAuthHandler({
      cancelStripeSubscriptions: async (userId) => {
        expect(userId).toBe(own.id);
        cancellationCalled = true;
        expect(setup.bucket.objects.has(`u/${own.id}/keep`)).toBe(true);
      },
    });
    const deleted = await successfulHandler(
      deleteAccountRequest(token),
      setup.env,
      executionContext(),
    );
    expect(deleted?.status).toBe(204);
    expect(cancellationCalled).toBe(true);

    const registered = await registerUser(setup.env, 'preserve@example.test', PASSWORD);
    const preserved = setup.db.users.get(registered.userId)!;
    const preservedToken = registered.token;
    setup.bucket.objects.set(`u/${preserved.id}/keep`, { size: 9 });
    const preservedUsageKey = seedLlmUsage(setup.db, preserved.id, '2026-12');
    const ip = '192.0.2.53';
    const pair = JSON.stringify([preserved.email, ip]);
    setup.db.seedAttempt(pair, 1, Math.floor(Date.now() / 1000));
    const failingHandler = createAuthHandler({ cancelStripeSubscriptions: async () => { throw new Error('Stripe unavailable'); } });
    const failed = await failingHandler(
      deleteAccountRequest(preservedToken, undefined, ip),
      setup.env,
      executionContext(),
    );
    expect(failed?.status).toBe(502);
    expect(setup.db.users.has(preserved.id)).toBe(true);
    expect(preserved.deletion_started_at).not.toBeNull();
    expect(preserved.tokens_valid_after).toBe(Math.floor(Date.parse(preserved.deletion_started_at!) / 1000) + 1);
    expect(setup.db.attempts.has(pair)).toBe(false);
    expect(setup.db.llmUsage.has(preservedUsageKey)).toBe(true);
    expect(setup.bucket.objects.has(`u/${preserved.id}/keep`)).toBe(true);
    expect(setup.bucket.listPrefixes).not.toContain(`u/${preserved.id}/`);
    const oldMe = await handleAuth(authRequest('/v1/me', { headers: bearer(preservedToken) }), setup.env, executionContext());
    expect(oldMe?.status).toBe(401);
    const login = await postAuth(setup.env, '/v1/auth/login', { email: preserved.email, password: PASSWORD });
    expect(login?.status).toBe(200);
    const { token: retryToken } = await login!.json() as { token: string };
    const retry = createAuthHandler({ cancelStripeSubscriptions: async () => {} });
    expect((await retry(deleteAccountRequest(retryToken), setup.env, executionContext()))?.status).toBe(204);
  });

  it('preserves a linked account when the Stripe secret is missing', async () => {
    const { userId, token } = await registerUser(setup.env, 'linked-stripe@example.test', PASSWORD);
    const user = setup.db.users.get(userId)!;
    user.stripe_customer_id = 'cus_linked';
    setup.env.STRIPE_SECRET_KEY = '';
    const key = `u/${userId}/keep`;
    setup.bucket.objects.set(key, { size: 7 });
    const handler = createAuthHandler({ cancelStripeSubscriptions: cancelStripeSubscriptionsForAccount });

    expect((await handler(deleteAccountRequest(token), setup.env, executionContext()))?.status).toBe(502);
    expect(setup.db.users.has(userId)).toBe(true);
    expect(user.deletion_started_at).not.toBeNull();
    expect(setup.bucket.objects.has(key)).toBe(true);
  });

  it('retries account deletion after a crashed Checkout lease expires', async () => {
    const { userId, token } = await registerUser(setup.env, 'leased-checkout@example.test', PASSWORD);
    const lease = { user_id: userId, expires_at: Date.now() + 60_000 };
    setup.db.checkoutLeases.set('checkout-crash', lease);
    const key = `u/${userId}/keep`;
    setup.bucket.objects.set(key, { size: 7 });
    const handler = createAuthHandler({ cancelStripeSubscriptions: cancelStripeSubscriptionsForAccount });

    expect((await handler(deleteAccountRequest(token), setup.env, executionContext()))?.status).toBe(502);
    expect(setup.bucket.objects.has(key)).toBe(true);
    expect(setup.db.users.get(userId)?.deletion_started_at).not.toBeNull();

    lease.expires_at = Date.now();
    const login = await postAuth(setup.env, '/v1/auth/login', { email: 'leased-checkout@example.test', password: PASSWORD });
    expect(login?.status).toBe(200);
    const { token: retryToken } = await login!.json() as { token: string };
    expect((await handler(deleteAccountRequest(retryToken), setup.env, executionContext()))?.status).toBe(204);
    expect(setup.db.checkoutLeases.size).toBe(0);
    expect(setup.bucket.objects.has(key)).toBe(false);
  });

  it('preserves the account and multipart record when R2 abort fails during deletion', async () => {
    const { userId, token } = await registerUser(setup.env, 'abort@example.test', PASSWORD);
    const own = setup.db.users.get(userId)!;
    const pending = await setup.bucket.createMultipartUpload(`u/${own.id}/pending.enc`);
    setup.db.multipartUploads.set(pending.uploadId, {
      upload_id: pending.uploadId,
      user_id: own.id,
      object_key: 'pending.enc',
      size: 12,
      part_size: 4,
      part_count: 3,
      status: 'pending',
      created_at: new Date().toISOString(),
    });
    setup.bucket.abortFailures.add(pending.uploadId);

    const response = await handleAuth(deleteAccountRequest(token), setup.env, executionContext());
    expect(response?.status).toBe(500);
    expect(await response!.json()).toMatchObject({ error: { code: 'internal', message: 'internal error' } });
    expect(setup.db.users.has(own.id)).toBe(true);
    expect(setup.db.multipartUploads.get(pending.uploadId)?.status).toBe('pending');
    expect(setup.bucket.listPrefixes).toHaveLength(0);
  });

  it('implements SubscriptionStore get, lookup, partial whitelisted update, and email lookup', async () => {
    const user = setup.db.addUser({
      plan: 'plus',
      stripe_customer_id: 'cus_test',
      current_period_end: null,
      subscription_status: 'past_due',
    });
    const store = createSubscriptionStore(setup.env);
    expect(await store.get(user.id)).toEqual({
      userId: user.id,
      plan: 'plus',
      aiAddon: false,
      status: 'past_due',
      stripeCustomerId: 'cus_test',
      currentPeriodEnd: null,
      stripeSubscriptionId: null,
      aiBudgetPeriodEnd: null,
      aiBudgetGrantedMicroUsd: 0,
    });
    expect(await store.findByStripeCustomerId('cus_test')).toMatchObject({ userId: user.id });
    expect(await store.findByStripeCustomerId('missing')).toBeNull();
    expect(await store.getEmail(user.id)).toBe(user.email);

    await store.update(user.id, {
      plan: 'pro',
      aiAddon: true,
      status: 'active',
      stripeCustomerId: 'cus_updated',
      currentPeriodEnd: '2027-01-01T00:00:00.000Z',
      userId: 'forbidden' as never,
    } as never);
    expect(await store.get(user.id)).toEqual({
      userId: user.id,
      plan: 'pro',
      aiAddon: true,
      status: 'active',
      stripeCustomerId: 'cus_updated',
      currentPeriodEnd: '2027-01-01T00:00:00.000Z',
      stripeSubscriptionId: null,
      aiBudgetPeriodEnd: null,
      aiBudgetGrantedMicroUsd: 0,
    });
    expect(setup.db.executed.at(-1)?.sql).toContain('current_period_end');
    expect(setup.db.executed.at(-1)?.values.at(-1)).toBe(user.id);
    await expect(store.update('missing-user', { plan: 'plus' })).rejects.toThrow('user does not exist');
  });

  it.each(['SQLite', 'fake D1'])('guards the add-on with the same subscription ID as the plan and status in %s', async (db) => {
    const local = db === 'SQLite' ? createSqliteD1() : null;
    const env = { ...setup.env, DB: local?.binding ?? setup.env.DB };
    try {
      const { userId, token } = await registerUser(env, 'addon@example.test', PASSWORD);
      const store = createSubscriptionStore(env);
      // Subscription state alone must not grant the AI budget; it is granted only from paid invoices.
      const state = { status: 'active', stripeCustomerId: 'cus_current', currentPeriodEnd: '2099-01-01T00:00:00.000Z' } as const;
      expect(await store.applyStripeSubscription(userId, 'sub_current', {
        ...state, plan: 'plus', aiAddon: true,
      }, null)).toBe(true);
      const profile = await handleAuth(authRequest('/v1/me', { headers: bearer(token) }), env, executionContext());
      expect(await profile!.json()).toMatchObject({ plan: 'plus', limits: { aiAddon: true, llmEnabled: false } });

      expect(await store.applyStripeSubscription(userId, 'sub_old', {
        ...state, plan: 'pro', status: 'past_due', aiAddon: false,
      }, 'sub_old')).toBe(false);
      expect(await store.findByStripeCustomerId('cus_current')).toMatchObject({
        plan: 'plus', status: 'active', stripeSubscriptionId: 'sub_current', aiAddon: true,
      });

      expect(await store.applyStripeSubscription(userId, 'sub_current', {
        ...state, status: 'trialing',
      }, 'sub_current')).toBe(true);
      expect(await store.get(userId)).toMatchObject({ plan: 'plus', status: 'trialing', aiAddon: true });
      await store.update(userId, { aiAddon: false });
      expect(await store.get(userId)).toMatchObject({ plan: 'plus', status: 'trialing', aiAddon: false });
    } finally {
      local?.sqlite.close();
    }
  });
});
