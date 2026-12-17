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
