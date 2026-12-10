import { PLAN_QUOTA_BYTES } from 'r2-vault-contracts';
import type { AuthedUser, PlanId, SubscriptionRecord, SubscriptionStore } from 'r2-vault-contracts';
import type { Env } from '../env.js';

const PBKDF2_ITERATIONS = 100_000;
const PASSWORD_BYTES = 32;
const SALT_BYTES = 16;
const JWT_TTL_SECONDS = 30 * 24 * 60 * 60;
const LOGIN_WINDOW_SECONDS = 15 * 60;
const MAX_LOGIN_FAILURES = 5;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL_PATTERN = /^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+$/i;
const encoder = new TextEncoder();
const DUMMY_SALT = new Uint8Array(SALT_BYTES);
const DUMMY_HASH = new Uint8Array(PASSWORD_BYTES);

type AuthErrorCode = 'invalid_request' | 'unauthorized' | 'rate_limited' | 'not_found' | 'internal';

class AuthError extends Error {
  constructor(
    readonly status: number,
    readonly code: AuthErrorCode,
    message: string,
  ) {
    super(message);
  }
}

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  password_salt: string;
  created_at: string;
  plan: PlanId | null;
  subscription_status: 'none' | 'trialing' | 'active' | 'past_due' | 'canceled';
  stripe_customer_id: string | null;
  current_period_end: string | null;
  bytes_used: number;
}

interface JwtPayload {
  sub: string;
  iat: number;
  exp: number;
}

interface PendingMultipartUploadRow {
  upload_id: string;
  object_key: string;
}

function isMissingR2MultipartUpload(error: unknown): boolean {
  return error instanceof Error && (error.message.includes('10024') || error.message.includes('NoSuchUpload'));
}

function jsonError(status: number, code: AuthErrorCode, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}

function errorResponse(error: unknown): Response {
  if (error instanceof AuthError) {
    return jsonError(error.status, error.code, error.message);
  }
  return jsonError(500, 'internal', 'internal error');
}

async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    throw new AuthError(400, 'invalid_request', 'invalid request');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidEmail(email: string): boolean {
  if (!EMAIL_PATTERN.test(email)) return false;
  const localPart = email.slice(0, email.indexOf('@'));
  return localPart.length <= 64 && !localPart.startsWith('.') && !localPart.endsWith('.') && !localPart.includes('..');
}

function normalizeAuthBody(value: unknown): { email: string; password: string } {
  if (!isRecord(value) || typeof value.email !== 'string' || typeof value.password !== 'string') {
    throw new AuthError(400, 'invalid_request', 'invalid request');
  }

  const email = value.email.trim().toLowerCase();
  const password = value.password;
  if (
    email.length < 3 ||
    email.length > 254 ||
    !isValidEmail(email) ||
    password.length < 10 ||
    password.length > 1024
  ) {
    throw new AuthError(400, 'invalid_request', 'invalid request');
  }
  return { email, password };
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function fromHex(value: string): Uint8Array | null {
  if (!/^(?:[0-9a-f]{2})+$/i.test(value)) return null;
  const bytes = new Uint8Array(value.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function hashPassword(password: string, salt: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: ownedBuffer(salt), iterations: PBKDF2_ITERATIONS },
    key,
    PASSWORD_BYTES * 8,
  );
  return new Uint8Array(bits);
}

function ownedBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    difference |= (left[i % (left.length || 1)] ?? 0) ^ (right[i % (right.length || 1)] ?? 0);
  }
  return difference === 0;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64UrlDecode(value: string): Uint8Array | null {
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) return null;
  try {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
    const binary = atob(base64);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    if (base64UrlEncode(bytes) !== value) return null;
    return bytes;
  } catch {
    return null;
  }
}

async function hmacKey(secret: string, usages: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, usages);
}

async function issueToken(userId: string, secret: string): Promise<string> {
  if (!secret) throw new Error('JWT secret is not configured');
  const iat = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payload: JwtPayload = { sub: userId, iat, exp: iat + JWT_TTL_SECONDS };
  const body = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const signingInput = `${header}.${body}`;
  const signature = await crypto.subtle.sign('HMAC', await hmacKey(secret, ['sign']), encoder.encode(signingInput));
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

async function authenticateToken(token: string, env: Env): Promise<AuthedUser | null> {
  if (!env.JWT_SECRET || token.length > 8192) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const headerBytes = base64UrlDecode(parts[0]);
  const payloadBytes = base64UrlDecode(parts[1]);
  const signature = base64UrlDecode(parts[2]);
  if (!headerBytes || !payloadBytes || !signature || signature.length !== 32) return null;

  let header: unknown;
  let payload: unknown;
  try {
    header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(headerBytes));
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payloadBytes));
  } catch {
    return null;
  }
  if (!isRecord(header) || header.alg !== 'HS256' || (header.typ !== undefined && header.typ !== 'JWT')) return null;
  if (!isRecord(payload)) return null;

  const { sub, iat, exp } = payload;
  const now = Math.floor(Date.now() / 1000);
  if (
    typeof sub !== 'string' ||
    !UUID_PATTERN.test(sub) ||
    typeof iat !== 'number' ||
    !Number.isSafeInteger(iat) ||
    typeof exp !== 'number' ||
    !Number.isSafeInteger(exp) ||
    iat < 0 ||
    iat > now ||
    exp <= now ||
    exp <= iat ||
    exp - iat > JWT_TTL_SECONDS
  ) {
    return null;
  }

  let validSignature: boolean;
  try {
    validSignature = await crypto.subtle.verify(
      'HMAC',
      await hmacKey(env.JWT_SECRET, ['verify']),
      ownedBuffer(signature),
      encoder.encode(`${parts[0]}.${parts[1]}`),
    );
  } catch {
    return null;
  }
  if (!validSignature) return null;
  const user = await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(sub).first<{ id: string }>();
  return user ? { userId: user.id } : null;
}

async function authenticateRequest(req: Request, env: Env): Promise<AuthedUser | null> {
  const authorization = req.headers.get('Authorization');
  if (!authorization) return null;
  const match = /^Bearer ([^\s]+)$/.exec(authorization);
  if (!match) return null;
  return authenticateToken(match[1], env);
}

function emailIpKey(email: string, ip: string): string {
  return JSON.stringify([email, ip]);
}

function quotaFor(plan: PlanId | null): number {
  return plan && Object.prototype.hasOwnProperty.call(PLAN_QUOTA_BYTES, plan) ? PLAN_QUOTA_BYTES[plan] : 0;
}

async function handleRegister(req: Request, env: Env): Promise<Response> {
  const { email, password } = normalizeAuthBody(await readJson(req));
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const passwordHash = await hashPassword(password, salt);
  const userId = crypto.randomUUID();
  const createdAt = new Date().toISOString();

  try {
    await env.DB.prepare(
      'INSERT INTO users (id, email, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?)',
    )
      .bind(userId, email, toHex(passwordHash), toHex(salt), createdAt)
      .run();
  } catch (error) {
    if (String(error).toLowerCase().includes('unique constraint failed: users.email')) {
      throw new AuthError(400, 'invalid_request', 'unable to register account');
    }
    throw error;
  }

  return Response.json({ token: await issueToken(userId, env.JWT_SECRET), userId }, { status: 201 });
}

async function handleLogin(req: Request, env: Env): Promise<Response> {
  const { email, password } = normalizeAuthBody(await readJson(req));
  const ip = req.headers.get('CF-Connecting-IP')?.trim() || 'unknown';
  const attemptKey = emailIpKey(email, ip);
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare('DELETE FROM login_attempts WHERE window_started_at <= ?')
    .bind(now - LOGIN_WINDOW_SECONDS)
    .run();
  const prior = await env.DB.prepare('SELECT count, window_started_at FROM login_attempts WHERE key = ?')
    .bind(attemptKey)
    .first<{ count: number; window_started_at: number }>();
  if (prior && now < prior.window_started_at + LOGIN_WINDOW_SECONDS && prior.count >= MAX_LOGIN_FAILURES) {
    throw new AuthError(429, 'rate_limited', 'too many login attempts');
  }

  const user = await env.DB.prepare(
    'SELECT id, password_hash, password_salt FROM users WHERE email = ?',
  )
    .bind(email)
    .first<Pick<UserRow, 'id' | 'password_hash' | 'password_salt'>>();

  const salt = user ? fromHex(user.password_salt) : DUMMY_SALT;
  const expectedHash = user ? fromHex(user.password_hash) : DUMMY_HASH;
  const actualHash = await hashPassword(password, salt && salt.length === SALT_BYTES ? salt : DUMMY_SALT);
  const passwordMatches = expectedHash !== null &&
    expectedHash.length === PASSWORD_BYTES &&
    constantTimeEqual(actualHash, expectedHash);

  if (!user || !salt || salt.length !== SALT_BYTES || !passwordMatches) {
    const result = await env.DB.prepare(
      `INSERT INTO login_attempts (key, count, window_started_at) VALUES (?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN login_attempts.window_started_at <= ? - ${LOGIN_WINDOW_SECONDS} THEN 1 ELSE login_attempts.count + 1 END,
         window_started_at = CASE WHEN login_attempts.window_started_at <= ? - ${LOGIN_WINDOW_SECONDS} THEN ? ELSE login_attempts.window_started_at END
       RETURNING count`,
    )
      .bind(attemptKey, now, now, now, now)
      .first<{ count: number }>();
    if ((result?.count ?? MAX_LOGIN_FAILURES + 1) > MAX_LOGIN_FAILURES) {
      throw new AuthError(429, 'rate_limited', 'too many login attempts');
    }
    throw new AuthError(401, 'unauthorized', 'invalid email or password');
  }

  await env.DB.prepare('DELETE FROM login_attempts WHERE key = ?').bind(attemptKey).run();
  return Response.json({ token: await issueToken(user.id, env.JWT_SECRET), userId: user.id });
}

async function handleMe(req: Request, env: Env): Promise<Response> {
  const user = await authenticateRequest(req, env);
  if (!user) throw new AuthError(401, 'unauthorized', 'unauthorized');
  const row = await env.DB.prepare(
    'SELECT id, email, plan, subscription_status, bytes_used FROM users WHERE id = ?',
  )
    .bind(user.userId)
    .first<Pick<UserRow, 'id' | 'email' | 'plan' | 'subscription_status' | 'bytes_used'>>();
  if (!row) throw new AuthError(401, 'unauthorized', 'unauthorized');
  return Response.json({
    userId: row.id,
    email: row.email,
    plan: row.plan,
    subscriptionStatus: row.subscription_status,
    usage: { bytesUsed: row.bytes_used, quotaBytes: quotaFor(row.plan) },
  });
}

async function handleAccountDelete(req: Request, env: Env): Promise<Response> {
  const user = await authenticateRequest(req, env);
  if (!user) throw new AuthError(401, 'unauthorized', 'unauthorized');

  const pendingUploads = await env.DB.prepare(
    "SELECT upload_id, object_key FROM multipart_uploads WHERE user_id = ? AND status = 'pending'",
  ).bind(user.userId).all<PendingMultipartUploadRow>();
  for (const upload of pendingUploads.results) {
    try {
      await env.BUCKET.resumeMultipartUpload(`u/${user.userId}/${upload.object_key}`, upload.upload_id).abort();
    } catch (error) {
      if (!isMissingR2MultipartUpload(error)) throw error;
    }
  }
  await env.DB.prepare('DELETE FROM multipart_uploads WHERE user_id = ?').bind(user.userId).run();

  const prefix = `u/${user.userId}/`;
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  while (true) {
    const page = await env.BUCKET.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
    const keys = page.objects.map((object) => object.key).filter((key) => key.startsWith(prefix));
    for (let offset = 0; offset < keys.length; offset += 1000) {
      const batch = keys.slice(offset, offset + 1000);
      if (batch.length) await env.BUCKET.delete(batch);
    }
    if (!page.truncated) break;
    if (!page.cursor || seenCursors.has(page.cursor)) throw new Error('invalid R2 pagination response');
    seenCursors.add(page.cursor);
    cursor = page.cursor;
  }

  const deleted = await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(user.userId).run();
  if (deleted.meta.changes === 0) throw new AuthError(404, 'not_found', 'account not found');
  return new Response(null, { status: 204 });
}

export async function handleAuth(req: Request, env: Env, _ctx: ExecutionContext): Promise<Response | null> {
  const { pathname } = new URL(req.url);
  const { method } = req;
  try {
    if (pathname === '/v1/auth/register' && method === 'POST') return await handleRegister(req, env);
    if (pathname === '/v1/auth/login' && method === 'POST') return await handleLogin(req, env);
    if (pathname === '/v1/me' && method === 'GET') return await handleMe(req, env);
    if (pathname === '/v1/account' && method === 'DELETE') return await handleAccountDelete(req, env);
    return null;
  } catch (error) {
    return errorResponse(error);
  }
}

export async function authenticate(req: Request, env: Env): Promise<AuthedUser | null> {
  return authenticateRequest(req, env);
}

export function createSubscriptionStore(env: Env): SubscriptionStore {
  const find = async (where: 'id' | 'stripe_customer_id', value: string): Promise<SubscriptionRecord | null> => {
    const row = await env.DB.prepare(
      `SELECT id, plan, subscription_status, stripe_customer_id, current_period_end FROM users WHERE ${where} = ?`,
    )
      .bind(value)
      .first<{
        id: string;
        plan: PlanId | null;
        subscription_status: SubscriptionRecord['status'];
        stripe_customer_id: string | null;
        current_period_end: string | null;
      }>();
    if (!row) return null;
    return {
      userId: row.id,
      plan: row.plan,
      status: row.subscription_status,
      stripeCustomerId: row.stripe_customer_id,
      currentPeriodEnd: row.current_period_end,
    };
  };

  return {
    get(userId) {
      return find('id', userId);
    },
    findByStripeCustomerId(customerId) {
      return find('stripe_customer_id', customerId);
    },
    async update(userId, patch) {
      const fields: Array<[keyof typeof patch, string]> = [
        ['plan', 'plan'],
        ['status', 'subscription_status'],
        ['stripeCustomerId', 'stripe_customer_id'],
        ['currentPeriodEnd', 'current_period_end'],
      ];
      const changed = fields.filter(([key]) => Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== undefined);
      if (changed.length === 0) {
        const row = await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(userId).first<{ id: string }>();
        if (!row) throw new Error('user does not exist');
        return;
      }

      const assignments = changed.map(([, column]) => `${column} = ?`).join(', ');
      const values = changed.map(([key]) => patch[key]);
      const result = await env.DB.prepare(`UPDATE users SET ${assignments} WHERE id = ?`)
        .bind(...values, userId)
        .run();
      if (result.meta.changes === 0) throw new Error('user does not exist');
    },
    async getEmail(userId) {
      const row = await env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(userId).first<{ email: string }>();
      return row?.email ?? null;
    },
  };
}
