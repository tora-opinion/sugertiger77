import { createHash, randomUUID } from 'node:crypto';
import { access, lstat, mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path';
import { Readable } from 'node:stream';
import {
  PAID_PLAN_IDS,
  PLAN_IDS,
} from 'r2-vault-contracts';
import {
  createApiClient,
  createClassifier,
  createFileStateStore,
  createSyncEngine,
  listScanRoots,
  scan,
  VaultApiError,
  vaultCrypto,
  type RunResult as CoreRunResult,
} from 'r2-vault-core';
import type {
  AiAddonRequest,
  ApiErrorCode,
  AuthRequest,
  AuthResponse,
  CheckoutRequest,
  Classification,
  FileEntry,
  MeResponse,
  UploadLimitScope,
  UploadOpsUsage,
  PlanId,
  SyncPlanItem,
  Verdict,
} from 'r2-vault-contracts';
import type { SecretStore } from './key-store.js';
import {
  hasReachedMonthlySyncLimit,
  isCheckoutOptions,
  VaultServiceError,
  type AccountInfo,
  type BackupResult,
  type PlanReport,
  type ProgressEvent,
  type RestoreRequest,
  type RestoreResult,
  type RunStatus,
  type SessionInfo,
  type VaultConfig,
  type VaultService,
} from './types.js';

const DEFAULT_API_URL = 'https://r2-vault-api.sugertiger77.workers.dev';
const MAX_EMAIL_LENGTH = 254;
const MAX_PASSWORD_LENGTH = 1024;
const MAX_GLOB_COUNT = 256;
const MAX_GLOB_LENGTH = 256;
const MAX_ROOT_COUNT = 128;
const MASTER_KEY_PREFIX = 'master-key-';
const MAX_USER_ID_LENGTH = 64 - MASTER_KEY_PREFIX.length;
const SCAN_BATCH_SIZE = 128;
const REQUEST_TIMEOUT_MS = 30_000;
const UPLOAD_CHUNK_BYTES = 64 * 1024;
const REQUEST_RETRIES = 3;
const UPLOAD_LIMIT_MESSAGE = '今月のアップロード回数の上限に達しました。残りのファイルは来月のバックアップで保存します。';
const MANIFEST_LIMIT_MESSAGE = '今月のマニフェスト書き込み回数の上限に達しました。残りのファイルは枠が更新された後のバックアップで保存します。';
const SUBSCRIPTION_STATUSES = ['none', 'trialing', 'active', 'past_due', 'canceled'] as const;
const DEFAULT_ACCOUNT_LIMITS: MeResponse['limits'] = {
  monthlySyncLimit: null,
  syncsUsedThisMonth: 0,
  aiAddon: false,
  llmEnabled: false,
};

export interface VaultServiceDeps {
  /** 設定・状態ファイルを置くディレクトリ（CLI: ~/.r2-vault 相当, デスクトップ: userData） */
  dataDir: string;
  /** 秘密の保管先。必須 */
  secrets: SecretStore;
  /** 既定の API URL を上書き（テスト用） */
  defaultApiUrl?: string;
  homeDir?: string;
  platform?: 'win32' | 'darwin';
  fetch?: typeof fetch;
  /** Scanner override for deterministic I/O error handling tests. */
  scan?: typeof scan;
}

interface ConfigState {
  config: VaultConfig;
  retentionDaysExplicit: boolean;
}

type Operation = RunStatus['running'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidInput(message = '入力内容を確認してください。'): VaultServiceError {
  return new VaultServiceError('invalid_input', message);
}

function internalError(): VaultServiceError {
  return new VaultServiceError('internal', '処理に失敗しました。');
}

function safeFailureText(error: string, token: string, key: Uint8Array): string {
  let message = error.slice(0, 2000);
  const encodedKey = Buffer.from(key).toString('base64');
  const hexKey = Buffer.from(key).toString('hex');
  for (const secret of [token, encodedKey, hexKey]) {
    if (secret.length > 0) message = message.replaceAll(secret, '[redacted]');
  }
  return message;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function cancelledError(): VaultServiceError {
  return new VaultServiceError('cancelled', '処理を中断しました。');
}

function validateApiUrl(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 2048) throw invalidInput();
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw invalidInput();
  }
  const localHttp = parsed.protocol === 'http:'
    && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]');
  if ((parsed.protocol !== 'https:' && !localHttp)
    || parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    throw invalidInput();
  }
  return parsed.toString().replace(/\/+$/, '');
}

function absoluteForPlatform(value: string, platform: 'win32' | 'darwin'): boolean {
  return platform === 'win32' ? win32.isAbsolute(value) : posix.isAbsolute(value);
}

function normalizePathForPlatform(value: string, platform: 'win32' | 'darwin'): string {
  return platform === 'win32' ? win32.normalize(value) : value;
}

function validateGlobList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_GLOB_COUNT) throw invalidInput();
  return value.map((item) => {
    if (typeof item !== 'string' || item.length === 0 || item.length > MAX_GLOB_LENGTH || /[\u0000-\u001f\u007f]/u.test(item)) {
      throw invalidInput();
    }
    return item;
  });
}

function validateSchedule(value: unknown): VaultConfig['schedule'] {
  if (!isRecord(value) || typeof value.mode !== 'string') throw invalidInput();
  if (value.mode === 'off' && Object.keys(value).length === 1) return { mode: 'off' };
  if (value.mode === 'hourly' && Object.keys(value).length === 1) return { mode: 'hourly' };
  if (value.mode === 'daily'
    && Object.keys(value).length === 2
    && typeof value.time === 'string'
    && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value.time)) {
    return { mode: 'daily', time: value.time };
  }
  if (value.mode === 'weekly'
    && Object.keys(value).length === 3
    && typeof value.time === 'string'
    && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value.time)
    && Number.isInteger(value.weekday)
    && (value.weekday as number) >= 0
    && (value.weekday as number) <= 6) {
    return { mode: 'weekly', time: value.time, weekday: value.weekday as number };
  }
  throw invalidInput();
}

function validateConfig(value: unknown, platform: 'win32' | 'darwin'): VaultConfig {
  if (!isRecord(value)) throw invalidInput();
  if (value.retentionDays !== undefined && value.retentionDays !== 0 && value.retentionDays !== 7) throw invalidInput();
  let roots: 'all' | string[];
  if (value.roots === 'all') {
    roots = 'all';
  } else if (Array.isArray(value.roots) && value.roots.length <= MAX_ROOT_COUNT) {
    roots = value.roots.map((root) => {
      if (typeof root !== 'string' || !absoluteForPlatform(root, platform) || /[\u0000-\u001f\u007f]/u.test(root)) {
        throw invalidInput();
      }
      return root;
    });
  } else {
    throw invalidInput();
  }
  return {
    apiUrl: validateApiUrl(value.apiUrl),
    retentionDays: value.retentionDays ?? 0,
    roots,
    exclude: validateGlobList(value.exclude),
    include: validateGlobList(value.include),
    schedule: validateSchedule(value.schedule),
  };
}

function defaultConfig(defaultApiUrl: string, platform: 'win32' | 'darwin'): VaultConfig {
  return validateConfig({
    apiUrl: defaultApiUrl,
    retentionDays: 0,
    roots: 'all',
    exclude: [],
    include: [],
    schedule: { mode: 'off' },
  }, platform);
}

function normalizePhrase(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/gu, ' ');
}

function isValidUserId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_USER_ID_LENGTH
    && !/[^a-z0-9-]/u.test(value);
}

function masterKeyName(userId: string): `master-key-${string}` {
  if (!isValidUserId(userId)) throw internalError();
  return `${MASTER_KEY_PREFIX}${userId}`;
}

type AccountResponse = Omit<AccountInfo, 'plan' | 'limits'> & {
  plan: PlanId | 'basic' | null;
  limits?: Omit<MeResponse['limits'], 'aiAddon'> & { aiAddon?: boolean };
};

function isUploadOpsUsage(value: unknown): value is UploadOpsUsage {
  return isRecord(value)
    && typeof value.used === 'number' && Number.isSafeInteger(value.used) && value.used >= 0
    && typeof value.limit === 'number' && Number.isSafeInteger(value.limit) && value.limit >= 0
    && typeof value.resetsAt === 'string' && isIsoTimestamp(value.resetsAt);
}

function isValidMe(value: unknown): value is AccountResponse {
  if (!isRecord(value) || !isValidUserId(value.userId)
    || typeof value.email !== 'string' || value.email.length > MAX_EMAIL_LENGTH
    || (value.plan !== null && !PLAN_IDS.includes(value.plan as PlanId)
      && !(value.plan === 'basic' && value.limits === undefined))
    || typeof value.subscriptionStatus !== 'string'
    || !(SUBSCRIPTION_STATUSES as readonly string[]).includes(value.subscriptionStatus)
    || !isRecord(value.usage)) return false;
  const validUsage = Number.isSafeInteger(value.usage.bytesUsed) && (value.usage.bytesUsed as number) >= 0
    && Number.isSafeInteger(value.usage.quotaBytes) && (value.usage.quotaBytes as number) >= 0;
  if (value.uploadOps !== undefined && !isUploadOpsUsage(value.uploadOps)) return false;
  if (value.manifestUploadOps !== undefined && !isUploadOpsUsage(value.manifestUploadOps)) return false;
  if (!validUsage || value.limits === undefined) return validUsage;
  if (!isRecord(value.limits)) return false;
  const validSyncLimit = value.limits.monthlySyncLimit === null
    || (Number.isSafeInteger(value.limits.monthlySyncLimit) && (value.limits.monthlySyncLimit as number) >= 0);
  return validSyncLimit
    && Number.isSafeInteger(value.limits.syncsUsedThisMonth) && (value.limits.syncsUsedThisMonth as number) >= 0
    && (value.limits.aiAddon === undefined || typeof value.limits.aiAddon === 'boolean')
    && typeof value.limits.llmEnabled === 'boolean'
    && (value.billing === undefined
      || (isRecord(value.billing) && typeof value.billing.portalAvailable === 'boolean'));
}

function normalizeMe(value: unknown): AccountInfo | undefined {
  if (!isValidMe(value)) return undefined;
  const { plan, limits, userId, email, subscriptionStatus, usage, uploadOps, manifestUploadOps } = value;
  const account = {
    userId, email, subscriptionStatus, usage,
    ...(uploadOps ? { uploadOps: { used: uploadOps.used, limit: uploadOps.limit, resetsAt: uploadOps.resetsAt } } : {}),
    ...(manifestUploadOps ? { manifestUploadOps: {
      used: manifestUploadOps.used, limit: manifestUploadOps.limit, resetsAt: manifestUploadOps.resetsAt,
    } } : {}),
  };
  if (limits !== undefined && plan !== 'basic') {
    const billing = value.billing === undefined ? undefined : { portalAvailable: value.billing.portalAvailable };
    return {
      ...account, plan, limits: { ...limits, aiAddon: limits.aiAddon ?? false },
      ...(billing ? { billing } : {}),
    };
  }
  const normalizedPlan = plan === 'basic' ? 'plus' : plan === 'plus' ? 'pro' : plan === 'pro' ? 'ultra' : plan;
  return { ...account, plan: normalizedPlan, limits: { ...DEFAULT_ACCOUNT_LIMITS }, legacyPlan: plan };
}

function isIsoTimestamp(value: string): boolean {
  const match = /^([+-]\d{6}|\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/u.exec(value);
  if (!match) return false;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, timezone] = match;
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = secondText === undefined ? 0 : Number(secondText);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  const year = Number(yearText);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthLengths = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > (monthLengths[month - 1] ?? 0)) return false;
  if (timezone !== 'Z') {
    const offsetHour = Number(timezone.slice(1, 3));
    const offsetMinute = Number(timezone.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) return false;
  }
  return Number.isFinite(Date.parse(value));
}

function isBackupResult(value: unknown): value is BackupResult {
  if (!isRecord(value)
    || typeof value.startedAt !== 'string' || !Number.isFinite(Date.parse(value.startedAt))
    || typeof value.finishedAt !== 'string' || !Number.isFinite(Date.parse(value.finishedAt))
    || !Number.isSafeInteger(value.uploaded) || (value.uploaded as number) < 0
    || !Array.isArray(value.failed) || !Array.isArray(value.warnings)
    || !Number.isSafeInteger(value.retainedVersionBytes) || (value.retainedVersionBytes as number) < 0) return false;
  if (!value.failed.every((item: unknown) => isRecord(item) && typeof item.path === 'string' && typeof item.error === 'string')) return false;
  if (!value.warnings.every((item: unknown) => typeof item === 'string')) return false;
  if (value.deferredUploads !== undefined && (typeof value.deferredUploads !== 'number'
    || !Number.isSafeInteger(value.deferredUploads) || value.deferredUploads < 1)) return false;
  if (value.limitScope !== undefined && value.limitScope !== 'data' && value.limitScope !== 'manifest') return false;
  if (value.usage !== undefined && (!isRecord(value.usage)
    || !Number.isSafeInteger(value.usage.bytesUsed) || (value.usage.bytesUsed as number) < 0
    || !Number.isSafeInteger(value.usage.quotaBytes) || (value.usage.quotaBytes as number) < 0)) return false;
  return true;
}

function decodeApiErrorCode(value: unknown): ApiErrorCode | undefined {
  if (!isRecord(value) || !isRecord(value.error) || typeof value.error.code !== 'string') return undefined;
  const code = value.error.code;
  const valid: readonly string[] = ['unauthorized', 'invalid_request', 'subscription_inactive', 'quota_exceeded', 'sync_limit_exceeded', 'upload_limit_exceeded', 'plan_not_allowed', 'rate_limited', 'llm_budget_exceeded', 'billing_unavailable', 'payment_method_required', 'ai_addon_period_ending', 'not_found', 'internal'];
  return valid.includes(code) ? code as ApiErrorCode : undefined;
}

function uploadLimitMessage(scope?: UploadLimitScope): string {
  return scope === 'manifest' ? MANIFEST_LIMIT_MESSAGE : UPLOAD_LIMIT_MESSAGE;
}

function apiErrorToService(error: unknown): VaultServiceError {
  if (!(error instanceof VaultApiError)) return internalError();
  switch (error.code) {
    case 'unauthorized': return new VaultServiceError('not_signed_in', 'ログインし直してください。');
    case 'subscription_inactive': return new VaultServiceError('subscription_inactive', '有効なプランが必要です。');
    case 'quota_exceeded': return new VaultServiceError('quota_exceeded', '保存容量を超えました。');
    case 'sync_limit_exceeded': return new VaultServiceError('sync_limit_exceeded', '今月の同期上限に達しました。');
    case 'upload_limit_exceeded':
      return new VaultServiceError(error.code, uploadLimitMessage(error.limitScope), error.limitScope);
    case 'plan_not_allowed': return new VaultServiceError('plan_not_allowed', 'この機能は現在のプランでは利用できません。');
    case 'billing_unavailable':
      return new VaultServiceError('billing_unavailable', '支払いの受付を準備中です。しばらくしてからお試しください。');
    case 'payment_method_required': return new VaultServiceError('payment_method_required', '支払い方法を確認してください。管理ポータルで支払い方法を更新してから、もう一度お試しください。');
    case 'ai_addon_period_ending': return new VaultServiceError('ai_addon_period_ending', '課金期間の終わりが近いため、今は追加できません。次の期間が始まってから追加してください。');
    case 'invalid_request': return invalidInput();
    case 'internal':
      return error.status === undefined || error.status >= 500
        ? new VaultServiceError('network', 'サーバーに接続できませんでした。')
        : internalError();
    case 'rate_limited':
    case 'llm_budget_exceeded':
      return new VaultServiceError('network', 'しばらくしてからもう一度お試しください。');
    case 'not_found': return invalidInput();
    default: return internalError();
  }
}

function errorFromHttp(status: number, body: unknown, authEndpoint = false, accountDelete = false): VaultServiceError {
  const apiCode = decodeApiErrorCode(body);
  if (authEndpoint && (status === 400 || status === 401)) {
    return new VaultServiceError('bad_credentials', 'メールアドレスまたはパスワードを確認してください。');
  }
  if (accountDelete && status === 401) {
    return new VaultServiceError('bad_credentials', 'パスワードを確認してください。');
  }
  if (status === 401 || apiCode === 'unauthorized') return new VaultServiceError('not_signed_in', 'ログインし直してください。');
  if (apiCode === 'subscription_inactive') return new VaultServiceError('subscription_inactive', '有効なプランが必要です。');
  if (apiCode === 'quota_exceeded') return new VaultServiceError('quota_exceeded', '保存容量を超えました。');
  if (apiCode === 'sync_limit_exceeded') return new VaultServiceError('sync_limit_exceeded', '今月の同期上限に達しました。');
  if (apiCode === 'upload_limit_exceeded') {
    const scope = isRecord(body) ? body.limitScope : undefined;
    const limitScope = scope === 'manifest' || scope === 'data' ? scope : undefined;
    return new VaultServiceError(apiCode, uploadLimitMessage(limitScope), limitScope);
  }
  if (apiCode === 'plan_not_allowed') return new VaultServiceError('plan_not_allowed', 'この機能は現在のプランでは利用できません。');
  if (apiCode === 'billing_unavailable') {
    return new VaultServiceError('billing_unavailable', '支払いの受付を準備中です。しばらくしてからお試しください。');
  }
  if (apiCode === 'payment_method_required') return new VaultServiceError('payment_method_required', '支払い方法を確認してください。管理ポータルで支払い方法を更新してから、もう一度お試しください。');
  if (apiCode === 'ai_addon_period_ending') return new VaultServiceError('ai_addon_period_ending', '課金期間の終わりが近いため、今は追加できません。次の期間が始まってから追加してください。');
  if (status >= 500 || status === 429 || apiCode === 'rate_limited') {
    return new VaultServiceError('network', 'サーバーに接続できませんでした。');
  }
  if (status === 400 || apiCode === 'invalid_request') return invalidInput();
  return internalError();
}

async function parseJsonResponse(response: Response): Promise<unknown> {
  const text = await response.text().catch((error: unknown) => {
    if (isAbortError(error)) throw cancelledError();
    throw new VaultServiceError('network', 'サーバーに接続できませんでした。');
  });
  if (text.trim() === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw internalError();
  }
}

function abortException(): Error {
  const error = new Error('Request aborted');
  error.name = 'AbortError';
  return error;
}

function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortException());
  return new Promise((resolveSleep, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolveSleep();
    }, milliseconds);
    const abort = (): void => {
      clearTimeout(timer);
      reject(abortException());
    };
    signal?.addEventListener('abort', abort, { once: true });
  });
}

function trackUploadProgress(body: BodyInit | null | undefined, onProgress: () => void) {
  const source = body instanceof Readable
    ? Readable.toWeb(body, { strategy: { highWaterMark: 0 } }) as ReadableStream<Uint8Array>
    : body instanceof ReadableStream ? body as ReadableStream<Uint8Array> : undefined;
  let chunk: Uint8Array | undefined = body instanceof Uint8Array ? body : undefined;
  if (!source && !chunk) return undefined;

  const reader = source?.getReader();
  let stopped = false;
  let streamController: ReadableStreamDefaultController<Uint8Array>;
  const release = (cancel: boolean, reason?: unknown): void => {
    stopped = true;
    chunk = undefined;
    if (cancel) void reader?.cancel(reason).catch(() => undefined);
    reader?.releaseLock();
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { streamController = controller; },
    async pull(controller) {
      try {
        while (!chunk?.byteLength && reader) {
          const next = await reader.read();
          if (stopped) return;
          if (next.done) break;
          chunk = next.value;
        }
      } catch (error) {
        if (stopped) return;
        release(false);
        throw error;
      }
      if (!chunk?.byteLength) {
        release(false);
        controller.close();
        return;
      }
      const next = chunk.subarray(0, UPLOAD_CHUNK_BYTES);
      chunk = chunk.subarray(next.byteLength);
      onProgress();
      controller.enqueue(next);
    },
    cancel(reason) {
      if (!stopped) release(true, reason);
    },
  }, { highWaterMark: 0 });
  return {
    body: stream,
    stop(reason?: unknown): void {
      if (stopped) return;
      release(true, reason);
      if (reason === undefined) streamController.close();
      else streamController.error(reason);
    },
  };
}

export function createTimedFetch(fetchImpl: typeof fetch, signal?: AbortSignal): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (signal?.aborted || requestSignal?.aborted) throw abortException();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let abortBody: (() => void) | undefined;
    let finished = false;
    const abortFromParent = (): void => controller.abort(abortException());
    const finish = (): void => {
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortFromParent);
      if (requestSignal !== signal) requestSignal?.removeEventListener('abort', abortFromParent);
      if (abortBody) controller.signal.removeEventListener('abort', abortBody);
    };
    const resetTimeout = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(new TypeError('Request timed out')), REQUEST_TIMEOUT_MS);
    };
    signal?.addEventListener('abort', abortFromParent, { once: true });
    if (requestSignal !== signal) requestSignal?.addEventListener('abort', abortFromParent, { once: true });
    resetTimeout();

    let response: Response;
    let upload: ReturnType<typeof trackUploadProgress>;
    const abortUpload = (): void => upload?.stop(controller.signal.reason);
    try {
      if (init?.method === 'PUT') upload = trackUploadProgress(init.body, resetTimeout);
      if (upload) controller.signal.addEventListener('abort', abortUpload, { once: true });
      // Keep the original Content-Length and let fetch pull chunks with backpressure.
      const streamingBody = upload && { body: upload.body, duplex: 'half' };
      response = await fetchImpl(input, { ...init, ...streamingBody, signal: controller.signal });
      if (controller.signal.aborted) {
        void response.body?.cancel().catch(() => undefined);
        controller.signal.throwIfAborted();
      }
    } catch {
      finish();
      controller.signal.throwIfAborted();
      throw new TypeError('Network request failed');
    } finally {
      if (upload) {
        controller.signal.removeEventListener('abort', abortUpload);
        upload.stop();
      }
    }
    if (!response.body) {
      finish();
      return response;
    }

    const reader = response.body.getReader();
    const release = (): void => {
      finish();
      reader.releaseLock();
    };
    const cancel = (reason: unknown): void => {
      // Cancellation must settle even if the upstream transport stalls.
      const cancellation = reader.cancel(reason);
      release();
      void cancellation.catch(() => undefined);
    };
    resetTimeout();
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        abortBody = () => {
          stream.error(controller.signal.reason);
          cancel(controller.signal.reason);
        };
        controller.signal.addEventListener('abort', abortBody, { once: true });
        void reader.closed.catch((error: unknown) => {
          if (finished) return;
          release();
          stream.error(error);
        });
      },
      async pull(stream) {
        const chunk = await reader.read();
        if (finished) return;
        if (chunk.done) {
          release();
          stream.close();
        } else {
          if (chunk.value.byteLength > 0) resetTimeout();
          stream.enqueue(chunk.value);
        }
      },
      cancel,
    }, { highWaterMark: 0 });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}

function createVaultService(deps: VaultServiceDeps): VaultService {
  const requestedPlatform = deps.platform ?? process.platform;
  if (requestedPlatform !== 'win32' && requestedPlatform !== 'darwin') throw invalidInput('この OS は対応していません。');
  const platform: 'win32' | 'darwin' = requestedPlatform;
  if (typeof deps.dataDir !== 'string' || deps.dataDir.length === 0 || !isAbsolute(deps.dataDir)) throw invalidInput();
  const dataDir = resolve(deps.dataDir);
  const configPath = join(dataDir, 'config.json');
  const statusPath = join(dataDir, 'status.json');
  const defaultApiUrl = deps.defaultApiUrl ?? DEFAULT_API_URL;
  const homeDir = deps.homeDir ?? homedir();
  const baseFetch = deps.fetch ?? globalThis.fetch;
  const scanFiles = deps.scan ?? scan;

  let configPromise: Promise<ConfigState> | undefined;
  let configWrite = Promise.resolve();
  let configUpdateQueue = Promise.resolve();
  let running: Operation = null;
  let operationLocked = false;
  let accountDeletionInProgress = false;
  let lastBackup: BackupResult | undefined;
  let pendingRecoveryPhrase: { userId: string; phrase: string } | undefined;

  async function atomicWrite(filePath: string, contents: string): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true });
    const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(temporaryPath, 'wx', 0o600);
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temporaryPath, filePath);
    } catch {
      await handle?.close().catch(() => undefined);
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw internalError();
    }
  }

  async function quarantine(filePath: string): Promise<void> {
    try {
      await rename(filePath, `${filePath}.corrupt-${Date.now()}-${randomUUID()}`);
    } catch (error) {
      if (!isRecord(error) || error.code !== 'ENOENT') throw internalError();
    }
  }

  function cloneConfig(value: VaultConfig): VaultConfig {
    return {
      ...value,
      roots: value.roots === 'all' ? 'all' : [...value.roots],
      exclude: [...value.exclude],
      include: [...value.include],
      schedule: { ...value.schedule },
    };
  }

  function serializeConfig(value: VaultConfig, retentionDaysExplicit: boolean): string {
    const serialized: Record<string, unknown> = { ...value };
    if (!retentionDaysExplicit) delete serialized.retentionDays;
    return JSON.stringify(serialized, null, 2);
  }

  async function readConfig(): Promise<ConfigState> {
    const fallback = defaultConfig(defaultApiUrl, platform);
    let raw: string;
    try {
      raw = await readFile(configPath, 'utf8');
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') {
        await atomicWrite(configPath, serializeConfig(fallback, false));
        return { config: fallback, retentionDaysExplicit: false };
      }
      throw internalError();
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      await quarantine(configPath);
      await atomicWrite(configPath, serializeConfig(fallback, false));
      return { config: fallback, retentionDaysExplicit: false };
    }
    try {
      return {
        config: validateConfig(parsed, platform),
        retentionDaysExplicit: isRecord(parsed) && Object.prototype.hasOwnProperty.call(parsed, 'retentionDays'),
      };
    } catch {
      await quarantine(configPath);
      await atomicWrite(configPath, serializeConfig(fallback, false));
      return { config: fallback, retentionDaysExplicit: false };
    }
  }

  async function getConfigStateInternal(): Promise<ConfigState> {
    configPromise ??= readConfig().catch((error: unknown) => {
      configPromise = undefined;
      if (error instanceof VaultServiceError) throw error;
      throw internalError();
    });
    const value = await configPromise;
    return { config: cloneConfig(value.config), retentionDaysExplicit: value.retentionDaysExplicit };
  }

  async function getConfigInternal(): Promise<VaultConfig> {
    return (await getConfigStateInternal()).config;
  }

  async function setConfigInternal(value: VaultConfig, retentionDaysExplicit: boolean): Promise<VaultConfig> {
    const next = validateConfig(value, platform);
    const serialized = serializeConfig(next, retentionDaysExplicit);
    const write = configWrite.catch(() => undefined).then(() => atomicWrite(configPath, serialized));
    configWrite = write;
    try {
      await write;
    } catch (error) {
      configPromise = undefined;
      if (error instanceof VaultServiceError) throw error;
      throw internalError();
    }
    configPromise = Promise.resolve({ config: next, retentionDaysExplicit });
    return cloneConfig(next);
  }

  type SecretName = 'session-token' | `master-key-${string}`;

  async function readSecret(name: SecretName): Promise<Uint8Array | null> {
    try {
      return await deps.secrets.get(name);
    } catch {
      throw internalError();
    }
  }

  async function writeSecret(name: SecretName, value: Uint8Array): Promise<void> {
    try {
      await deps.secrets.set(name, value);
    } catch {
      throw internalError();
    }
  }

  async function deleteSecret(name: SecretName): Promise<void> {
    try {
      await deps.secrets.delete(name);
    } catch {
      throw internalError();
    }
  }

  async function tokenValue(): Promise<string | null> {
    const stored = await readSecret('session-token');
    if (stored === null) return null;
    if (stored.byteLength === 0 || stored.byteLength > 8192) return null;
    try {
      const token = new TextDecoder('utf-8', { fatal: true }).decode(stored);
      return token.trim() === '' || /[\s\u0000-\u001f\u007f]/u.test(token) ? null : token;
    } catch {
      return null;
    }
  }

  async function masterKeyValue(userId: string): Promise<Uint8Array | null> {
    const key = await readSecret(masterKeyName(userId));
    return key?.byteLength === 32 ? new Uint8Array(key) : null;
  }

  async function saveAuthSession(path: '/v1/auth/register' | '/v1/auth/login', input: { email: string; password: string }): Promise<SessionInfo> {
    if (typeof input.email !== 'string' || typeof input.password !== 'string') throw invalidInput();
    const email = input.email.trim().toLowerCase();
    const password = input.password;
    if (email.length < 3 || email.length > MAX_EMAIL_LENGTH || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)
      || password.length < 10 || password.length > MAX_PASSWORD_LENGTH) {
      throw new VaultServiceError('bad_credentials', 'メールアドレスまたはパスワードを確認してください。');
    }
    const config = await getConfigInternal();
    const body: AuthRequest = { email, password };
    const response = await request(config.apiUrl, path, 'POST', body);
    if (!response.ok) throw errorFromHttp(response.status, await parseJsonResponse(response).catch(() => undefined), true);
    const result = await parseJsonResponse(response);
    if (!isRecord(result) || typeof result.token !== 'string' || result.token.length === 0 || result.token.length > 8192
      || /[\s\u0000-\u001f\u007f]/u.test(result.token)
      || !isValidUserId(result.userId)) {
      throw internalError();
    }
    const auth: AuthResponse = { token: result.token, userId: result.userId };
    await writeSecret('session-token', new TextEncoder().encode(auth.token));
    return { userId: auth.userId, email };
  }

  async function request(
    apiUrl: string,
    path: string,
    method: 'GET' | 'POST' | 'DELETE',
    body?: unknown,
    bearer?: string,
    retry = true,
    signal?: AbortSignal,
  ): Promise<Response> {
    const fetchWithTimeout = createTimedFetch(baseFetch, signal);
    const headers = new Headers({ accept: 'application/json' });
    if (body !== undefined) headers.set('content-type', 'application/json');
    if (bearer !== undefined) headers.set('authorization', `Bearer ${bearer}`);
    const serialized = body === undefined ? undefined : JSON.stringify(body);
    for (let attempt = 0; ; attempt += 1) {
      let response: Response;
      try {
        response = await fetchWithTimeout(`${apiUrl}${path}`, {
          method, headers, body: serialized,
          // 307/308 で課金 POST が再送されるのも防ぐ。
          redirect: method === 'POST' && !retry ? 'error' : 'follow',
        });
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) throw cancelledError();
        if (!retry || attempt >= REQUEST_RETRIES) throw new VaultServiceError('network', 'サーバーに接続できませんでした。');
        await sleep(100 * (2 ** attempt), signal).catch(() => { throw cancelledError(); });
        continue;
      }
      if (!retry || (response.status < 500 && response.status !== 429) || attempt >= REQUEST_RETRIES) return response;
      await response.body?.cancel().catch(() => undefined);
      await sleep(100 * (2 ** attempt), signal).catch(() => { throw cancelledError(); });
    }
  }

  async function authenticatedJson(
    path: string,
    method: 'GET' | 'POST',
    body?: unknown,
    signal?: AbortSignal,
    tokenOverride?: string,
  ): Promise<unknown> {
    const token = tokenOverride ?? await tokenValue();
    if (!token) throw new VaultServiceError('not_signed_in', 'ログインしてください。');
    const config = await getConfigInternal();
    // Checkout 作成・契約変更は、応答を失ってもサーバー側で完了している可能性がある。
    const retry = method === 'GET' || path === '/v1/billing/portal';
    const response = await request(config.apiUrl, path, method, body, token, retry, signal);
    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      throw new VaultServiceError('not_signed_in', 'ログインし直してください。');
    }
    if (!response.ok) throw errorFromHttp(response.status, await parseJsonResponse(response).catch(() => undefined));
    return parseJsonResponse(response);
  }

  async function readAccount(signal?: AbortSignal, tokenOverride?: string): Promise<AccountInfo> {
    const value = await authenticatedJson('/v1/me', 'GET', undefined, signal, tokenOverride);
    const account = normalizeMe(value);
    if (account === undefined) throw internalError();
    return account;
  }

  async function readLastBackup(): Promise<BackupResult | undefined> {
    let raw: string;
    try {
      raw = await readFile(statusPath, 'utf8');
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') return undefined;
      throw internalError();
    }
    let value: unknown;
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      await quarantine(statusPath);
      return undefined;
    }
    if (!isBackupResult(value)) {
      await quarantine(statusPath);
      return undefined;
    }
    return value;
  }

  async function requireBackupCredentials(signal?: AbortSignal): Promise<{
    token: string; key: Uint8Array; userId: string; account: AccountInfo;
  }> {
    const token = await tokenValue();
    if (!token) throw new VaultServiceError('not_signed_in', 'ログインしてください。');
    const account = await readAccount(signal, token);
    const key = await masterKeyValue(account.userId);
    if (!key) throw new VaultServiceError('no_key', 'この端末に暗号鍵がありません。');
    return { token, key, userId: account.userId, account };
  }

  async function clearUserState(userId: string): Promise<void> {
    const stateDirectory = join(dataDir, 'state');
    const stateFileName = `sync-${createHash('sha256').update(userId).digest('hex')}.json`;
    let names: string[];
    try {
      names = await readdir(stateDirectory);
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') return;
      throw internalError();
    }
    await Promise.all(names
      .filter((name) => name === stateFileName || name.startsWith(`${stateFileName}.`))
      .map((name) => rm(join(stateDirectory, name), { recursive: true, force: true })));
  }

  async function cleanupDeletedAccount(userId: string): Promise<void> {
    const cleanup = await Promise.allSettled([
      deleteSecret('session-token'),
      deleteSecret(masterKeyName(userId)),
      clearUserState(userId),
      rm(statusPath, { force: true }),
    ]);
    lastBackup = undefined;
    if (cleanup.some((result) => result.status === 'rejected')) throw internalError();
  }

  async function validateRestoreDestination(destDir: string): Promise<string> {
    const resolved = resolve(destDir);
    try {
      const targetInfo = await stat(resolved);
      if (!targetInfo.isDirectory()) throw invalidInput('復元先はフォルダーを指定してください。');
      await access(resolved, 2);
      return resolved;
    } catch (error) {
      if (error instanceof VaultServiceError) throw error;
      if (!isRecord(error) || error.code !== 'ENOENT') throw invalidInput('復元先を作成できません。');
    }
    let ancestor = dirname(resolved);
    while (true) {
      try {
        const info = await stat(ancestor);
        if (!info.isDirectory()) throw invalidInput('復元先を作成できません。');
        await access(ancestor, 2);
        return resolved;
      } catch (error) {
        if (error instanceof VaultServiceError) throw error;
        if (!isRecord(error) || error.code !== 'ENOENT') throw invalidInput('復元先を作成できません。');
      }
      const parent = dirname(ancestor);
      if (parent === ancestor) throw invalidInput('復元先を作成できません。');
      ancestor = parent;
    }
  }

  function progressReporter(callback?: (event: ProgressEvent) => void): (event: ProgressEvent, force?: boolean) => void {
    let lastAt = 0;
    let lastPhase: ProgressEvent['phase'] | undefined;
    return (event, force = false) => {
      if (!callback) return;
      const now = Date.now();
      if (!force && event.phase === lastPhase && now - lastAt < 100) return;
      lastAt = now;
      lastPhase = event.phase;
      try {
        callback({ ...event });
      } catch {
        // UI progress reporting must not interrupt backup work.
      }
    };
  }

  async function makeCandidates(
    config: VaultConfig,
    signal: AbortSignal | undefined,
    report: (event: ProgressEvent, force?: boolean) => void,
    { token, account }: { token: string; account: AccountInfo },
  ): Promise<{
    candidates: Array<{ entry: FileEntry; classification: Classification }>;
    scanned: number;
    verdicts: Record<Verdict, number>;
    skipReasons: Map<string, number>;
    largestReview: Array<{ path: string; size: number }>;
    scope: { scannedRoots: string[]; unreadable: string[] };
  }> {
    const roots = config.roots === 'all' ? await listScanRoots(platform) : config.roots;
    const scannedRoots = new Set<string>();
    const unreadable = new Set<string>();
    const protectPath = (path: string): void => {
      const normalized = normalizePathForPlatform(path, platform);
      scannedRoots.delete(normalized);
      unreadable.add(normalized);
    };
    for (const root of roots) {
      if (signal?.aborted) throw cancelledError();
      try {
        const rootInfo = await lstat(root);
        if (rootInfo.isFile() || rootInfo.isDirectory()) {
          scannedRoots.add(normalizePathForPlatform(root, platform));
        } else {
          protectPath(root);
        }
      } catch {
        protectPath(root);
      }
    }
    if (signal?.aborted) throw cancelledError();
    const llm = account.limits.llmEnabled ? createApiClient({
      baseUrl: config.apiUrl,
      token,
      fetch: createTimedFetch(baseFetch, signal),
      homeDir,
      platform,
      sleep: (milliseconds) => sleep(milliseconds, signal),
    }) : undefined;
    const classifier = createClassifier({
      platform, homeDir, userRules: { exclude: config.exclude, include: config.include }, ...(llm ? { llm } : {}),
    });
    const candidates: Array<{ entry: FileEntry; classification: Classification }> = [];
    const verdicts: Record<Verdict, number> = { keep: 0, skip: 0, review: 0 };
    const skipReasons = new Map<string, number>();
    const largestReview: Array<{ path: string; size: number }> = [];
    let scanned = 0;
    let classified = 0;
    let batch: FileEntry[] = [];

    const classifyBatch = async (): Promise<void> => {
      if (batch.length === 0) return;
      if (signal?.aborted) throw cancelledError();
      report({ phase: 'classify', done: classified, total: 0 });
      const entries = batch;
      batch = [];
      let classifications: Classification[];
      try {
        classifications = await classifier.classify(entries);
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) throw cancelledError();
        throw apiErrorToService(error);
      }
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        const classification = classifications[index];
        if (!entry || !classification) continue;
        verdicts[classification.verdict] += 1;
        if (classification.verdict === 'skip') {
          skipReasons.set(classification.reason, (skipReasons.get(classification.reason) ?? 0) + 1);
        }
        candidates.push({ entry, classification });
        if (classification.verdict === 'review') {
          largestReview.push({ path: entry.path, size: entry.size });
          largestReview.sort((left, right) => right.size - left.size || left.path.localeCompare(right.path));
          if (largestReview.length > 10) largestReview.length = 10;
        }
      }
      classified += entries.length;
      report({ phase: 'classify', done: classified, total: 0, ...(entries.at(-1) ? { path: entries.at(-1)!.path } : {}) });
    };

    try {
      const scanOptions = {
        platform,
        signal,
        onError: protectPath,
        onSkip: protectPath,
      };
      for await (const entry of scanFiles(roots, scanOptions)) {
        if (signal?.aborted) throw cancelledError();
        scanned += 1;
        batch.push(entry);
        report({ phase: 'scan', done: scanned, total: 0, path: entry.path });
        if (batch.length >= SCAN_BATCH_SIZE) await classifyBatch();
      }
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw cancelledError();
      throw error instanceof VaultServiceError ? error : internalError();
    }
    if (signal?.aborted) throw cancelledError();
    await classifyBatch();
    return { candidates, scanned, verdicts, skipReasons, largestReview, scope: { scannedRoots: [...scannedRoots], unreadable: [...unreadable] } };
  }

  function createEngine(
    token: string,
    key: Uint8Array,
    userId: string,
    config: VaultConfig,
    retentionDaysExplicit: boolean,
    signal?: AbortSignal,
    syncLimitGuard?: { reached: boolean },
  ) {
    const fetchForOperation = createTimedFetch(baseFetch, signal);
    const guardedFetch: typeof fetch = async (input, init) => {
      if (syncLimitGuard?.reached) {
        const url = input instanceof Request ? input.url : String(input);
        const apiPath = url.startsWith(`${config.apiUrl}/`) ? url.slice(config.apiUrl.length) : undefined;
        const adoptingManifest = apiPath === '/v1/storage/commit' && typeof init?.body === 'string'
          && JSON.parse(init.body).manifest !== undefined;
        if (init?.method === 'PUT' || adoptingManifest || apiPath === '/v1/storage/upload-urls'
          || apiPath === '/v1/storage/multipart/create' || apiPath === '/v1/storage/multipart/part-urls') {
          return Response.json({ error: { code: 'sync_limit_exceeded', message: 'Monthly sync limit reached' } }, { status: 403 });
        }
      }
      const response = await fetchForOperation(input, init);
      // Successful object PUTs are consumed only through status and headers (including multipart ETags).
      // A rejected PUT keeps its body: the engine reads a 403 body to tell upload_limit_exceeded from an expired URL.
      // Failed object downloads are consumed only through status.
      if ((init?.method === 'PUT' && response.ok) || (init?.method === 'GET' && !response.ok)) {
        await response.body?.cancel().catch(() => undefined);
      }
      if (syncLimitGuard && init?.method === 'POST' && response.status === 403) {
        // The engine can record a storage API error as a per-file failure.
        // Report the monthly limit at backup level and stop later sync requests.
        const payload: unknown = await response.clone().json().catch(() => undefined);
        if (decodeApiErrorCode(payload) === 'sync_limit_exceeded') {
          syncLimitGuard.reached = true;
        }
      }
      return response;
    };
    const api = createApiClient({
      baseUrl: config.apiUrl,
      token,
      fetch: guardedFetch,
      homeDir,
      platform,
      sleep: (milliseconds) => sleep(milliseconds, signal),
    });
    const stateStore = createFileStateStore(join(dataDir, 'state'), userId);
    return createSyncEngine({
      api,
      crypto: vaultCrypto,
      key,
      ...(retentionDaysExplicit ? { retentionDays: config.retentionDays } : {}),
      stateStore,
      fetch: guardedFetch,
    });
  }

  async function runExclusive<T>(
    operation: Exclude<Operation, null>,
    signal: AbortSignal | undefined,
    task: (report: (event: ProgressEvent, force?: boolean) => void) => Promise<T>,
    onProgress?: (event: ProgressEvent) => void,
    cancelledResult?: (result: T) => T | undefined,
  ): Promise<T> {
    if (operationLocked) throw new VaultServiceError('busy', '別の処理が実行中です。');
    if (signal?.aborted) throw cancelledError();
    operationLocked = true;
    running = operation;
    const report = progressReporter(onProgress);
    try {
      const result = await task(report);
      const partialResult = signal?.aborted ? cancelledResult?.(result) : undefined;
      if (signal?.aborted && partialResult === undefined) throw cancelledError();
      report({ phase: 'done', done: 1, total: 1 }, true);
      return partialResult ?? result;
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw cancelledError();
      if (error instanceof VaultServiceError) throw error;
      if (error instanceof VaultApiError) throw apiErrorToService(error);
      throw internalError();
    } finally {
      running = null;
      operationLocked = false;
    }
  }

  async function makePlan(
    config: VaultConfig,
    credentials: Awaited<ReturnType<typeof requireBackupCredentials>>,
    retentionDaysExplicit: boolean,
    signal: AbortSignal | undefined,
    report: (event: ProgressEvent, force?: boolean) => void,
  ): Promise<PlanReport> {
    const collected = await makeCandidates(config, signal, report, credentials);
    const engine = createEngine(credentials.token, credentials.key, credentials.userId, config, retentionDaysExplicit, signal);
    let items: SyncPlanItem[];
    try {
      items = await engine.plan(collected.candidates, { scope: collected.scope });
    } catch (error) {
      throw apiErrorToService(error);
    }
    if (signal?.aborted) throw cancelledError();
    const sizes = new Map(collected.candidates.map(({ entry }) => [entry.path, entry.size]));
    const summary = {
      scannedFiles: collected.scanned,
      verdicts: collected.verdicts,
      uploadFiles: 0,
      uploadBytes: 0,
      unchangedFiles: 0,
      markMissingFiles: 0,
      deleteExpiredFiles: 0,
    };
    for (const item of items) {
      if (item.action === 'upload') {
        summary.uploadFiles += 1;
        const size = sizes.get(item.path) ?? item.size;
        summary.uploadBytes += vaultCrypto.ciphertextSize(size);
      } else if (item.action === 'unchanged') summary.unchangedFiles += 1;
      else if (item.action === 'mark-missing') summary.markMissingFiles += 1;
      else summary.deleteExpiredFiles += 1;
    }
    return {
      items,
      summary,
      topSkipReasons: [...collected.skipReasons.entries()]
        .map(([reason, count]) => ({ reason, count }))
        .sort((left, right) => right.count - left.count || left.reason.localeCompare(right.reason))
        .slice(0, 10),
      largestReview: collected.largestReview,
    };
  }

  async function saveBackupResult(result: BackupResult): Promise<void> {
    await atomicWrite(statusPath, JSON.stringify(result, null, 2));
    lastBackup = result;
  }

  async function getLastBackup(): Promise<BackupResult | undefined> {
    if (lastBackup !== undefined) return lastBackup;
    lastBackup = await readLastBackup();
    return lastBackup;
  }

  return {
    async getConfig() {
      return getConfigInternal();
    },
    async updateConfig(patch) {
      if (!isRecord(patch)) throw invalidInput();
      const allowed = ['apiUrl', 'retentionDays', 'roots', 'exclude', 'include', 'schedule'];
      if (Object.keys(patch).some((key) => !allowed.includes(key))) throw invalidInput();
      const update = configUpdateQueue.catch(() => undefined).then(async () => {
        const current = await getConfigStateInternal();
        const retentionDaysWasSet = Object.prototype.hasOwnProperty.call(patch, 'retentionDays')
          && patch.retentionDays !== undefined;
        const configPatch = { ...patch };
        if (!retentionDaysWasSet) delete configPatch.retentionDays;
        const retentionDaysExplicit = current.retentionDaysExplicit
          || retentionDaysWasSet;
        return setConfigInternal({ ...current.config, ...configPatch } as VaultConfig, retentionDaysExplicit);
      });
      configUpdateQueue = update.then(() => undefined, () => undefined);
      return update;
    },
    async getSession() {
      const token = await tokenValue();
      if (!token) return null;
      try {
        const me = await readAccount();
        return { userId: me.userId, email: me.email };
      } catch (error) {
        if (error instanceof VaultServiceError && error.code === 'not_signed_in') {
          await deleteSecret('session-token');
          return null;
        }
        throw error;
      }
    },
    async hasKey() {
      const account = await readAccount();
      return (await masterKeyValue(account.userId)) !== null;
    },
    async signUp(input) {
      if (accountDeletionInProgress) throw new VaultServiceError('busy', '別の処理が実行中です。');
      return saveAuthSession('/v1/auth/register', input);
    },
    async signIn(input) {
      if (accountDeletionInProgress) throw new VaultServiceError('busy', '別の処理が実行中です。');
      return saveAuthSession('/v1/auth/login', input);
    },
    async signOut() {
      if (accountDeletionInProgress) throw new VaultServiceError('busy', '別の処理が実行中です。');
      pendingRecoveryPhrase = undefined;
      await deleteSecret('session-token');
    },
    async beginKeySetup() {
      if (accountDeletionInProgress) throw new VaultServiceError('busy', '別の処理が実行中です。');
      const account = await readAccount();
      const recoveryPhrase = vaultCrypto.generateRecoveryPhrase();
      pendingRecoveryPhrase = { userId: account.userId, phrase: normalizePhrase(recoveryPhrase) };
      return { recoveryPhrase };
    },
    async confirmRecoveryPhrase(phrase) {
      if (accountDeletionInProgress) throw new VaultServiceError('busy', '別の処理が実行中です。');
      const account = await readAccount();
      const normalized = typeof phrase === 'string' ? normalizePhrase(phrase) : '';
      if (pendingRecoveryPhrase === undefined || pendingRecoveryPhrase.userId !== account.userId
        || !vaultCrypto.isValidRecoveryPhrase(normalized) || normalized !== pendingRecoveryPhrase.phrase) {
        throw invalidInput('リカバリーフレーズが一致しません。');
      }
      let key: Uint8Array;
      try {
        key = vaultCrypto.masterKeyFromPhrase(normalized);
      } catch {
        throw internalError();
      }
      if (key.byteLength !== 32) throw internalError();
      await writeSecret(masterKeyName(account.userId), key);
      pendingRecoveryPhrase = undefined;
    },
    async restoreKeyFromPhrase(phrase) {
      if (accountDeletionInProgress) throw new VaultServiceError('busy', '別の処理が実行中です。');
      const account = await readAccount();
      const normalized = typeof phrase === 'string' ? normalizePhrase(phrase) : '';
      if (!vaultCrypto.isValidRecoveryPhrase(normalized)) throw invalidInput('リカバリーフレーズを確認してください。');
      let key: Uint8Array;
      try {
        key = vaultCrypto.masterKeyFromPhrase(normalized);
      } catch {
        throw internalError();
      }
      if (key.byteLength !== 32) throw internalError();
      await writeSecret(masterKeyName(account.userId), key);
      pendingRecoveryPhrase = undefined;
    },
    async getAccount() {
      return readAccount();
    },
    async getBillingUrl(kind, plan, opts) {
      if (kind !== 'checkout' && kind !== 'portal') throw invalidInput();
      if (plan !== undefined && !PAID_PLAN_IDS.includes(plan)) throw invalidInput();
      let body: CheckoutRequest | Record<string, never> = {};
      if (kind === 'checkout') {
        if (plan === undefined) throw invalidInput();
        if (opts !== undefined && !isCheckoutOptions(opts)) throw invalidInput();
        body = { plan, aiAddon: opts?.aiAddon ?? false };
      } else if (opts !== undefined) {
        throw invalidInput();
      }
      const path = kind === 'checkout' ? '/v1/billing/checkout' : '/v1/billing/portal';
      const value = await authenticatedJson(path, 'POST', body);
      if (!isRecord(value) || typeof value.url !== 'string') throw internalError();
      let url: URL;
      try {
        url = new URL(value.url);
      } catch {
        throw internalError();
      }
      if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') throw internalError();
      return url.toString();
    },
    async setAiAddon(enabled) {
      if (typeof enabled !== 'boolean') throw invalidInput();
      const body: AiAddonRequest = { enabled };
      const value = await authenticatedJson('/v1/billing/ai-addon', 'POST', body);
      if (!isRecord(value) || typeof value.aiAddon !== 'boolean') throw internalError();
      return { aiAddon: value.aiAddon };
    },
    async deleteAccount(password) {
      if (operationLocked) throw new VaultServiceError('busy', '別の処理が実行中です。');
      operationLocked = true;
      accountDeletionInProgress = true;
      try {
        if (typeof password !== 'string' || password.length < 10 || password.length > MAX_PASSWORD_LENGTH) {
          throw new VaultServiceError('bad_credentials', 'パスワードを確認してください。');
        }
        const token = await tokenValue();
        if (!token) throw new VaultServiceError('not_signed_in', 'ログインしてください。');
        const account = await readAccount(undefined, token);
        const config = await getConfigInternal();
        let response: Response;
        try {
          response = await request(config.apiUrl, '/v1/account', 'DELETE', { password }, token, false);
        } catch (error) {
          if (!(error instanceof VaultServiceError) || error.code !== 'network') throw error;
          throw new VaultServiceError('network', '退会が完了したか確認できません。もう一度ログインして、もう一度退会をお試しください。');
        }

        if (response.status === 401) {
          throw errorFromHttp(response.status, await parseJsonResponse(response).catch(() => undefined), false, true);
        }
        await response.body?.cancel().catch(() => undefined);
        if (!response.ok) {
          throw new VaultServiceError('network', '退会が完了したか確認できません。もう一度ログインして、もう一度退会をお試しください。');
        }
        pendingRecoveryPhrase = undefined;
        await cleanupDeletedAccount(account.userId);
      } finally {
        accountDeletionInProgress = false;
        operationLocked = false;
      }
    },
    async plan(opts) {
      return runExclusive('plan', opts?.signal, async (report) => {
        const credentials = await requireBackupCredentials(opts?.signal);
        const { config, retentionDaysExplicit } = await getConfigStateInternal();
        const plan = await makePlan(config, credentials, retentionDaysExplicit, opts?.signal, report);
        return plan;
      }, opts?.onProgress);
    },
    async backup(opts) {
      return runExclusive('backup', opts?.signal, async (report) => {
        const startedAt = new Date().toISOString();
        const credentials = await requireBackupCredentials(opts?.signal);
        const { config, retentionDaysExplicit } = await getConfigStateInternal();
        const syncLimitGuard = { reached: hasReachedMonthlySyncLimit(credentials.account) };
        const engine = createEngine(credentials.token, credentials.key, credentials.userId, config, retentionDaysExplicit, opts?.signal, syncLimitGuard);
        if (syncLimitGuard.reached) {
          await engine.cleanupAfterSyncLimit(() => makeCandidates(config, opts?.signal, report, credentials), opts?.signal)
            .catch((error: unknown) => {
              if (opts?.signal?.aborted || isAbortError(error)) throw error;
            });
          if (opts?.signal?.aborted) throw cancelledError();
          throw new VaultServiceError('sync_limit_exceeded', '今月の同期上限に達しました。');
        }
        const collected = await makeCandidates(config, opts?.signal, report, credentials);
        if (opts?.signal?.aborted) throw cancelledError();
        let coreResult: CoreRunResult;
        report({ phase: 'upload', done: 0, total: 0 }, true);
        try {
          coreResult = await engine.run(collected.candidates, (done, total, path) => {
            report({ phase: 'upload', done, total, path });
          }, {
            scope: collected.scope,
            deferMaintenancePublication: credentials.account.plan === 'free'
              && credentials.account.limits.monthlySyncLimit !== null,
          });
        } catch (error) {
          if (syncLimitGuard.reached) throw new VaultServiceError('sync_limit_exceeded', '今月の同期上限に達しました。');
          throw apiErrorToService(error);
        }
        if (syncLimitGuard.reached) throw new VaultServiceError('sync_limit_exceeded', '今月の同期上限に達しました。');
        if (opts?.signal?.aborted) throw cancelledError();
        report({ phase: 'commit', done: 1, total: 1 }, true);
        const finishedAt = new Date().toISOString();
        let deferredUploads: number | undefined;
        let limitScope: UploadLimitScope | undefined;
        const warnings = (coreResult.warnings ?? []).map((warning) => {
          if (typeof warning === 'string') return warning;
          deferredUploads = warning.deferredFiles;
          limitScope = warning.limitScope;
          return `${uploadLimitMessage(limitScope)}（持ち越し ${warning.deferredFiles} 件）`;
        });
        const result: BackupResult = {
          startedAt,
          finishedAt,
          uploaded: coreResult.uploaded,
          failed: coreResult.failed.map(({ path, error }) => ({ path, error: safeFailureText(error, credentials.token, credentials.key) })),
          retainedVersionBytes: coreResult.retainedVersionBytes,
          warnings,
          ...(deferredUploads !== undefined ? { deferredUploads } : {}),
          ...(limitScope ? { limitScope } : {}),
        };
        try {
          const account = await readAccount(opts?.signal, credentials.token);
          result.usage = account.usage;
        } catch {
          // Backup completion is independent of an optional usage refresh.
        }
        if (opts?.signal?.aborted) throw cancelledError();
        await saveBackupResult(result);
        return result;
      }, opts?.onProgress);
    },
    async restore(req: RestoreRequest, opts) {
      return runExclusive('restore', opts?.signal, async (report) => {
        if (!isRecord(req) || typeof req.destDir !== 'string' || !absoluteForPlatform(req.destDir, platform)
          || /[\u0000-\u001f\u007f]/u.test(req.destDir)) throw invalidInput();
        if (req.asOf !== undefined && (typeof req.asOf !== 'string' || !isIsoTimestamp(req.asOf))) throw invalidInput();
        if (req.pathPrefix !== undefined && (typeof req.pathPrefix !== 'string' || req.pathPrefix.length === 0 || /[\u0000-\u001f\u007f]/u.test(req.pathPrefix))) {
          throw invalidInput();
        }
        const credentials = await requireBackupCredentials(opts?.signal);
        const { config, retentionDaysExplicit } = await getConfigStateInternal();
        const destDir = await validateRestoreDestination(req.destDir);
        const engine = createEngine(credentials.token, credentials.key, credentials.userId, config, retentionDaysExplicit, opts?.signal);
        const prefix = req.pathPrefix?.replace(/[\\/]+/gu, '/').replace(/\/+$/u, '');
        const filter = prefix === undefined ? undefined : (filePath: string): boolean => {
          const normalizedPath = filePath.replace(/[\\/]+/gu, '/');
          const lhs = platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath;
          const rhs = platform === 'win32' ? prefix.toLowerCase() : prefix;
          return lhs === rhs || lhs.startsWith(`${rhs}/`);
        };
        report({ phase: 'upload', done: 0, total: 0 }, true);
        let restored: import('r2-vault-core').RestoreResult;
        try {
          restored = await engine.restore(destDir, { filter, ...(req.asOf === undefined ? {} : { asOf: req.asOf }) });
        } catch (error) {
          throw apiErrorToService(error);
        }
        report({ phase: 'commit', done: 1, total: 1 }, true);
        const result: RestoreResult = {
          restored: restored.restored,
          errors: (restored.errors ?? []).map(({ path, error }) => ({ path, error: safeFailureText(error, credentials.token, credentials.key) })),
          skipped: (restored.skipped ?? []).map(({ path, reason }) => ({ path, reason })),
        };
        return result;
      }, opts?.onProgress, (result) => opts?.signal?.aborted && result.restored > 0
        ? { ...result, cancelled: true }
        : undefined);
    },
    async getStatus() {
      const backup = await getLastBackup();
      return { running, ...(backup === undefined ? {} : { lastBackup: backup }) };
    },
  };
}

export { createVaultService };
