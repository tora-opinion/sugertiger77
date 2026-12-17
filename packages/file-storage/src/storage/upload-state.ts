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
