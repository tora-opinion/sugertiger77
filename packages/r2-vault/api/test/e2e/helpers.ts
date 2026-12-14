import { Buffer } from 'node:buffer';
import type { PaidPlanId } from 'r2-vault-contracts';
import type { Env } from '../../src/env.js';
import router from '../../src/index.js';
import { createSubscriptionStore } from '../../src/auth/index.js';
import type { FakeD1, FakeBucket } from '../auth/helpers.js';
import {
  bearer,
  executionContext,
  makeStorageEnv,
  readPutBytes,
} from '../storage/helpers.js';

const API_BASE = 'https://api.example.test';

/**
 * The worker computes `serverTime` in the download-urls response from the real system clock
 * (`new Date().toISOString()`), but E2E tests drive their own fake, jumpable clock via the sync
 * engine's `now` option for deterministic retention/grace assertions. Rewrite just that one
 * field in-flight so the client's clock-skew guard sees no skew and the sync engine's
 * server-based `now()` lines up with the test's fake clock, without faking global time (which
 * would also perturb unrelated auth/timestamp logic that legitimately depends on the real clock).
 */
export function withFakeServerTime(fetchImpl: typeof fetch, getNow: () => Date): typeof fetch {
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!response.ok || !url.includes('/v1/storage/download-urls')) return response;
    const body = await response.json();
    if (isRecord(body) && typeof body.serverTime === 'string') body.serverTime = getNow().toISOString();
    return new Response(JSON.stringify(body), { status: response.status, headers: response.headers });
  };
}

type FakeLlmCache = {
  verdict: string;
  confidence: number;
  created_at: number;
  expires_at: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function equalBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

async function bodyBytes(body: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob): Promise<Uint8Array> {
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body instanceof ArrayBuffer) return new Uint8Array(body.slice(0));
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength));
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }
  return equalBytes(chunks);
}

export interface RouterHarness {
  env: Env;
  db: FakeD1;
  bucket: FakeBucket;
  storageManifestStates: Map<string, { user_id: string; version: number; object_key: string | null }>;
  /** Exact bytes of committed R2 objects, indexed by their full R2 key. */
  objectBytes: Map<string, Uint8Array>;
  /** Writes received through Worker PUT URLs or completed multipart uploads. */
  putKeys: string[];
  /** Part counts observed when the fake bucket completed multipart objects. */
  completedMultipartPartCounts: number[];
  /** Manifest versions returned to clients while testing a concurrent read. */
  manifestVersionsRead: number[];
  /** Injected worker-proxy failures for the next multipart part PUTs. */
  failPartPuts: number;
  routerFetch: typeof fetch;
  apiFetch: typeof fetch;
  signedFetch: typeof fetch;
  barrierNextManifestReads(count: number): void;
}

export function makeRouterHarness(): RouterHarness {
  const setup = makeStorageEnv();
  const objectBytes = new Map<string, Uint8Array>();
  const putKeys: string[] = [];
  const completedMultipartPartCounts: number[] = [];
  const manifestVersionsRead: number[] = [];
  const multipartPartBytes = new Map<string, Map<number, Uint8Array>>();
  const llmUsage = setup.db.llmUsage;
  const llmCache = new Map<string, FakeLlmCache>();

  const originalExecute = setup.db.execute.bind(setup.db);
  setup.db.execute = ((sql: string, values: unknown[]) => {
    const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase();
    const result = (rows: Record<string, unknown>[] = [], changes = 0): ReturnType<typeof setup.db.execute> => ({
      success: true,
      results: rows,
      meta: { changes },
    });

    if (normalized.startsWith('select verdict, confidence, created_at, expires_at from llm_cache where cache_key')) {
      const row = llmCache.get(String(values[0]));
      return result(row ? [{ ...row }] : []);
    }
    if (normalized.startsWith('insert into llm_cache')) {
      const [cacheKey, verdict, confidence, createdAt, expiresAt] = values;
      llmCache.set(String(cacheKey), {
        verdict: String(verdict),
        confidence: Number(confidence),
        created_at: Number(createdAt),
        expires_at: Number(expiresAt),
      });
      setup.db.llmCache.add(String(cacheKey));
      return result([], 1);
    }
    if (normalized.startsWith('select users.plan, users.subscription_status, users.deletion_started_at, users.ai_addon')) {
      // 本物: users LEFT JOIN llm_usage（予約が拒否された理由の分類用）
      const [userId, monthKey] = values;
      const user = setup.db.users.get(String(userId));
      if (!user) return result();
      const row = llmUsage.get(`${String(userId)}\0${String(monthKey)}`);
      return result([{
        plan: user.plan,
        subscription_status: user.subscription_status,
        deletion_started_at: user.deletion_started_at,
        ai_addon: user.ai_addon,
        ai_budget_period_end: user.ai_budget_period_end,
        ai_budget_granted_microusd: user.ai_budget_granted_microusd,
        monthly_cost_microusd: row?.monthly_cost_microusd ?? 0,
      }]);
    }
    if (normalized.startsWith('insert into llm_usage')) {
      const [userId, monthKey, minuteKeyValue, now, cost, budget, minuteLimit, plan, aiAddon, nowIso] = values;
      const key = `${String(userId)}\0${String(monthKey)}`;
      // 予約時点のプラン・AI オプション・購読・削除状態と、翌期間以降の予約の有無を照合する。
      const user = setup.db.users.get(String(userId));
      if (!user || user.plan !== plan || user.ai_addon !== aiAddon
        || !['active', 'trialing'].includes(user.subscription_status) || user.deletion_started_at !== null
        || user.ai_budget_period_end !== String(monthKey)
        || user.ai_budget_period_end === null || user.ai_budget_period_end <= String(nowIso)
        || [...llmUsage.keys()].some((id) => id.startsWith(`${String(userId)}\0`) && id > key)) {
        return result();
      }
      // 本物の SQL と同じく: 付与額とプラン予算の小さい方が上限。期間キー不一致・期限切れは上で弾く
      const cap = Math.min(user.ai_budget_granted_microusd, Number(budget));
      const prior = llmUsage.get(key);
      const minuteKey = String(minuteKeyValue);
      const monthlyCost = (prior?.monthly_cost_microusd ?? 0) + Number(cost);
      const sameMinute = prior?.minute_key === minuteKey;
      if (cap <= 0 || Number(cost) > cap) return result();
      if (prior && (monthlyCost > cap
        || (sameMinute && prior.minute_count >= Number(minuteLimit))
        || prior.minute_key > minuteKey)) {
        return result();
      }
      const minuteCount = sameMinute ? prior.minute_count + 1 : 1;
      llmUsage.set(key, {
        monthly_cost_microusd: monthlyCost,
        minute_key: minuteKey,
        minute_count: minuteCount,
        updated_at: Math.max(prior?.updated_at ?? Number(now), Number(now)),
      });
      return result([{ monthly_cost_microusd: monthlyCost, minute_count: minuteCount }], 1);
    }
    if (normalized.startsWith('select monthly_cost_microusd, minute_key, minute_count from llm_usage')) {
      const row = llmUsage.get(`${String(values[0])}\0${String(values[1])}`);
      if (!row) return result();
      const { monthly_cost_microusd, minute_key, minute_count } = row;
      return result([{ monthly_cost_microusd, minute_key, minute_count }]);
    }
    if (normalized.startsWith('update llm_usage set monthly_cost_microusd')) {
      const [userId, monthKey, reserved, actual, now] = values;
      const key = `${String(userId)}\0${String(monthKey)}`;
      const prior = llmUsage.get(key);
      if (!prior || prior.monthly_cost_microusd < Number(reserved)) return result();
      const monthlyCost = prior.monthly_cost_microusd - Number(reserved) + Number(actual);
      llmUsage.set(key, { ...prior, monthly_cost_microusd: monthlyCost, updated_at: Math.max(prior.updated_at, Number(now)) });
      return result([], 1);
    }
    if (normalized.startsWith('delete from llm_cache where cache_key like')) {
      const prefix = String(values[0]).replace(/%$/, '');
      for (const key of llmCache.keys()) {
        if (key.startsWith(prefix)) llmCache.delete(key);
      }
      return originalExecute(sql, values);
    }
    return originalExecute(sql, values);
  }) as typeof setup.db.execute;

  Object.assign(setup.bucket, {
    async get(key: string) {
      const bytes = objectBytes.get(key);
      return bytes ? { size: bytes.byteLength, body: new Response(bytes.slice()).body } : null;
    },
  });
  setup.bucket.put = async (key, body) => {
    const bytes = await readPutBytes(body);
    setup.bucket.objects.set(key, { size: bytes.byteLength, uploaded: new Date() });
    objectBytes.set(key, bytes);
    putKeys.push(key);
    return { httpEtag: '"fake-single-put-etag"' };
  };

  const originalDelete = setup.bucket.delete.bind(setup.bucket);
  setup.bucket.delete = async (keys: string | string[]): Promise<void> => {
    const list = typeof keys === 'string' ? [keys] : keys;
    await originalDelete(keys);
    for (const key of list) objectBytes.delete(key);
  };

  const originalResume = setup.bucket.resumeMultipartUpload.bind(setup.bucket);
  setup.bucket.resumeMultipartUpload = (key: string, uploadId: string) => {
    const upload = originalResume(key, uploadId);
    return {
      async uploadPart(partNumber: number, body: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob) {
        const bytes = await bodyBytes(body);
        let parts = multipartPartBytes.get(uploadId);
        if (!parts) {
          parts = new Map<number, Uint8Array>();
          multipartPartBytes.set(uploadId, parts);
        }
        parts.set(partNumber, bytes);
        return upload.uploadPart(partNumber, Buffer.from(bytes));
      },
      async complete(parts: Array<{ partNumber: number; etag: string }>) {
        const completed = await upload.complete(parts);
        const storedParts = multipartPartBytes.get(uploadId);
        if (!storedParts) throw new Error('test multipart bytes are missing');
        objectBytes.set(key, equalBytes(parts.map((part) => {
          const bytes = storedParts.get(part.partNumber);
          if (!bytes) throw new Error(`test multipart part ${part.partNumber} is missing`);
          return bytes;
        })));
        completedMultipartPartCounts.push(parts.length);
        putKeys.push(key);
        multipartPartBytes.delete(uploadId);
        return completed;
      },
      async abort() {
        multipartPartBytes.delete(uploadId);
        return upload.abort();
      },
    };
  };

  let harness!: RouterHarness;
  let manifestReadGate: { remaining: number; arrivals: number; promise: Promise<void>; release: () => void } | undefined;

  const dispatchRouter: typeof fetch = async (input, init) => {
    const request = input instanceof Request && init === undefined
      ? input.clone()
      : new Request(input instanceof Request ? input.url : input, init);
    const url = new URL(request.url);
    const isManifestRead = request.method === 'POST' && url.pathname === '/v1/storage/download-urls'
      ? await request.clone().json().then((body: unknown) => isRecord(body)
        && Array.isArray(body.objectKeys) && body.objectKeys.includes('manifest.enc'))
      : false;
    const response = await router.fetch(request, setup.env, executionContext());
    if (isManifestRead && manifestReadGate) {
      const gate = manifestReadGate;
      const payload: unknown = await response.clone().json().catch(() => undefined);
      if (isRecord(payload) && Number.isSafeInteger(payload.manifestVersion)) {
        manifestVersionsRead.push(payload.manifestVersion as number);
      }
      gate.arrivals += 1;
      if (gate.arrivals >= gate.remaining) {
        manifestReadGate = undefined;
        gate.release();
      }
      await gate.promise;
    }
    return response;
  };

  const dispatchSigned: typeof fetch = async (input, init) => {
    const request = input instanceof Request && init === undefined
      ? input.clone()
      : new Request(input instanceof Request ? input.url : input, init);
    const url = new URL(request.url);
    if (url.hostname === `${setup.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`) {
      const segments = url.pathname.split('/').filter(Boolean).map((segment) => decodeURIComponent(segment));
      const [bucketName, userPrefix, userId, objectKey, ...extra] = segments;
      if (bucketName !== setup.env.R2_BUCKET_NAME || userPrefix !== 'u' || !userId || !objectKey || extra.length > 0) {
        return new Response(null, { status: 403 });
      }
      const r2Key = `u/${userId}/${objectKey}`;
      if (request.method === 'GET') {
        const bytes = objectBytes.get(r2Key);
        if (!bytes) return new Response(null, { status: 404 });
        return new Response(bytes.slice(), { status: 200, headers: { 'content-length': String(bytes.byteLength) } });
      }
      return new Response(null, { status: 405 });
    }

    if (url.origin !== API_BASE) return new Response(null, { status: 502 });
    if (request.method === 'PUT' && url.pathname === '/v1/storage/multipart/part' && harness.failPartPuts > 0) {
      harness.failPartPuts -= 1;
      return new Response('simulated multipart part failure', { status: 503 });
    }
    return dispatchRouter(request);
  };

  harness = {
    env: setup.env,
    db: setup.db,
    bucket: setup.bucket,
    storageManifestStates: setup.manifestStates,
    objectBytes,
    putKeys,
    completedMultipartPartCounts,
    manifestVersionsRead,
    failPartPuts: 0,
    routerFetch: dispatchRouter,
    apiFetch: dispatchRouter,
    signedFetch: dispatchSigned,
    barrierNextManifestReads(count: number) {
      if (!Number.isSafeInteger(count) || count < 1) throw new RangeError('manifest read barrier count must be positive');
      let release = (): void => undefined;
      const promise = new Promise<void>((resolve) => { release = resolve; });
      manifestReadGate = { remaining: count, arrivals: 0, promise, release };
    },
  };
  return harness;
}

export async function responseRecord(response: Response): Promise<Record<string, unknown>> {
  const value: unknown = await response.json();
  if (!isRecord(value)) throw new Error('API response was not an object');
  return value;
}

export function recordString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string') throw new Error(`API response field ${key} was not a string`);
  return value;
}

export function recordArray(record: Record<string, unknown>, key: string): unknown[] {
  const value = record[key];
  if (!Array.isArray(value)) throw new Error(`API response field ${key} was not an array`);
  return value;
}

export function recordObject(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} was not an object`);
  return value;
}

export async function registerAndLogin(
  harness: RouterHarness,
  email: string,
  password = 'e2e-fixture-password-only',
): Promise<{ userId: string; token: string }> {
  const register = await harness.routerFetch(`${API_BASE}/v1/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!register.ok) throw new Error(`register failed with HTTP ${register.status}`);
  const registerBody = await responseRecord(register);
  const userId = recordString(registerBody, 'userId');

  const login = await harness.routerFetch(`${API_BASE}/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!login.ok) throw new Error(`login failed with HTTP ${login.status}`);
  const loginBody = await responseRecord(login);
  const token = recordString(loginBody, 'token');
  if (recordString(loginBody, 'userId') !== userId) throw new Error('login returned a different user');
  return { userId, token };
}

export async function activateSubscription(
  harness: RouterHarness,
  userId: string,
  plan: PaidPlanId = 'plus',
): Promise<void> {
  await createSubscriptionStore(harness.env).update(userId, { plan, status: 'active' });
}

export async function apiJson(
  harness: RouterHarness,
  token: string,
  route: string,
  body: unknown,
): Promise<Response> {
  return harness.routerFetch(`${API_BASE}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...bearer(token) },
    body: JSON.stringify(body),
  });
}

export function signedUrlFetch(harness: RouterHarness): typeof fetch {
  return harness.signedFetch;
}

