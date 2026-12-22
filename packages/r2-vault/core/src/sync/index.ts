// 担当C: 同期エンジン + APIクライアント。このファイルとサブディレクトリ sync/ 配下だけ編集してよい。
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants as fsConstants, createReadStream, createWriteStream } from 'node:fs';
import { copyFile, link, mkdir, rm, lstat, open, realpath } from 'node:fs/promises';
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
  UploadLimitScope,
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
  PendingDelete,
  RetentionDays,
  SyncPlanItem,
  UploadOpsUsage,
  UploadUrlsRequest,
  UploadUrlsResponse,
} from 'r2-vault-contracts';
import { batchLlmItems, isSafeLlmClassifyRequest, projectLlmClassifyItem } from '../classify/llm-metadata.js';
import { createMemoryStateStore, SyncStateLockLostError, type PendingManifest, type SyncState, type SyncStateStore, type UnpublishedUpload, type UnpublishedUploadState } from './state-store.js';
import {
  iso8601TimestampMs,
  newVersionObjectKey,
  pruneExpiredVersions,
  requireIso8601TimestampMs,
  retainedVersionBytes,
  selectVersionAsOfDetailed,
  supersedeCurrent,
  versionEndAt,
  type HistoricalVersion,
  type NewVersionInput,
} from './versions.js';

export { listVersions, selectVersionAsOfDetailed, type VersionListing, type VersionSelection } from './versions.js';
export { createFileStateStore } from './state-store.js';

const API_URL_CHUNK_SIZE = 500;
const MAX_PENDING_DELETED = 5_000;
const RESCUE_WINDOW_DAYS = 7;
const DAY_MS = 86_400_000;
const UPLOAD_COMMIT_DELAY_MS = 60_000;
const MAX_RETRIES = 3;
const MAX_MANIFEST_CONFLICT_ATTEMPTS = 5;
const MAX_LLM_SPLIT_DEPTH = 7;
const MAX_LLM_CLASSIFY_REQUESTS_PER_CALL = 64;
// 分類器は classify() 全体を 30 秒で打ち切り、結果を捨てる。その手前で新しい問い合わせを止め、
// 取れた分だけ返すことで、使われない分類に月間予算を使わない。
const LLM_CLASSIFY_DEADLINE_MS = 25_000;
const CLOCK_SKEW_TOLERANCE_MS = 10 * 60 * 1000;
const MANIFEST_FORMAT_VERSION = 4;

export type DownloadUrlMap = Map<string, string> & Pick<DownloadUrlsResponse, 'manifestVersion' | 'manifestDeletionEpoch'> & {
  /** API が返したサーバー時刻（epoch ms）。古いサーバーまたはテスト用偽物では省略されることがある */
  serverTimeMs?: number;
};
export type ManifestCommitRequest = NonNullable<CommitRequest['manifest']> & Pick<PendingManifest, 'deletionEpoch'>;

/** APIエラーを契約コードとHTTPステータス付きで表す。 */
export class VaultApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status?: number;

  constructor(
    code: ApiErrorCode,
    message: string,
    status?: number,
    readonly limitScope?: UploadLimitScope,
    readonly uploadOps?: UploadOpsUsage,
  ) {
    super(message);
    this.name = 'VaultApiError';
    this.code = code;
    this.status = status;
  }
}

/** サーバーAPI(D/E)のクライアント。 */
export interface VaultApiClient extends LlmClient {
  readonly replayPendingDiskManifest?: true;
  uploadUrls(objects: Array<{ objectKey: string; size: number }>): Promise<Map<string, string>>;
  downloadUrls(objectKeys: string[]): Promise<DownloadUrlMap>;
  commit(uploaded: string[], deleted: string[], manifest?: ManifestCommitRequest, deleteBaseVersion?: number): Promise<CommitResponse>;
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
  'sync_limit_exceeded',
  'upload_limit_exceeded',
  'plan_not_allowed',
  'rate_limited',
  'llm_budget_exceeded',
  'billing_unavailable',
  'payment_method_required',
  'ai_addon_period_ending',
  'not_found',
  'internal',
];

function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return typeof value === 'string' && API_ERROR_CODES.includes(value as ApiErrorCode);
}

function validUploadOpsUsage(value: unknown): value is UploadOpsUsage {
  return isRecord(value)
    && Number.isSafeInteger(value.used) && (value.used as number) >= 0
    && Number.isSafeInteger(value.limit) && (value.limit as number) >= 0
    && typeof value.resetsAt === 'string' && Number.isFinite(Date.parse(value.resetsAt));
}

function apiErrorFrom(status: number, payload: unknown): VaultApiError {
  if (isRecord(payload) && isRecord(payload.error)) {
    const code = isApiErrorCode(payload.error.code) ? payload.error.code : 'internal';
    const message = typeof payload.error.message === 'string' ? payload.error.message : 'Vault API request failed';
    const scope = payload.limitScope;
    const limitScope = code === 'upload_limit_exceeded' && (scope === 'data' || scope === 'manifest') ? scope : undefined;
    const uploadOps = code === 'upload_limit_exceeded' && validUploadOpsUsage(payload.uploadOps) ? payload.uploadOps : undefined;
    return new VaultApiError(code, message, status, limitScope, uploadOps);
  }
  return new VaultApiError('internal', `Vault API request failed with HTTP ${status}`, status);
}

function responseErrorPayload(response: Response): Promise<unknown> {
  return response.json().catch(() => undefined) as Promise<unknown>;
}

function isUploadLimitError(error: unknown): error is VaultApiError {
  return error instanceof VaultApiError && error.code === 'upload_limit_exceeded';
}

async function checkUploadLimitResponse(response: Response): Promise<void> {
  if (response.status !== 403) return;
  const error = apiErrorFrom(response.status, await responseErrorPayload(response));
  if (isUploadLimitError(error)) throw error;
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function assertApiResponse<T>(value: unknown, label: string): T {
  if (!isRecord(value)) throw new VaultApiError('internal', `Malformed ${label} response`);
  return value as T;
}

/** errno codes meaning the destination filesystem cannot create hard links. */
const HARD_LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK', 'EXDEV']);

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
  platform?: NodeJS.Platform;
  /** テストで再試行待ちを即時化する */
  sleep?: Sleep;
  /** テストで分類の締め切りを検証する（ミリ秒の現在時刻） */
  nowMs?: () => number;
}): VaultApiClient {
  const fetchImpl: FetchLike = opts.fetch ?? globalThis.fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const platform = opts.platform ?? process.platform;
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');
  let llmBudgetExceeded = false;

  async function requestJson(
    urlPath: string,
    body: unknown,
    allowEmpty = false,
    allowPartialRejection = false,
    observeResponse?: (response: Response) => void,
  ): Promise<unknown> {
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
        observeResponse?.(response);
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
      const neverRetry = apiError.code === 'subscription_inactive' || apiError.code === 'quota_exceeded'
        || apiError.code === 'sync_limit_exceeded' || apiError.code === 'upload_limit_exceeded'
        || apiError.code === 'plan_not_allowed'
        || apiError.code === 'llm_budget_exceeded';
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
    let manifestDeletionEpoch: number | undefined;
    let serverTimeMs: number | undefined;
    for (let start = 0; start < objectKeys.length; start += API_URL_CHUNK_SIZE) {
      const request: DownloadUrlsRequest = { objectKeys: objectKeys.slice(start, start + API_URL_CHUNK_SIZE) };
      let headerTime: number | undefined;
      const raw = await requestJson('/v1/storage/download-urls', request, false, false, (httpResponse) => {
        const parsedTime = Date.parse(httpResponse.headers.get('date') ?? '');
        if (Number.isFinite(parsedTime)) headerTime = parsedTime;
      });
      const response = assertApiResponse<DownloadUrlsResponse>(raw, 'download-urls');
      if (!Number.isSafeInteger(response.manifestVersion) || response.manifestVersion < 0
        || (response.manifestDeletionEpoch !== undefined
          && (!Number.isSafeInteger(response.manifestDeletionEpoch) || response.manifestDeletionEpoch < 0))) {
        throw new VaultApiError('internal', 'Malformed download-urls response');
      }
      serverTimeMs = response.serverTime === undefined
        ? serverTimeMs ?? headerTime
        : iso8601TimestampMs(response.serverTime) ?? undefined;
      manifestVersion = response.manifestVersion;
      manifestDeletionEpoch = response.manifestDeletionEpoch;
      for (const result of validateUrlResponse(response, 'download-urls')) merged.set(result.objectKey, result.url);
    }
    const result = merged as DownloadUrlMap;
    result.manifestVersion = manifestVersion;
    result.manifestDeletionEpoch = manifestDeletionEpoch;
    if (serverTimeMs !== undefined) result.serverTimeMs = serverTimeMs;
    return result;
  }

  async function commit(uploaded: string[], deleted: string[], manifest?: ManifestCommitRequest, deleteBaseVersion?: number): Promise<CommitResponse> {
    if (!Array.isArray(uploaded)
      || !Array.isArray(deleted)
      || uploaded.length > API_URL_CHUNK_SIZE
      || deleted.length > API_URL_CHUNK_SIZE
      || uploaded.some((objectKey) => !validObjectKey(objectKey) || objectKey === MANIFEST_OBJECT_KEY || isManifestStagingKey(objectKey))
      || deleted.some((objectKey) => !validObjectKey(objectKey) || objectKey === MANIFEST_OBJECT_KEY
        || (isManifestStagingKey(objectKey) && deleteBaseVersion === undefined))
      || (manifest !== undefined && (!isRecord(manifest)
        || typeof manifest.stagingKey !== 'string'
        || !isManifestStagingKey(manifest.stagingKey)
        || !Number.isSafeInteger(manifest.baseVersion)
        || manifest.baseVersion < 0
        || (manifest.deletionEpoch !== undefined && (!Number.isSafeInteger(manifest.deletionEpoch) || manifest.deletionEpoch < 0))))
      || (deleteBaseVersion !== undefined && (!Number.isSafeInteger(deleteBaseVersion) || deleteBaseVersion < 0
        || uploaded.length > 0 || manifest !== undefined))) {
      throw new VaultApiError('invalid_request', 'Invalid commit request');
    }
    const request = { uploaded, deleted, manifest, deleteBaseVersion };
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
    const requestedUploads = new Set(uploaded);
    if ([response.rejectedObjectKeys, response.missingObjectKeys].some((keys) => keys !== undefined
      && (!Array.isArray(keys) || keys.some((key: unknown) => !validObjectKey(key) || !requestedUploads.has(key))))) {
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
    if (llmBudgetExceeded) return { results: [] };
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
      sourceItems.push(projectLlmClassifyItem({ ext: item.ext, size: item.size, parentDir: item.parentDir }, opts.homeDir, platform));
    }
    const results: LlmClassifyResponse['results'] = [];
    let requestCount = 0;
    const nowMs = opts.nowMs ?? Date.now;
    const deadline = nowMs() + LLM_CLASSIFY_DEADLINE_MS;
    const stopped = (): boolean =>
      llmBudgetExceeded || requestCount >= MAX_LLM_CLASSIFY_REQUESTS_PER_CALL || nowMs() >= deadline;

    async function classifyChunk(sourceChunk: LlmClassifyItem[], start: number, depth: number): Promise<void> {
      if (sourceChunk.length === 0 || stopped()) return;
      const request: LlmClassifyRequest = { items: sourceChunk };
      if (!isSafeLlmClassifyRequest(request, platform)) {
        throw new VaultApiError('invalid_request', 'Invalid classify request');
      }
      requestCount += 1;
      let raw: unknown;
      try {
        raw = await requestJson('/v1/llm/classify', request);
      } catch (error) {
        if (!(error instanceof VaultApiError) || error.code !== 'llm_budget_exceeded') throw error;
        if (sourceChunk.length === 1) {
          llmBudgetExceeded = true;
          return;
        }
        if (depth >= MAX_LLM_SPLIT_DEPTH) return;
        const midpoint = Math.ceil(sourceChunk.length / 2);
        await classifyChunk(sourceChunk.slice(0, midpoint), start, depth + 1);
        await classifyChunk(sourceChunk.slice(midpoint), start + midpoint, depth + 1);
        return;
      }
      const response = validateLlmResponse(raw);
      results.push(...response.results
        .filter((result) => result.index >= 0 && result.index < sourceChunk.length)
        .map((result) => ({ ...result, index: result.index + start })));
    }

    let start = 0;
    for (const sourceChunk of batchLlmItems(sourceItems, (item) => item)) {
      if (stopped()) break;
      await classifyChunk(sourceChunk, start, 0);
      start += sourceChunk.length;
    }
    return { results };
  }

  return { uploadUrls, downloadUrls, commit, multipartCreate, multipartPartUrls, multipartComplete, multipartAbort, classify };
}

export interface SyncEngineOptions {
  api: VaultApiClient;
  crypto: CryptoApi;
  key: MasterKey;
  /** ローカル消失ファイルをR2から消すまでの猶予（日）。既定は世代保持日数、保持なしなら30日 */
  graceDays?: number;
  retentionDays?: RetentionDays;
  stateStore?: SyncStateStore;
  now?: () => Date;
  /** 単調時計（ミリ秒）。サーバー時刻を受け取った後の経過計測に使う。 */
  monotonicNow?: () => number;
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

export interface SyncScope {
  /** Roots covered by this scan. */
  scannedRoots: string[];
  /** Paths the scanner could not read or traverse. */
  unreadable: string[];
}

export interface SyncOperationOptions {
  scope?: SyncScope;
  /** Defer maintenance-only publication unless a quota-blocked upload needs to queue expired objects. */
  deferMaintenancePublication?: boolean;
}

type Candidate = { entry: FileEntry; classification: Classification };
type PendingDeleteScan = () => Promise<{ candidates: Candidate[]; scope: SyncScope }>;
type FileSnapshot = { size: number; mtimeMs: number; ctimeMs: number; ino: number; dev: number };
type HashedFile = { sha256: string; size: number; mtimeMs: number; cipherSize: number; snapshot: FileSnapshot };
type InternalPlan = { items: SyncPlanItem[]; hashes: Map<string, HashedFile>; hashErrors: Map<string, string> };
type SyncFailure = { path: string; error: string };
type LoadedManifest = { manifest: Manifest; version: number; deletionEpoch?: number; clock: SyncClock };
type SyncClock = { now: () => Date; expiryEnabled: boolean };
type ManifestUpdate = { manifest: Manifest; changed: boolean; deferred: boolean };
export type RunResult = {
  manifest: Manifest;
  /** Objects confirmed in the published manifest, including retained history and replayed publications. */
  uploaded: number;
  failed: SyncFailure[];
  retainedVersionBytes: number;
  warnings?: Array<'pending-delete-limit' | 'state-recovered-invalid-json' | 'state-recovered-invalid-schema'
    | 'deletion-paused-untrusted-clock' | `pending-delete-failed:${number}` | `pending-delete-protected:${number}`
    | { code: 'upload_limit_exceeded'; deferredFiles: number; limitScope?: UploadLimitScope }>;
};
export type RestoreFilter = (path: string) => boolean;
export type RestoreOptions = { filter?: RestoreFilter; asOf?: string | Date };
export type RestoreResult = {
  restored: number;
  errors?: SyncFailure[];
  skipped?: Array<{ path: string; reason: 'deleted-at-that-time' | 'before-history' | 'outside-retention' | 'conflict' | 'unsafe-name' }>;
};

function emptyManifest(now: Date): Manifest {
  return { version: MANIFEST_FORMAT_VERSION, generatedAt: now.toISOString(), entries: Object.create(null) as Manifest['entries'] };
}

function isManifestDate(value: unknown): value is string {
  return iso8601TimestampMs(value) !== null;
}

type VersionMetadata = Omit<ManifestVersion, 'supersededAt' | 'supersededAtUnverified'>;

function validDataKey(key: unknown): key is string {
  return validObjectKey(key) && key !== MANIFEST_OBJECT_KEY && !isManifestStagingKey(key);
}

function validSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function validManifestPath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0');
}

function validateVersionMetadata(value: Record<string, unknown>, objectKeys: Set<string>): VersionMetadata {
  const { objectKey, size, mtimeMs, sha256, uploadedAt } = value;
  if (!validDataKey(objectKey)
    || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0
    || typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)
    || !validSha256(sha256)
    || !isManifestDate(uploadedAt)) {
    throw new Error('Remote manifest contains invalid version metadata');
  }
  if (objectKeys.has(objectKey)) throw new Error('Remote manifest contains a duplicate objectKey');
  objectKeys.add(objectKey);
  return { objectKey, size, mtimeMs, sha256, uploadedAt };
}

function validatePendingDeletes(value: unknown, version: Manifest['version'], clock: SyncClock): PendingDelete[] {
  if (!Array.isArray(value)) throw new Error('Remote manifest contains invalid pending deletes');
  const pending = new Map<string, PendingDelete>();
  if (version < 3) {
    const enqueuedAt = clock.now().toISOString();
    for (const key of value as unknown[]) {
      if (!validDataKey(key)) throw new Error('Remote manifest contains invalid pending deletes');
      pending.set(key, { key, enqueuedAt, ...(!clock.expiryEnabled ? { enqueuedAtUnverified: true } : {}) });
    }
  } else {
    for (const raw of value as unknown[]) {
      if (!isRecord(raw)) throw new Error('Remote manifest contains invalid pending deletes');
      const { key, path, sha256, enqueuedAt, enqueuedAtUnverified } = raw;
      if (!validDataKey(key) || pending.has(key)
        || (path !== undefined && !validManifestPath(path))
        || (sha256 !== undefined && !validSha256(sha256))
        || !isManifestDate(enqueuedAt)
        || (enqueuedAtUnverified !== undefined && enqueuedAtUnverified !== true)) {
        throw new Error('Remote manifest contains invalid pending deletes');
      }
      pending.set(key, {
        key, enqueuedAt,
        ...(path !== undefined ? { path } : {}),
        ...(sha256 !== undefined ? { sha256 } : {}),
        ...(enqueuedAtUnverified ? { enqueuedAtUnverified } : {}),
      });
    }
  }
  return [...pending.values()];
}

function validateManifest(value: unknown, clock: SyncClock): Manifest {
  if (!isRecord(value) || (value.version !== 1 && value.version !== 2 && value.version !== 3 && value.version !== MANIFEST_FORMAT_VERSION)
    || !isManifestDate(value.generatedAt) || !isRecord(value.entries)
    || (value.retentionDays !== undefined && value.retentionDays !== 0 && value.retentionDays !== 7)) {
    throw new Error('Remote manifest has an invalid shape');
  }
  const entries = Object.create(null) as Manifest['entries'];
  const objectKeys = new Set<string>();
  for (const [manifestPath, rawEntry] of Object.entries(value.entries)) {
    if (!validManifestPath(manifestPath) || !isRecord(rawEntry) || rawEntry.path !== manifestPath
      || (rawEntry.missingSince !== undefined && !isManifestDate(rawEntry.missingSince))
      || (rawEntry.missingSinceUnverified !== undefined
        && typeof rawEntry.missingSinceUnverified !== 'boolean')
      || (rawEntry.versions !== undefined && !Array.isArray(rawEntry.versions))) {
      throw new Error('Remote manifest contains an invalid entry');
    }
    const versions = rawEntry.versions?.map((rawVersion: unknown): HistoricalVersion => {
      if (!isRecord(rawVersion) || !isManifestDate(rawVersion.supersededAt)
        || (rawVersion.deletedAt !== undefined && !isManifestDate(rawVersion.deletedAt))
        || (rawVersion.supersededAtUnverified !== undefined && typeof rawVersion.supersededAtUnverified !== 'boolean')) {
        throw new Error('Remote manifest contains an invalid historical version');
      }
      return {
        ...validateVersionMetadata(rawVersion, objectKeys),
        supersededAt: rawVersion.supersededAt,
        ...(rawVersion.deletedAt !== undefined ? { deletedAt: rawVersion.deletedAt } : {}),
        ...(rawVersion.supersededAtUnverified === true ? { supersededAtUnverified: true } : {}),
      };
    });
    entries[manifestPath] = {
      path: manifestPath,
      ...validateVersionMetadata(rawEntry, objectKeys),
      ...(rawEntry.missingSince !== undefined ? { missingSince: rawEntry.missingSince } : {}),
      ...(rawEntry.missingSince !== undefined && rawEntry.missingSinceUnverified === true ? { missingSinceUnverified: true } : {}),
      ...(versions !== undefined ? { versions } : {}),
    };
  }
  return {
    version: value.version,
    generatedAt: value.generatedAt,
    ...(value.retentionDays !== undefined ? { retentionDays: value.retentionDays } : {}),
    ...(value.pendingDeleted !== undefined ? { pendingDeleted: validatePendingDeletes(value.pendingDeleted, value.version, clock) } : {}),
    entries,
  };
}

function referencedKeys(manifest: Manifest): Set<string> {
  const references = new Set<string>();
  for (const entry of Object.values(manifest.entries)) {
    references.add(entry.objectKey);
    for (const version of entry.versions ?? []) references.add(version.objectKey);
  }
  return references;
}

export function readManifestDataKeys(value: unknown): Set<string> {
  return referencedKeys(validateManifest(value, { now: () => new Date(), expiryEnabled: false }));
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

function entryReferencesKey(entry: ManifestEntry | undefined, objectKey: string): boolean {
  return entry?.objectKey === objectKey || (entry?.versions?.some((version) => version.objectKey === objectKey) ?? false);
}

function entryHasContent(entry: ManifestEntry, sha256: string): boolean {
  return entry.sha256 === sha256 || (entry.versions?.some((version) => version.sha256 === sha256) ?? false);
}

function hasAmbiguousVersionMetadata(entry: ManifestEntry): boolean {
  return entry.versions?.some((version) => version.sha256 !== entry.sha256
    && version.size === entry.size && version.mtimeMs === entry.mtimeMs) ?? false;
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

async function analyzeFile(entry: FileEntry, crypto: CryptoApi, signal?: AbortSignal): Promise<HashedFile> {
  signal?.throwIfAborted();
  const { handle, snapshot } = await openSourceFile(entry);
  try {
    signal?.throwIfAborted();
    const hash = createHash('sha256');
    let plaintextSize = 0;
    for await (const bytes of createReadStream(entry.path, { fd: handle, start: 0, autoClose: false, signal })) {
      const chunkBytes = bytes as Uint8Array;
      hash.update(chunkBytes);
      plaintextSize += chunkBytes.byteLength;
    }
    const sha256 = hash.digest('hex');
    await assertSourceFileUnchanged(entry, handle, snapshot);
    signal?.throwIfAborted();
    if (!sha256 || plaintextSize !== snapshot.size) throw new Error('File changed while hashing');
    const cipherSize = crypto.ciphertextSize(plaintextSize);
    if (!Number.isSafeInteger(cipherSize) || cipherSize < 0) throw new Error('Ciphertext size is invalid');
    return { sha256, size: plaintextSize, mtimeMs: snapshot.mtimeMs, cipherSize, snapshot };
  } finally {
    await handle.close();
  }
}

async function verifyHashedSource(entry: FileEntry, hash: HashedFile): Promise<void> {
  const { handle, snapshot } = await openSourceFile(entry, hash.snapshot);
  try {
    await assertSourceFileUnchanged(entry, handle, snapshot);
  } finally {
    await closeReadOnlyHandle(handle);
  }
}

function chunk<T>(values: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let start = 0; start < values.length; start += size) result.push(values.slice(start, start + size));
  return result;
}

function targetCandidates(candidates: Candidate[], manifest?: Manifest): Map<string, FileEntry> {
  const targets = new Map<string, FileEntry>();
  for (const candidate of candidates) {
    const backedUp = manifest?.entries[candidate.entry.path] !== undefined;
    if (candidate.classification.verdict === 'keep' || candidate.classification.verdict === 'review'
      || (candidate.classification.verdict === 'skip' && candidate.classification.reason === 'llm' && backedUp)) {
      targets.set(candidate.entry.path, candidate.entry);
    }
  }
  return targets;
}

/** 明示的なユーザー除外以外の skip は「存在するが今回の対象外」。実ファイルを消えたものとして扱わない。 */
function preservedSkippedCandidates(candidates: Candidate[], targets: ReadonlyMap<string, FileEntry>): Map<string, FileEntry> {
  const preserved = new Map<string, FileEntry>();
  for (const candidate of candidates) {
    if (candidate.classification.verdict === 'skip' && candidate.classification.reason !== 'user-rule' && !targets.has(candidate.entry.path)) {
      preserved.set(candidate.entry.path, candidate.entry);
    }
  }
  return preserved;
}

// On an empty vault the entire plan consists of new files. Hash the effective
// selection (keep + review) in stable order, including the bytes we actually read.
// Include the manifest format so an upgrade cannot replay a legacy stage.
function initialPlanFingerprint(plan: InternalPlan, retention: RetentionDays, scope?: SyncScope): string | undefined {
  if (plan.hashErrors.size || plan.hashes.size !== plan.items.length) return undefined;
  const hash = createHash('sha256');
  hash.update(JSON.stringify([MANIFEST_FORMAT_VERSION, retention, scope?.scannedRoots.slice().sort(), scope?.unreadable.slice().sort()]));
  for (const filePath of [...plan.hashes.keys()].sort()) {
    const { size, mtimeMs, sha256 } = plan.hashes.get(filePath)!;
    hash.update(JSON.stringify([filePath, size, mtimeMs, sha256]));
  }
  return hash.digest('hex');
}

function pathForRestore(sourcePath: string, destRoot: string): string | undefined {
  if (sourcePath.includes('\0')) throw new Error('Path contains a NUL byte');
  if (sourcePath.startsWith('\\\\')) throw new Error('Path uses a device or UNC namespace');
  const windowsSource = /^[A-Za-z]:[\\/]/.test(sourcePath);
  if (process.platform === 'win32' && !windowsSource && sourcePath.includes('\\')) return undefined;
  const normalized = windowsSource ? sourcePath.replace(/\\/g, '/') : sourcePath;
  if (!normalized || normalized.startsWith('//')) {
    throw new Error('Path is empty or uses a device namespace');
  }
  let relativePath = normalized.replace(/^\/+/, '');
  const drive = windowsSource ? /^([A-Za-z]):\//.exec(relativePath) : null;
  if (drive) relativePath = `${drive[1]}/${relativePath.slice(drive[0].length)}`;
  const segments = relativePath.split('/');
  if (segments.length === 0 || segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error('Path contains an unsafe segment');
  }
  if (process.platform === 'win32' && segments.some((segment) =>
    /[<>:"|?*\x00-\x1f]/.test(segment) || /[. ]$/.test(segment)
    || /^(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(segment))) return undefined;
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
  plan(candidates: Candidate[], options?: SyncOperationOptions): Promise<SyncPlanItem[]>;
  /** 実行。途中失敗しても次回再開できる（マニフェストはアップロード済み分だけ更新） */
  run(
    candidates: Candidate[],
    onProgress?: (done: number, total: number, path: string) => void,
    options?: SyncOperationOptions,
  ): Promise<RunResult>;
  /** Retry removal of unpublished uploads without scanning or writing a manifest. */
  cleanupPendingUploads(): Promise<void>;
  /** Reclaim published tombstones after the sync limit, scanning only if the grace period has elapsed. */
  cleanupAfterSyncLimit(scan: PendingDeleteScan, signal?: AbortSignal): Promise<void>;
  /** 復元。destDir 配下に元のパス構造（ドライブ文字は先頭ディレクトリ化）で書き出す */
  restore(destDir: string, filter?: RestoreFilter | RestoreOptions, asOf?: string | Date): Promise<RestoreResult>;
}

export function createSyncEngine(opts: SyncEngineOptions): SyncEngine {
  const fetchImpl: FetchLike = opts.fetch ?? globalThis.fetch;
  const now = opts.now ?? (() => new Date());
  const monotonicNow = opts.monotonicNow ?? (() => performance.now());
  const configuredRetention = opts.retentionDays;
  if (configuredRetention !== undefined && configuredRetention !== 0 && configuredRetention !== 7) {
    throw new RangeError('Invalid retention days');
  }
  const stateStore = opts.stateStore ?? createMemoryStateStore();
  const graceDays = Number.isFinite(opts.graceDays) ? opts.graceDays : undefined;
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
  let previousRun = Promise.resolve();

  function syncClock(serverTimeMs: number | undefined): SyncClock {
    if (serverTimeMs === undefined || !Number.isFinite(serverTimeMs)) {
      return { now, expiryEnabled: false };
    }
    const receivedAt = monotonicNow();
    const skewMs = Math.abs(serverTimeMs - now().getTime());
    return {
      now: () => new Date(serverTimeMs + (monotonicNow() - receivedAt)),
      expiryEnabled: skewMs <= CLOCK_SKEW_TOLERANCE_MS,
    };
  }

  async function acquireMultipartProducer(): Promise<void> {
    if (multipartProducerLocked) await new Promise<void>((resolve) => multipartProducerWaiters.push(resolve));
    multipartProducerLocked = true;
  }

  function releaseMultipartProducer(): void {
    const next = multipartProducerWaiters.shift();
    if (next) next();
    else multipartProducerLocked = false;
  }

  async function flushDeleted(keys: string[], snapshot: LoadedManifest, failures: Set<string>): Promise<Set<string>> {
    const acknowledged = new Set<string>();
    if (keys.length === 0 || snapshot.deletionEpoch === undefined) return acknowledged;
    const references = referencedKeys(snapshot.manifest);
    for (const batch of chunk(keys.filter((key) => !references.has(key)), API_URL_CHUNK_SIZE)) {
      try {
        await opts.api.commit([], batch, undefined, snapshot.version);
        for (const key of batch) {
          acknowledged.add(key);
          failures.delete(key);
        }
      } catch {
        for (const key of batch) failures.add(key);
      }
    }
    return acknowledged;
  }

  async function readManifest(): Promise<LoadedManifest> {
    const download = await opts.api.downloadUrls([MANIFEST_OBJECT_KEY]);
    const manifestVersion = download.manifestVersion;
    const deletionEpoch = download.manifestDeletionEpoch;
    const clock = syncClock(download.serverTimeMs);
    if (!Number.isSafeInteger(manifestVersion) || manifestVersion < 0) {
      throw new Error('Invalid remote manifest version');
    }
    const url = download.get(MANIFEST_OBJECT_KEY);
    if (url === undefined) {
      if (manifestVersion === 0) {
        return { manifest: emptyManifest(clock.now()), version: 0, deletionEpoch, clock };
      }
      throw new Error('Remote manifest download URL is missing');
    }
    if (typeof url !== 'string' || url.trim().length === 0) throw new Error('Invalid remote manifest download URL');
    const response = await fetchImpl(url, { method: 'GET' });
    if (!response.ok) throw new Error(`Manifest download failed with HTTP ${response.status}`);
    const encrypted = new Uint8Array(await response.arrayBuffer());
    const decrypted = await opts.crypto.decryptJson<unknown>(opts.key, encrypted);
    const manifest = validateManifest(decrypted, clock);
    return { manifest, version: manifestVersion, deletionEpoch, clock };
  }

  async function cleanupUnpublished(
    unpublished: Map<string, UnpublishedUploadState>,
    keys: Iterable<string>,
    snapshot: LoadedManifest,
    deleteFailures: Set<string>,
    resolvedUploads: Set<string>,
  ): Promise<void> {
    const references = referencedKeys(snapshot.manifest);
    const pending = new Set(snapshot.manifest.pendingDeleted?.map(({ key }) => key));
    const unreferenced: string[] = [];
    for (const key of keys) {
      const state = unpublished.get(key);
      if (state === undefined) continue;
      if (references.has(key) || pending.has(key)) resolveUpload(unpublished, resolvedUploads, key);
      else if (isManifestStagingKey(key)) unreferenced.push(key);
      else if (state !== null && typeof state === 'object' && !state.dataCommitPending) {
        const entry = snapshot.manifest.entries[state.path];
        if (entry && entryHasContent(entry, state.sha256)) unreferenced.push(key);
      }
    }
    const acknowledged = await flushDeleted(unreferenced, snapshot, deleteFailures);
    for (const key of acknowledged) resolveUpload(unpublished, resolvedUploads, key);
  }

  function resolveUpload(unpublished: Map<string, UnpublishedUploadState>, resolvedUploads: Set<string>, key: string): void {
    unpublished.delete(key);
    resolvedUploads.add(key);
  }

  function saveUnpublished(
    state: SyncState,
    unpublished: Map<string, UnpublishedUploadState>,
    resolvedUploads: ReadonlySet<string>,
  ): Promise<void> {
    return stateStore.save({ ...state, unpublishedUploads: [...unpublished], unpublishedJournalVersion: 2 }, resolvedUploads);
  }

  function protectLegacyRescues(uploads: Map<string, UnpublishedUploadState>): void {
    for (const [key, journal] of uploads) {
      // Legacy CAS receipts alone cannot identify a rescue's path or content.
      if (typeof journal === 'number' && !isManifestStagingKey(key)) uploads.set(key, 'legacy-rescue-unknown');
    }
  }

  async function replayManifest({ stagingKey, baseVersion, deletionEpoch }: PendingManifest): Promise<boolean> {
    try {
      // Never send the local plan fingerprint to storage.
      const { manifest } = await opts.api.commit([], [], { stagingKey, baseVersion, deletionEpoch });
      if (manifest?.status === 'conflict') return false;
      if (manifest?.status !== 'applied' || manifest.version !== baseVersion + 1) {
        throw new Error('Manifest commit result is missing or invalid');
      }
      return true;
    } catch (error) {
      // A rejected or expired stage can be abandoned under the current version fence.
      // Transport failures leave the operation in the journal for another replay.
      if (!(error instanceof VaultApiError) || ![400, 409, 413].includes(error.status ?? 0)) throw error;
      return false;
    }
  }

  function cleanupPendingUploads(): Promise<void> {
    return cleanupWithoutPublication();
  }

  async function cleanupWithoutPublication(scan?: PendingDeleteScan, signal?: AbortSignal): Promise<void> {
    await enqueueRun(async () => {
      signal?.throwIfAborted();
      const state = await stateStore.load();
      const unpublished = new Map(state.unpublishedUploads);
      if (!unpublished.size && !scan) return;
      const snapshot = await readManifest();
      const timestamp = snapshot.clock.now();
      const acknowledged = new Set(state.acknowledgedDeletes?.keys);
      // Finish the scan and validation before any cleanup can commit a deletion.
      let eligible: string[] = [];
      if (scan && snapshot.deletionEpoch !== undefined) {
        const expired = expiredPendingDeletes(snapshot, timestamp, acknowledged);
        if (expired.length > 0) {
          signal?.throwIfAborted();
          const { candidates, scope } = await scan();
          ({ eligible } = await eligiblePendingDeletes(snapshot, expired, observedFiles(candidates), normalizedScope(scope), { signal }));
        }
      }
      signal?.throwIfAborted();
      const resolvedUploads = new Set<string>();
      if (unpublished.size) {
        protectLegacyRescues(unpublished);
        await cleanupUnpublished(unpublished, unpublished.keys(), snapshot, new Set(), resolvedUploads);
        await saveUnpublished(state, unpublished, resolvedUploads);
      }
      signal?.throwIfAborted();
      const deleted = await flushDeleted(eligible, snapshot, new Set());
      if (deleted.size > 0) {
        for (const key of deleted) acknowledged.add(key);
        await saveUnpublished({ ...state, acknowledgedDeletes: { keys: [...acknowledged] } }, unpublished, resolvedUploads);
      }
    });
  }

  async function stageManifest(manifest: Manifest): Promise<string> {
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
    await checkUploadLimitResponse(response);
    if (!response.ok) throw new Error(`Manifest upload failed with HTTP ${response.status}`);
    return stagingKey;
  }

  function effectiveRetention(manifest: Manifest): RetentionDays {
    return configuredRetention ?? manifest.retentionDays ?? 0;
  }

  function missingAction(
    entry: ManifestEntry,
    retention: RetentionDays,
    timestamp: Date,
    expiryEnabled: boolean,
  ): 'mark-missing' | 'delete-expired' {
    if (!expiryEnabled || entry.missingSince === undefined || entry.missingSinceUnverified) return 'mark-missing';
    const grace = Math.max(graceDays ?? (retention || 30), retention);
    const elapsed = timestamp.getTime() - requireIso8601TimestampMs(entry.missingSince, 'missingSince');
    return elapsed >= grace * DAY_MS ? 'delete-expired' : 'mark-missing';
  }

  function normalizedScope(scope: SyncScope | undefined): SyncScope | undefined {
    if (scope === undefined) return undefined;
    if (typeof scope !== 'object' || scope === null
      || !Array.isArray(scope.scannedRoots) || !Array.isArray(scope.unreadable)
      || [...scope.scannedRoots, ...scope.unreadable].some((value) => typeof value !== 'string' || value.length === 0)) {
      throw new RangeError('Invalid sync scope');
    }
    return { scannedRoots: [...scope.scannedRoots], unreadable: [...scope.unreadable] };
  }

  type AbsolutePathFormat =
    | { kind: 'windows-drive'; volume: string }
    | { kind: 'windows-unc'; volume: string }
    | { kind: 'posix' }
    | { kind: 'unknown' };

  function absolutePathFormat(value: string, normalizeUnicode: boolean): AbsolutePathFormat {
    const drive = /^([a-z]):[\\/]/i.exec(value);
    if (drive) return { kind: 'windows-drive', volume: `${drive[1]!.toLowerCase()}:` };
    const unc = /^\\\\([^\\/]+)[\\/]([^\\/]+)(?:[\\/]|$)/.exec(value);
    if (unc) {
      const server = comparablePath(unc[1]!, normalizeUnicode);
      const share = comparablePath(unc[2]!, normalizeUnicode);
      return { kind: 'windows-unc', volume: `\\\\${server}\\${share}` };
    }
    if (value.startsWith('/')) return { kind: 'posix' };
    return { kind: 'unknown' };
  }

  function comparablePath(value: string, normalizeUnicode: boolean): string {
    return normalizeUnicode
      ? value.normalize('NFC').toLowerCase().normalize('NFC')
      : value.toLowerCase();
  }

  function deletionPathKey(filePath: string): string {
    const { kind } = absolutePathFormat(filePath, false);
    return kind === 'windows-drive' || kind === 'windows-unc'
      ? comparablePath(path.win32.normalize(filePath), false)
      : filePath;
  }

  function isWithinPath(filePath: string, rootPath: string, ignoreCase = false): boolean {
    const fileFormat = absolutePathFormat(filePath, ignoreCase);
    const rootFormat = absolutePathFormat(rootPath, ignoreCase);
    if (fileFormat.kind === 'unknown' || fileFormat.kind !== rootFormat.kind) return false;
    if (fileFormat.kind === 'windows-drive' && rootFormat.kind === 'windows-drive'
      && fileFormat.volume !== rootFormat.volume) return false;
    if (fileFormat.kind === 'windows-unc' && rootFormat.kind === 'windows-unc'
      && fileFormat.volume !== rootFormat.volume) return false;

    const windowsPath = fileFormat.kind === 'windows-drive' || fileFormat.kind === 'windows-unc';
    const pathApi = windowsPath ? path.win32 : path.posix;
    let normalizedPath = pathApi.normalize(filePath);
    let normalizedRoot = pathApi.normalize(rootPath);
    if (ignoreCase || windowsPath) {
      normalizedPath = comparablePath(normalizedPath, ignoreCase);
      normalizedRoot = comparablePath(normalizedRoot, ignoreCase);
    }
    const relative = pathApi.relative(normalizedRoot, normalizedPath);
    return relative === '' || (!pathApi.isAbsolute(relative)
      && relative !== '..'
      && !relative.startsWith(`..${pathApi.sep}`));
  }

  function isScopeProtected(filePath: string, scope: SyncScope | undefined): boolean {
    if (scope === undefined) return false;
    return !scope.scannedRoots.some((root) => isWithinPath(filePath, root))
      || scope.unreadable.some((root) => isWithinPath(filePath, root, true));
  }

  function observedFiles(candidates: Candidate[]): Map<string, FileEntry> {
    return new Map(candidates
      .filter(({ classification }) => classification.verdict !== 'skip' || classification.reason !== 'user-rule')
      .map(({ entry }) => [entry.path, entry]));
  }

  function expiredPendingDeletes(snapshot: LoadedManifest, timestamp: Date, acknowledged: ReadonlySet<string>): PendingDelete[] {
    if (!snapshot.clock.expiryEnabled) return [];
    // Use the start of this run so even a long publication cannot age its own tombstones.
    const cutoff = timestamp.getTime() - RESCUE_WINDOW_DAYS * DAY_MS;
    return (snapshot.manifest.pendingDeleted ?? []).filter(({ key, enqueuedAt, enqueuedAtUnverified }) =>
      !acknowledged.has(key) && !enqueuedAtUnverified && requireIso8601TimestampMs(enqueuedAt, 'enqueuedAt') <= cutoff);
  }

  async function eligiblePendingDeletes(
    snapshot: LoadedManifest,
    expired: PendingDelete[],
    observed: ReadonlyMap<string, FileEntry>,
    scope: SyncScope | undefined,
    { failedPaths = new Set<string>(), hashes = new Map<string, HashedFile>(), onUnpublishedContent, signal }: {
      failedPaths?: ReadonlySet<string>;
      hashes?: Map<string, HashedFile>;
      onUnpublishedContent?: (filePath: string) => void;
      signal?: AbortSignal;
    },
  ): Promise<{ eligible: string[]; protectedCount: number }> {
    const eligible: string[] = [];
    let protectedCount = 0;
    if (expired.length === 0) return { eligible, protectedCount };
    const { entries } = snapshot.manifest;
    const observedByPathKey = new Map<string, FileEntry[]>();
    for (const local of observed.values()) {
      const key = deletionPathKey(local.path);
      const matches = observedByPathKey.get(key) ?? [];
      matches.push(local);
      observedByPathKey.set(key, matches);
    }
    const failedPathKeys = new Set([...failedPaths].map(deletionPathKey));
    const protectedByPublication = new Map<string, boolean>();
    async function hasPublishedContent(local: FileEntry, tombstonePath: string): Promise<boolean> {
      const filePath = local.path;
      const entry = entries[filePath] ?? entries[tombstonePath];
      if (!entry) return false;
      let hash = hashes.get(filePath);
      try {
        if (hash) await verifyHashedSource(local, hash);
        else hash = await analyzeFile(local, opts.crypto, signal);
        hashes.set(filePath, hash);
        if (entryHasContent(entry, hash.sha256)) return true;
      } catch {
        signal?.throwIfAborted();
        // An unreadable source cannot authorize a delete.
      }
      onUnpublishedContent?.(filePath);
      return false;
    }

    async function allObservedContentPublished(locals: readonly FileEntry[], tombstonePath: string): Promise<boolean> {
      for (const local of locals) {
        signal?.throwIfAborted();
        if (!protectedByPublication.has(local.path)) {
          protectedByPublication.set(local.path, await hasPublishedContent(local, tombstonePath));
        }
        if (!protectedByPublication.get(local.path)) return false;
      }
      return true;
    }

    for (const { key, path: filePath } of expired) {
      signal?.throwIfAborted();
      if (filePath === undefined || scope === undefined || snapshot.deletionEpoch === undefined) {
        protectedCount += 1;
        continue;
      }
      const pathKey = deletionPathKey(filePath);
      const locals = observedByPathKey.get(pathKey) ?? [];
      if (isScopeProtected(filePath, scope)
        || failedPathKeys.has(pathKey)
        || (locals.length > 0 && !await allObservedContentPublished(locals, filePath))) {
        protectedCount += 1;
        continue;
      }
      eligible.push(key);
    }
    return { eligible, protectedCount };
  }

  async function retryManifestMerge(
    loaded: LoadedManifest,
    applyChanges: (snapshot: LoadedManifest) => ManifestUpdate,
    update: ManifestUpdate,
    beforeCommit: (operation: ManifestCommitRequest) => Promise<void>,
    onConflict?: (latest: LoadedManifest) => Promise<void>,
  ): Promise<{ update: ManifestUpdate; published: LoadedManifest }> {
    let latest = loaded;
    for (let attempt = 1; attempt <= MAX_MANIFEST_CONFLICT_ATTEMPTS; attempt += 1) {
      if (attempt > 1) {
        latest = await readManifest();
        // Rebase on newer manifests only while the original uploaded keys could
        // still be intact. Refreshing the epoch here would bless a stale upload.
        if (latest.deletionEpoch !== loaded.deletionEpoch) throw new Error('Objects were deleted since publication began');
        await onConflict?.(latest);
        update = applyChanges(latest);
      }
      if (!update.changed) return { update, published: latest };
      const stagingKey = await stageManifest(update.manifest);
      const operation = { stagingKey, baseVersion: latest.version, deletionEpoch: loaded.deletionEpoch };
      await beforeCommit(operation);
      const result = await opts.api.commit([], [], operation);
      if (result.manifest?.status === 'applied') {
        if (result.manifest.version !== latest.version + 1) throw new Error('Manifest commit result has an invalid version');
        return { update, published: { ...latest, manifest: update.manifest, version: result.manifest.version } };
      }
      if (result.manifest?.status !== 'conflict') throw new Error('Manifest commit result is missing or invalid');
    }
    throw new Error(`Manifest update conflicted ${MAX_MANIFEST_CONFLICT_ATTEMPTS} times`);
  }

  async function uploadMultipartFile(
    entry: FileEntry,
    objectKey: string,
    hash: HashedFile,
    checkCanStart: () => void,
    stopNewUploads: (error: VaultApiError, cipherSize?: number) => void,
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
      checkCanStart();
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
            await checkUploadLimitResponse(response);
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
            if (isUploadLimitError(error)) {
              stopNewUploads(error, hash.cipherSize);
              partFailure = error;
            } else {
              partFailure ??= error;
            }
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
      if (!isRecord(result) || result.size !== hash.cipherSize) throw new Error('Multipart complete response size does not match ciphertext');
      completed = true;
    } catch (error) {
      if (isUploadLimitError(error)) stopNewUploads(error, hash.cipherSize);
      await Promise.all([...inFlight]);
      const message = errorText(error);
      if (uploadId && !completed) {
        try {
          await opts.api.multipartAbort(objectKey, uploadId);
        } catch (abortError) {
          if (isUploadLimitError(error)) throw error;
          throw new Error(`${message}; multipart abort failed: ${errorText(abortError)}`);
        }
      }
      throw error instanceof VaultApiError ? error : new Error(message);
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

  async function planTargets(
    targets: ReadonlyMap<string, FileEntry>,
    manifest: Manifest,
    knownPaths: Set<string>,
    verifyKeys?: ReadonlySet<string>,
    analyzed?: ReadonlyMap<string, HashedFile>,
    verifyPaths?: ReadonlySet<string>,
  ): Promise<InternalPlan> {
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
      const tracksReappearance = existing?.missingSince !== undefined;
      if (existing && !tracksReappearance && knownPaths.has(filePath) && !verifyKeys?.has(existing.objectKey)
        && !verifyPaths?.has(filePath) && !hasAmbiguousVersionMetadata(existing)
        && existing.size === entry.size && existing.mtimeMs === entry.mtimeMs) {
        items.push({ path: filePath, action: 'unchanged', size: entry.size });
        continue;
      }
      let hash: HashedFile;
      try {
        const cached = analyzed?.get(filePath);
        const current = cached ? await lstat(filePath) : undefined;
        hash = cached && current?.isFile() && sameFileSnapshot(cached.snapshot, fileSnapshot(current))
          ? cached : await analyzeFile(entry, opts.crypto);
        hashes.set(filePath, hash);
      } catch (error) {
        hashErrors.set(filePath, errorText(error));
        items.push({ path: filePath, action: 'upload', size: entry.size });
        continue;
      }
      if (existing && !tracksReappearance && existing.sha256 === hash.sha256) {
        items.push({ path: filePath, action: 'unchanged', size: entry.size });
      } else {
        items.push({ path: filePath, action: 'upload', size: entry.size });
      }
    }

    return { items, hashes, hashErrors };
  }

  async function calculatePlan(
    candidates: Candidate[],
    manifest: Manifest,
    knownPaths: Set<string>,
    timestamp: Date,
    scope?: SyncScope,
    verifyKeys?: ReadonlySet<string>,
    expiryEnabled = true,
    analyzed?: ReadonlyMap<string, HashedFile>,
    verifyPaths?: ReadonlySet<string>,
  ): Promise<InternalPlan> {
    const targets = targetCandidates(candidates, manifest);
    const plan = await planTargets(targets, manifest, knownPaths, verifyKeys, analyzed, verifyPaths);
    const preservedSkips = preservedSkippedCandidates(candidates, targets);
    const retention = effectiveRetention(manifest);
    for (const [filePath, existing] of Object.entries(manifest.entries)) {
      if (isScopeProtected(filePath, scope)) continue;
      if (targets.has(filePath) || preservedSkips.has(filePath)
        || (!knownPaths.has(filePath) && existing.missingSince === undefined)) continue;
      plan.items.push({ path: filePath, action: missingAction(existing, retention, timestamp, expiryEnabled), size: existing.size });
    }
    return plan;
  }

  async function plan(candidates: Candidate[], options?: SyncOperationOptions): Promise<SyncPlanItem[]> {
    const scope = normalizedScope(options?.scope);
    return withStateLock(async () => {
      const state = await stateStore.load();
      const loaded = await readManifest();
      const { clock } = loaded;
      return (await calculatePlan(candidates, loaded.manifest, new Set(state.knownPaths), clock.now(), scope,
        undefined, clock.expiryEnabled, undefined, new Set(state.verifyPaths))).items;
    });
  }

  async function withStateLock<T>(operation: () => Promise<T>): Promise<T> {
    const release = await stateStore.acquireLock?.();
    try {
      return await operation();
    } finally {
      await release?.();
    }
  }

  function enqueueRun<T>(operation: () => Promise<T>): Promise<T> {
    const result = previousRun.then(() => withStateLock(operation));
    previousRun = result.then(() => undefined, () => undefined);
    return result;
  }

  function run(
    candidates: Candidate[],
    onProgress?: (done: number, total: number, path: string) => void,
    options?: SyncOperationOptions,
  ): Promise<RunResult> {
    const scope = normalizedScope(options?.scope);
    const deferMaintenancePublication = options?.deferMaintenancePublication === true;
    return enqueueRun(() => runSync(candidates, onProgress, scope, deferMaintenancePublication));
  }

  async function runSync(
    candidates: Candidate[],
    onProgress?: (done: number, total: number, path: string) => void,
    scope?: SyncScope,
    deferMaintenancePublication = false,
  ): Promise<RunResult> {
    const failures: SyncFailure[] = [];
    const deleteFailures = new Set<string>();
    const state = await stateStore.load();
    const knownPaths = new Set(state.knownPaths);
    const verifyPaths = new Set(state.verifyPaths);
    let unpublished = new Map(state.unpublishedUploads);
    const resolvedUploads = new Set<string>();
    let pendingManifest = state.pendingManifest;
    let loaded = await readManifest();
    const { clock } = loaded;
    const timestamp = clock.now();
    let initialPlan: InternalPlan | undefined;
    const resumedKeys = new Set<string>();
    const resumedTrackedKeys = new Set<string>();
    if (pendingManifest) {
      const { baseVersion, deletionEpoch, planFingerprint } = pendingManifest;
      if (loaded.version < baseVersion) throw new Error('Remote manifest version regressed');
      let applied = false;
      if (loaded.version > baseVersion) {
        // The CAS can no longer win. Replay only checks the adoption receipt.
        applied = await replayManifest(pendingManifest);
      } else if (opts.api.replayPendingDiskManifest && deletionEpoch === loaded.deletionEpoch) {
        // Disk has no monthly sync charge. Finish the journaled publication even if the source is gone.
        applied = await replayManifest(pendingManifest);
      } else if (baseVersion === 0 && planFingerprint !== undefined && deletionEpoch === loaded.deletionEpoch) {
        // At version zero a replay can spend the first monthly sync. Reuse only
        // a complete stage that matches the current scan and retention policy.
        initialPlan = await calculatePlan(candidates, loaded.manifest, knownPaths, timestamp, scope,
          undefined, clock.expiryEnabled, undefined, verifyPaths);
        if (planFingerprint === initialPlanFingerprint(initialPlan, effectiveRetention(loaded.manifest), scope)) {
          applied = await replayManifest(pendingManifest);
        }
      }
      if (applied) {
        loaded = await readManifest();
        if (loaded.version <= baseVersion) throw new Error('Adopted manifest is not yet visible');
      } else if (!unpublished.has(pendingManifest.stagingKey)) {
        unpublished.set(pendingManifest.stagingKey, null);
      }
      pendingManifest = undefined;
    }
    const warnings: NonNullable<RunResult['warnings']> = [];
    if (state.recovered) {
      warnings.push(state.recoveryReason === 'invalid-json' ? 'state-recovered-invalid-json' : 'state-recovered-invalid-schema');
    }
    protectLegacyRescues(unpublished);
    const abandonedStages = [...unpublished.keys()].filter(isManifestStagingKey);
    if (loaded.deletionEpoch !== undefined && abandonedStages.length > 0) {
      await cleanupUnpublished(unpublished, abandonedStages, loaded, deleteFailures, resolvedUploads);
      loaded = await readManifest();
    }
    const acknowledgedDeletes = new Set(state.acknowledgedDeletes?.keys);
    function pruneAcknowledgements(manifest: Manifest): void {
      const pendingKeys = new Set(manifest.pendingDeleted?.map(({ key }) => key));
      for (const key of acknowledgedDeletes) {
        if (!pendingKeys.has(key)) acknowledgedDeletes.delete(key);
      }
    }
    function trustedClock(snapshot: LoadedManifest): boolean {
      return clock.expiryEnabled && snapshot.clock.expiryEnabled;
    }
    const baseManifest = loaded.manifest;
    const targets = targetCandidates(candidates, baseManifest);
    const selectedPaths = new Set(candidates
      .filter(({ classification }) => classification.verdict !== 'skip')
      .map(({ entry }) => entry.path));
    const protectsPeerBackup = (filePath: string): boolean => targets.has(filePath) && !selectedPaths.has(filePath);
    const recordKnownPath = (filePath: string): void => {
      // A skip promoted only to protect a peer's backup does not claim the path.
      if (!protectsPeerBackup(filePath)) knownPaths.add(filePath);
    };
    const publishedKeys = referencedKeys(baseManifest);
    const pendingKeys = new Set(baseManifest.pendingDeleted?.map(({ key }) => key));
    const recoverableRescues = new Map<string, UnpublishedUpload>();
    const uploadsToConfirm: Array<[string, UnpublishedUpload]> = [];
    const verifyKeys = new Set<string>();
    for (const [key, journal] of unpublished) {
      if (publishedKeys.has(key)) {
        resumedKeys.add(key);
        if (!journal || typeof journal !== 'object' || !journal.protectionOnly) resumedTrackedKeys.add(key);
      }
      if (publishedKeys.has(key) || pendingKeys.has(key)) {
        resolveUpload(unpublished, resolvedUploads, key);
        continue;
      }
      if (journal === null || typeof journal !== 'object') continue;
      const current = baseManifest.entries[journal.path];
      if (current) verifyKeys.add(current.objectKey);
      // A previously published key can expire while the device still has its journal.
      uploadsToConfirm.push([key, journal]);
    }
    const missingUploads: UnpublishedUpload[] = [];
    const confirmationFailures = new Map<string, string>();
    for (const batch of chunk(uploadsToConfirm, API_URL_CHUNK_SIZE)) {
      try {
        const receipt = await opts.api.commit(batch.map(([key]) => key), []);
        const unavailable = new Set([...(receipt.missingObjectKeys ?? []), ...(receipt.rejectedObjectKeys ?? [])]);
        for (const [key, journal] of batch) {
          if (unavailable.has(key)) {
            resolveUpload(unpublished, resolvedUploads, key);
            missingUploads.push(journal);
            continue;
          }
          const confirmed = { ...journal };
          delete confirmed.dataCommitPending;
          unpublished.set(key, confirmed);
          recoverableRescues.set(key, confirmed);
        }
      } catch {
        for (const [, { path }] of batch) {
          confirmationFailures.set(path, 'Previous upload could not be confirmed');
        }
      }
    }
    const rescuesByRecency = [...recoverableRescues].sort(([, a], [, b]) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    const journalHashes = new Map<string, Set<string>>();
    for (const journal of unpublished.values()) {
      if (journal === null || typeof journal !== 'object') continue;
      const { path: filePath, sha256 } = journal;
      const hashes = journalHashes.get(filePath) ?? new Set<string>();
      hashes.add(sha256);
      journalHashes.set(filePath, hashes);
    }
    pruneAcknowledgements(baseManifest);
    if (!trustedClock(loaded)) warnings.push('deletion-paused-untrusted-clock');
    if (resumedTrackedKeys.size) {
      for (const entry of Object.values(baseManifest.entries)) {
        if (resumedTrackedKeys.has(entry.objectKey)
          || entry.versions?.some(({ objectKey }) => resumedTrackedKeys.has(objectKey))) {
          if (!protectsPeerBackup(entry.path)) {
            recordKnownPath(entry.path);
            verifyPaths.add(entry.path);
          }
        }
      }
      state.knownPaths = [...knownPaths];
      state.verifyPaths = [...verifyPaths];
    }
    // A concurrent adoption invalidates the empty-vault plan. A receipt alone
    // doesn't verify the current bytes, even when size and mtime still match.
    for (const key of resumedKeys) verifyKeys.add(key);
    let internal = loaded.version === 0 && initialPlan
      ? initialPlan
      : await calculatePlan(candidates, baseManifest, knownPaths, timestamp, scope, verifyKeys,
        trustedClock(loaded), initialPlan?.hashes, verifyPaths);
    const total = internal.items.length;
    let done = 0;
    const progress = (filePath: string): void => {
      done += 1;
      try { onProgress?.(done, total, filePath); } catch { /* callbacks must not stop synchronization */ }
    };
    const observed = observedFiles(candidates);
    for (const { path, sha256 } of missingUploads) {
      const entry = baseManifest.entries[path];
      if (!targets.has(path) && !journalHashes.get(path)?.has(sha256) && (!entry || !entryHasContent(entry, sha256))) {
        confirmationFailures.set(path, 'Previous upload is unavailable and its local source could not be scanned');
      }
    }
    const replacements = new Map<string, Omit<NewVersionInput, 'uploadedAt'>>();
    const rescuePaths = new Map<string, Pick<ManifestEntry, 'uploadedAt' | 'sha256'> | undefined>();
    const deferredPaths = new Set<string>();
    const unavailablePaths = new Set<string>();
    let uploadBlockedByQuota = false;

    // Reapply local observations on each CAS attempt. Prune the latest history,
    // and only expire a missing entry if its observed current object still matches.
    function applyChanges(snapshot: LoadedManifest): ManifestUpdate {
      const base = snapshot.manifest;
      const manifest = cloneManifest(base);
      const retention = effectiveRetention(base);
      const changedPaths = new Set<string>();
      let filesChanged = false;
      const publishedAt = snapshot.clock.now();
      const publishedAtIso = publishedAt.toISOString();
      const expiryEnabled = trustedClock(snapshot);
      const pending = new Map<string, PendingDelete>();
      let pendingChanged = false;
      for (const tombstone of base.pendingDeleted ?? []) {
        if (acknowledgedDeletes.has(tombstone.key)) {
          pendingChanged = true;
          continue;
        }
        if (base.version < 3 || (expiryEnabled && tombstone.enqueuedAtUnverified)) {
          const anchored = { ...tombstone, enqueuedAt: publishedAtIso };
          if (expiryEnabled) delete anchored.enqueuedAtUnverified;
          else anchored.enqueuedAtUnverified = true;
          pending.set(tombstone.key, anchored);
          pendingChanged = true;
        } else {
          pending.set(tombstone.key, tombstone);
        }
      }
      let deferred = pending.size >= MAX_PENDING_DELETED;
      const expiredPaths = new Set<string>();
      deferredPaths.clear();
      manifest.retentionDays = retention;
      for (const item of internal.items) {
        const entry = manifest.entries[item.path];
        const replacement = replacements.get(item.path);
        if (replacement) {
          if (entry && rescuePaths.has(item.path)) {
            if (entryHasContent(entry, replacement.sha256)) continue;
            const original = rescuePaths.get(item.path);
            if (original?.sha256 !== replacement.sha256) {
              deferredPaths.add(item.path);
              continue;
            }
            entry.versions = [{
              ...replacement,
              uploadedAt: original.uploadedAt,
              supersededAt: versionEndAt(original.uploadedAt, publishedAt),
              ...(!expiryEnabled ? { supersededAtUnverified: true } : {}),
            }, ...(entry.versions ?? [])];
            filesChanged = true;
            changedPaths.add(item.path);
            continue;
          }
          const version = { ...replacement, uploadedAt: entry ? versionEndAt(entry.uploadedAt, publishedAt) : publishedAtIso };
          manifest.entries[item.path] = entry
            ? supersedeCurrent(entry, version, publishedAt, !expiryEnabled)
            : { path: item.path, ...version };
          filesChanged = true;
          changedPaths.add(item.path);
          continue;
        }
        if (!entry || item.action === 'upload' || entry.objectKey !== baseManifest.entries[item.path]?.objectKey) continue;
        if (item.action === 'unchanged') {
          // A marker first seen after a CAS conflict may postdate this scan.
          if (entry.missingSince !== undefined && baseManifest.entries[item.path]?.missingSince === undefined) continue;
          const local = internal.hashes.get(item.path) ?? targets.get(item.path);
          if (!local || (local.size === entry.size && local.mtimeMs === entry.mtimeMs && entry.missingSince === undefined)) continue;
          entry.size = local.size;
          entry.mtimeMs = local.mtimeMs;
          delete entry.missingSince;
          delete entry.missingSinceUnverified;
        } else if (missingAction(entry, retention, timestamp, expiryEnabled) === 'delete-expired') {
          expiredPaths.add(item.path);
          continue;
        } else if (entry.missingSince === undefined) {
          entry.missingSince = publishedAtIso;
          if (!expiryEnabled) entry.missingSinceUnverified = true;
          filesChanged = true;
        } else {
          continue;
        }
        changedPaths.add(item.path);
      }
      const removals: Array<{ filePath: string; key: string; sha256: string; time: number; current: boolean }> = [];
      for (const [filePath, entry] of Object.entries(manifest.entries)) {
        // Re-anchor only unverified timestamps, even for paths this device did not scan.
        // Missing expiry above already ignored them; history expiry sees zero elapsed time.
        if (expiryEnabled) {
          if (entry.missingSinceUnverified) {
            entry.missingSince = publishedAtIso;
            delete entry.missingSinceUnverified;
            changedPaths.add(filePath);
          }
          for (const version of entry.versions ?? []) {
            if (!version.supersededAtUnverified) continue;
            version.supersededAt = versionEndAt(version.uploadedAt, publishedAt);
            delete version.supersededAtUnverified;
            changedPaths.add(filePath);
          }
        }
        if (isScopeProtected(filePath, scope)) continue;
        if (unavailablePaths.has(filePath)) continue;
        let latestHistoryRemovalTime = -Infinity;
        const { removed } = expiryEnabled
          ? pruneExpiredVersions(entry, retention, publishedAt)
          : { removed: [] as ManifestVersion[] };
        for (const version of removed) {
          const time = requireIso8601TimestampMs(version.supersededAt, 'supersededAt');
          removals.push({ filePath, key: version.objectKey, sha256: version.sha256, time, current: false });
          latestHistoryRemovalTime = Math.max(latestHistoryRemovalTime, time);
        }
        // The manifest cannot represent a tombstone with history. Keep the
        // missing current object and entry until all history can be pruned.
        // Keep the current entry while the same path has an upload to recover.
        if (expiredPaths.has(filePath) && !journalHashes.has(filePath)
          && entry.missingSince !== undefined && removed.length === (entry.versions?.length ?? 0)) {
          const time = Math.max(requireIso8601TimestampMs(entry.missingSince, 'missingSince'), latestHistoryRemovalTime);
          removals.push({ filePath, key: entry.objectKey, sha256: entry.sha256, time, current: true });
        }
        if (entry.versions?.length === 0) {
          delete entry.versions;
          changedPaths.add(filePath);
        }
      }

      // Keep references for the overflow so a later sync can enqueue them.
      // Queue older removals first. An expired current entry can only leave once
      // its history has been reserved too.
      removals.sort((a, b) => a.time - b.time || Number(a.current) - Number(b.current));
      const removedHistory = new Map<string, Set<string>>();
      const enqueuedRemovals = new Set<string>();
      for (const removal of removals) {
        const entry = manifest.entries[removal.filePath];
        if ((removal.current && (entry.versions?.length ?? 0) !== (removedHistory.get(removal.filePath)?.size ?? 0))
          || pending.size >= MAX_PENDING_DELETED) {
          deferred = true;
          continue;
        }
        pending.set(removal.key, {
          key: removal.key,
          path: removal.filePath,
          sha256: removal.sha256,
          enqueuedAt: publishedAtIso,
        });
        enqueuedRemovals.add(removal.key);
        changedPaths.add(removal.filePath);
        if (removal.current) {
          delete manifest.entries[removal.filePath];
        } else {
          const keys = removedHistory.get(removal.filePath) ?? new Set<string>();
          keys.add(removal.key);
          removedHistory.set(removal.filePath, keys);
        }
      }
      for (const [filePath, keys] of removedHistory) {
        const entry = manifest.entries[filePath];
        if (!entry) continue;
        const kept = entry.versions?.filter((version) => !keys.has(version.objectKey)) ?? [];
        if (kept.length) entry.versions = kept;
        else delete entry.versions;
      }

      const references = referencedKeys(manifest);
      const adoptedPaths = new Map<string, boolean>();
      for (const [objectKey, rescue] of rescuesByRecency) {
        if (references.has(objectKey) || pending.has(objectKey)) continue;
        const { path: filePath, size, mtimeMs, sha256, createdAt } = rescue;
        const entry = manifest.entries[filePath];
        if (entry && entryHasContent(entry, sha256)) continue;
        const version = { objectKey, size, mtimeMs, sha256, uploadedAt: createdAt };
        if (entry) {
          entry.versions = [{
            ...version,
            supersededAt: versionEndAt(version.uploadedAt, publishedAt),
            ...(!expiryEnabled ? { supersededAtUnverified: true } : {}),
          }, ...(entry.versions ?? [])];
        } else {
          // With no current version, the version first becomes current at publication.
          manifest.entries[filePath] = { path: filePath, ...version, uploadedAt: publishedAtIso };
        }
        references.add(objectKey);
        adoptedPaths.set(filePath, !rescue.protectionOnly || adoptedPaths.get(filePath) === true);
        changedPaths.add(filePath);
      }
      for (const [filePath, trackMissing] of adoptedPaths) {
        const entry = manifest.entries[filePath];
        entry.versions?.sort((a, b) => Date.parse(b.supersededAt) - Date.parse(a.supersededAt)
          || Date.parse(b.uploadedAt) - Date.parse(a.uploadedAt));
        // Publish the backup even when its source is gone. Start the normal grace
        // period for a new entry or a current version already observed by this scan.
        const current = base.entries[filePath];
        if ((trackMissing || knownPaths.has(filePath))
          && entry.missingSince === undefined && !observed.has(filePath) && !isScopeProtected(filePath, scope)
          && (!current || current.objectKey === baseManifest.entries[filePath]?.objectKey)) {
          entry.missingSince = publishedAtIso;
          if (!expiryEnabled) entry.missingSinceUnverified = true;
        }
      }
      const nextPending = [...pending.values()].filter(({ key }) => !references.has(key));
      if (nextPending.length > 0) manifest.pendingDeleted = nextPending;
      else delete manifest.pendingDeleted;
      const changed = changedPaths.size > 0 || (snapshot.version > 0 && retention !== (base.retentionDays ?? 0))
        || pendingChanged || nextPending.length !== pending.size || base.version !== MANIFEST_FORMAT_VERSION;
      const queuesExpiredObjects = uploadBlockedByQuota && nextPending.some(({ key }) => enqueuedRemovals.has(key));
      if (!changed || (deferMaintenancePublication && !filesChanged && adoptedPaths.size === 0 && !queuesExpiredObjects)) {
        return { manifest: base, deferred, changed: false };
      }
      manifest.version = MANIFEST_FORMAT_VERSION;
      manifest.generatedAt = publishedAtIso;
      return { manifest, deferred, changed: true };
    }

    const unavailable = new Map<string, string>();
    let bufferedUploads: Array<[string, UnpublishedUpload]> = [];
    let commitQueue = Promise.resolve();
    let journalLockError: SyncStateLockLostError | undefined;
    let commitTimer: ReturnType<typeof setTimeout> | undefined;
    function commitBufferedUploads(): void {
      clearTimeout(commitTimer);
      commitTimer = undefined;
      const batches = chunk(bufferedUploads, API_URL_CHUNK_SIZE);
      bufferedUploads = [];
      commitQueue = commitQueue.then(async () => {
        if (journalLockError) return;
        for (const batch of batches) {
          try {
            // Persist before committing data. An interrupted commit may already have been applied.
            const journal = new Map(unpublished);
            for (const [key, upload] of batch) {
              journal.set(key, { ...upload, dataCommitPending: true });
            }
            await saveUnpublished({ ...state, pendingManifest }, journal, resolvedUploads);
            unpublished = journal;
            const result = await opts.api.commit(batch.map(([key]) => key), []);
            for (const key of result.rejectedObjectKeys ?? []) {
              uploadBlockedByQuota = true;
              unavailable.set(key, 'Uploaded object was rejected by the server');
            }
            for (const key of result.missingObjectKeys ?? []) unavailable.set(key, 'Uploaded object is missing on the server');
            for (const [key, upload] of batch) {
              if (unavailable.has(key)) resolveUpload(unpublished, resolvedUploads, key);
              else unpublished.set(key, upload);
            }
          } catch (error) {
            if (error instanceof SyncStateLockLostError) {
              journalLockError = error;
              return;
            }
            uploadBlockedByQuota ||= error instanceof VaultApiError && error.code === 'quota_exceeded';
            const message = `Commit failed: ${errorText(error)}`;
            for (const [key] of batch) unavailable.set(key, message);
          }
        }
      });
    }

    function recordUpload(key: string, filePath: string, { size, mtimeMs, sha256 }: HashedFile): void {
      const createdAt = clock.now().toISOString();
      bufferedUploads.push([key, { path: filePath, size, mtimeMs, sha256, createdAt,
        ...(protectsPeerBackup(filePath) ? { protectionOnly: true } : {}),
      }]);
      if (bufferedUploads.length === API_URL_CHUNK_SIZE) commitBufferedUploads();
      else commitTimer ??= setTimeout(commitBufferedUploads, UPLOAD_COMMIT_DELAY_MS);
    }

    let uploadLimit: VaultApiError | undefined;
    let uploadLimitWarning: VaultApiError | undefined;
    const deferredUploads = new Set<string>();
    function checkCanStart(): void {
      if (uploadLimit) throw uploadLimit;
    }
    function deferUpload(filePath: string): void {
      if (deferredUploads.has(filePath)) return;
      deferredUploads.add(filePath);
      progress(filePath);
    }
    function uploadOperationCost(cipherSize: number): number {
      if (cipherSize <= multipartThreshold) return 1;
      const partCount = multipartSizing.partCount(cipherSize);
      return Number.isSafeInteger(partCount) && partCount > 0 ? partCount + 2 : Number.POSITIVE_INFINITY;
    }
    function handleUploadFailure(error: unknown, cipherSize?: number): string | undefined {
      if (!isUploadLimitError(error)) return errorText(error);
      stopNewUploads(error, cipherSize);
      return undefined;
    }
    function stopNewUploads(error: VaultApiError, cipherSize?: number): void {
      uploadLimitWarning ??= error;
      const remaining = error.limitScope === 'data' && error.uploadOps
        ? Math.max(0, error.uploadOps.limit - error.uploadOps.used)
        : undefined;
      const onlyThisFileIsTooLarge = cipherSize !== undefined && remaining !== undefined
        && remaining >= 1 && uploadOperationCost(cipherSize) > remaining;
      if (!onlyThisFileIsTooLarge && uploadLimit?.limitScope !== 'manifest') uploadLimit = error;
    }

    async function uploadPlannedItems(plan: InternalPlan, items: SyncPlanItem[], targetMap: ReadonlyMap<string, FileEntry>): Promise<void> {
      const uploadItems = items.filter((item) => {
        if (item.action !== 'upload') return false;
        const hash = plan.hashes.get(item.path);
        // Reuse confirmed bytes, or wait for confirmation of the same upload.
        if (!hash || !journalHashes.get(item.path)?.has(hash.sha256)) return true;
        progress(item.path);
        return false;
      });
    for (const batch of chunk(uploadItems, Math.min(concurrency, API_URL_CHUNK_SIZE))) {
      if (uploadLimit) {
        for (const item of batch) deferUpload(item.path);
        continue;
      }
      const batchFiles = batch.map((item) => ({
        item,
        entry: targetMap.get(item.path),
        hash: plan.hashes.get(item.path),
        hashError: plan.hashErrors.get(item.path),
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
          uploadBlockedByQuota ||= error instanceof VaultApiError && error.code === 'quota_exceeded';
          uploadUrlsError = handleUploadFailure(error);
        }
      }

      const batchResults = await Promise.all([
        ...singleFiles.map(async (file) => {
        const { objectKey } = file;
        let sourceHandle: FileHandle | undefined;
        try {
          checkCanStart();
          if (uploadUrlsError) throw new Error(uploadUrlsError);
          const url = urls.get(objectKey);
          if (!url) throw new Error('Upload URL is missing');
          const hash = file.hash;
          const source = await openSourceFile(file.entry, hash.snapshot);
          sourceHandle = source.handle;
          checkCanStart();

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
          await checkUploadLimitResponse(response);
          if (!response.ok) throw new Error(`File upload failed with HTTP ${response.status}`);
          await assertSourceFileUnchanged(file.entry, source.handle, source.snapshot);
          if (!uploadedSha256
            || uploadedSha256 !== hash.sha256
            || uploadedPlaintextSize !== hash.size
            || uploadedCipherSize !== hash.cipherSize
            || !sameFileSnapshot(source.snapshot, hash.snapshot)) {
            throw new Error('Source or ciphertext size changed during upload');
          }
          return { file, objectKey, hash, error: undefined } as const;
        } catch (error) {
          return { file, objectKey, error: handleUploadFailure(error, file.hash.cipherSize) } as const;
        } finally {
          await closeReadOnlyHandle(sourceHandle);
        }
        }),
        ...multipartFiles.map(async (file) => {
          const { objectKey } = file;
          try {
            await uploadMultipartFile(file.entry, objectKey, file.hash, checkCanStart, stopNewUploads);
            return { file, objectKey, hash: file.hash, error: undefined } as const;
          } catch (error) {
            uploadBlockedByQuota ||= error instanceof VaultApiError && error.code === 'quota_exceeded';
            return { file, objectKey, error: handleUploadFailure(error, file.hash.cipherSize) } as const;
          }
        }),
      ].map(async (upload) => {
        const result = await upload;
        if (result.hash) recordUpload(result.objectKey, result.file.item.path, result.hash);
        return result;
      }));

      for (const result of batchResults) {
        if (!result.hash) {
          if (result.error === undefined) {
            deferUpload(result.file.item.path);
            continue;
          }
          failures.push({ path: result.file.item.path, error: result.error });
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
      // Keep a slow commit from accumulating a queue of newly reserved uploads.
      await commitQueue;
      if (journalLockError) break;
    }

    commitBufferedUploads();
    await commitQueue;
    if (journalLockError) throw journalLockError;
    for (const [filePath, replacement] of replacements) {
      const error = unavailable.get(replacement.objectKey);
      if (!error) continue;
      replacements.delete(filePath);
      unavailablePaths.add(filePath);
      failures.push({ path: filePath, error });
    }
    }

    await uploadPlannedItems(internal, internal.items, targets);
    const uploadFailurePaths = new Set(failures.map(({ path }) => path));
    for (const [path, error] of confirmationFailures) {
      if (!uploadFailurePaths.has(path)) failures.push({ path, error });
    }

    let manifest = baseManifest;
    let uploaded = resumedKeys.size;
    let manifestUploadLimit: VaultApiError | undefined;
    try {
      const outcome = await retryManifestMerge(loaded, applyChanges, applyChanges(loaded), async (operation) => {
        const pending: PendingManifest = { ...operation };
        if (operation.baseVersion === 0 && replacements.size === targets.size) {
          pending.planFingerprint = initialPlanFingerprint(internal, effectiveRetention(baseManifest), scope);
        }
        await saveUnpublished({ ...state, pendingManifest: pending }, unpublished, resolvedUploads);
        pendingManifest = pending;
      }, async (latest) => {
        // Keep this run's target selection, including LLM skips for backed-up files.
        // Treat a dropped target without a replacement as a rescue, even if reading it already failed.
        const droppedTargets = new Map<string, FileEntry>();
        for (const item of internal.items) {
          const local = targets.get(item.path);
          const original = baseManifest.entries[item.path];
          const remote = latest.manifest.entries[item.path];
          if (local && original && remote === undefined) {
            const { uploadedAt, sha256 } = original;
            rescuePaths.set(item.path, { uploadedAt, sha256 });
            if (item.action === 'unchanged' && !replacements.has(item.path)) droppedTargets.set(item.path, local);
          } else if (!original && remote && replacements.has(item.path)) {
            // The initial scan may already have seen the removal. Keep a peer's
            // intervening publication and avoid inventing a history start time.
            rescuePaths.set(item.path, undefined);
          }
        }
        if (droppedTargets.size === 0) return;
        const replanned = await planTargets(droppedTargets, latest.manifest, knownPaths,
          undefined, internal.hashes, verifyPaths);
        const replannedByPath = new Map(replanned.items.map((item) => [item.path, item] as const));
        internal = {
          items: internal.items.map((item) => replannedByPath.get(item.path) ?? item),
          hashes: new Map([...internal.hashes, ...replanned.hashes]),
          hashErrors: new Map([...internal.hashErrors, ...replanned.hashErrors]),
        };
        await uploadPlannedItems(internal, replanned.items, droppedTargets);
      });
      pendingManifest = undefined;
      const { published } = outcome;
      manifest = published.manifest;
      const publishedKeys = referencedKeys(manifest);
      for (const [key, { path, protectionOnly }] of recoverableRescues) {
        if (!publishedKeys.has(key)) continue;
        resolveUpload(unpublished, resolvedUploads, key);
        if (!protectionOnly) recordKnownPath(path);
        uploaded += 1;
      }
      if (outcome.update.deferred) warnings.push('pending-delete-limit');
      if (!trustedClock(published) && !warnings.includes('deletion-paused-untrusted-clock')) {
        warnings.push('deletion-paused-untrusted-clock');
      }
      const failedPaths = new Set(failures.map(({ path }) => path));
      for (const filePath of targets.keys()) {
        if (manifest.entries[filePath] !== undefined || failedPaths.has(filePath)) continue;
        // Uploads deferred by the monthly upload cap are reported through the upload_limit_exceeded warning.
        // Their tombstones stay protected because the local content is not in the published manifest.
        if (deferredUploads.has(filePath)) continue;
        failures.push({ path: filePath, error: 'Target file is missing from the published manifest' });
        failedPaths.add(filePath);
      }
      for (const filePath of deferredPaths) {
        failures.push({ path: filePath, error: 'Rescue history deferred: original upload time is unavailable' });
        failedPaths.add(filePath);
      }
      for (const item of internal.items) {
        const entry = manifest.entries[item.path];
        const replacement = replacements.get(item.path);
        const original = baseManifest.entries[item.path];
        if (replacement && entryReferencesKey(entry, replacement.objectKey)) {
          resolveUpload(unpublished, resolvedUploads, replacement.objectKey);
          uploaded += 1;
        }
        if (entry && (replacement?.objectKey === entry.objectKey
          || (rescuePaths.has(item.path) && replacement?.sha256 === entry.sha256)
          || (journalHashes.get(item.path)?.has(entry.sha256) && internal.hashes.get(item.path)?.sha256 === entry.sha256)
          || (item.action === 'unchanged' && entry.sha256 === original?.sha256 && entry.size === targets.get(item.path)?.size))) {
          recordKnownPath(item.path);
        }
      }
      pruneAcknowledgements(manifest);
      const expired = trustedClock(published) ? expiredPendingDeletes(published, timestamp, acknowledgedDeletes) : [];
      const { eligible, protectedCount } = await eligiblePendingDeletes(
        published, expired, observed, scope, {
          failedPaths,
          hashes: internal.hashes,
          onUnpublishedContent: (filePath) => {
            if (targets.has(filePath)) knownPaths.delete(filePath);
          },
        },
      );
      if (protectedCount > 0) warnings.push(`pending-delete-protected:${protectedCount}`);
      const deleted = await flushDeleted(eligible, published, deleteFailures);
      for (const key of deleted) acknowledgedDeletes.add(key);
    } catch (error) {
      if (error instanceof SyncStateLockLostError) throw error;
      if (isUploadLimitError(error)) {
        // Manifest-only maintenance can wait when this run has no data to publish and
        // the remaining data uploads were already deferred by either monthly limit.
        if (error.limitScope === 'manifest' && uploadLimit && replacements.size === 0) {
          // Both limits are spent; only the manifest one makes the user wait for next month.
          uploadLimit = error;
        } else manifestUploadLimit = error;
      } else failures.push({ path: MANIFEST_OBJECT_KEY, error: `Manifest save failed: ${errorText(error)}` });
    }
    for (const { path: filePath } of failures) {
      // Force a fresh read of failed targets when the peer's metadata may match the local file.
      if (targets.has(filePath) && manifest.entries[filePath] !== undefined) knownPaths.delete(filePath);
    }
    const cleanupKeys = [...unpublished].filter(([, journal]) => journal !== null
      && typeof journal === 'object' && !journal.dataCommitPending).map(([key]) => key);
    if (cleanupKeys.length > 0 && !pendingManifest) {
      try {
        const latest = await readManifest();
        await cleanupUnpublished(unpublished, cleanupKeys, latest, deleteFailures, resolvedUploads);
      } catch (error) {
        failures.push({ path: MANIFEST_OBJECT_KEY, error: `Upload cleanup deferred: ${errorText(error)}` });
      }
    }
    if (deleteFailures.size > 0) {
      warnings.push(`pending-delete-failed:${deleteFailures.size}`);
    }
    for (const item of internal.items) {
      const hash = internal.hashes.get(item.path);
      if (hash && manifest.entries[item.path]?.sha256 === hash.sha256) verifyPaths.delete(item.path);
    }
    try {
      await saveUnpublished({ version: 1, knownPaths: [...knownPaths], updatedAt: timestamp.toISOString(), pendingManifest,
        verifyPaths: [...verifyPaths],
        acknowledgedDeletes: acknowledgedDeletes.size ? { keys: [...acknowledgedDeletes] } : undefined }, unpublished, resolvedUploads);
    } catch (error) {
      if (error instanceof SyncStateLockLostError) throw error;
      failures.push({ path: '<sync-state>', error: 'Sync state save failed' });
    }
    if (manifestUploadLimit) throw manifestUploadLimit;
    for (const item of internal.items) {
      if (item.action !== 'upload') progress(item.path);
    }
    if (deferredUploads.size > 0) {
      const warningLimit = uploadLimit ?? uploadLimitWarning;
      warnings.push({
        code: 'upload_limit_exceeded',
        deferredFiles: deferredUploads.size,
        ...(warningLimit?.limitScope ? { limitScope: warningLimit.limitScope } : {}),
      });
    }
    return { manifest, uploaded, failed: failures, retainedVersionBytes: retainedVersionBytes(manifest), ...(warnings.length ? { warnings } : {}) };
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
    if (typeof asOfInput === 'string') {
      requireIso8601TimestampMs(asOfInput, 'asOf');
    } else if (asOfInput !== undefined) {
      if (!(asOfInput instanceof Date) || !Number.isFinite(asOfInput.getTime())) throw new RangeError('Invalid asOf date');
      asOfInput = new Date(asOfInput.getTime());
    }
    const { manifest, clock } = await readManifest();
    const skipped: NonNullable<RestoreResult['skipped']> = [];
    const errors: SyncFailure[] = [];
    let restored = 0;
    await mkdir(destDir, { recursive: true });
    const destRoot = await realpath(destDir);
    const entries: Array<VersionMetadata & { path: string; outputPath: string }> = [];
    const outputFiles = new Set<string>();
    const outputDirectories = new Set<string>();
    const retention = clock.expiryEnabled ? { days: effectiveRetention(manifest), now: clock.now() } : undefined;
    // Sort by code unit so the winner does not depend on the system locale.
    for (const sourcePath of Object.keys(manifest.entries).sort()) {
      const entry = manifest.entries[sourcePath]!;
      if (filter && !filter(sourcePath)) continue;
      const selection = asOfInput !== undefined
        ? selectVersionAsOfDetailed(entry, asOfInput, retention)
        : { status: 'found' as const, version: entry };
      if (selection.status !== 'found') {
        skipped.push({ path: sourcePath, reason: selection.status });
        continue;
      }
      let outputPath: string | undefined;
      try {
        outputPath = pathForRestore(sourcePath, destRoot);
      } catch (error) {
        errors.push({ path: sourcePath, error: errorText(error) });
        continue;
      }
      if (outputPath === undefined) {
        skipped.push({ path: sourcePath, reason: 'unsafe-name' });
        continue;
      }
      const relative = path.relative(destRoot, outputPath);
      const folded = process.platform === 'darwin' ? relative.normalize('NFD') : relative;
      const outputKey = process.platform === 'win32' || process.platform === 'darwin' ? folded.toLowerCase() : folded;
      const ancestors: string[] = [];
      for (let parent = path.dirname(outputKey); parent !== '.'; parent = path.dirname(parent)) ancestors.push(parent);
      if (outputFiles.has(outputKey) || outputDirectories.has(outputKey) || ancestors.some((key) => outputFiles.has(key))) {
        skipped.push({ path: sourcePath, reason: 'conflict' });
        continue;
      }
      try {
        await lstat(outputPath);
        skipped.push({ path: sourcePath, reason: 'conflict' });
        continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          errors.push({ path: sourcePath, error: errorText(error) });
          continue;
        }
      }
      outputFiles.add(outputKey);
      for (const parent of ancestors) outputDirectories.add(parent);
      entries.push({ ...selection.version, path: sourcePath, outputPath });
    }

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
          const { outputPath } = entry;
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
          // Recheck the parent immediately before publishing the hard link.
          // Directory-handle-relative operations are needed to fully close the remaining TOCTOU window.
          await validateParent();
          try {
            try {
              await link(temporaryPath, outputPath);
            } catch (linkError) {
              // exFAT/FAT32 and some network shares have no hard links: fall back to an
              // exclusive copy of the already-verified temporary file (never overwrites).
              if (!HARD_LINK_UNSUPPORTED.has((linkError as NodeJS.ErrnoException).code ?? '')) throw linkError;
              try {
                await copyFile(temporaryPath, outputPath, fsConstants.COPYFILE_EXCL);
              } catch (copyError) {
                if ((copyError as NodeJS.ErrnoException).code !== 'EEXIST') await rm(outputPath, { force: true }).catch(() => undefined);
                throw copyError;
              }
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            skipped.push({ path: entry.path, reason: 'conflict' });
            continue;
          }
          restored += 1;
          await rm(temporaryPath);
          temporaryPath = undefined;
        } catch (error) {
          errors.push({ path: entry.path, error: errorText(error) });
        } finally {
          if (temporaryPath) await rm(temporaryPath, { force: true }).catch(() => undefined);
        }
      }
    }
    return { restored, ...(errors.length > 0 ? { errors } : {}), ...(skipped.length > 0 ? { skipped } : {}) };
  }

  return { plan, run, restore, cleanupPendingUploads, cleanupAfterSyncLimit: cleanupWithoutPublication };
}
