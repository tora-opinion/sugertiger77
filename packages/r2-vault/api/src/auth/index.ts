import {
  AI_ADDON_MONTHLY_BUDGET_MICROUSD,
  PLAN_MONTHLY_SYNC_LIMIT,
  PLAN_QUOTA_BYTES,
  effectiveLlmModel,
  isSubscriptionUsable,
  llmModelPriceUsdPerMillionTokens,
  llmMonthlyBudgetMicroUsd,
  type MeResponse,
} from 'r2-vault-contracts';
import type { AuthedUser, DeleteAccountRequest, PlanId, SubscriptionRecord, SubscriptionStore } from 'r2-vault-contracts';
import type { Env } from '../env.js';
import { getUploadOpsUsage } from '../storage/upload-ops.js';

// Cloudflare Workers reject Web Crypto PBKDF2 calls above 100,000 iterations.
const PBKDF2_ITERATIONS = 100_000;
const PASSWORD_BYTES = 32;
const SALT_BYTES = 16;
// Revocation is limited outside account deletion, so cap stolen-token exposure.
const JWT_TTL_SECONDS = 7 * 24 * 60 * 60;
const LOGIN_WINDOW_SECONDS = 15 * 60;
const MAX_PAIR_LOGIN_FAILURES = 5;
const MAX_EMAIL_LOGIN_FAILURES = 10;
const MAX_IP_LOGIN_FAILURES = 30;
const REGISTER_WINDOW_SECONDS = 24 * 60 * 60;
const MAX_IP_REGISTRATIONS = 3;
const RECENT_REGISTRATIONS = `SELECT COUNT(*) AS count FROM login_attempts
  WHERE key >= ? AND key < ? AND window_started_at > ?`;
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
  ai_addon: number;
  subscription_status: 'none' | 'trialing' | 'active' | 'past_due' | 'canceled';
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  current_period_end: string | null;
  ai_budget_period_end: string | null;
  ai_budget_granted_microusd: number;
  bytes_used: number;
  tokens_valid_after: number | null;
}

type PasswordRow = Pick<UserRow, 'password_hash' | 'password_salt'>;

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

function isValidPassword(password: unknown): password is string {
  return typeof password === 'string' && password.length >= 10 && password.length <= 1024;
}

function normalizeAuthBody(value: unknown): { email: string; password: string } {
  if (!isRecord(value) || typeof value.email !== 'string' || !isValidPassword(value.password)) {
    throw new AuthError(400, 'invalid_request', 'invalid request');
  }

  const email = value.email.trim().toLowerCase();
  const password = value.password;
  if (
    email.length < 3 ||
    email.length > 254 ||
    !isValidEmail(email)
  ) {
    throw new AuthError(400, 'invalid_request', 'invalid request');
  }
  return { email, password };
}

async function readDeleteAccountBody(req: Request): Promise<DeleteAccountRequest> {
  const body: unknown = await req.json().catch(() => null);
  if (!isRecord(body) || !isValidPassword(body.password)) {
    throw new AuthError(401, 'unauthorized', 'unauthorized');
  }
  return { password: body.password };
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

async function hashPassword(
  password: string,
  salt: Uint8Array,
  iterations = PBKDF2_ITERATIONS,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: ownedBuffer(salt), iterations },
    key,
    PASSWORD_BYTES * 8,
  );
  return new Uint8Array(bits);
}

interface ParsedPasswordHash {
  salt: Uint8Array;
  hash: Uint8Array;
  iterations: number;
  needsRehash: boolean;
}

function encodePasswordHash(salt: Uint8Array, hash: Uint8Array): string {
  return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${toHex(salt)}$${toHex(hash)}`;
}

function parsePasswordHash(passwordHash: string, passwordSalt: string): ParsedPasswordHash | null {
  if (typeof passwordHash !== 'string' || typeof passwordSalt !== 'string') return null;
  if (passwordHash.startsWith('pbkdf2-sha256$')) {
    const parts = passwordHash.split('$');
    if (parts.length !== 4 || !/^[1-9][0-9]*$/.test(parts[1])) return null;
    const iterations = Number(parts[1]);
    const salt = fromHex(parts[2]);
    const hash = fromHex(parts[3]);
    if (
      !Number.isSafeInteger(iterations) ||
      iterations > PBKDF2_ITERATIONS ||
      !salt || salt.length !== SALT_BYTES ||
      !hash || hash.length !== PASSWORD_BYTES
    ) return null;
    return { salt, hash, iterations, needsRehash: iterations !== PBKDF2_ITERATIONS };
  }

  const salt = fromHex(passwordSalt);
  const hash = fromHex(passwordHash);
  if (!salt || salt.length !== SALT_BYTES || !hash || hash.length !== PASSWORD_BYTES) return null;
  return { salt, hash, iterations: PBKDF2_ITERATIONS, needsRehash: true };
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

async function verifyPassword(password: string, user: PasswordRow | null): Promise<ParsedPasswordHash | null> {
  const parsed = user ? parsePasswordHash(user.password_hash, user.password_salt) : null;
  const actual = await hashPassword(password, parsed?.salt ?? DUMMY_SALT, parsed?.iterations ?? PBKDF2_ITERATIONS);
  return constantTimeEqual(actual, parsed?.hash ?? DUMMY_HASH) ? parsed : null;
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

async function issueToken(userId: string, secret: string, validAfter: number | null = null): Promise<string> {
  if (!secret) throw new Error('JWT secret is not configured');
  // A login in the same second as deletion must wait for a usable issue time.
  const delay = validAfter !== null && Number.isInteger(validAfter) ? validAfter * 1000 - Date.now() : 0;
  if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay + 1));
  const iat = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payload: JwtPayload = { sub: userId, iat, exp: iat + JWT_TTL_SECONDS };
  const body = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const signingInput = `${header}.${body}`;
  const signature = await crypto.subtle.sign('HMAC', await hmacKey(secret, ['sign']), encoder.encode(signingInput));
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

async function verifyToken(token: string, env: Env): Promise<JwtPayload | null> {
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
  return { sub, iat, exp };
}

function isTokenRevoked(payload: JwtPayload, user: Pick<UserRow, 'tokens_valid_after'>): boolean {
  const cutoff = user.tokens_valid_after;
  return cutoff !== null && Number.isInteger(cutoff) && payload.iat < cutoff;
}

async function authenticateToken(token: string, env: Env): Promise<AuthedUser | null> {
  const payload = await verifyToken(token, env);
  if (!payload) return null;
  const user = await env.DB.prepare('SELECT tokens_valid_after FROM users WHERE id = ?')
    .bind(payload.sub)
    .first<Pick<UserRow, 'tokens_valid_after'>>();
  return user && !isTokenRevoked(payload, user) ? { userId: payload.sub } : null;
}

function bearerToken(req: Request): string | null {
  return /^Bearer ([^\s]+)$/.exec(req.headers.get('Authorization') ?? '')?.[1] ?? null;
}

async function authenticateRequest(req: Request, env: Env): Promise<AuthedUser | null> {
  const token = bearerToken(req);
  return token ? authenticateToken(token, env) : null;
}

function emailIpKey(email: string, ip: string): string {
  return JSON.stringify([email, ip]);
}

function loginAttemptKeys(email: string, ip: string): Array<{ key: string; limit: number }> {
  return [
    { key: emailIpKey(email, ip), limit: MAX_PAIR_LOGIN_FAILURES },
    { key: `email:${email}`, limit: MAX_EMAIL_LOGIN_FAILURES },
    { key: `ip:${ip}`, limit: MAX_IP_LOGIN_FAILURES },
  ];
}

function quotaFor(plan: PlanId | null): number {
  return plan && Object.prototype.hasOwnProperty.call(PLAN_QUOTA_BYTES, plan) ? PLAN_QUOTA_BYTES[plan] : 0;
}

async function handleRegister(req: Request, env: Env): Promise<Response> {
  const { email, password } = normalizeAuthBody(await readJson(req));
  const registrationKey = `register:${JSON.stringify(connectingIp(req))}`;
  const lowerKey = `${registrationKey}:`;
  const upperKey = `${registrationKey};`;
  const recent = await env.DB.prepare(RECENT_REGISTRATIONS)
    .bind(lowerKey, upperKey, Math.floor(Date.now() / 1000) - REGISTER_WINDOW_SECONDS)
    .first<{ count: number }>();
  if (!recent) throw new Error('registration count unavailable');
  if (recent.count >= MAX_IP_REGISTRATIONS) {
    throw new AuthError(429, 'rate_limited', 'too many registrations');
  }
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const passwordHash = await hashPassword(password, salt);
  const userId = crypto.randomUUID();
  const createdAt = new Date();
  const now = Math.floor(createdAt.getTime() / 1000);

  try {
    // Recheck the rolling limit and count the new account in a single transaction.
    const [account] = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO users (id, email, password_hash, password_salt, created_at, plan, subscription_status)
         SELECT ?, ?, ?, ?, ?, 'free', 'active' WHERE (${RECENT_REGISTRATIONS}) < ?`,
      ).bind(userId, email, encodePasswordHash(salt, passwordHash), toHex(salt), createdAt.toISOString(),
        lowerKey, upperKey, now - REGISTER_WINDOW_SECONDS, MAX_IP_REGISTRATIONS),
      env.DB.prepare(
        `INSERT INTO login_attempts (key, count, window_started_at)
         SELECT ?, 1, ? WHERE EXISTS (SELECT 1 FROM users WHERE id = ?)`,
      ).bind(`${lowerKey}${userId}`, now, userId),
      env.DB.prepare(
        `DELETE FROM login_attempts WHERE window_started_at <= ? AND key >= 'register:' AND key < 'register;'`,
      ).bind(now - REGISTER_WINDOW_SECONDS),
    ]);
    if (account.meta.changes !== 1) throw new AuthError(429, 'rate_limited', 'too many registrations');
  } catch (error) {
    if (String(error).toLowerCase().includes('unique constraint failed: users.email')) {
      throw new AuthError(400, 'invalid_request', 'unable to register account');
    }
    throw error;
  }

  return Response.json({ token: await issueToken(userId, env.JWT_SECRET), userId }, { status: 201 });
}

function connectingIp(req: Request): string {
  const rawIp = req.headers.get('CF-Connecting-IP')?.trim() || 'unknown';
  return rawIp.length <= 128 ? rawIp : 'invalid-ip';
}

function requestLoginAttemptKeys(req: Request, email: string) {
  return loginAttemptKeys(email, connectingIp(req));
}

async function checkLoginAttempts(req: Request, env: Env, email: string) {
  const attemptKeys = requestLoginAttemptKeys(req, email);
  const now = Math.floor(Date.now() / 1000);
  const priorAttempts = await Promise.all(attemptKeys.map(({ key }) =>
    env.DB.prepare('SELECT count, window_started_at FROM login_attempts WHERE key = ?')
      .bind(key)
      .first<{ count: number; window_started_at: number }>(),
  ));
  if (priorAttempts.some((prior, index) =>
    prior !== null && now < prior.window_started_at + LOGIN_WINDOW_SECONDS && prior.count >= attemptKeys[index].limit,
  )) {
    throw new AuthError(429, 'rate_limited', 'too many login attempts');
  }
  return attemptKeys;
}

async function pruneLoginAttempts(env: Env, now: number): Promise<void> {
  await env.DB.prepare(
    `DELETE FROM login_attempts WHERE window_started_at <= ?
       AND (key < 'register:' OR key >= 'register;' OR window_started_at <= ?)`,
  ).bind(now - LOGIN_WINDOW_SECONDS, now - REGISTER_WINDOW_SECONDS)
    .run();
}

async function recordLoginFailure(env: Env, attemptKeys: ReturnType<typeof loginAttemptKeys>): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await pruneLoginAttempts(env, now);
  const results = await env.DB.batch(attemptKeys.map(({ key }) => env.DB.prepare(
    `INSERT INTO login_attempts (key, count, window_started_at) VALUES (?, 1, ?)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN login_attempts.window_started_at <= ? - ${LOGIN_WINDOW_SECONDS} THEN 1 ELSE login_attempts.count + 1 END,
       window_started_at = CASE WHEN login_attempts.window_started_at <= ? - ${LOGIN_WINDOW_SECONDS} THEN ? ELSE login_attempts.window_started_at END
     RETURNING count`,
  ).bind(key, now, now, now, now)));
  if (results.some((result, index) => {
    const row = result.results[0] as { count?: unknown } | undefined;
    return typeof row?.count !== 'number' || row.count > attemptKeys[index].limit;
  })) {
    throw new AuthError(429, 'rate_limited', 'too many login attempts');
  }
}

async function reserveDeletionAttempt(req: Request, env: Env, email: string) {
  const keys = requestLoginAttemptKeys(req, email);
  const now = Math.floor(Date.now() / 1000);
  const reserved = await env.DB.prepare(
    `WITH requested AS MATERIALIZED (
       SELECT json_extract(value, '$.key') AS key, json_extract(value, '$.limit') AS max_count
       FROM json_each(?1)
     ), eligible AS MATERIALIZED (
       SELECT 1 WHERE NOT EXISTS (
         SELECT 1 FROM requested JOIN login_attempts USING (key)
         WHERE window_started_at > ?2 - ${LOGIN_WINDOW_SECONDS} AND count >= max_count
       )
     )
     INSERT INTO login_attempts (key, count, window_started_at)
     SELECT key, 1, ?2 FROM requested CROSS JOIN eligible WHERE 1
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN window_started_at <= ?2 - ${LOGIN_WINDOW_SECONDS} THEN 1 ELSE count + 1 END,
       window_started_at = CASE WHEN window_started_at <= ?2 - ${LOGIN_WINDOW_SECONDS} THEN ?2 ELSE window_started_at END`,
  ).bind(JSON.stringify(keys), now).run();
  if (reserved.meta.changes !== keys.length) {
    throw new AuthError(429, 'rate_limited', 'too many login attempts');
  }
  return keys;
}

async function clearLoginPair(env: Env, key: string): Promise<void> {
  await pruneLoginAttempts(env, Math.floor(Date.now() / 1000));
  await env.DB.prepare('DELETE FROM login_attempts WHERE key = ?').bind(key).run();
}

async function handleLogin(req: Request, env: Env): Promise<Response> {
  const { email, password } = normalizeAuthBody(await readJson(req));
  const attemptKeys = await checkLoginAttempts(req, env, email);

  const user = await env.DB.prepare(
    'SELECT id, password_hash, password_salt, tokens_valid_after FROM users WHERE email = ?',
  )
    .bind(email)
    .first<Pick<UserRow, 'id' | 'tokens_valid_after'> & PasswordRow>();

  const parsedPassword = await verifyPassword(password, user);
  if (!user || !parsedPassword) {
    await recordLoginFailure(env, attemptKeys);
    throw new AuthError(401, 'unauthorized', 'invalid email or password');
  }

  if (parsedPassword.needsRehash) {
    const newSalt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
    const newHash = await hashPassword(password, newSalt);
    await env.DB.prepare('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?')
      .bind(encodePasswordHash(newSalt, newHash), toHex(newSalt), user.id)
      .run();
  }

  await clearLoginPair(env, attemptKeys[0].key);
  return Response.json({ token: await issueToken(user.id, env.JWT_SECRET, user.tokens_valid_after), userId: user.id });
}

async function handleMe(req: Request, env: Env): Promise<Response> {
  const user = await authenticateRequest(req, env);
  if (!user) throw new AuthError(401, 'unauthorized', 'unauthorized');
  const row = await env.DB.prepare(
    `SELECT id, email, plan, ai_addon, subscription_status, stripe_customer_id, current_period_end,
            ai_budget_period_end, ai_budget_granted_microusd, bytes_used
     FROM users WHERE id = ?`,
  )
    .bind(user.userId)
    .first<Pick<UserRow, 'id' | 'email' | 'plan' | 'ai_addon' | 'subscription_status' | 'stripe_customer_id' |
      'current_period_end' | 'ai_budget_period_end' | 'ai_budget_granted_microusd' | 'bytes_used'>>();
  if (!row) throw new AuthError(401, 'unauthorized', 'unauthorized');
  const plan = row.plan && Object.prototype.hasOwnProperty.call(PLAN_MONTHLY_SYNC_LIMIT, row.plan)
    ? row.plan
    : null;
  const aiAddon = row.ai_addon === 1;
  const usage = plan === null ? null : await env.DB.prepare(
    `SELECT sync_count FROM sync_usage
     WHERE user_id = ? AND month_key = strftime('%Y-%m', 'now')`,
  ).bind(user.userId).first<{ sync_count: number }>();
  const modelPriced = llmModelPriceUsdPerMillionTokens(effectiveLlmModel(env.LLM_MODEL)) !== null;
  const periodEndMs = row.current_period_end === null ? Number.NaN : Date.parse(row.current_period_end);
  const aiBudgetAvailable = row.current_period_end !== null &&
    row.ai_budget_period_end === row.current_period_end &&
    Number.isFinite(periodEndMs) && periodEndMs > Date.now() &&
    Number.isSafeInteger(row.ai_budget_granted_microusd) && row.ai_budget_granted_microusd > 0;
  return Response.json({
    userId: row.id,
    email: row.email,
    plan: row.plan,
    subscriptionStatus: row.subscription_status,
    usage: { bytesUsed: row.bytes_used, quotaBytes: quotaFor(row.plan) },
    ...await getUploadOpsUsage(env, user.userId, plan),
    billing: {
      portalAvailable: typeof row.stripe_customer_id === 'string' && row.stripe_customer_id.trim().length > 0,
    },
    limits: {
      monthlySyncLimit: plan === null ? null : PLAN_MONTHLY_SYNC_LIMIT[plan],
      syncsUsedThisMonth: usage?.sync_count ?? 0,
      aiAddon,
      llmEnabled: Boolean(env.OPENAI_API_KEY?.trim()) && modelPriced &&
        llmMonthlyBudgetMicroUsd(plan, aiAddon) > 0 && aiBudgetAvailable &&
        isSubscriptionUsable(row.subscription_status),
    },
  } satisfies MeResponse & { billing: { portalAvailable: boolean } });
}

type CancelStripeSubscriptions = (userId: string, env: Env) => Promise<void>;

async function handleAccountDelete(
  req: Request,
  env: Env,
  cancelStripeSubscriptions?: CancelStripeSubscriptions,
): Promise<Response> {
  const token = bearerToken(req);
  const payload = token && await verifyToken(token, env);
  if (!payload) throw new AuthError(401, 'unauthorized', 'unauthorized');
  const { password } = await readDeleteAccountBody(req);

  const userId = payload.sub;
  const account = await env.DB.prepare('SELECT email, password_hash, password_salt, tokens_valid_after FROM users WHERE id = ?')
    .bind(userId)
    .first<Pick<UserRow, 'email' | 'tokens_valid_after'> & PasswordRow>();
  if (!account || isTokenRevoked(payload, account)) {
    await verifyPassword(password, null);
    throw new AuthError(401, 'unauthorized', 'unauthorized');
  }
  const attemptKeys = await reserveDeletionAttempt(req, env, account.email);
  if (!await verifyPassword(password, account)) {
    throw new AuthError(401, 'unauthorized', 'unauthorized');
  }

  const now = new Date();
  const marked = await env.DB.prepare(
    `UPDATE users SET tokens_valid_after = ?, deletion_started_at = COALESCE(deletion_started_at, ?)
     WHERE id = ? AND (typeof(tokens_valid_after) != 'integer' OR tokens_valid_after <= ?)`,
  ).bind(Math.floor(now.getTime() / 1000) + 1, now.toISOString(), userId, payload.iat).run();
  if (marked.meta.changes === 0) throw new AuthError(401, 'unauthorized', 'unauthorized');
  await clearLoginPair(env, attemptKeys[0].key);

  if (!cancelStripeSubscriptions) {
    throw new AuthError(500, 'internal', 'account deletion failed');
  }
  try {
    await cancelStripeSubscriptions(userId, env);
  } catch {
    // Deletion remains marked for retry. Clearing the marker here could reopen
    // storage while a concurrent deletion attempt is already removing objects.
    throw new AuthError(502, 'internal', 'account deletion failed');
  }

  const pendingUploads = await env.DB.prepare(
    "SELECT upload_id, object_key FROM multipart_uploads WHERE user_id = ? AND status = 'pending'",
  ).bind(userId).all<PendingMultipartUploadRow>();
  for (const upload of pendingUploads.results) {
    try {
      await env.BUCKET.resumeMultipartUpload(`u/${userId}/${upload.object_key}`, upload.upload_id).abort();
    } catch (error) {
      if (!isMissingR2MultipartUpload(error)) throw error;
    }
  }
  const prefix = `u/${userId}/`;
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

  await env.DB.prepare('DELETE FROM multipart_uploads WHERE user_id = ?').bind(userId).run();
  await env.DB.prepare('DELETE FROM llm_usage WHERE user_id = ?').bind(userId).run();
  await env.DB.prepare('DELETE FROM llm_cache WHERE cache_key LIKE ?').bind(`u:${userId}:%`).run();
  await env.DB.prepare('DELETE FROM ai_budget_ledger WHERE user_id = ?').bind(userId).run();

  const attempts = await env.DB.prepare('SELECT key FROM login_attempts').all<{ key: string }>();
  const accountAttemptKeys = attempts.results.flatMap(({ key }) => {
    if (key === `email:${account.email}`) return [key];
    try {
      const parsed: unknown = JSON.parse(key);
      return Array.isArray(parsed) && parsed[0] === account.email ? [key] : [];
    } catch {
      return [];
    }
  });
  for (let offset = 0; offset < accountAttemptKeys.length; offset += 90) {
    await env.DB.batch(accountAttemptKeys.slice(offset, offset + 90).map((key) =>
      env.DB.prepare('DELETE FROM login_attempts WHERE key = ?').bind(key),
    ));
  }

  const deleted = await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(userId).run();
  if (deleted.meta.changes === 0) throw new AuthError(404, 'not_found', 'account not found');
  return new Response(null, { status: 204 });
}

export interface AuthHandlerOptions {
  cancelStripeSubscriptions?: CancelStripeSubscriptions;
}

export function createAuthHandler(options: AuthHandlerOptions = {}) {
  return async function handleAuthWithOptions(
    req: Request,
    env: Env,
    _ctx: ExecutionContext,
  ): Promise<Response | null> {
    const { pathname } = new URL(req.url);
    const { method } = req;
    try {
      if (pathname === '/v1/auth/register' && method === 'POST') return await handleRegister(req, env);
      if (pathname === '/v1/auth/login' && method === 'POST') return await handleLogin(req, env);
      if (pathname === '/v1/me' && method === 'GET') return await handleMe(req, env);
      if (pathname === '/v1/account' && method === 'DELETE') {
        return await handleAccountDelete(req, env, options.cancelStripeSubscriptions);
      }
      return null;
    } catch (error) {
      return errorResponse(error);
    }
  };
}

export async function handleAuth(req: Request, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  const isAccountDeletion = new URL(req.url).pathname === '/v1/account' && req.method === 'DELETE';
  if (!isAccountDeletion) return createAuthHandler()(req, env, ctx);

  const billing = await import('../billing/index.js');
  return createAuthHandler({ cancelStripeSubscriptions: billing.cancelStripeSubscriptionsForAccount })(req, env, ctx);
}

export async function authenticate(req: Request, env: Env): Promise<AuthedUser | null> {
  return authenticateRequest(req, env);
}

export interface InternalSubscriptionRecord extends SubscriptionRecord {
  stripeSubscriptionId: string | null;
  aiBudgetPeriodEnd: string | null;
  aiBudgetGrantedMicroUsd: number;
}

export interface InternalSubscriptionStore extends SubscriptionStore {
  get(userId: string): Promise<InternalSubscriptionRecord | null>;
  findByStripeCustomerId(customerId: string): Promise<InternalSubscriptionRecord | null>;
  applyStripeSubscription(
    userId: string,
    subscriptionId: string,
    state: {
      plan?: PlanId;
      aiAddon?: boolean;
      status: SubscriptionRecord['status'];
      stripeCustomerId: string | null;
      currentPeriodEnd: string | null;
    },
    expectedSubscriptionId: string | null,
  ): Promise<boolean>;
}

export function createSubscriptionStore(env: Env): InternalSubscriptionStore {
  const find = async (where: 'id' | 'stripe_customer_id', value: string): Promise<InternalSubscriptionRecord | null> => {
    const row = await env.DB.prepare(
      `SELECT id, plan, ai_addon, subscription_status, stripe_customer_id, current_period_end,
              ai_budget_period_end, ai_budget_granted_microusd, stripe_subscription_id
       FROM users WHERE ${where} = ?`,
    )
      .bind(value)
      .first<Pick<UserRow, 'id' | 'plan' | 'ai_addon' | 'subscription_status' | 'stripe_customer_id' |
        'current_period_end' | 'ai_budget_period_end' | 'ai_budget_granted_microusd' | 'stripe_subscription_id'>>();
    if (!row) return null;
    return {
      userId: row.id,
      plan: row.plan,
      aiAddon: row.ai_addon === 1,
      status: row.subscription_status,
      stripeCustomerId: row.stripe_customer_id,
      currentPeriodEnd: row.current_period_end,
      stripeSubscriptionId: row.stripe_subscription_id,
      aiBudgetPeriodEnd: row.ai_budget_period_end,
      aiBudgetGrantedMicroUsd: row.ai_budget_granted_microusd,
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
        ['aiAddon', 'ai_addon'],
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
      const values = changed.map(([key]) => key === 'aiAddon' ? Number(patch.aiAddon) : patch[key]);
      const result = await env.DB.prepare(`UPDATE users SET ${assignments} WHERE id = ?`)
        .bind(...values, userId)
        .run();
      if (result.meta.changes === 0) throw new Error('user does not exist');
    },
    async getEmail(userId) {
      const row = await env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(userId).first<{ email: string }>();
      return row?.email ?? null;
    },
    async applyStripeSubscription(userId, subscriptionId, state, expectedSubscriptionId) {
      const ended = state.status === 'canceled';
      const result = await env.DB.prepare(
        `UPDATE users
         SET plan = COALESCE(?1, plan), subscription_status = ?2, stripe_subscription_id = ?3,
             stripe_customer_id = COALESCE(CASE WHEN ?3 IS NULL THEN stripe_customer_id END, ?4, stripe_customer_id),
             current_period_end = ?5, ai_addon = COALESCE(?6, ai_addon),
             ai_budget_period_end = CASE
               WHEN ?5 IS NOT NULL AND EXISTS (
                 SELECT 1 FROM ai_budget_ledger
                 WHERE user_id = users.id AND period_end = ?5
               ) THEN ?5
               ELSE ai_budget_period_end
             END,
             ai_budget_granted_microusd = CASE
               WHEN ?5 IS NOT NULL AND EXISTS (
                 SELECT 1 FROM ai_budget_ledger
                 WHERE user_id = users.id AND period_end = ?5
               ) THEN (
                 SELECT CASE
                   WHEN COALESCE(SUM(granted_microusd), 0) < ?9 THEN COALESCE(SUM(granted_microusd), 0)
                   ELSE ?9
                 END
                 FROM ai_budget_ledger
                 WHERE user_id = users.id AND period_end = ?5
               )
               ELSE ai_budget_granted_microusd
             END
         WHERE id = ?7 AND deletion_started_at IS NULL AND stripe_subscription_id IS ?8`,
      ).bind(
        ended ? 'free' : state.plan ?? null,
        ended ? 'active' : state.status,
        ended ? null : subscriptionId,
        state.stripeCustomerId,
        ended ? null : state.currentPeriodEnd,
        ended ? 0 : state.aiAddon === undefined ? null : Number(state.aiAddon),
        userId,
        expectedSubscriptionId,
        AI_ADDON_MONTHLY_BUDGET_MICROUSD,
      ).run();
      return result.meta.changes === 1;
    },
  };
}
