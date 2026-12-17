import type { Env, RequestAuth, UploadState } from '../../../../src/types';
import {
  resumeMultipartUpload,
  completeMultipartUpload,
} from '../../../../src/storage/r2';
import { getConfig } from '../../../../src/config';
import {
  missingUpload,
  completionLimitKey,
  readCompletionMaxFileSize,
  readUploadState,
  saveCompletionMaxFileSize,
  saveUploadState,
  withUploadClaim,
} from '../../../../src/storage/upload-state';
import {
  jsonResponse,
  errorResponse,
  optionsResponse,
} from '../../../../src/utils/response';

interface Context {
  request: Request;
  env: Env;
  params: Record<string, string>;
  next: () => Promise<Response>;
  data: Record<string, unknown> & { auth?: RequestAuth };
  waitUntil: (promise: Promise<unknown>) => void;
}

interface CompleteRequest {
  parts?: { partNumber: number; etag: string }[];
}

const MAX_MULTIPART_PARTS = 10000;
const MAX_DELETE_RETRIES = 3;
const DELETE_RETRY_BASE_DELAY_MS = 200;

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function deleteObjectWithRetry(
  env: Env,
  fileId: string,
  uploadId: string,
  size: number,
  maxFileSize: number,
): Promise<void> {
  for (let attempt = 1; attempt <= MAX_DELETE_RETRIES; attempt += 1) {
    try {
      await env.FILE_BUCKET.delete(fileId);
      await env.FILE_BUCKET.delete(completionLimitKey(fileId));
      return;
    } catch (delErr) {
      console.error('Failed to delete invalid-size object (retryable leak):', {
        fileId,
        uploadId,
        size,
        maxFileSize,
        attempt,
        maxAttempts: MAX_DELETE_RETRIES,
        error: delErr instanceof Error ? delErr.message : String(delErr),
      });
      if (attempt < MAX_DELETE_RETRIES) {
        await waitMs(DELETE_RETRY_BASE_DELAY_MS * (2 ** (attempt - 1)));
      }
    }
  }
}

function validateParts(parts: CompleteRequest['parts']): {
  ok: true;
  parts: { partNumber: number; etag: string }[];
} | {
  ok: false;
  message: string;
} {
  if (!Array.isArray(parts) || parts.length === 0) {
    return { ok: false, message: 'No parts uploaded' };
  }

  if (parts.length > MAX_MULTIPART_PARTS) {
    return {
      ok: false,
      message: `Too many parts. Maximum is ${MAX_MULTIPART_PARTS}.`,
    };
  }

  const seen = new Set<number>();

  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];

    if (!part || typeof part !== 'object') {
      return {
        ok: false,
        message: `Invalid part at index ${index}: expected object.`,
      };
    }

    if (
      !Number.isInteger(part.partNumber) ||
      part.partNumber < 1 ||
      part.partNumber > MAX_MULTIPART_PARTS
    ) {
      return {
        ok: false,
        message: `Invalid partNumber at index ${index}: must be an integer between 1 and ${MAX_MULTIPART_PARTS}.`,
      };
    }

    if (seen.has(part.partNumber)) {
      return {
        ok: false,
        message: `Duplicate partNumber: ${part.partNumber}.`,
      };
    }
    seen.add(part.partNumber);

    if (
      typeof part.etag !== 'string' ||
      part.etag.length < 1 ||
      part.etag.length > 256
    ) {
      return {
        ok: false,
        message: `Invalid etag for partNumber ${part.partNumber}: must be a string between 1 and 256 characters.`,
      };
    }
  }

  return {
    ok: true,
    parts: [...parts].sort((a, b) => a.partNumber - b.partNumber),
  };
}

export const onRequestOptions = (context: Context): Response => {
  return optionsResponse(context.request.headers.get('origin'), context.env);
};

export const onRequestPost = async (context: Context): Promise<Response> => {
  const origin = context.request.headers.get('origin');

  try {
    const { uploadId } = context.params;

    if (!uploadId) {
      return errorResponse('Invalid uploadId', 400, origin, context.env);
    }

    const auth = context.data.auth;
    if (!auth?.apiKeyId) {
      return errorResponse('Invalid or missing API key', 401, origin, context.env);
    }

    // Get upload state
    const state = await readUploadState(context.env, uploadId);
    if (!state) {
      return errorResponse('Upload not found', 404, origin, context.env);
    }

    // Verify API key matches
    if (state.apiKeyId !== auth.apiKeyId) {
      return errorResponse('Unauthorized', 403, origin, context.env);
    }

    if (state.status === 'completed' && state.result) {
      return jsonResponse(state.result, 200, undefined, origin, context.env);
    }
    if (state.status === 'rejected' && state.sizeError) {
      return errorResponse(state.sizeError, state.sizeStatus ?? 413, origin, context.env);
    }

    const response = await withUploadClaim(context.env.FILE_BUCKET, state, () => complete(context, state));
    return response ?? errorResponse('Upload completion in progress', 409, origin, context.env);
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Failed to complete upload';
    console.error('Complete upload error:', err);
    return errorResponse(message, 500, origin, context.env);
  }
};

// A rejected object's bytes are removed. Keep the reason separately so an
// edge with a cached KV miss can still replay the error after deletion.
function rejectionKey(state: UploadState): string {
  return `_multipart/rejections/${state.fileId}/${state.uploadId}`;
}

async function complete(context: Context, state: UploadState): Promise<Response> {
  const origin = context.request.headers.get('origin');
  const { uploadId } = state;
  const bucket = context.env.FILE_BUCKET;
  const rejection = await bucket.head(rejectionKey(state));
  if (rejection?.customMetadata?.message) {
    const { message, status } = rejection.customMetadata;
    return errorResponse(message, status === '409' ? 409 : 413, origin, context.env);
  }

  const completionMaxFileSize = await readCompletionMaxFileSize(bucket, state);

  // Check after acquiring the claim, even when KV still shows uploading.
  const existing = await bucket.head(state.fileId);
  if (existing) return finalize(context, state, existing, 'recovered', completionMaxFileSize);
  if (state.status === 'completing') {
    return errorResponse('Upload completion in progress', 409, origin, context.env);
  }
  if (state.status === 'aborted') {
    return state.sizeError
      ? errorResponse(state.sizeError, 413, origin, context.env)
      : errorResponse('Upload aborted', 409, origin, context.env);
  }

  let rawBody: unknown;
  try {
    rawBody = await context.request.json();
  } catch {
    return errorResponse('Invalid request body', 400, origin, context.env);
  }

  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return errorResponse('Invalid request body', 400, origin, context.env);
  }

  const body = rawBody as CompleteRequest;
  const validatedParts = validateParts(body.parts);
  if (!validatedParts.ok) {
    return errorResponse(validatedParts.message, 400, origin, context.env);
  }

  const parts = validatedParts.parts;
  if (state.partSize && (parts.length !== Math.ceil(state.size / state.partSize) ||
      parts.some((part, index) => part.partNumber !== index + 1))) {
    return errorResponse('Parts do not match the upload layout', 400, origin, context.env);
  }

  // Freeze the size limit before the R2 commit. If R2 commits but a later HEAD
  // fails, a retry must apply the same limit instead of treating the object as
  // an older, already-validated completion.
  const effectiveCompletionMaxFileSize = completionMaxFileSize ??
    await saveCompletionMaxFileSize(bucket, state, getConfig(context.env).maxFileSize);
  if (effectiveCompletionMaxFileSize === null) {
    return errorResponse('Upload completion unavailable', 503, origin, context.env);
  }

  try {
    const upload = await resumeMultipartUpload(bucket, state.fileId, uploadId);
    await completeMultipartUpload(upload, parts);
  } catch (err) {
    // R2 may have committed despite a lost response. Never write uploading
    // over a competing abort, even when no object is visible.
    const object = await bucket.head(state.fileId);
    // The initial HEAD was empty under our claim. A lost response to this
    // request's commit still needs the new-upload size check. If R2 says the
    // session was already consumed, recover the other caller's result.
    if (object) return finalize(context, state, object, missingUpload(err) ? 'recovered' : 'new', effectiveCompletionMaxFileSize);
    if (missingUpload(err)) {
      return errorResponse('Upload no longer active', 409, origin, context.env);
    }
    const latest = await readUploadState(context.env, uploadId);
    if (latest?.sizeError) {
      return errorResponse(latest.sizeError, latest.sizeStatus ?? 413, origin, context.env);
    }
    if (latest?.status === 'aborted') {
      return errorResponse('Upload no longer active', 409, origin, context.env);
    }
    throw err;
  }
  const object = await bucket.head(state.fileId);
  if (!object) return errorResponse('Upload no longer active', 409, origin, context.env);
  return finalize(context, state, object, 'new', effectiveCompletionMaxFileSize);
}

async function finalize(
  context: Context,
  state: UploadState,
  completedObject: R2Object,
  source: 'new' | 'recovered',
  completionMaxFileSize: number | null,
): Promise<Response> {
  const origin = context.request.headers.get('origin');
  const { uploadId } = state;
  const cfg = getConfig(context.env);
  const meta = completedObject.customMetadata;
  if (meta?.id !== state.fileId || meta.apiKeyId !== state.apiKeyId ||
      meta.deleteToken !== state.deleteToken || meta.size !== String(state.size)) {
    return errorResponse('Object does not match upload', 409, origin, context.env);
  }

  // R2 stores the first completion attempt's limit with strong consistency.
  // Legacy recovered objects without a marker keep the old grandfathering behavior.
  const maxFileSize = completionMaxFileSize ?? (source === 'new' ? cfg.maxFileSize : null);
  const overLimit = maxFileSize !== null && completedObject.size > maxFileSize;
  if (overLimit || completedObject.size !== state.size) {
    const sizeStatus = !overLimit && completedObject.size < state.size ? 409 : 413;
    const sizeError = overLimit
      ? 'Uploaded size exceeds MAX_FILE_SIZE'
      : sizeStatus === 409 ? 'Object size does not match upload' : 'Uploaded size exceeds declared size';
    const rejected: UploadState = { ...state, status: 'rejected', sizeError, sizeStatus };
    const saved = await saveUploadState(context.env, rejected);
    try {
      await context.env.FILE_BUCKET.put(rejectionKey(state), '', {
        customMetadata: { message: sizeError, status: String(sizeStatus) },
      });
    } catch (err) {
      console.error('Failed to persist multipart rejection in R2', err);
      if (!saved) {
        await waitMs(1000);
        await saveUploadState(context.env, rejected);
      }
    }
    try {
      await context.env.FILE_BUCKET.delete(state.fileId);
      await context.env.FILE_BUCKET.delete(completionLimitKey(state.fileId));
    } catch (delErr) {
      console.error('Initial delete of invalid-size object failed; scheduling retries:', {
        fileId: state.fileId,
        uploadId,
        size: completedObject.size,
        maxFileSize: cfg.maxFileSize,
        error: delErr instanceof Error ? delErr.message : String(delErr),
      });
      context.waitUntil(
        deleteObjectWithRetry(
          context.env,
          state.fileId,
          uploadId,
          completedObject.size,
          cfg.maxFileSize,
        ),
      );
    }
    return errorResponse(sizeError, sizeStatus, origin, context.env);
  }

  const cdnHost = context.env.CDN_HOST || 'cdn.sugertiger77.com';
  const result = {
    success: true as const,
    id: state.fileId,
    cdnUrl: `https://${cdnHost}/${state.fileId}`,
    deleteToken: state.deleteToken,
  };
  await saveUploadState(context.env, { ...state, status: 'completed', result });
  return jsonResponse(result, 200, undefined, origin, context.env);
}
