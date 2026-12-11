// 担当C: 同期エンジン + APIクライアント。このファイルとサブディレクトリ sync/ 配下だけ編集してよい。
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, lstat, open, realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
// 契約の定数・サイズ計算は複製せず契約から直接読む（サーバーと食い違わないように）。
// 配布時はバンドラ（esbuild等）で契約ごとまとめる前提。
import {
  MANIFEST_OBJECT_KEY,
  MULTIPART_MAX_OBJECT_BYTES,
  MULTIPART_MAX_PARTS,
  MULTIPART_THRESHOLD_BYTES,
  multipartPartCount,
  multipartPartSize,
} from 'r2-vault-contracts';
import type {
  ApiErrorCode,
  Classification,
  CommitRequest,
  CommitResponse,
  CryptoApi,
  DownloadUrlsRequest,
  DownloadUrlsResponse,
  FileEntry,
  LlmClassifyItem,
  LlmClassifyRequest,
  LlmClassifyResponse,
  LlmClassifyResult,
  LlmClient,
  Manifest,
  ManifestEntry,
  ManifestVersion,
  MasterKey,
  MultipartCompleteRequest,
  MultipartCompleteResponse,
  MultipartAbortRequest,
  MultipartCreateRequest,
  MultipartCreateResponse,
  MultipartPartUrlsRequest,
  MultipartPartUrlsResponse,
  RetentionDays,
  SyncPlanItem,
  UploadUrlsRequest,
  UploadUrlsResponse,
} from 'r2-vault-contracts';
import { isSafeLlmClassifyRequest, projectLlmClassifyRequest } from '../classify/llm-metadata.js';
import { createMemoryStateStore, type SyncStateStore } from './state-store.js';
import {
  newVersionObjectKey,
  pruneExpiredVersions,
  retainedVersionBytes,
  selectVersionAsOf,
  supersedeCurrent,
  type NewVersionInput,
} from './versions.js';

export { listVersions, type VersionListing } from './versions.js';

const API_URL_CHUNK_SIZE = 500;
const LLM_CHUNK_SIZE = 100;
const MAX_RETRIES = 3;
const MAX_MANIFEST_CONFLICT_ATTEMPTS = 5;

export type DownloadUrlMap = Map<string, string> & { manifestVersion: number };
export type ManifestCommitRequest = NonNullable<CommitRequest['manifest']>;
interface DownloadApiResponse extends DownloadUrlsResponse {
  manifestVersion: number;
}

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

/** サーバーAPI(D/E)のクライアント。 */
export interface VaultApiClient extends LlmClient {
  uploadUrls(objects: Array<{ objectKey: string; size: number }>): Promise<Map<string, string>>;
  downloadUrls(objectKeys: string[]): Promise<DownloadUrlMap>;
  commit(uploaded: string[], deleted: string[], manifest?: ManifestCommitRequest): Promise<CommitResponse>;
  multipartCreate(objectKey: string, size: number): Promise<MultipartCreateResponse>;
  multipartPartUrls(objectKey: string, uploadId: string, partNumbers: number[]): Promise<Map<number, string>>;
  multipartComplete(objectKey: string, uploadId: string, parts: MultipartCompleteRequest['parts']): Promise<MultipartCompleteResponse>;
  multipartAbort(objectKey: string, uploadId: string): Promise<void>;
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

function validObjectKey(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}(?:\.enc)?$/.test(value);
}

function isManifestStagingKey(value: string): boolean {
  return /^manifest-[A-Za-z0-9_-]{16,64}\.enc$/.test(value);
}

function validUploadId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateMultipartCreateResponse(value: unknown, size: number): MultipartCreateResponse {
  if (!isRecord(value)
    || !validUploadId(value.uploadId)
    || !Number.isSafeInteger(value.partSize)
    || (value.partSize as number) < 1
    || !Number.isSafeInteger(value.partCount)
    || (value.partCount as number) < 1) {
    throw new VaultApiError('internal', 'Malformed multipart create response');
  }
  if ((value.partSize as number) !== multipartPartSize(size) || (value.partCount as number) !== multipartPartCount(size)) {
    throw new VaultApiError('internal', 'Multipart create response sizing does not match the contract');
  }
  return { uploadId: value.uploadId, partSize: value.partSize as number, partCount: value.partCount as number };
}

function validateMultipartPartUrls(value: unknown, requested: number[]): Map<number, string> {
  if (!isRecord(value) || !Array.isArray(value.urls)) {
    throw new VaultApiError('internal', 'Malformed multipart part-urls response');
  }
  const expected = new Set(requested);
  const result = new Map<number, string>();
  for (const item of value.urls) {
    if (!isRecord(item)
      || !Number.isSafeInteger(item.partNumber)
      || typeof item.url !== 'string'
      || item.url.length === 0
      || typeof item.expiresAt !== 'string'
      || !Number.isFinite(Date.parse(item.expiresAt))
      || !expected.has(item.partNumber as number)
      || result.has(item.partNumber as number)) {
      throw new VaultApiError('internal', 'Malformed multipart part-urls response');
    }
    result.set(item.partNumber as number, item.url);
  }
  if (result.size !== expected.size) throw new VaultApiError('internal', 'Malformed multipart part-urls response');
  return result;
}

function validateMultipartCompleteResponse(value: unknown): MultipartCompleteResponse {
  if (!isRecord(value) || !Number.isSafeInteger(value.size) || (value.size as number) < 0) {
    throw new VaultApiError('internal', 'Malformed multipart complete response');
  }
  return { size: value.size as number };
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

function validateLlmResponse(value: unknown): LlmClassifyResponse {
  if (!isRecord(value) || !Array.isArray(value.results)) {
    throw new VaultApiError('internal', 'Malformed classify response');
  }
  const results = value.results.map((result): LlmClassifyResult => {
    if (!isRecord(result)
      || !Number.isSafeInteger(result.index)
      || (result.verdict !== 'keep' && result.verdict !== 'skip')
      || typeof result.confidence !== 'number'
      || !Number.isFinite(result.confidence)
      || result.confidence < 0
      || result.confidence > 1) {
      throw new VaultApiError('internal', 'Malformed classify response');
    }
    return { index: result.index as number, verdict: result.verdict, confidence: result.confidence };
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

  async function requestJson(urlPath: string, body: unknown, allowEmpty = false, allowPartialRejection = false): Promise<unknown> {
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
        let text: string;
        try {
          text = await response.text();
        } catch {
          throw new VaultApiError('internal', 'Vault API returned invalid JSON', response.status);
        }
        if (text.trim().length === 0 && allowEmpty) return undefined;
        try {
          return JSON.parse(text) as unknown;
        } catch {
          throw new VaultApiError('internal', 'Vault API returned invalid JSON', response.status);
        }
      }

      const errorPayload = await responseErrorPayload(response);
      if (response.status === 413
        && allowPartialRejection
        && isRecord(errorPayload)
        && Array.isArray(errorPayload.rejectedObjectKeys)) {
        return errorPayload;
      }
      const apiError = apiErrorFrom(response.status, errorPayload);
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
      const request: UploadUrlsRequest = {
        objects: objects.slice(start, start + API_URL_CHUNK_SIZE).map(({ objectKey, size }) => ({ objectKey, size })),
      };
      const raw = await requestJson('/v1/storage/upload-urls', request);
      const response = assertApiResponse<UploadUrlsResponse>(raw, 'upload-urls');
      for (const result of validateUrlResponse(response, 'upload-urls')) merged.set(result.objectKey, result.url);
    }
    return merged;
  }

  async function downloadUrls(objectKeys: string[]): Promise<DownloadUrlMap> {
    if (!Array.isArray(objectKeys) || objectKeys.some((objectKey) => typeof objectKey !== 'string' || objectKey.length === 0)) {
      throw new VaultApiError('invalid_request', 'Invalid download URL request');
    }
    const merged = new Map<string, string>();
    let manifestVersion = 0;
    for (let start = 0; start < objectKeys.length; start += API_URL_CHUNK_SIZE) {
      const request: DownloadUrlsRequest = { objectKeys: objectKeys.slice(start, start + API_URL_CHUNK_SIZE) };
      const raw = await requestJson('/v1/storage/download-urls', request);
      const response = assertApiResponse<DownloadApiResponse>(raw, 'download-urls');
      if (!Number.isSafeInteger(response.manifestVersion) || response.manifestVersion < 0) {
        throw new VaultApiError('internal', 'Malformed download-urls response');
      }
      manifestVersion = response.manifestVersion;
      for (const result of validateUrlResponse(response, 'download-urls')) merged.set(result.objectKey, result.url);
    }
    const result = merged as DownloadUrlMap;
    result.manifestVersion = manifestVersion;
    return result;
  }

  async function commit(uploaded: string[], deleted: string[], manifest?: ManifestCommitRequest): Promise<CommitResponse> {
    if (!Array.isArray(uploaded)
      || !Array.isArray(deleted)
      || uploaded.length > API_URL_CHUNK_SIZE
      || deleted.length > API_URL_CHUNK_SIZE
      || uploaded.some((objectKey) => !validObjectKey(objectKey) || objectKey === MANIFEST_OBJECT_KEY || isManifestStagingKey(objectKey))
      || deleted.some((objectKey) => !validObjectKey(objectKey) || objectKey === MANIFEST_OBJECT_KEY || isManifestStagingKey(objectKey))
      || (manifest !== undefined && (!isRecord(manifest)
        || typeof manifest.stagingKey !== 'string'
        || !isManifestStagingKey(manifest.stagingKey)
        || !Number.isSafeInteger(manifest.baseVersion)
        || manifest.baseVersion < 0))) {
      throw new VaultApiError('invalid_request', 'Invalid commit request');
    }
    const request: CommitRequest = manifest === undefined ? { uploaded, deleted } : { uploaded, deleted, manifest };
    const raw = await requestJson('/v1/storage/commit', request, false, true);
    const response = assertApiResponse<CommitResponse>(raw, 'commit');
    if (!isRecord(response.usage)
      || typeof response.usage.bytesUsed !== 'number'
      || !Number.isFinite(response.usage.bytesUsed)
      || response.usage.bytesUsed < 0
      || typeof response.usage.quotaBytes !== 'number'
      || !Number.isFinite(response.usage.quotaBytes)
      || response.usage.quotaBytes < 0) {
      throw new VaultApiError('internal', 'Malformed commit response');
    }
    if (response.rejectedObjectKeys !== undefined
      && (!Array.isArray(response.rejectedObjectKeys) || response.rejectedObjectKeys.some((objectKey) => !validObjectKey(objectKey)))) {
      throw new VaultApiError('internal', 'Malformed commit response');
    }
    if (manifest !== undefined && (!isRecord(response.manifest)
      || (response.manifest.status !== 'applied' && response.manifest.status !== 'conflict')
      || !Number.isSafeInteger(response.manifest.version)
      || response.manifest.version < 0)) {
      throw new VaultApiError('internal', 'Malformed commit response');
    }
    return response;
  }

  async function multipartCreate(objectKey: string, size: number): Promise<MultipartCreateResponse> {
    if (!validObjectKey(objectKey) || !Number.isSafeInteger(size) || size < 1 || size > MULTIPART_MAX_OBJECT_BYTES) {
      throw new VaultApiError('invalid_request', 'Invalid multipart create request');
    }
    const request: MultipartCreateRequest = { objectKey, size };
    const raw = await requestJson('/v1/storage/multipart/create', request);
    try {
      return validateMultipartCreateResponse(raw, size);
    } catch (error) {
      if (isRecord(raw) && validUploadId(raw.uploadId)) {
        try {
          await multipartAbort(objectKey, raw.uploadId);
        } catch (abortError) {
          throw new VaultApiError('internal', `${errorText(error)}; multipart abort failed: ${errorText(abortError)}`);
        }
      }
      throw error;
    }
  }

  async function multipartPartUrls(objectKey: string, uploadId: string, partNumbers: number[]): Promise<Map<number, string>> {
    if (!validObjectKey(objectKey)
      || !validUploadId(uploadId)
      || !Array.isArray(partNumbers)
      || partNumbers.length > MULTIPART_MAX_PARTS
      || Array.from(partNumbers).some((partNumber) => !Number.isSafeInteger(partNumber) || partNumber < 1)
      || new Set(partNumbers).size !== partNumbers.length) {
      throw new VaultApiError('invalid_request', 'Invalid multipart part URL request');
    }
    const merged = new Map<number, string>();
    for (let start = 0; start < partNumbers.length; start += API_URL_CHUNK_SIZE) {
      const numbers = partNumbers.slice(start, start + API_URL_CHUNK_SIZE);
      const request: MultipartPartUrlsRequest = { objectKey, uploadId, partNumbers: numbers };
      const raw = await requestJson('/v1/storage/multipart/part-urls', request);
      const response = assertApiResponse<MultipartPartUrlsResponse>(raw, 'multipart part-urls');
      for (const [number, url] of validateMultipartPartUrls(response, numbers)) merged.set(number, url);
    }
    return merged;
  }

  async function multipartComplete(
    objectKey: string,
    uploadId: string,
    parts: MultipartCompleteRequest['parts'],
  ): Promise<MultipartCompleteResponse> {
    if (!validObjectKey(objectKey)
      || !validUploadId(uploadId)
      || !Array.isArray(parts)
      || parts.length === 0
      || parts.length > MULTIPART_MAX_PARTS
      || Array.from(parts).some((part, index) => !isRecord(part)
        || part.partNumber !== index + 1
        || typeof part.etag !== 'string'
        || part.etag.trim().length === 0)) {
      throw new VaultApiError('invalid_request', 'Invalid multipart complete request');
    }
    const request: MultipartCompleteRequest = { objectKey, uploadId, parts };
    return validateMultipartCompleteResponse(await requestJson('/v1/storage/multipart/complete', request));
  }

  async function multipartAbort(objectKey: string, uploadId: string): Promise<void> {
    if (!validObjectKey(objectKey) || typeof uploadId !== 'string' || uploadId.length === 0) {
      throw new VaultApiError('invalid_request', 'Invalid multipart abort request');
    }
    const request: MultipartAbortRequest = { objectKey, uploadId };
    const raw = await requestJson('/v1/storage/multipart/abort', request, true);
    if (raw !== undefined && !isRecord(raw)) throw new VaultApiError('internal', 'Malformed multipart abort response');
  }

  async function classify(req: LlmClassifyRequest): Promise<LlmClassifyResponse> {
    if (!isRecord(req) || !Array.isArray(req.items)) {
      throw new VaultApiError('invalid_request', 'Invalid classify request');
    }
    const sourceItems: LlmClassifyItem[] = [];
    for (const item of req.items) {
      if (!isRecord(item)
        || typeof item.ext !== 'string'
        || typeof item.size !== 'number'
        || !Number.isSafeInteger(item.size)
        || item.size < 0
        || typeof item.parentDir !== 'string') {
        throw new VaultApiError('invalid_request', 'Invalid classify request');
      }
      sourceItems.push({ ext: item.ext, size: item.size, parentDir: item.parentDir });
    }
    const results: LlmClassifyResponse['results'] = [];
    for (let start = 0; start < sourceItems.length; start += LLM_CHUNK_SIZE) {
      const sourceChunk = sourceItems.slice(start, start + LLM_CHUNK_SIZE);
      const request: LlmClassifyRequest = projectLlmClassifyRequest(sourceChunk, opts.homeDir);
      if (!isSafeLlmClassifyRequest(request)) {
        throw new VaultApiError('invalid_request', 'Invalid classify request');
      }
      const raw = await requestJson('/v1/llm/classify', request);
      const response = validateLlmResponse(raw);
      results.push(...response.results
        .filter((result) => result.index >= 0 && result.index < sourceChunk.length)
        .map((result) => ({ ...result, index: result.index + start })));
    }
    return { results };
  }

  return { uploadUrls, downloadUrls, commit, multipartCreate, multipartPartUrls, multipartComplete, multipartAbort, classify };
}

export interface SyncEngineOptions {
  api: VaultApiClient;
  crypto: CryptoApi;
  key: MasterKey;
  /** ローカル消失ファイルをR2から消すまでの猶予（日）。既定 30 */
  graceDays?: number;
  retentionDays?: RetentionDays;
  stateStore?: SyncStateStore;
  now?: () => Date;
  /** 署名URLのPUT/GET。APIクライアントのfetchとは独立して差し替え可能 */
  fetch?: typeof fetch;
  /** 同時に送受信するファイル数。既定 4 */
  concurrency?: number;
  /** このサイズ以下の暗号文は単発PUT。既定は共有契約の定数 */
  multipartThresholdBytes?: number;
  /** multipart の同時パートPUT数。既定 3 */
  multipartConcurrency?: number;
  /** multipart のパートサイズ・個数。通常は共有契約の関数を使う */
  multipartSizing?: { partSize(size: number): number; partCount(size: number): number };
  /** multipart パートPUTの再試行待ちを差し替える */
  multipartSleep?: Sleep;
}

type Candidate = { entry: FileEntry; classification: Classification };
type FileSnapshot = { size: number; mtimeMs: number; ctimeMs: number; ino: number; dev: number };
type HashedFile = { sha256: string; size: number; mtimeMs: number; cipherSize: number; snapshot: FileSnapshot };
type InternalPlan = { items: SyncPlanItem[]; hashes: Map<string, HashedFile>; hashErrors: Map<string, string> };
type SyncFailure = { path: string; error: string };
type LoadedManifest = { manifest: Manifest; version: number };
type ManifestUpdate = { manifest: Manifest; removedKeys: Set<string>; changed: boolean };
export type RunResult = { manifest: Manifest; uploaded: number; failed: SyncFailure[]; retainedVersionBytes: number };
export type RestoreFilter = (path: string) => boolean;
export type RestoreOptions = { filter?: RestoreFilter; asOf?: string | Date };
export type RestoreResult = {
  restored: number;
  errors?: SyncFailure[];
  skipped?: Array<{ path: string; reason: 'not-existing-at-asOf' }>;
};

function emptyManifest(now: Date): Manifest {
  return { version: 1, generatedAt: now.toISOString(), entries: Object.create(null) as Manifest['entries'] };
}

function isManifestDate(value: unknown): value is string {
  return typeof value === 'string'
    && /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}(?:T|$)/.test(value)
    && Number.isFinite(Date.parse(value));
}

type VersionMetadata = Omit<ManifestVersion, 'supersededAt'>;

function validateVersionMetadata(value: Record<string, unknown>): VersionMetadata {
  const { objectKey, size, mtimeMs, sha256, uploadedAt } = value;
  if (!validObjectKey(objectKey)
    || objectKey === MANIFEST_OBJECT_KEY
    || isManifestStagingKey(objectKey)
    || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0
    || typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)
    || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)
    || !isManifestDate(uploadedAt)) {
    throw new Error('Remote manifest contains invalid version metadata');
  }
  return { objectKey, size, mtimeMs, sha256, uploadedAt };
}

function validateManifest(value: unknown): Manifest {
  if (!isRecord(value) || value.version !== 1 || !isManifestDate(value.generatedAt) || !isRecord(value.entries)
    || (value.retentionDays !== undefined && value.retentionDays !== 0 && value.retentionDays !== 7)) {
    throw new Error('Remote manifest has an invalid shape');
  }
  const entries = Object.create(null) as Manifest['entries'];
  for (const [manifestPath, rawEntry] of Object.entries(value.entries)) {
    if (!manifestPath || manifestPath.includes('\0') || !isRecord(rawEntry) || rawEntry.path !== manifestPath
      || (rawEntry.missingSince !== undefined && !isManifestDate(rawEntry.missingSince))
      || (rawEntry.versions !== undefined && !Array.isArray(rawEntry.versions))) {
      throw new Error('Remote manifest contains an invalid entry');
    }
    const versions = rawEntry.versions?.map((rawVersion: unknown): ManifestVersion => {
      if (!isRecord(rawVersion) || !isManifestDate(rawVersion.supersededAt)) {
        throw new Error('Remote manifest contains an invalid historical version');
      }
      return { ...validateVersionMetadata(rawVersion), supersededAt: rawVersion.supersededAt };
    });
    entries[manifestPath] = {
      path: manifestPath,
      ...validateVersionMetadata(rawEntry),
      ...(rawEntry.missingSince !== undefined ? { missingSince: rawEntry.missingSince } : {}),
      ...(versions !== undefined ? { versions } : {}),
    };
  }
  return {
    version: 1,
    generatedAt: value.generatedAt,
    ...(value.retentionDays !== undefined ? { retentionDays: value.retentionDays } : {}),
    entries,
  };
}

function cloneManifest(manifest: Manifest): Manifest {
  const entries = Object.create(null) as Manifest['entries'];
  for (const [filePath, entry] of Object.entries(manifest.entries)) {
    entries[filePath] = {
      ...entry,
      ...(entry.versions !== undefined ? { versions: entry.versions.map((version) => ({ ...version })) } : {}),
    };
  }
  return { ...manifest, entries };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fileSnapshot(info: { size: number; mtimeMs: number; ctimeMs: number; ino: number; dev: number }): FileSnapshot {
  return { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino, dev: info.dev };
}

function sameFileSnapshot(left: FileSnapshot, right: FileSnapshot): boolean {
  return left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs
    && left.ino === right.ino
    && left.dev === right.dev;
}

async function openSourceFile(entry: FileEntry, expectedSnapshot?: FileSnapshot): Promise<{ handle: FileHandle; snapshot: FileSnapshot }> {
  if (entry.isSymlink) throw new Error('Source is a symlink');
  // Windows cannot reliably use O_NOFOLLOW, so lstat+fstat only narrows the race; metadata-identical replacements and hard-link edge cases remain possible.
  const pathBefore = await lstat(entry.path);
  if (pathBefore.isSymbolicLink() || !pathBefore.isFile()) throw new Error('Source is not a regular file');
  const pathSnapshot = fileSnapshot(pathBefore);
  const handle = await open(entry.path, 'r');
  try {
    const opened = await handle.stat();
    const snapshot = fileSnapshot(opened);
    if (!opened.isFile() || !sameFileSnapshot(pathSnapshot, snapshot)) throw new Error('Source file changed before reading');
    if (opened.size !== entry.size || opened.mtimeMs !== entry.mtimeMs) throw new Error('Source file does not match scan snapshot');
    if (expectedSnapshot && !sameFileSnapshot(snapshot, expectedSnapshot)) throw new Error('File changed before upload');
    return { handle, snapshot };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function assertSourceFileUnchanged(entry: FileEntry, handle: FileHandle, snapshot: FileSnapshot): Promise<void> {
  const openedAfter = await handle.stat();
  if (!openedAfter.isFile() || !sameFileSnapshot(fileSnapshot(openedAfter), snapshot)) {
    throw new Error('Source file changed while reading or uploading');
  }
  const pathAfter = await lstat(entry.path);
  if (pathAfter.isSymbolicLink() || !pathAfter.isFile() || !sameFileSnapshot(fileSnapshot(pathAfter), snapshot)) {
    throw new Error('Source file was removed or replaced while reading or uploading');
  }
}

async function closeReadOnlyHandle(handle: FileHandle | undefined): Promise<void> {
  if (!handle) return;
  try {
    await handle.close();
  } catch {
    // A read-only descriptor close failure should not prevent releasing other resources.
  }
}

async function analyzeFile(entry: FileEntry, crypto: CryptoApi): Promise<HashedFile> {
  const { handle, snapshot } = await openSourceFile(entry);
  try {
    const hash = createHash('sha256');
    let plaintextSize = 0;
    for await (const bytes of createReadStream(entry.path, { fd: handle.fd, start: 0, autoClose: false })) {
      const chunkBytes = bytes as Uint8Array;
      hash.update(chunkBytes);
      plaintextSize += chunkBytes.byteLength;
    }
    const sha256 = hash.digest('hex');
    await assertSourceFileUnchanged(entry, handle, snapshot);
    if (!sha256 || plaintextSize !== snapshot.size) throw new Error('File changed while hashing');
    const cipherSize = crypto.ciphertextSize(plaintextSize);
    if (!Number.isSafeInteger(cipherSize) || cipherSize < 0) throw new Error('Ciphertext size is invalid');
    return { sha256, size: plaintextSize, mtimeMs: snapshot.mtimeMs, cipherSize, snapshot };
  } finally {
    await handle.close();
  }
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
  ): Promise<RunResult>;
  /** 復元。destDir 配下に元のパス構造（ドライブ文字は先頭ディレクトリ化）で書き出す */
  restore(destDir: string, filter?: RestoreFilter | RestoreOptions, asOf?: string | Date): Promise<RestoreResult>;
}

export function createSyncEngine(opts: SyncEngineOptions): SyncEngine {
  const fetchImpl: FetchLike = opts.fetch ?? globalThis.fetch;
  const now = opts.now ?? (() => new Date());
  const configuredRetention = opts.retentionDays;
  if (configuredRetention !== undefined && configuredRetention !== 0 && configuredRetention !== 7) {
    throw new RangeError('Invalid retention days');
  }
  const stateStore = opts.stateStore ?? createMemoryStateStore();
  const graceDays = opts.graceDays === undefined || !Number.isFinite(opts.graceDays) ? 30 : Math.max(0, opts.graceDays);
  const requestedConcurrency = opts.concurrency ?? 4;
  const concurrency = Number.isFinite(requestedConcurrency) ? Math.max(1, Math.floor(requestedConcurrency)) : 4;
  const multipartThreshold = opts.multipartThresholdBytes ?? MULTIPART_THRESHOLD_BYTES;
  if (!Number.isSafeInteger(multipartThreshold) || multipartThreshold < 0) throw new RangeError('Invalid multipart threshold');
  const requestedMultipartConcurrency = opts.multipartConcurrency ?? 3;
  const multipartConcurrency = Number.isFinite(requestedMultipartConcurrency)
    ? Math.max(1, Math.floor(requestedMultipartConcurrency))
    : 3;
  const multipartSizing = opts.multipartSizing ?? { partSize: multipartPartSize, partCount: multipartPartCount };
  const multipartSleep = opts.multipartSleep ?? defaultSleep;
  let multipartProducerLocked = false;
  const multipartProducerWaiters: Array<() => void> = [];
  const pendingUploaded = new Set<string>();
  const pendingDeleted = new Set<string>();
  let previousRun = Promise.resolve();

  async function acquireMultipartProducer(): Promise<void> {
    if (multipartProducerLocked) await new Promise<void>((resolve) => multipartProducerWaiters.push(resolve));
    multipartProducerLocked = true;
  }

  function releaseMultipartProducer(): void {
    const next = multipartProducerWaiters.shift();
    if (next) next();
    else multipartProducerLocked = false;
  }

  async function flushUploaded(failures: SyncFailure[]): Promise<{ failed: boolean; rejected: Set<string> }> {
    let failed = false;
    const rejected = new Set<string>();
    for (const batch of chunk([...pendingUploaded], API_URL_CHUNK_SIZE)) {
      try {
        const result = await opts.api.commit(batch, []);
        for (const key of result.rejectedObjectKeys ?? []) rejected.add(key);
        for (const key of batch) pendingUploaded.delete(key);
      } catch (error) {
        failed = true;
        const message = `Commit failed: ${errorText(error)}`;
        for (const key of batch) failures.push({ path: key, error: message });
      }
    }
    return { failed, rejected };
  }

  async function flushDeleted(manifest: Manifest, failures: SyncFailure[]): Promise<void> {
    if (pendingDeleted.size === 0) return;
    for (const entry of Object.values(manifest.entries)) {
      pendingDeleted.delete(entry.objectKey);
      for (const version of entry.versions ?? []) pendingDeleted.delete(version.objectKey);
    }
    for (const batch of chunk([...pendingDeleted], API_URL_CHUNK_SIZE)) {
      try {
        await opts.api.commit([], batch);
        for (const key of batch) pendingDeleted.delete(key);
      } catch (error) {
        const message = `Delete commit failed: ${errorText(error)}`;
        for (const key of batch) failures.push({ path: key, error: message });
      }
    }
  }

  async function readManifest(): Promise<LoadedManifest> {
    const download = await opts.api.downloadUrls([MANIFEST_OBJECT_KEY]);
    const manifestVersion = download.manifestVersion;
    if (!Number.isSafeInteger(manifestVersion) || manifestVersion < 0) {
      throw new Error('Invalid remote manifest version');
    }
    const url = download.get(MANIFEST_OBJECT_KEY);
    if (url === undefined) {
      if (manifestVersion === 0) return { manifest: emptyManifest(now()), version: 0 };
      throw new Error('Remote manifest download URL is missing');
    }
    if (typeof url !== 'string' || url.trim().length === 0) throw new Error('Invalid remote manifest download URL');
    const response = await fetchImpl(url, { method: 'GET' });
    if (!response.ok) throw new Error(`Manifest download failed with HTTP ${response.status}`);
    const encrypted = new Uint8Array(await response.arrayBuffer());
    const decrypted = await opts.crypto.decryptJson<unknown>(opts.key, encrypted);
    const manifest = validateManifest(decrypted);
    return { manifest, version: manifestVersion };
  }

  async function stageManifest(manifest: Manifest): Promise<string> {
    manifest.generatedAt = now().toISOString();
    const encrypted = await opts.crypto.encryptJson(opts.key, manifest);
    const stagingKey = `manifest-${randomBytes(18).toString('base64url')}.enc`;
    const urls = await opts.api.uploadUrls([{ objectKey: stagingKey, size: encrypted.byteLength }]);
    const url = urls.get(stagingKey);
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
    return stagingKey;
  }

  function effectiveRetention(manifest: Manifest): RetentionDays {
    return configuredRetention ?? manifest.retentionDays ?? 0;
  }

  function missingAction(entry: ManifestEntry, retention: RetentionDays, timestamp: Date): 'mark-missing' | 'delete-expired' {
    const grace = Math.max(graceDays, retention);
    const elapsed = entry.missingSince === undefined ? Number.NaN : timestamp.getTime() - Date.parse(entry.missingSince);
    return elapsed >= grace * 86_400_000 ? 'delete-expired' : 'mark-missing';
  }

  async function retryManifestMerge(
    loaded: LoadedManifest,
    applyChanges: (manifest: Manifest) => ManifestUpdate,
    update: ManifestUpdate,
  ): Promise<{ update: ManifestUpdate; applied: boolean }> {
    let latest = loaded;
    for (let attempt = 1; attempt <= MAX_MANIFEST_CONFLICT_ATTEMPTS; attempt += 1) {
      if (attempt > 1) {
        latest = await readManifest();
        update = applyChanges(latest.manifest);
      }
      if (!update.changed) return { update, applied: false };
      const stagingKey = await stageManifest(update.manifest);
      const result = await opts.api.commit([], [], { stagingKey, baseVersion: latest.version });
      if (result.manifest?.status === 'applied') return { update, applied: true };
      if (result.manifest?.status !== 'conflict') throw new Error('Manifest commit result is missing or invalid');
    }
    throw new Error(`Manifest update conflicted ${MAX_MANIFEST_CONFLICT_ATTEMPTS} times`);
  }

  async function uploadMultipartFile(
    entry: FileEntry,
    objectKey: string,
    hash: HashedFile,
    state: { objectStored: boolean },
  ): Promise<void> {
    const filePath = entry.path;
    let sourceHandle: FileHandle | undefined;
    let uploadId: string | undefined;
    let completed = false;
    let producerLocked = false;
    const inFlight = new Set<Promise<void>>();
    const etags = new Map<number, string>();
    let partFailure: unknown;

    try {
      const configuredPartSize = multipartSizing.partSize(hash.cipherSize);
      const configuredPartCount = multipartSizing.partCount(hash.cipherSize);
      const calculatedPartCount = Math.ceil(hash.cipherSize / configuredPartSize);
      if (!Number.isSafeInteger(configuredPartSize)
        || configuredPartSize < 1
        || !Number.isSafeInteger(configuredPartCount)
        || configuredPartCount < 1
        || configuredPartCount !== calculatedPartCount) {
        throw new Error('Multipart create response does not match the configured part sizing');
      }

      await acquireMultipartProducer();
      producerLocked = true;
      const source = await openSourceFile(entry, hash.snapshot);
      sourceHandle = source.handle;
      const created: unknown = await opts.api.multipartCreate(objectKey, hash.cipherSize);
      if (isRecord(created) && typeof created.uploadId === 'string' && created.uploadId.length > 0) {
        uploadId = created.uploadId;
      }
      if (!isRecord(created)
        || typeof created.uploadId !== 'string'
        || created.uploadId.length === 0
        || created.partSize !== configuredPartSize
        || created.partCount !== configuredPartCount
        || created.partCount !== Math.ceil(hash.cipherSize / created.partSize)) {
        throw new Error('Multipart create response does not match the configured part sizing');
      }
      uploadId = created.uploadId;
      const partNumbers = Array.from({ length: configuredPartCount }, (_, index) => index + 1);
      const urls = await opts.api.multipartPartUrls(objectKey, uploadId, partNumbers);
      if (!(urls instanceof Map) || partNumbers.some((partNumber) => typeof urls.get(partNumber) !== 'string' || urls.get(partNumber)!.length === 0)) {
        throw new Error('Multipart part URL is missing');
      }

      const plaintextHash = createHash('sha256');
      let plaintextSize = 0;
      let uploadedPlaintextSha256: string | undefined;
      async function* trackedPlaintext(): AsyncIterable<Uint8Array> {
        for await (const bytes of createReadStream(filePath, { fd: source.handle.fd, start: 0, autoClose: false })) {
          const chunkBytes = bytes as Uint8Array;
          plaintextHash.update(chunkBytes);
          plaintextSize += chunkBytes.byteLength;
          yield chunkBytes;
        }
        uploadedPlaintextSha256 = plaintextHash.digest('hex');
      }

      async function putPart(partNumber: number, body: Buffer): Promise<string> {
        let url = urls.get(partNumber)!;
        let retries = 0;
        for (;;) {
          let response: Response;
          try {
            response = await fetchImpl(url, {
              method: 'PUT',
              headers: {
                'content-type': 'application/octet-stream',
                'content-length': String(body.byteLength),
              },
              body: body as unknown as BodyInit,
            });
          } catch (error) {
            if (retries >= MAX_RETRIES) throw new Error(`Multipart part ${partNumber} network failure: ${errorText(error)}`);
            await multipartSleep(100 * (2 ** retries));
            retries += 1;
            continue;
          }

          if (response.status === 403) {
            if (retries >= MAX_RETRIES) throw new Error(`Multipart part ${partNumber} upload failed with HTTP 403`);
            await multipartSleep(100 * (2 ** retries));
            retries += 1;
            const refreshed = await opts.api.multipartPartUrls(objectKey, uploadId!, [partNumber]);
            const refreshedUrl = refreshed.get(partNumber);
            if (!refreshedUrl) throw new Error(`Multipart part ${partNumber} refresh URL is missing`);
            url = refreshedUrl;
            continue;
          }
          if (!response.ok) {
            const retryable = response.status === 429 || response.status >= 500;
            if (retryable && retries < MAX_RETRIES) {
              await multipartSleep(100 * (2 ** retries));
              retries += 1;
              continue;
            }
            throw new Error(`Multipart part ${partNumber} upload failed with HTTP ${response.status}`);
          }
          const etag = response.headers.get('etag');
          if (etag === null || etag.trim().length === 0) throw new Error(`Multipart part ${partNumber} response is missing ETag`);
          return etag;
        }
      }

      async function waitForPartSlot(): Promise<void> {
        while (inFlight.size >= multipartConcurrency) {
          await Promise.race(inFlight);
          if (partFailure !== undefined) throw partFailure;
        }
        if (partFailure !== undefined) throw partFailure;
      }

      async function schedulePart(partNumber: number, body: Buffer): Promise<void> {
        await waitForPartSlot();
        const task = Promise.resolve().then(async () => {
          try {
            etags.set(partNumber, await putPart(partNumber, body));
          } catch (error) {
            partFailure ??= error;
          } finally {
            inFlight.delete(task);
          }
        });
        inFlight.add(task);
      }

      let currentPart = Buffer.allocUnsafe(configuredPartSize);
      let currentPartSize = 0;
      let ciphertextSize = 0;
      let nextPartNumber = 1;
      async function emitPart(): Promise<void> {
        const body = currentPart.subarray(0, currentPartSize);
        await schedulePart(nextPartNumber, body);
        nextPartNumber += 1;
        currentPart = Buffer.allocUnsafe(configuredPartSize);
        currentPartSize = 0;
      }

      for await (const bytes of opts.crypto.encryptStream(opts.key, trackedPlaintext())) {
        if (partFailure !== undefined) throw partFailure;
        const ciphertextChunk = bytes as Uint8Array;
        ciphertextSize += ciphertextChunk.byteLength;
        if (ciphertextSize > hash.cipherSize) throw new Error('Ciphertext exceeds the expected size');
        let offset = 0;
        while (offset < ciphertextChunk.byteLength) {
          if (partFailure !== undefined) throw partFailure;
          const copiedBytes = Math.min(configuredPartSize - currentPartSize, ciphertextChunk.byteLength - offset);
          currentPart.set(ciphertextChunk.subarray(offset, offset + copiedBytes), currentPartSize);
          currentPartSize += copiedBytes;
          offset += copiedBytes;
          if (currentPartSize === configuredPartSize) {
            await emitPart();
            await waitForPartSlot();
          }
        }
      }

      if (currentPartSize > 0) await emitPart();
      await Promise.all([...inFlight]);
      if (partFailure !== undefined) throw partFailure;
      if (ciphertextSize !== hash.cipherSize
        || nextPartNumber - 1 !== configuredPartCount
        || plaintextSize !== hash.size
        || uploadedPlaintextSha256 !== hash.sha256) {
        throw new Error('Source or ciphertext size changed during upload');
      }
      await assertSourceFileUnchanged(entry, source.handle, source.snapshot);
      const parts: MultipartCompleteRequest['parts'] = Array.from({ length: configuredPartCount }, (_, index) => {
        const partNumber = index + 1;
        const etag = etags.get(partNumber);
        if (!etag) throw new Error(`Multipart part ${partNumber} ETag is missing`);
        return { partNumber, etag };
      });
      const result = await opts.api.multipartComplete(objectKey, uploadId, parts);
      state.objectStored = true;
      if (!isRecord(result) || result.size !== hash.cipherSize) throw new Error('Multipart complete response size does not match ciphertext');
      completed = true;
    } catch (error) {
      await Promise.all([...inFlight]);
      const message = errorText(error);
      if (uploadId && !completed) {
        try {
          await opts.api.multipartAbort(objectKey, uploadId);
        } catch (abortError) {
          throw new Error(`${message}; multipart abort failed: ${errorText(abortError)}`);
        }
      }
      throw new Error(message);
    } finally {
      try {
        await closeReadOnlyHandle(sourceHandle);
      } finally {
        if (producerLocked) {
          producerLocked = false;
          releaseMultipartProducer();
        }
      }
    }
  }

  async function calculatePlan(candidates: Candidate[], manifest: Manifest, knownPaths: Set<string>, timestamp: Date): Promise<InternalPlan> {
    const targets = targetCandidates(candidates);
    const items: SyncPlanItem[] = [];
    const hashes = new Map<string, HashedFile>();
    const hashErrors = new Map<string, string>();

    for (const [filePath, entry] of targets) {
      if (entry.isSymlink) {
        hashErrors.set(filePath, 'Source is a symlink');
        items.push({ path: filePath, action: 'upload', size: entry.size });
        continue;
      }
      const existing = manifest.entries[filePath];
      if (existing && knownPaths.has(filePath) && existing.size === entry.size && existing.mtimeMs === entry.mtimeMs) {
        items.push({ path: filePath, action: 'unchanged', size: entry.size });
        continue;
      }
      let hash: HashedFile;
      try {
        hash = await analyzeFile(entry, opts.crypto);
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

    const retention = effectiveRetention(manifest);
    for (const [filePath, existing] of Object.entries(manifest.entries)) {
      if (targets.has(filePath) || !knownPaths.has(filePath)) continue;
      items.push({ path: filePath, action: missingAction(existing, retention, timestamp), size: existing.size });
    }
    return { items, hashes, hashErrors };
  }

  async function plan(candidates: Candidate[]): Promise<SyncPlanItem[]> {
    const loaded = await readManifest();
    const state = await stateStore.load();
    return (await calculatePlan(candidates, loaded.manifest, new Set(state.knownPaths), now())).items;
  }

  function run(candidates: Candidate[], onProgress?: (done: number, total: number, path: string) => void): Promise<RunResult> {
    const result = previousRun.then(() => runSync(candidates, onProgress));
    previousRun = result.then(() => undefined, () => undefined);
    return result;
  }

  async function runSync(
    candidates: Candidate[],
    onProgress?: (done: number, total: number, path: string) => void,
  ): Promise<RunResult> {
    const failures: SyncFailure[] = [];
    const state = await stateStore.load();
    const knownPaths = new Set(state.knownPaths);
    const timestamp = now();
    const loaded = await readManifest();
    const baseManifest = loaded.manifest;
    const internal = await calculatePlan(candidates, baseManifest, knownPaths, timestamp);
    const total = internal.items.length;
    let done = 0;
    const progress = (filePath: string): void => {
      done += 1;
      try { onProgress?.(done, total, filePath); } catch { /* callbacks must not stop synchronization */ }
    };
    const targets = targetCandidates(candidates);
    const replacements = new Map<string, Omit<NewVersionInput, 'uploadedAt'>>();

    // Reapply local observations on each CAS attempt. Prune the latest history,
    // and only expire a missing entry if its observed current object still matches.
    function applyChanges(base: Manifest): ManifestUpdate {
      const manifest = cloneManifest(base);
      const removedKeys = new Set<string>();
      const retention = effectiveRetention(base);
      const changedPaths = new Set<string>();
      const publishedAt = now();
      manifest.retentionDays = retention;
      for (const item of internal.items) {
        const entry = manifest.entries[item.path];
        const replacement = replacements.get(item.path);
        if (replacement) {
          const version = { ...replacement, uploadedAt: publishedAt.toISOString() };
          manifest.entries[item.path] = entry
            ? supersedeCurrent(entry, version, publishedAt)
            : { path: item.path, ...version };
          changedPaths.add(item.path);
          continue;
        }
        if (!entry || item.action === 'upload' || entry.objectKey !== baseManifest.entries[item.path]?.objectKey) continue;
        if (item.action === 'unchanged') {
          const local = internal.hashes.get(item.path) ?? targets.get(item.path);
          if (!local || (local.size === entry.size && local.mtimeMs === entry.mtimeMs && entry.missingSince === undefined)) continue;
          entry.size = local.size;
          entry.mtimeMs = local.mtimeMs;
          delete entry.missingSince;
        } else if (missingAction(entry, retention, timestamp) === 'delete-expired') {
          removedKeys.add(entry.objectKey);
          for (const version of entry.versions ?? []) removedKeys.add(version.objectKey);
          delete manifest.entries[item.path];
        } else if (entry.missingSince === undefined) {
          entry.missingSince = timestamp.toISOString();
        } else {
          continue;
        }
        changedPaths.add(item.path);
      }
      for (const [filePath, entry] of Object.entries(manifest.entries)) {
        const pruned = pruneExpiredVersions(entry, retention, publishedAt);
        if (pruned.removed.length > 0 || (entry.versions !== undefined && pruned.entry.versions === undefined)) {
          manifest.entries[filePath] = pruned.entry;
          changedPaths.add(filePath);
        }
        for (const version of pruned.removed) removedKeys.add(version.objectKey);
      }
      return { manifest, removedKeys, changed: changedPaths.size > 0 || retention !== base.retentionDays };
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

      const keyedFiles = ready.map((file) => ({ ...file, objectKey: newVersionObjectKey() }));
      const singleFiles = keyedFiles.filter((file) => file.hash.cipherSize <= multipartThreshold);
      const multipartFiles = keyedFiles.filter((file) => file.hash.cipherSize > multipartThreshold);
      let urls = new Map<string, string>();
      let uploadUrlsError: string | undefined;
      if (singleFiles.length > 0) {
        try {
          urls = await opts.api.uploadUrls(singleFiles.map((file) => ({
            objectKey: file.objectKey,
            size: file.hash.cipherSize,
          })));
        } catch (error) {
          uploadUrlsError = errorText(error);
        }
      }

      const batchResults = await Promise.all([
        ...singleFiles.map(async (file) => {
        const { objectKey } = file;
        let putCompleted = false;
        let sourceHandle: FileHandle | undefined;
        try {
          if (uploadUrlsError) throw new Error(uploadUrlsError);
          const url = urls.get(objectKey);
          if (!url) throw new Error('Upload URL is missing');
          const hash = file.hash;
          const source = await openSourceFile(file.entry, hash.snapshot);
          sourceHandle = source.handle;

          const uploadHash = createHash('sha256');
          let uploadedSha256: string | undefined;
          let uploadedPlaintextSize = 0;
          let uploadedCipherSize = 0;
          async function* trackedPlaintext(): AsyncIterable<Uint8Array> {
            for await (const bytes of createReadStream(file.item.path, { fd: source.handle.fd, start: 0, autoClose: false })) {
              const chunkBytes = bytes as Uint8Array;
              uploadHash.update(chunkBytes);
              uploadedPlaintextSize += chunkBytes.byteLength;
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
          await assertSourceFileUnchanged(file.entry, source.handle, source.snapshot);
          if (!uploadedSha256
            || uploadedSha256 !== hash.sha256
            || uploadedPlaintextSize !== hash.size
            || uploadedCipherSize !== hash.cipherSize
            || !sameFileSnapshot(source.snapshot, hash.snapshot)) {
            throw new Error('Source or ciphertext size changed during upload');
          }
          return { file, objectKey, hash, putCompleted, error: undefined } as const;
        } catch (error) {
          return { file, objectKey, putCompleted, error: errorText(error) } as const;
        } finally {
          if (sourceHandle) await sourceHandle.close();
        }
        }),
        ...multipartFiles.map(async (file) => {
          const { objectKey } = file;
          let putCompleted = false;
          const multipartState = { objectStored: false };
          try {
            await uploadMultipartFile(file.entry, objectKey, file.hash, multipartState);
            putCompleted = multipartState.objectStored;
            return { file, objectKey, hash: file.hash, putCompleted, error: undefined } as const;
          } catch (error) {
            putCompleted = multipartState.objectStored;
            return { file, objectKey, putCompleted, error: errorText(error) } as const;
          }
        }),
      ]);

      for (const result of batchResults) {
        if (result.putCompleted) pendingUploaded.add(result.objectKey);
        if (result.error || !('hash' in result) || !result.hash) {
          failures.push({ path: result.file.item.path, error: result.error ?? 'Upload failed' });
        } else {
          replacements.set(result.file.item.path, {
            objectKey: result.objectKey,
            size: result.hash.size,
            mtimeMs: result.hash.mtimeMs,
            sha256: result.hash.sha256,
          });
        }
        progress(result.file.item.path);
      }
    }

    const dataCommit = await flushUploaded(failures);
    for (const [filePath, replacement] of replacements) {
      if (!dataCommit.rejected.has(replacement.objectKey)) continue;
      replacements.delete(filePath);
      failures.push({ path: filePath, error: 'Uploaded object was rejected by the server' });
    }

    let manifest = baseManifest;
    if (dataCommit.failed) {
      failures.push({ path: MANIFEST_OBJECT_KEY, error: 'Manifest update deferred because a data commit failed' });
    } else {
      try {
        const outcome = await retryManifestMerge(loaded, applyChanges, applyChanges(baseManifest));
        manifest = outcome.update.manifest;
        if (outcome.applied) {
          for (const key of outcome.update.removedKeys) pendingDeleted.add(key);
        }
        for (const item of internal.items) {
          const entry = manifest.entries[item.path];
          const replacement = replacements.get(item.path);
          const original = baseManifest.entries[item.path];
          if (entry && (replacement?.objectKey === entry.objectKey
            || (item.action === 'unchanged' && entry.sha256 === original?.sha256 && entry.size === targets.get(item.path)?.size))) {
            knownPaths.add(item.path);
          }
        }
        try {
          await stateStore.save({ version: 1, knownPaths: [...knownPaths].sort(), updatedAt: timestamp.toISOString() });
        } catch (error) {
          failures.push({ path: '<sync-state>', error: errorText(error) });
        }
        await flushDeleted(manifest, failures);
      } catch (error) {
        failures.push({ path: MANIFEST_OBJECT_KEY, error: `Manifest save failed: ${errorText(error)}` });
      }
    }
    for (const item of internal.items) {
      if (item.action !== 'upload') progress(item.path);
    }
    return { manifest, uploaded: replacements.size, failed: failures, retainedVersionBytes: retainedVersionBytes(manifest) };
  }

  async function restore(
    destDir: string,
    filterOrOptions?: RestoreFilter | RestoreOptions,
    asOf?: string | Date,
  ): Promise<RestoreResult> {
    let filter: RestoreFilter | undefined;
    let asOfInput = asOf;
    if (typeof filterOrOptions === 'function') {
      filter = filterOrOptions;
    } else if (filterOrOptions !== undefined) {
      if (!isRecord(filterOrOptions)) throw new TypeError('Invalid restore options');
      if (filterOrOptions.filter !== undefined && typeof filterOrOptions.filter !== 'function') {
        throw new TypeError('Invalid restore filter');
      }
      filter = filterOrOptions.filter;
      asOfInput = asOf ?? filterOrOptions.asOf;
    }
    const asOfDate = asOfInput instanceof Date ? new Date(asOfInput.getTime()) : typeof asOfInput === 'string' ? new Date(asOfInput) : undefined;
    if (asOfInput !== undefined && (!asOfDate || !Number.isFinite(asOfDate.getTime()))) throw new RangeError('Invalid asOf date');
    const loaded = await readManifest();
    const manifest = loaded.manifest;
    const skipped: NonNullable<RestoreResult['skipped']> = [];
    const entries: Array<VersionMetadata & { path: string }> = [];
    for (const entry of Object.values(manifest.entries)) {
      if (filter && !filter(entry.path)) continue;
      const version = asOfDate ? selectVersionAsOf(entry, asOfDate) : entry;
      if (version) entries.push({ ...version, path: entry.path });
      else skipped.push({ path: entry.path, reason: 'not-existing-at-asOf' });
    }
    const errors: SyncFailure[] = [];
    let restored = 0;
    await mkdir(destDir, { recursive: true });
    const destRoot = await realpath(destDir);

    for (const batch of chunk(entries, API_URL_CHUNK_SIZE)) {
      let download: DownloadUrlMap;
      try {
        download = await opts.api.downloadUrls(batch.map((entry) => entry.objectKey));
      } catch (error) {
        for (const entry of batch) errors.push({ path: entry.path, error: errorText(error) });
        continue;
      }

      for (const entry of batch) {
        const url = download.get(entry.objectKey);
        if (!url) {
          errors.push({ path: entry.path, error: 'Download URL is missing' });
          continue;
        }
        let temporaryPath: string | undefined;
        try {
          const outputPath = pathForRestore(entry.path, destRoot);
          const parentDir = path.dirname(outputPath);
          await mkdir(parentDir, { recursive: true });
          const validateParent = async (): Promise<void> => {
            const parentInfo = await lstat(parentDir);
            if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) throw new Error('Restore parent is not a regular directory');
            const actualParent = await realpath(parentDir);
            const parentRelative = path.relative(destRoot, actualParent);
            if (parentRelative === '..' || parentRelative.startsWith(`..${path.sep}`) || path.isAbsolute(parentRelative)) {
              throw new Error('Restore directory resolves outside destination');
            }
          };
          await validateParent();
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
          await validateParent();
          await pipeline(Readable.from(verifiedPlaintext()), createWriteStream(temporaryPath, { flags: 'wx' }));
          if (plaintextSize !== entry.size || plaintextHash.digest('hex') !== entry.sha256) {
            throw new Error('Restored content does not match manifest metadata');
          }
          // Recheck with lstat + realpath immediately before rename; no await separates the check from rename.
          // Directory-handle-relative operations are needed to fully close the remaining TOCTOU window.
          await validateParent();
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
    return { restored, ...(errors.length > 0 ? { errors } : {}), ...(skipped.length > 0 ? { skipped } : {}) };
  }

  return { plan, run, restore };
}
