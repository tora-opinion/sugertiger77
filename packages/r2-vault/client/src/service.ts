import { randomUUID } from 'node:crypto';
import { access, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path';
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
  ApiErrorCode,
  AuthRequest,
  AuthResponse,
  Classification,
  FileEntry,
  MeResponse,
  PlanId,
  SyncPlanItem,
  Verdict,
} from 'r2-vault-contracts';
import type { SecretStore } from './key-store.js';
import {
  VaultServiceError,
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
const SCAN_BATCH_SIZE = 128;
const REQUEST_TIMEOUT_MS = 30_000;
const REQUEST_RETRIES = 3;
const PLAN_IDS: readonly PlanId[] = ['basic', 'plus', 'pro'];
const SUBSCRIPTION_STATUSES = ['none', 'trialing', 'active', 'past_due', 'canceled'] as const;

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
  if (value.retentionDays !== 0 && value.retentionDays !== 7) throw invalidInput();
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
    retentionDays: value.retentionDays,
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

function isValidMe(value: unknown): value is MeResponse {
  if (!isRecord(value) || typeof value.userId !== 'string' || value.userId.length === 0 || value.userId.length > 256
    || typeof value.email !== 'string' || value.email.length > MAX_EMAIL_LENGTH
    || (value.plan !== null && !PLAN_IDS.includes(value.plan as PlanId))
    || typeof value.subscriptionStatus !== 'string'
    || !(SUBSCRIPTION_STATUSES as readonly string[]).includes(value.subscriptionStatus)
    || !isRecord(value.usage)) return false;
  return Number.isSafeInteger(value.usage.bytesUsed) && (value.usage.bytesUsed as number) >= 0
    && Number.isSafeInteger(value.usage.quotaBytes) && (value.usage.quotaBytes as number) >= 0;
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
  if (value.usage !== undefined && (!isRecord(value.usage)
    || !Number.isSafeInteger(value.usage.bytesUsed) || (value.usage.bytesUsed as number) < 0
    || !Number.isSafeInteger(value.usage.quotaBytes) || (value.usage.quotaBytes as number) < 0)) return false;
  return true;
}

function decodeApiErrorCode(value: unknown): ApiErrorCode | undefined {
  if (!isRecord(value) || !isRecord(value.error) || typeof value.error.code !== 'string') return undefined;
  const code = value.error.code;
  const valid: readonly string[] = ['unauthorized', 'invalid_request', 'subscription_inactive', 'quota_exceeded', 'rate_limited', 'llm_budget_exceeded', 'not_found', 'internal'];
  return valid.includes(code) ? code as ApiErrorCode : undefined;
}

function apiErrorToService(error: unknown): VaultServiceError {
  if (!(error instanceof VaultApiError)) return internalError();
  switch (error.code) {
    case 'unauthorized': return new VaultServiceError('not_signed_in', 'ログインし直してください。');
    case 'subscription_inactive': return new VaultServiceError('subscription_inactive', '有効なプランが必要です。');
    case 'quota_exceeded': return new VaultServiceError('quota_exceeded', '保存容量を超えました。');
    case 'invalid_request': return invalidInput();
    case 'internal':
      return error.status === undefined || error.status >= 500
        ? new VaultServiceError('network', 'サーバーに接続できませんでした。')
        : internalError();
    case 'rate_limited':
    case 'llm_budget_exceeded':
      return new VaultServiceError('network', 'しばらくしてからもう一度お試しください。');
    case 'not_found': return invalidInput();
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
  if (status >= 500 || status === 429 || apiCode === 'rate_limited') {
    return new VaultServiceError('network', 'サーバーに接続できませんでした。');
  }
  if (status === 400 || apiCode === 'invalid_request') return invalidInput();
  return internalError();
}

async function parseJsonResponse(response: Response): Promise<unknown> {
  const text = await response.text();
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

function createTimedFetch(fetchImpl: typeof fetch, signal?: AbortSignal): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (signal?.aborted || init?.signal?.aborted) throw abortException();
    const controller = new AbortController();
    let timedOut = false;
    const abortFromParent = (): void => controller.abort();
    signal?.addEventListener('abort', abortFromParent, { once: true });
    init?.signal?.addEventListener('abort', abortFromParent, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, REQUEST_TIMEOUT_MS);
    try {
      return await fetchImpl(input, { ...init, signal: controller.signal });
    } catch {
      if (signal?.aborted || init?.signal?.aborted) throw abortException();
      const error = new Error(timedOut ? 'Request timed out' : 'Network request failed');
      error.name = 'TypeError';
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortFromParent);
      init?.signal?.removeEventListener('abort', abortFromParent);
    }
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

  let configPromise: Promise<VaultConfig> | undefined;
  let configWrite = Promise.resolve();
  let running: Operation = null;
  let lastBackup: BackupResult | undefined;
  let pendingRecoveryPhrase: string | undefined;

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

  async function readConfig(): Promise<VaultConfig> {
    const fallback = defaultConfig(defaultApiUrl, platform);
    let raw: string;
    try {
      raw = await readFile(configPath, 'utf8');
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') {
        await atomicWrite(configPath, JSON.stringify(fallback, null, 2));
        return fallback;
      }
      throw internalError();
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      await quarantine(configPath);
      await atomicWrite(configPath, JSON.stringify(fallback, null, 2));
      return fallback;
    }
    try {
      return validateConfig(parsed, platform);
    } catch {
      await quarantine(configPath);
      await atomicWrite(configPath, JSON.stringify(fallback, null, 2));
      return fallback;
    }
  }

  async function getConfigInternal(): Promise<VaultConfig> {
    configPromise ??= readConfig().catch((error: unknown) => {
      configPromise = undefined;
      if (error instanceof VaultServiceError) throw error;
      throw internalError();
    });
    const value = await configPromise;
    return { ...value, roots: value.roots === 'all' ? 'all' : [...value.roots], exclude: [...value.exclude], include: [...value.include], schedule: { ...value.schedule } };
  }

  async function setConfigInternal(value: VaultConfig): Promise<VaultConfig> {
    const next = validateConfig(value, platform);
    const serialized = JSON.stringify(next, null, 2);
    const write = configWrite.catch(() => undefined).then(() => atomicWrite(configPath, serialized));
    configWrite = write;
    try {
      await write;
    } catch (error) {
      configPromise = undefined;
      if (error instanceof VaultServiceError) throw error;
      throw internalError();
    }
    configPromise = Promise.resolve(next);
    return { ...next, roots: next.roots === 'all' ? 'all' : [...next.roots], exclude: [...next.exclude], include: [...next.include], schedule: { ...next.schedule } };
  }

  async function readSecret(name: 'session-token' | 'master-key'): Promise<Uint8Array | null> {
    try {
      return await deps.secrets.get(name);
    } catch {
      throw internalError();
    }
  }

  async function writeSecret(name: 'session-token' | 'master-key', value: Uint8Array): Promise<void> {
    try {
      await deps.secrets.set(name, value);
    } catch {
      throw internalError();
    }
  }

  async function deleteSecret(name: 'session-token' | 'master-key'): Promise<void> {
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

  async function masterKeyValue(): Promise<Uint8Array | null> {
    const key = await readSecret('master-key');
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
    const response = await request(config.apiUrl, path, 'POST', body, undefined, false);
    if (!response.ok) throw errorFromHttp(response.status, await parseJsonResponse(response).catch(() => undefined), true);
    const result = await parseJsonResponse(response);
    if (!isRecord(result) || typeof result.token !== 'string' || result.token.length === 0 || result.token.length > 8192
      || /[\s\u0000-\u001f\u007f]/u.test(result.token)
      || typeof result.userId !== 'string' || result.userId.length === 0 || result.userId.length > 256) {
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
        response = await fetchWithTimeout(`${apiUrl}${path}`, { method, headers, ...(serialized === undefined ? {} : { body: serialized }) });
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

  async function authenticatedRequest(
    path: string,
    method: 'GET' | 'POST' | 'DELETE',
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<Response> {
    const token = await tokenValue();
    if (!token) throw new VaultServiceError('not_signed_in', 'ログインしてください。');
    const config = await getConfigInternal();
    const response = await request(config.apiUrl, path, method, body, token, true, signal);
    if (response.status === 401 && path !== '/v1/account') throw new VaultServiceError('not_signed_in', 'ログインし直してください。');
    return response;
  }

  async function readAccount(signal?: AbortSignal): Promise<MeResponse> {
    const response = await authenticatedRequest('/v1/me', 'GET', undefined, signal);
    if (!response.ok) throw errorFromHttp(response.status, await parseJsonResponse(response).catch(() => undefined));
    const value = await parseJsonResponse(response);
    if (!isValidMe(value)) throw internalError();
    return value;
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

  async function requireBackupCredentials(signal?: AbortSignal): Promise<{ token: string; key: Uint8Array; userId: string }> {
    const token = await tokenValue();
    if (!token) throw new VaultServiceError('not_signed_in', 'ログインしてください。');
    const key = await masterKeyValue();
    if (!key) throw new VaultServiceError('no_key', 'この端末に暗号鍵がありません。');
    const account = await readAccount(signal);
    return { token, key, userId: account.userId };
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
  ): Promise<{ candidates: Array<{ entry: FileEntry; classification: Classification }>; scanned: number; verdicts: Record<Verdict, number>; skipReasons: Map<string, number>; largestReview: Array<{ path: string; size: number }> }> {
    const roots = config.roots === 'all' ? await listScanRoots(platform) : config.roots;
    const apiConfig = await getConfigInternal();
    const token = await tokenValue();
    if (!token) throw new VaultServiceError('not_signed_in', 'ログインしてください。');
    const llmFetch = createTimedFetch(baseFetch, signal);
    const api = createApiClient({
      baseUrl: apiConfig.apiUrl,
      token,
      fetch: llmFetch,
      homeDir,
      platform,
      sleep: (milliseconds) => sleep(milliseconds, signal),
    });
    const classifier = createClassifier({ platform, homeDir, userRules: { exclude: config.exclude, include: config.include }, llm: api });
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
        } else {
          candidates.push({ entry, classification });
        }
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
      for await (const entry of scan(roots, { platform, signal, onError: () => undefined })) {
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
    return { candidates, scanned, verdicts, skipReasons, largestReview };
  }

  function createEngine(token: string, key: Uint8Array, userId: string, config: VaultConfig, signal?: AbortSignal) {
    const fetchForOperation = createTimedFetch(baseFetch, signal);
    const api = createApiClient({
      baseUrl: config.apiUrl,
      token,
      fetch: fetchForOperation,
      homeDir,
      platform,
      sleep: (milliseconds) => sleep(milliseconds, signal),
    });
    const stateStore = createFileStateStore(join(dataDir, 'state'), userId);
    return createSyncEngine({ api, crypto: vaultCrypto, key, retentionDays: config.retentionDays, stateStore, fetch: fetchForOperation });
  }

  async function runExclusive<T>(
    operation: Exclude<Operation, null>,
    signal: AbortSignal | undefined,
    task: (report: (event: ProgressEvent, force?: boolean) => void) => Promise<T>,
    onProgress?: (event: ProgressEvent) => void,
  ): Promise<T> {
    if (running !== null) throw new VaultServiceError('busy', '別の処理が実行中です。');
    if (signal?.aborted) throw cancelledError();
    running = operation;
    const report = progressReporter(onProgress);
    try {
      const result = await task(report);
      if (signal?.aborted) throw cancelledError();
      report({ phase: 'done', done: 1, total: 1 }, true);
      return result;
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw cancelledError();
      if (error instanceof VaultServiceError) throw error;
      if (error instanceof VaultApiError) throw apiErrorToService(error);
      throw internalError();
    } finally {
      running = null;
    }
  }

  async function makePlan(
    config: VaultConfig,
    credentials: { token: string; key: Uint8Array; userId: string },
    signal: AbortSignal | undefined,
    report: (event: ProgressEvent, force?: boolean) => void,
  ): Promise<PlanReport> {
    const collected = await makeCandidates(config, signal, report);
    const engine = createEngine(credentials.token, credentials.key, credentials.userId, config, signal);
    let items: SyncPlanItem[];
    try {
      items = await engine.plan(collected.candidates);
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
      const current = await getConfigInternal();
      const merged = { ...current, ...patch };
      return setConfigInternal(merged as VaultConfig);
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
      return (await masterKeyValue()) !== null;
    },
    async signUp(input) {
      return saveAuthSession('/v1/auth/register', input);
    },
    async signIn(input) {
      return saveAuthSession('/v1/auth/login', input);
    },
    async signOut() {
      pendingRecoveryPhrase = undefined;
      await deleteSecret('session-token');
    },
    async beginKeySetup() {
      const recoveryPhrase = vaultCrypto.generateRecoveryPhrase();
      pendingRecoveryPhrase = normalizePhrase(recoveryPhrase);
      return { recoveryPhrase };
    },
    async confirmRecoveryPhrase(phrase) {
      const normalized = typeof phrase === 'string' ? normalizePhrase(phrase) : '';
      if (pendingRecoveryPhrase === undefined || !vaultCrypto.isValidRecoveryPhrase(normalized)
        || normalized !== pendingRecoveryPhrase) {
        throw invalidInput('リカバリーフレーズが一致しません。');
      }
      let key: Uint8Array;
      try {
        key = vaultCrypto.masterKeyFromPhrase(normalized);
      } catch {
        throw internalError();
      }
      if (key.byteLength !== 32) throw internalError();
      await writeSecret('master-key', key);
      pendingRecoveryPhrase = undefined;
    },
    async restoreKeyFromPhrase(phrase) {
      const normalized = typeof phrase === 'string' ? normalizePhrase(phrase) : '';
      if (!vaultCrypto.isValidRecoveryPhrase(normalized)) throw invalidInput('リカバリーフレーズを確認してください。');
      let key: Uint8Array;
      try {
        key = vaultCrypto.masterKeyFromPhrase(normalized);
      } catch {
        throw internalError();
      }
      if (key.byteLength !== 32) throw internalError();
      await writeSecret('master-key', key);
      pendingRecoveryPhrase = undefined;
    },
    async getAccount() {
      return readAccount();
    },
    async getBillingUrl(kind, plan) {
      if (kind !== 'checkout' && kind !== 'portal') throw invalidInput();
      if (kind === 'checkout' && (plan === undefined || !PLAN_IDS.includes(plan))) throw invalidInput();
      const path = kind === 'checkout' ? '/v1/billing/checkout' : '/v1/billing/portal';
      const body = kind === 'checkout' ? { plan } : {};
      const response = await authenticatedRequest(path, 'POST', body);
      if (!response.ok) throw errorFromHttp(response.status, await parseJsonResponse(response).catch(() => undefined));
      const value = await parseJsonResponse(response);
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
    async deleteAccount(password) {
      if (typeof password !== 'string' || password.length < 10 || password.length > MAX_PASSWORD_LENGTH) {
        throw new VaultServiceError('bad_credentials', 'パスワードを確認してください。');
      }
      await readAccount();
      const response = await authenticatedRequest('/v1/account', 'DELETE', { password });
      if (!response.ok) throw errorFromHttp(response.status, await parseJsonResponse(response).catch(() => undefined), false, true);
      pendingRecoveryPhrase = undefined;
      const cleanup = await Promise.allSettled([
        deleteSecret('session-token'),
        deleteSecret('master-key'),
        rm(join(dataDir, 'state'), { recursive: true, force: true }),
        rm(statusPath, { force: true }),
      ]);
      lastBackup = undefined;
      if (cleanup.some((result) => result.status === 'rejected')) throw internalError();
    },
    async plan(opts) {
      return runExclusive('plan', opts?.signal, async (report) => {
        const credentials = await requireBackupCredentials(opts?.signal);
        const config = await getConfigInternal();
        const plan = await makePlan(config, credentials, opts?.signal, report);
        return plan;
      }, opts?.onProgress);
    },
    async backup(opts) {
      return runExclusive('backup', opts?.signal, async (report) => {
        const startedAt = new Date().toISOString();
        const credentials = await requireBackupCredentials(opts?.signal);
        const config = await getConfigInternal();
        const collected = await makeCandidates(config, opts?.signal, report);
        if (opts?.signal?.aborted) throw cancelledError();
        const engine = createEngine(credentials.token, credentials.key, credentials.userId, config, opts?.signal);
        let coreResult: CoreRunResult;
        report({ phase: 'upload', done: 0, total: 0 }, true);
        try {
          coreResult = await engine.run(collected.candidates, (done, total, path) => {
            report({ phase: 'upload', done, total, path });
          });
        } catch (error) {
          throw apiErrorToService(error);
        }
        if (opts?.signal?.aborted) throw cancelledError();
        report({ phase: 'commit', done: 1, total: 1 }, true);
        const finishedAt = new Date().toISOString();
        const warnings = (coreResult.warnings ?? []).map((warning) => String(warning));
        const result: BackupResult = {
          startedAt,
          finishedAt,
          uploaded: coreResult.uploaded,
          failed: coreResult.failed.map(({ path, error }) => ({ path, error: safeFailureText(error, credentials.token, credentials.key) })),
          retainedVersionBytes: coreResult.retainedVersionBytes,
          warnings,
        };
        try {
          const account = await readAccount(opts?.signal);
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
        const config = await getConfigInternal();
        const destDir = await validateRestoreDestination(req.destDir);
        const engine = createEngine(credentials.token, credentials.key, credentials.userId, config, opts?.signal);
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
        if (opts?.signal?.aborted) throw cancelledError();
        report({ phase: 'commit', done: 1, total: 1 }, true);
        const result: RestoreResult = {
          restored: restored.restored,
          errors: (restored.errors ?? []).map(({ path, error }) => ({ path, error: safeFailureText(error, credentials.token, credentials.key) })),
          skipped: (restored.skipped ?? []).map(({ path, reason }) => ({ path, reason })),
        };
        return result;
      }, opts?.onProgress);
    },
    async getStatus() {
      const backup = await getLastBackup();
      return { running, ...(backup === undefined ? {} : { lastBackup: backup }) };
    },
  };
}

export { createVaultService };
