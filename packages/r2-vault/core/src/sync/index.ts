// 担当C: 同期エンジン + APIクライアント。このファイルとサブディレクトリ sync/ 配下だけ編集してよい。
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type {
  ApiErrorCode,
  Classification,
  CommitRequest,
  CommitResponse,
  CryptoApi,
  DownloadUrlsRequest,
  DownloadUrlsResponse,
  FileEntry,
  LlmClassifyRequest,
  LlmClassifyResponse,
  LlmClient,
  LlmClassifyItem,
  Manifest,
  ManifestEntry,
  MasterKey,
  SyncPlanItem,
  UploadUrlsRequest,
  UploadUrlsResponse,
} from 'r2-vault-contracts';

// Compile-time tied to the shared contract while keeping the runtime dependency-free.
const MANIFEST_OBJECT_KEY: typeof import('r2-vault-contracts').MANIFEST_OBJECT_KEY = 'manifest.enc';

const API_URL_CHUNK_SIZE = 500;
const LLM_CHUNK_SIZE = 100;
const MAX_RETRIES = 3;

/** APIエラーを契約コードとHTTPステータス付きで表す。 */
export class VaultApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status?: number;

  constructor(code: ApiErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'VaultApiError';
    this.code = code;
    this.status = status;
  }
}

/** サーバーAPI(D/E)のクライアント。LlmClient も実装する（A に注入するため） */
export interface VaultApiClient extends LlmClient {
  uploadUrls(objects: Array<{ objectKey: string; size: number }>): Promise<Map<string, string>>;
  downloadUrls(objectKeys: string[]): Promise<Map<string, string>>;
  commit(uploaded: string[], deleted: string[]): Promise<void>;
}

type FetchLike = typeof fetch;
type Sleep = (milliseconds: number) => Promise<void>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const API_ERROR_CODES: readonly ApiErrorCode[] = [
  'unauthorized',
  'invalid_request',
  'subscription_inactive',
  'quota_exceeded',
  'rate_limited',
  'llm_budget_exceeded',
  'not_found',
  'internal',
];

function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return typeof value === 'string' && API_ERROR_CODES.includes(value as ApiErrorCode);
}

function apiErrorFrom(status: number, payload: unknown): VaultApiError {
  if (isRecord(payload) && isRecord(payload.error)) {
    const code = isApiErrorCode(payload.error.code) ? payload.error.code : 'internal';
    const message = typeof payload.error.message === 'string' ? payload.error.message : 'Vault API request failed';
    return new VaultApiError(code, message, status);
  }
  return new VaultApiError('internal', `Vault API request failed with HTTP ${status}`, status);
}

function responseErrorPayload(response: Response): Promise<unknown> {
  return response.json().catch(() => undefined) as Promise<unknown>;
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function assertApiResponse<T>(value: unknown, label: string): T {
  if (!isRecord(value)) throw new VaultApiError('internal', `Malformed ${label} response`);
  return value as T;
}

function validateUrlResponse(value: unknown, label: string): Array<{ objectKey: string; url: string }> {
  if (!isRecord(value) || !Array.isArray(value.urls)) {
    throw new VaultApiError('internal', `Malformed ${label} response`);
  }
  const result: Array<{ objectKey: string; url: string }> = [];
  for (const item of value.urls) {
    if (!isRecord(item)
      || typeof item.objectKey !== 'string'
      || item.objectKey.length === 0
      || typeof item.url !== 'string'
      || item.url.length === 0
      || typeof item.expiresAt !== 'string'
      || !Number.isFinite(Date.parse(item.expiresAt))) {
      throw new VaultApiError('internal', `Malformed ${label} response`);
    }
    result.push({ objectKey: item.objectKey, url: item.url });
  }
  return result;
}

function pathFlavor(value: string): typeof path.win32 | typeof path.posix {
  return /^[A-Za-z]:[\\/]/.test(value) || value.includes('\\') ? path.win32 : path.posix;
}

function toHomeRelative(value: string, homeDir: string): string {
  const flavor = pathFlavor(homeDir);
  if (pathFlavor(value) !== flavor) return value;
  const absoluteHome = flavor.resolve(homeDir);
  const absoluteValue = flavor.resolve(value);
  const relative = flavor.relative(absoluteHome, absoluteValue);
  if (relative === '' || (relative !== '..' && !relative.startsWith(`..${flavor.sep}`) && !flavor.isAbsolute(relative))) {
    if (relative === '') return '~';
    return `~${flavor.sep}${relative}`;
  }
  return value;
}

function fromHomeRelative(value: string, homeDir: string): string {
  if (value !== '~' && !value.startsWith('~/') && !value.startsWith('~\\')) return value;
  const flavor = pathFlavor(homeDir);
  const suffix = value === '~' ? '' : value.slice(2).replace(/[\\/]/g, flavor.sep);
  return suffix ? flavor.resolve(homeDir, suffix) : flavor.resolve(homeDir);
}

function homeDirPath(value: string, homeDir: string): string {
  return toHomeRelative(value, homeDir);
}

function validateLlmResponse(value: unknown): LlmClassifyResponse {
  if (!isRecord(value) || !Array.isArray(value.results)) {
    throw new VaultApiError('internal', 'Malformed classify response');
  }
  const results = value.results.map((result): LlmClassifyResponse['results'][number] => {
    if (!isRecord(result)
      || typeof result.path !== 'string'
      || (result.verdict !== 'keep' && result.verdict !== 'skip')
      || typeof result.confidence !== 'number'
      || !Number.isFinite(result.confidence)
      || result.confidence < 0
      || result.confidence > 1) {
      throw new VaultApiError('internal', 'Malformed classify response');
    }
    return { path: result.path, verdict: result.verdict, confidence: result.confidence };
  });
  return { results };
}

export function createApiClient(opts: {
  baseUrl: string;
  token: string;
  /** テスト用に差し替え可能 */
  fetch?: typeof fetch;
  /** ホームディレクトリ以下のパスは相対化してLLMに送る */
  homeDir: string;
  /** テストで再試行待ちを即時化する */
  sleep?: Sleep;
}): VaultApiClient {
  const fetchImpl: FetchLike = opts.fetch ?? globalThis.fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');

  async function requestJson(urlPath: string, body: unknown): Promise<unknown> {
    const url = `${baseUrl}${urlPath}`;
    const serialized = JSON.stringify(body);
    for (let attempt = 0; ; attempt += 1) {
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${opts.token}`,
            'content-type': 'application/json',
          },
          body: serialized,
        });
      } catch (error) {
        if (attempt < MAX_RETRIES) {
          await sleep(100 * (2 ** attempt));
          continue;
        }
        throw new VaultApiError('internal', error instanceof Error ? error.message : 'Vault API network request failed');
      }

      if (response.ok) {
        try {
          return await response.json() as unknown;
        } catch {
          throw new VaultApiError('internal', 'Vault API returned invalid JSON', response.status);
        }
      }

      const apiError = apiErrorFrom(response.status, await responseErrorPayload(response));
      const neverRetry = apiError.code === 'subscription_inactive' || apiError.code === 'quota_exceeded';
      const retryableStatus = response.status === 429 || response.status >= 500;
      if (!neverRetry && retryableStatus && attempt < MAX_RETRIES) {
        await sleep(100 * (2 ** attempt));
        continue;
      }
      throw apiError;
    }
  }

  async function uploadUrls(objects: Array<{ objectKey: string; size: number }>): Promise<Map<string, string>> {
    if (!Array.isArray(objects) || objects.some((object) => !isRecord(object)
      || typeof object.objectKey !== 'string'
      || object.objectKey.length === 0
      || typeof object.size !== 'number'
      || !Number.isFinite(object.size)
      || object.size < 0)) {
      throw new VaultApiError('invalid_request', 'Invalid upload URL request');
    }
    const merged = new Map<string, string>();
    for (let start = 0; start < objects.length; start += API_URL_CHUNK_SIZE) {
      const request: UploadUrlsRequest = { objects: objects.slice(start, start + API_URL_CHUNK_SIZE) };
      const raw = await requestJson('/v1/storage/upload-urls', request);
      const response = assertApiResponse<UploadUrlsResponse>(raw, 'upload-urls');
      for (const result of validateUrlResponse(response, 'upload-urls')) merged.set(result.objectKey, result.url);
    }
    return merged;
  }

  async function downloadUrls(objectKeys: string[]): Promise<Map<string, string>> {
    if (!Array.isArray(objectKeys) || objectKeys.some((objectKey) => typeof objectKey !== 'string' || objectKey.length === 0)) {
      throw new VaultApiError('invalid_request', 'Invalid download URL request');
    }
    const merged = new Map<string, string>();
    for (let start = 0; start < objectKeys.length; start += API_URL_CHUNK_SIZE) {
      const request: DownloadUrlsRequest = { objectKeys: objectKeys.slice(start, start + API_URL_CHUNK_SIZE) };
      const raw = await requestJson('/v1/storage/download-urls', request);
      const response = assertApiResponse<DownloadUrlsResponse>(raw, 'download-urls');
      for (const result of validateUrlResponse(response, 'download-urls')) merged.set(result.objectKey, result.url);
    }
    return merged;
  }

  async function commit(uploaded: string[], deleted: string[]): Promise<void> {
    if (!Array.isArray(uploaded)
      || !Array.isArray(deleted)
      || uploaded.some((objectKey) => typeof objectKey !== 'string' || objectKey.length === 0)
      || deleted.some((objectKey) => typeof objectKey !== 'string' || objectKey.length === 0)) {
      throw new VaultApiError('invalid_request', 'Invalid commit request');
    }
    const request: CommitRequest = { uploaded, deleted };
    const raw = await requestJson('/v1/storage/commit', request);
    const response = assertApiResponse<CommitResponse>(raw, 'commit');
    if (!isRecord(response.usage)
      || typeof response.usage.bytesUsed !== 'number'
      || typeof response.usage.quotaBytes !== 'number') {
      throw new VaultApiError('internal', 'Malformed commit response');
    }
  }

  async function classify(req: LlmClassifyRequest): Promise<LlmClassifyResponse> {
    if (!isRecord(req) || !Array.isArray(req.items) || req.items.some((item) => !isRecord(item)
      || typeof item.path !== 'string'
      || typeof item.ext !== 'string'
      || typeof item.size !== 'number'
      || !Number.isFinite(item.size)
      || item.size < 0
      || typeof item.parentDir !== 'string')) {
      throw new VaultApiError('invalid_request', 'Invalid classify request');
    }
    const results: LlmClassifyResponse['results'] = [];
    for (let start = 0; start < req.items.length; start += LLM_CHUNK_SIZE) {
      const sourceChunk = req.items.slice(start, start + LLM_CHUNK_SIZE);
      const items: LlmClassifyItem[] = sourceChunk.map((item) => ({
        path: homeDirPath(item.path, opts.homeDir),
        ext: item.ext,
        size: item.size,
        parentDir: homeDirPath(item.parentDir, opts.homeDir),
      }));
      const raw = await requestJson('/v1/llm/classify', { items });
      const response = validateLlmResponse(raw);
      results.push(...response.results.map((result) => ({
        ...result,
        path: fromHomeRelative(result.path, opts.homeDir),
      })));
    }
    return { results };
  }

  return { uploadUrls, downloadUrls, commit, classify };
}

export interface SyncEngineOptions {
  api: VaultApiClient;
  crypto: CryptoApi;
  key: MasterKey;
  /** ローカル消失ファイルをR2から消すまでの猶予（日）。既定 30 */
  graceDays?: number;
  now?: () => Date;
  /** 署名URLのPUT/GET。APIクライアントのfetchとは独立して差し替え可能 */
  fetch?: typeof fetch;
  /** 同時に送受信するファイル数。既定 4 */
  concurrency?: number;
}

type Candidate = { entry: FileEntry; classification: Classification };
type HashedFile = { sha256: string; size: number; mtimeMs: number; cipherSize: number };
type InternalPlan = { items: SyncPlanItem[]; hashes: Map<string, HashedFile>; hashErrors: Map<string, string> };
type SyncFailure = { path: string; error: string };

function emptyManifest(now: Date): Manifest {
  return { version: 1, generatedAt: now.toISOString(), entries: {} };
}

function validateManifest(value: unknown): Manifest {
  if (!isRecord(value) || value.version !== 1 || typeof value.generatedAt !== 'string' || !isRecord(value.entries)) {
    throw new Error('Remote manifest has an invalid shape');
  }
  const entries: Record<string, ManifestEntry> = {};
  for (const [manifestPath, rawEntry] of Object.entries(value.entries)) {
    if (!isRecord(rawEntry)
      || rawEntry.path !== manifestPath
      || typeof rawEntry.objectKey !== 'string'
      || typeof rawEntry.size !== 'number'
      || !Number.isFinite(rawEntry.size)
      || rawEntry.size < 0
      || typeof rawEntry.mtimeMs !== 'number'
      || !Number.isFinite(rawEntry.mtimeMs)
      || typeof rawEntry.sha256 !== 'string'
      || !/^[a-f0-9]{64}$/.test(rawEntry.sha256)
      || typeof rawEntry.uploadedAt !== 'string'
      || (rawEntry.missingSince !== undefined
        && (typeof rawEntry.missingSince !== 'string' || !Number.isFinite(Date.parse(rawEntry.missingSince))))) {
      throw new Error(`Remote manifest entry for ${manifestPath} is invalid`);
    }
    entries[manifestPath] = {
      path: manifestPath,
      objectKey: rawEntry.objectKey,
      size: rawEntry.size,
      mtimeMs: rawEntry.mtimeMs,
      sha256: rawEntry.sha256,
      uploadedAt: rawEntry.uploadedAt,
      ...(typeof rawEntry.missingSince === 'string' ? { missingSince: rawEntry.missingSince } : {}),
    };
  }
  return { version: 1, generatedAt: value.generatedAt, entries };
}

function cloneManifest(manifest: Manifest): Manifest {
  return {
    version: 1,
    generatedAt: manifest.generatedAt,
    entries: Object.fromEntries(Object.entries(manifest.entries).map(([key, entry]) => [key, { ...entry }])),
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function analyzeFile(filePath: string, crypto: CryptoApi, key: MasterKey): Promise<HashedFile> {
  const before = await stat(filePath);
  if (!before.isFile()) throw new Error('Source is not a regular file');
  const hash = createHash('sha256');
  let sha256: string | undefined;
  let cipherSize = 0;
  async function* trackedPlaintext(): AsyncIterable<Uint8Array> {
    for await (const bytes of createReadStream(filePath)) {
      const chunkBytes = bytes as Uint8Array;
      hash.update(chunkBytes);
      yield chunkBytes;
    }
    sha256 = hash.digest('hex');
  }
  for await (const bytes of crypto.encryptStream(key, trackedPlaintext())) cipherSize += bytes.byteLength;
  const after = await stat(filePath);
  if (!sha256 || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new Error('File changed while measuring encrypted size');
  }
  return { sha256, size: after.size, mtimeMs: after.mtimeMs, cipherSize };
}

function chunk<T>(values: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let start = 0; start < values.length; start += size) result.push(values.slice(start, start + size));
  return result;
}

function targetCandidates(candidates: Candidate[]): Map<string, FileEntry> {
  const targets = new Map<string, FileEntry>();
  for (const candidate of candidates) {
    if (candidate.classification.verdict === 'keep' || candidate.classification.verdict === 'review') {
      targets.set(candidate.entry.path, candidate.entry);
    }
  }
  return targets;
}

function pathForRestore(sourcePath: string, destRoot: string): string {
  if (sourcePath.includes('\0')) throw new Error('Path contains a NUL byte');
  const normalized = sourcePath.replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('//')) {
    throw new Error('Path is empty or uses a device namespace');
  }
  let relativePath = normalized.replace(/^\/+/, '');
  const drive = /^([A-Za-z]):(?:\/|$)/.exec(relativePath);
  if (drive) relativePath = `${drive[1]}/${relativePath.slice(drive[0].length)}`;
  if (relativePath.includes(':')) throw new Error('Path contains an invalid drive marker');
  const segments = relativePath.split('/');
  if (segments.length === 0 || segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error('Path contains an unsafe segment');
  }
  const target = path.resolve(destRoot, ...segments);
  const relative = path.relative(destRoot, target);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Path escapes the restore directory');
  }
  return target;
}

async function* responseBytes(response: Response): AsyncIterable<Uint8Array> {
  if (!response.body) throw new Error('Download response has no body');
  const reader = response.body.getReader();
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) return;
      yield result.value;
    }
  } finally {
    reader.releaseLock();
  }
}

export interface SyncEngine {
  /** dry-run: 何をするかだけ返す（アップロードしない） */
  plan(candidates: Candidate[]): Promise<SyncPlanItem[]>;
  /** 実行。途中失敗しても次回再開できる（マニフェストはアップロード済み分だけ更新） */
  run(
    candidates: Candidate[],
    onProgress?: (done: number, total: number, path: string) => void,
  ): Promise<{ manifest: Manifest; uploaded: number; failed: SyncFailure[] }>;
  /** 復元。destDir 配下に元のパス構造（ドライブ文字は先頭ディレクトリ化）で書き出す */
  restore(destDir: string, filter?: (path: string) => boolean): Promise<{ restored: number; errors?: SyncFailure[] }>;
}

export function createSyncEngine(opts: SyncEngineOptions): SyncEngine {
  const fetchImpl: FetchLike = opts.fetch ?? globalThis.fetch;
  const now = opts.now ?? (() => new Date());
  const graceDays = opts.graceDays === undefined || !Number.isFinite(opts.graceDays) ? 30 : Math.max(0, opts.graceDays);
  const requestedConcurrency = opts.concurrency ?? 4;
  const concurrency = Number.isFinite(requestedConcurrency) ? Math.max(1, Math.floor(requestedConcurrency)) : 4;
  const pendingCommits = new Map<string, 'uploaded' | 'deleted'>();

  function queueUploaded(keys: string[]): void {
    for (const objectKey of keys) pendingCommits.set(objectKey, 'uploaded');
  }

  function queueDeleted(keys: string[]): void {
    for (const objectKey of keys) pendingCommits.set(objectKey, 'deleted');
  }

  async function flushPendingCommits(failures: SyncFailure[]): Promise<void> {
    if (pendingCommits.size === 0) return;
    const snapshot = [...pendingCommits.entries()];
    const uploadedKeys = snapshot.filter(([, state]) => state === 'uploaded').map(([objectKey]) => objectKey);
    const deletedKeys = snapshot.filter(([, state]) => state === 'deleted').map(([objectKey]) => objectKey);
    try {
      await opts.api.commit(uploadedKeys, deletedKeys);
      for (const [objectKey, state] of snapshot) {
        if (pendingCommits.get(objectKey) === state) pendingCommits.delete(objectKey);
      }
    } catch (error) {
      for (const [objectKey] of snapshot) failures.push({ path: objectKey, error: `Commit failed: ${errorText(error)}` });
    }
  }

  async function readManifest(): Promise<Manifest> {
    let urls: Map<string, string>;
    try {
      urls = await opts.api.downloadUrls([MANIFEST_OBJECT_KEY]);
    } catch (error) {
      if (error instanceof VaultApiError && error.code === 'not_found') return emptyManifest(now());
      throw error;
    }
    const url = urls.get(MANIFEST_OBJECT_KEY);
    if (!url) return emptyManifest(now());
    const response = await fetchImpl(url, { method: 'GET' });
    if (response.status === 404) return emptyManifest(now());
    if (!response.ok) throw new Error(`Manifest download failed with HTTP ${response.status}`);
    const encrypted = new Uint8Array(await response.arrayBuffer());
    const decrypted = await opts.crypto.decryptJson<unknown>(opts.key, encrypted);
    const manifest = validateManifest(decrypted);
    for (const [filePath, entry] of Object.entries(manifest.entries)) {
      if (entry.objectKey !== opts.crypto.objectKeyForPath(opts.key, filePath)) {
        throw new Error(`Remote manifest object key for ${filePath} is invalid`);
      }
    }
    return manifest;
  }

  async function writeManifest(manifest: Manifest): Promise<void> {
    manifest.generatedAt = now().toISOString();
    const encrypted = await opts.crypto.encryptJson(opts.key, manifest);
    const urls = await opts.api.uploadUrls([{ objectKey: MANIFEST_OBJECT_KEY, size: encrypted.byteLength }]);
    const url = urls.get(MANIFEST_OBJECT_KEY);
    if (!url) throw new Error('Manifest upload URL is missing');
    const response = await fetchImpl(url, {
      method: 'PUT',
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(encrypted.byteLength),
      },
      body: Buffer.from(encrypted) as unknown as BodyInit,
    });
    if (!response.ok) throw new Error(`Manifest upload failed with HTTP ${response.status}`);
  }

  async function calculatePlan(candidates: Candidate[], manifest: Manifest): Promise<InternalPlan> {
    const targets = targetCandidates(candidates);
    const items: SyncPlanItem[] = [];
    const hashes = new Map<string, HashedFile>();
    const hashErrors = new Map<string, string>();

    for (const [filePath, entry] of targets) {
      const existing = manifest.entries[filePath];
      if (existing && existing.size === entry.size && existing.mtimeMs === entry.mtimeMs) {
        items.push({ path: filePath, action: 'unchanged', size: entry.size });
        continue;
      }
      let hash: HashedFile;
      try {
        hash = await analyzeFile(filePath, opts.crypto, opts.key);
        hashes.set(filePath, hash);
      } catch (error) {
        hashErrors.set(filePath, errorText(error));
        items.push({ path: filePath, action: 'upload', size: entry.size });
        continue;
      }
      if (existing && existing.sha256 === hash.sha256) {
        items.push({ path: filePath, action: 'unchanged', size: entry.size });
      } else {
        items.push({ path: filePath, action: 'upload', size: entry.size });
      }
    }

    const timestamp = now().getTime();
    for (const [filePath, existing] of Object.entries(manifest.entries)) {
      if (targets.has(filePath)) continue;
      const missingTime = existing.missingSince ? Date.parse(existing.missingSince) : Number.NaN;
      const expired = Number.isFinite(missingTime) && timestamp - missingTime >= graceDays * 24 * 60 * 60 * 1000;
      items.push({ path: filePath, action: expired ? 'delete-expired' : 'mark-missing', size: existing.size });
    }
    return { items, hashes, hashErrors };
  }

  async function plan(candidates: Candidate[]): Promise<SyncPlanItem[]> {
    const manifest = await readManifest();
    return (await calculatePlan(candidates, manifest)).items;
  }

  async function run(
    candidates: Candidate[],
    onProgress?: (done: number, total: number, path: string) => void,
  ): Promise<{ manifest: Manifest; uploaded: number; failed: SyncFailure[] }> {
    const failures: SyncFailure[] = [];
    let manifest = await readManifest();
    const internal = await calculatePlan(candidates, manifest);
    const total = internal.items.length;
    let done = 0;
    let uploaded = 0;
    const progress = (filePath: string): void => {
      done += 1;
      try { onProgress?.(done, total, filePath); } catch { /* callbacks must not stop synchronization */ }
    };
    const targets = targetCandidates(candidates);
    const stagedBase = cloneManifest(manifest);
    const removedObjectKeys: string[] = [];

    for (const item of internal.items) {
      if (item.action === 'mark-missing') {
        const entry = stagedBase.entries[item.path];
        if (entry && !entry.missingSince) entry.missingSince = now().toISOString();
      } else if (item.action === 'delete-expired') {
        const entry = stagedBase.entries[item.path];
        if (entry) {
          removedObjectKeys.push(entry.objectKey);
          delete stagedBase.entries[item.path];
        }
      } else if (item.action === 'unchanged') {
        const entry = stagedBase.entries[item.path];
        const candidate = targets.get(item.path);
        if (entry && candidate) {
          const hash = internal.hashes.get(item.path);
          entry.size = hash?.size ?? candidate.size;
          entry.mtimeMs = hash?.mtimeMs ?? candidate.mtimeMs;
          delete entry.missingSince;
        }
      }
    }

    const baseChanged = JSON.stringify(stagedBase.entries) !== JSON.stringify(manifest.entries);
    if (baseChanged) {
      try {
        await writeManifest(stagedBase);
        manifest = stagedBase;
        queueUploaded([MANIFEST_OBJECT_KEY]);
        queueDeleted(removedObjectKeys);
      } catch (error) {
        failures.push({ path: MANIFEST_OBJECT_KEY, error: errorText(error) });
        for (const item of internal.items) {
          if (item.action !== 'upload') progress(item.path);
        }
        for (const item of internal.items.filter((candidate) => candidate.action === 'upload')) {
          failures.push({ path: item.path, error: 'Manifest changes could not be saved' });
          progress(item.path);
        }
        await flushPendingCommits(failures);
        return { manifest, uploaded, failed: failures };
      }
    }

    const uploadItems = internal.items.filter((item) => item.action === 'upload');
    for (const batch of chunk(uploadItems, concurrency)) {
      const batchFiles = batch.map((item) => ({
        item,
        entry: targets.get(item.path),
        hash: internal.hashes.get(item.path),
        hashError: internal.hashErrors.get(item.path),
      }));
      const ready = batchFiles.filter((file): file is typeof file & { entry: FileEntry; hash: HashedFile; hashError: undefined } => Boolean(file.entry) && Boolean(file.hash) && file.hashError === undefined);
      for (const file of batchFiles) {
        if (file.hashError) {
          failures.push({ path: file.item.path, error: file.hashError });
          progress(file.item.path);
        } else if (!file.entry || !file.hash) {
          failures.push({ path: file.item.path, error: 'Candidate file analysis is missing' });
          progress(file.item.path);
        }
      }
      if (ready.length === 0) continue;

      let urls: Map<string, string>;
      try {
        urls = await opts.api.uploadUrls(ready.map((file) => ({
          objectKey: opts.crypto.objectKeyForPath(opts.key, file.item.path),
          size: file.hash.cipherSize,
        })));
      } catch (error) {
        for (const file of ready) {
          failures.push({ path: file.item.path, error: errorText(error) });
          progress(file.item.path);
        }
        continue;
      }

      const batchResults = await Promise.all(ready.map(async (file) => {
        let objectKey = '';
        let putCompleted = false;
        try {
          objectKey = opts.crypto.objectKeyForPath(opts.key, file.item.path);
          const url = urls.get(objectKey);
          if (!url) throw new Error('Upload URL is missing');
          const hash = file.hash;
          const before = await stat(file.item.path);
          if (!before.isFile() || before.size !== hash.size || before.mtimeMs !== hash.mtimeMs) {
            throw new Error('File changed before upload');
          }

          const uploadHash = createHash('sha256');
          let uploadedSha256: string | undefined;
          let uploadedCipherSize = 0;
          async function* trackedPlaintext(): AsyncIterable<Uint8Array> {
            for await (const bytes of createReadStream(file.item.path)) {
              const chunkBytes = bytes as Uint8Array;
              uploadHash.update(chunkBytes);
              yield chunkBytes;
            }
            uploadedSha256 = uploadHash.digest('hex');
          }

          async function* countedCiphertext(): AsyncIterable<Uint8Array> {
            for await (const bytes of opts.crypto.encryptStream(opts.key, trackedPlaintext())) {
              uploadedCipherSize += bytes.byteLength;
              yield bytes;
            }
          }

          const ciphertext = countedCiphertext();
          const body = Readable.from(ciphertext);
          const streamRequest = {
            method: 'PUT',
            headers: {
              'content-type': 'application/octet-stream',
              'content-length': String(hash.cipherSize),
            },
            body: body as unknown as BodyInit,
            duplex: 'half',
          } as RequestInit;
          const response = await fetchImpl(url, streamRequest);
          if (!response.ok) throw new Error(`File upload failed with HTTP ${response.status}`);
          putCompleted = true;
          const after = await stat(file.item.path);
          if (!uploadedSha256
            || uploadedSha256 !== hash.sha256
            || uploadedCipherSize !== hash.cipherSize
            || after.size !== before.size
            || after.mtimeMs !== before.mtimeMs) {
            throw new Error('Source or ciphertext size changed during upload');
          }
          return { file, objectKey, hash, putCompleted, error: undefined } as const;
        } catch (error) {
          return { file, objectKey, putCompleted, error: errorText(error) } as const;
        }
      }));

      const stagedBatch = cloneManifest(manifest);
      const batchUploadedKeys: string[] = [];
      const successfulPaths: string[] = [];
      for (const result of batchResults) {
        if (result.putCompleted && result.objectKey) queueUploaded([result.objectKey]);
        if (result.error || !('hash' in result) || !result.hash) {
          failures.push({ path: result.file.item.path, error: result.error ?? 'Upload failed' });
        } else {
          stagedBatch.entries[result.file.item.path] = {
            path: result.file.item.path,
            objectKey: result.objectKey,
            size: result.hash.size,
            mtimeMs: result.hash.mtimeMs,
            sha256: result.hash.sha256,
            uploadedAt: now().toISOString(),
          };
          batchUploadedKeys.push(result.objectKey);
          successfulPaths.push(result.file.item.path);
        }
        progress(result.file.item.path);
      }

      if (successfulPaths.length > 0) {
        queueUploaded(batchUploadedKeys);
        try {
          await writeManifest(stagedBatch);
          manifest = stagedBatch;
          uploaded += successfulPaths.length;
          queueUploaded([MANIFEST_OBJECT_KEY]);
        } catch (error) {
          for (const filePath of successfulPaths) failures.push({ path: filePath, error: `Manifest save failed: ${errorText(error)}` });
        }
      }
    }

    await flushPendingCommits(failures);
    for (const item of internal.items) {
      if (item.action !== 'upload') progress(item.path);
    }
    return { manifest, uploaded, failed: failures };
  }

  async function restore(destDir: string, filter?: (filePath: string) => boolean): Promise<{ restored: number; errors?: SyncFailure[] }> {
    const manifest = await readManifest();
    const entries = Object.values(manifest.entries).filter((entry) => !filter || filter(entry.path));
    const errors: SyncFailure[] = [];
    let restored = 0;
    await mkdir(destDir, { recursive: true });
    const destRoot = await realpath(destDir);

    for (const batch of chunk(entries, API_URL_CHUNK_SIZE)) {
      let urls: Map<string, string>;
      try {
        urls = await opts.api.downloadUrls(batch.map((entry) => entry.objectKey));
      } catch (error) {
        for (const entry of batch) errors.push({ path: entry.path, error: errorText(error) });
        continue;
      }

      for (const entry of batch) {
        const url = urls.get(entry.objectKey);
        if (!url) {
          errors.push({ path: entry.path, error: 'Download URL is missing' });
          continue;
        }
        let temporaryPath: string | undefined;
        try {
          const outputPath = pathForRestore(entry.path, destRoot);
          const parentDir = path.dirname(outputPath);
          await mkdir(parentDir, { recursive: true });
          const actualParent = await realpath(parentDir);
          const parentRelative = path.relative(destRoot, actualParent);
          if (parentRelative === '..' || parentRelative.startsWith(`..${path.sep}`) || path.isAbsolute(parentRelative)) {
            throw new Error('Restore directory resolves outside destination');
          }
          const response = await fetchImpl(url, { method: 'GET' });
          if (!response.ok) throw new Error(`File download failed with HTTP ${response.status}`);
          const decrypted = opts.crypto.decryptStream(opts.key, responseBytes(response));
          const plaintextHash = createHash('sha256');
          let plaintextSize = 0;
          async function* verifiedPlaintext(): AsyncIterable<Uint8Array> {
            for await (const bytes of decrypted) {
              plaintextHash.update(bytes);
              plaintextSize += bytes.byteLength;
              yield bytes;
            }
          }
          temporaryPath = path.join(parentDir, `.r2-vault-${randomUUID()}.tmp`);
          await pipeline(Readable.from(verifiedPlaintext()), createWriteStream(temporaryPath, { flags: 'wx' }));
          if (plaintextSize !== entry.size || plaintextHash.digest('hex') !== entry.sha256) {
            throw new Error('Restored content does not match manifest metadata');
          }
          await rename(temporaryPath, outputPath);
          temporaryPath = undefined;
          restored += 1;
        } catch (error) {
          errors.push({ path: entry.path, error: errorText(error) });
        } finally {
          if (temporaryPath) await rm(temporaryPath, { force: true }).catch(() => undefined);
        }
      }
    }
    return { restored, ...(errors.length > 0 ? { errors } : {}) };
  }

  return { plan, run, restore };
}
