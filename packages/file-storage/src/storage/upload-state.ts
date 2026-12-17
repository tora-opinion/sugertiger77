import type { Env, UploadState } from '../types';

// Terminal complete results take precedence over late progress/abort writes.
// Keep a full snapshot so the result outlives the original start TTL.
export async function readUploadState(env: Env, uploadId: string): Promise<UploadState | null> {
  const kv = env.UPLOAD_STATE_KV;
  const raw = await kv.get(`result:${uploadId}`) ?? await kv.get(`upload:${uploadId}`);
  if (!raw) return null;
  const state = JSON.parse(raw) as UploadState;
  // A crashed request must not leave the session stuck in 'completing'.
  if (state.status === 'completing' && (state.completingUntil ?? 0) <= Date.now()) {
    state.status = 'uploading';
  }
  return state;
}

export async function saveUploadState(env: Env, state: UploadState): Promise<boolean> {
  const terminal = state.status === 'completed' || state.status === 'rejected';
  const key = terminal ? 'result' : 'upload';
  try {
    await env.UPLOAD_STATE_KV.put(`${key}:${state.uploadId}`, JSON.stringify(state), {
      expirationTtl: 86400,
    });
    return true;
  } catch (err) {
    // Progress is advisory. R2 may already have committed or aborted.
    console.error('Failed to persist upload state', state.uploadId, state.status, err);
    return false;
  }
}

export function completionLimitKey(fileId: string): string {
  return `_multipart/completion-limits/${fileId}`;
}

export async function readCompletionMaxFileSize(
  bucket: R2Bucket,
  state: UploadState,
): Promise<number | null> {
  const object = await bucket.head(completionLimitKey(state.fileId));
  if (!object) return null;
  if (object.customMetadata?.fileId !== state.fileId ||
      object.customMetadata.uploadId !== state.uploadId) {
    throw new Error('Invalid upload completion policy metadata');
  }
  const raw = object.customMetadata.maxFileSize;
  if (raw === undefined) throw new Error('Missing upload completion policy limit');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid upload completion policy limit');
  return value;
}

export async function saveCompletionMaxFileSize(
  bucket: R2Bucket,
  state: UploadState,
  maxFileSize: number,
): Promise<number | null> {
  const key = completionLimitKey(state.fileId);
  try {
    const written = await bucket.put(key, '', {
      onlyIf: new Headers({ 'If-None-Match': '*' }),
      customMetadata: {
        fileId: state.fileId,
        uploadId: state.uploadId,
        maxFileSize: String(maxFileSize),
      },
    });
    if (written) return maxFileSize;
    // A competing edge may have created the policy first. R2 HEAD is globally
    // consistent, so reuse that exact decision rather than the KV snapshot.
    return await readCompletionMaxFileSize(bucket, state);
  } catch (err) {
    console.error('Failed to persist upload completion limit in R2', state.uploadId, err);
    return null;
  }
}

// R2 conditional creation serializes ordinary complete/abort races across
// isolates. Never treat the eventually consistent KV snapshot as a lock.
const CLAIM_MS = 60_000;

export async function withUploadClaim(
  bucket: R2Bucket,
  state: UploadState,
  run: () => Promise<Response>,
): Promise<Response | null> {
  const key = `_multipart/claims/${state.fileId}`;
  // A unique body gives each attempt its own ETag for stale-claim takeover.
  const nonce = crypto.randomUUID();
  let claim = await bucket.put(key, nonce, {
    onlyIf: new Headers({ 'If-None-Match': '*' }),
  });
  if (!claim) {
    const current = await bucket.head(key);
    if (!current || current.uploaded.getTime() + CLAIM_MS > Date.now()) return null;
    claim = await bucket.put(key, nonce, { onlyIf: { etagMatches: current.etag } });
    if (!claim) return null;
  }
  try {
    return await run();
  } finally {
    // A late request must not release a successor's claim after expiry.
    if (Date.now() < claim.uploaded.getTime() + CLAIM_MS) {
      try {
        await bucket.delete(key);
      } catch (err) {
        console.error('Failed to release multipart claim', err);
      }
    }
  }
}

export function missingUpload(err: unknown): boolean {
  return err instanceof Error &&
    /no\s*such\s*upload|upload (?:does not exist|not found|(?:was )?aborted)/i.test(err.name + ' ' + err.message);
}
