import { beforeEach, describe, expect, it, vi } from 'vitest';
import { authenticate, createAuthHandler, createSubscriptionStore, handleAuth } from '../../src/auth/index.js';
import {
  bearer,
  executionContext,
  makeEnv,
  registerUser,
  TEST_PLAN_QUOTA_BYTES,
} from './helpers.js';

vi.mock('r2-vault-contracts', () => ({
  PLAN_QUOTA_BYTES: {
    basic: 100 * 1024 ** 3,
    plus: 500 * 1024 ** 3,
    pro: 2 * 1024 ** 4,
  },
}));

const PASSWORD = 'correct horse battery';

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
    expect(tokenPayload.exp - tokenPayload.iat).toBe(30 * 24 * 60 * 60);
    expect(await authenticate(authRequest('/v1/me', { headers: bearer(body.token) }), setup.env)).toEqual({ userId: body.userId });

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

  it('limits after five failed attempts, resets on success, and starts a new window after expiry', async () => {
    await registerUser(setup.env, 'limit@example.test', PASSWORD);
    const headers = { 'CF-Connecting-IP': '203.0.113.14' };
    for (let i = 0; i < 5; i += 1) {
      const failure = await postAuth(setup.env, '/v1/auth/login', { email: 'limit@example.test', password: 'wrong password' }, headers);
      expect(failure?.status).toBe(401);
    }
    const sixth = await postAuth(setup.env, '/v1/auth/login', { email: 'limit@example.test', password: 'wrong password' }, headers);
    expect(sixth?.status).toBe(429);
    expect(setup.db.attempts.values().next().value?.count).toBe(5);
    const correctSixth = await postAuth(setup.env, '/v1/auth/login', { email: 'limit@example.test', password: PASSWORD }, headers);
    expect(correctSixth?.status).toBe(429);

    const differentIp = { 'CF-Connecting-IP': '203.0.113.15' };
    expect((await postAuth(setup.env, '/v1/auth/login', { email: 'limit@example.test', password: 'wrong password' }, differentIp))?.status).toBe(401);
    const success = await postAuth(setup.env, '/v1/auth/login', { email: 'limit@example.test', password: PASSWORD }, differentIp);
    expect(success?.status).toBe(200);
    expect(setup.db.attempts.size).toBe(4); // email and IP counters remain; success resets only its pair counter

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
    });

    user.plan = null;
    const noPlan = await handleAuth(authRequest('/v1/me', { headers: bearer(registeredToken) }), setup.env, executionContext());
    expect((await noPlan!.json() as { usage: { quotaBytes: number } }).usage.quotaBytes).toBe(0);
  });

  it('strictly validates JWT signature, expiry, algorithm, and claims while leaving account state to handlers', async () => {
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
    const unsigned = `${base64url(JSON.stringify({ alg: 'none' }))}.${base64url(JSON.stringify({ sub: user.id, iat: now, exp: now + 3600 }))}.`;
    expect(await authenticate(request(unsigned), setup.env)).toBeNull();
    const wrongAlgorithm = await signedJwt(setup.env.JWT_SECRET, { alg: 'HS512', typ: 'JWT' }, { sub: user.id, iat: now, exp: now + 3600 });
    expect(await authenticate(request(wrongAlgorithm), setup.env)).toBeNull();
    const missingClaims = await signedJwt(setup.env.JWT_SECRET, { alg: 'HS256' }, { sub: user.id, exp: now + 3600 });
    expect(await authenticate(request(missingClaims), setup.env)).toBeNull();

    setup.db.users.delete(user.id);
    expect(await authenticate(request(good), setup.env)).toEqual({ userId: user.id });
  });

  it('deletes every own R2 page and account row while preserving another tenant', async () => {
    const own = setup.db.addUser();
    const other = setup.db.addUser({ email: 'other@example.test' });
    const token = await signedJwt(setup.env.JWT_SECRET, { alg: 'HS256' }, {
      sub: own.id,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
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
    setup.db.llmUsage.set(own.id, { month_count: 3, monthly_input_chars: 100 });
    setup.db.llmUsage.set(other.id, { month_count: 1, monthly_input_chars: 20 });
    setup.db.llmCache.add(`u:${own.id}:deadbeef`);
    setup.db.llmCache.add(`u:${other.id}:deadbeef`);

    const response = await handleAuth(authRequest('/v1/account', { method: 'DELETE', headers: bearer(token) }), setup.env, executionContext());
    expect(response?.status).toBe(204);
    expect(setup.db.users.has(own.id)).toBe(false);
    expect(setup.db.users.has(other.id)).toBe(true);
    expect(setup.bucket.deletes).toHaveLength(1001);
    expect(setup.bucket.deletes.every((key) => key.startsWith(`u/${own.id}/`))).toBe(true);
    expect(setup.bucket.objects.has(`u/${other.id}/keep`)).toBe(true);
    expect(setup.bucket.listPrefixes).toEqual([`u/${own.id}/`, `u/${own.id}/`]);
    expect(setup.bucket.abortedUploadIds).toEqual([pending.uploadId]);
    expect(setup.db.multipartUploads.size).toBe(0);
    expect(setup.db.llmUsage.has(own.id)).toBe(false);
    expect(setup.db.llmUsage.has(other.id)).toBe(true);
    expect([...setup.db.llmCache]).toEqual([`u:${other.id}:deadbeef`]);
    expect(setup.db.attempts.has(ownEmailPairKey)).toBe(false);
    expect(setup.db.attempts.has(`email:${own.email}`)).toBe(false);
  });

  it('cancels Stripe before account deletion and preserves all data if cancellation fails', async () => {
    const own = setup.db.addUser();
    const token = await signedJwt(setup.env.JWT_SECRET, { alg: 'HS256' }, {
      sub: own.id,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    setup.bucket.objects.set(`u/${own.id}/keep`, { size: 7 });
    setup.db.llmUsage.set(own.id, { month_count: 1, monthly_input_chars: 10 });

    let cancellationCalled = false;
    const successfulHandler = createAuthHandler({
      cancelStripeSubscriptions: async (userId) => {
        expect(userId).toBe(own.id);
        cancellationCalled = true;
        expect(setup.bucket.objects.has(`u/${own.id}/keep`)).toBe(true);
      },
    });
    const deleted = await successfulHandler(
      authRequest('/v1/account', { method: 'DELETE', headers: bearer(token) }),
      setup.env,
      executionContext(),
    );
    expect(deleted?.status).toBe(204);
    expect(cancellationCalled).toBe(true);

    const preserved = setup.db.addUser({ email: 'preserve@example.test' });
    const preservedToken = await signedJwt(setup.env.JWT_SECRET, { alg: 'HS256' }, {
      sub: preserved.id,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    setup.bucket.objects.set(`u/${preserved.id}/keep`, { size: 9 });
    setup.db.llmUsage.set(preserved.id, { month_count: 2, monthly_input_chars: 20 });
    const failingHandler = createAuthHandler({ cancelStripeSubscriptions: async () => { throw new Error('Stripe unavailable'); } });
    const failed = await failingHandler(
      authRequest('/v1/account', { method: 'DELETE', headers: bearer(preservedToken) }),
      setup.env,
      executionContext(),
    );
    expect(failed?.status).toBe(502);
    expect(setup.db.users.has(preserved.id)).toBe(true);
    expect(preserved.deletion_started_at).not.toBeNull();
    expect(setup.db.llmUsage.has(preserved.id)).toBe(true);
    expect(setup.bucket.objects.has(`u/${preserved.id}/keep`)).toBe(true);
    expect(setup.bucket.listPrefixes).not.toContain(`u/${preserved.id}/`);
  });

  it('preserves the account and multipart record when R2 abort fails during deletion', async () => {
    const own = setup.db.addUser();
    const token = await signedJwt(setup.env.JWT_SECRET, { alg: 'HS256' }, {
      sub: own.id,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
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

    const response = await handleAuth(authRequest('/v1/account', { method: 'DELETE', headers: bearer(token) }), setup.env, executionContext());
    expect(response?.status).toBe(500);
    expect(await response!.json()).toMatchObject({ error: { code: 'internal', message: 'internal error' } });
    expect(setup.db.users.has(own.id)).toBe(true);
    expect(setup.db.multipartUploads.get(pending.uploadId)?.status).toBe('pending');
    expect(setup.bucket.listPrefixes).toHaveLength(0);
  });

  it('implements SubscriptionStore get, lookup, partial whitelisted update, and email lookup', async () => {
    const user = setup.db.addUser({
      plan: 'basic',
      stripe_customer_id: 'cus_test',
      current_period_end: null,
      subscription_status: 'past_due',
    });
    const store = createSubscriptionStore(setup.env);
    expect(await store.get(user.id)).toEqual({
      userId: user.id,
      plan: 'basic',
      status: 'past_due',
      stripeCustomerId: 'cus_test',
      currentPeriodEnd: null,
    });
    expect(await store.findByStripeCustomerId('cus_test')).toMatchObject({ userId: user.id });
    expect(await store.findByStripeCustomerId('missing')).toBeNull();
    expect(await store.getEmail(user.id)).toBe(user.email);

    await store.update(user.id, {
      plan: 'pro',
      status: 'active',
      stripeCustomerId: 'cus_updated',
      currentPeriodEnd: '2027-01-01T00:00:00.000Z',
      userId: 'forbidden' as never,
    } as never);
    expect(await store.get(user.id)).toEqual({
      userId: user.id,
      plan: 'pro',
      status: 'active',
      stripeCustomerId: 'cus_updated',
      currentPeriodEnd: '2027-01-01T00:00:00.000Z',
    });
    expect(setup.db.executed.at(-1)?.sql).toContain('current_period_end');
    expect(setup.db.executed.at(-1)?.values.at(-1)).toBe(user.id);
    await expect(store.update('missing-user', { plan: 'plus' })).rejects.toThrow('user does not exist');
  });
});
