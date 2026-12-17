import type { Env, RequestAuth, UploadState } from '../../../../src/types';
import {
  resumeMultipartUpload,
  completeMultipartUpload,
} from '../../../../src/storage/r2';
import { getConfig } from '../../../../src/config';
import { readUploadState, saveUploadState } from '../../../../src/storage/upload-state';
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
const COMPLETING_TIMEOUT_MS = 60_000;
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
      return;
    } catch (delErr) {
      console.error('Failed to delete oversized object (retryable leak):', {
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
      return errorResponse(state.sizeError, 413, origin, context.env);
    }

    // A stale KV read can show any earlier state, including an abort that
    // raced complete. Check R2 before trying to consume the upload again.
    const existing = await context.env.FILE_BUCKET.head(state.fileId);
    if (existing) return await finalize(context, state, existing);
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

    await saveUploadState(context.env, {
      ...state,
      status: 'completing',
      completingUntil: Date.now() + COMPLETING_TIMEOUT_MS,
    });
    let object: R2Object | null;
    try {
      const upload = await resumeMultipartUpload(context.env.FILE_BUCKET, state.fileId, uploadId);
      await completeMultipartUpload(upload, parts);
      object = await context.env.FILE_BUCKET.head(state.fileId);
    } catch (err) {
      // The response may have been lost, or another complete may have won.
      object = await context.env.FILE_BUCKET.head(state.fileId);
      if (!object) {
        await saveUploadState(context.env, { ...state, status: 'uploading' });
        throw err;
      }
    }
    if (!object) {
      return errorResponse('Failed to verify uploaded object', 500, origin, context.env);
    }
    return await finalize(context, state, object);
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Failed to complete upload';
    console.error('Complete upload error:', err);
    return errorResponse(message, 500, origin, context.env);
  }
};

async function finalize(context: Context, state: UploadState, completedObject: R2Object): Promise<Response> {
  const origin = context.request.headers.get('origin');
  const { uploadId } = state;
  const cfg = getConfig(context.env);
  const meta = completedObject.customMetadata;
  if (meta?.id !== state.fileId || meta.apiKeyId !== state.apiKeyId ||
      meta.deleteToken !== state.deleteToken || meta.size !== String(state.size)) {
    return errorResponse('Object does not match upload', 409, origin, context.env);
  }

  if (completedObject.size > cfg.maxFileSize || completedObject.size > state.size) {
    const sizeError = completedObject.size > cfg.maxFileSize
      ? 'Uploaded size exceeds MAX_FILE_SIZE'
      : 'Uploaded size exceeds declared size';
    const rejected: UploadState = { ...state, status: 'rejected', sizeError };
    const saved = await saveUploadState(context.env, rejected);
    try {
      await context.env.FILE_BUCKET.delete(state.fileId);
    } catch (delErr) {
      console.error('Initial delete of oversized object failed; scheduling retries:', {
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
    // Unlike a success, a rejection cannot be reconstructed after deletion.
    if (!saved) {
      await waitMs(1000);
      await saveUploadState(context.env, rejected);
    }
    return errorResponse(sizeError, 413, origin, context.env);
  }
  if (completedObject.size !== state.size) {
    return errorResponse('Object size does not match upload', 409, origin, context.env);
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
