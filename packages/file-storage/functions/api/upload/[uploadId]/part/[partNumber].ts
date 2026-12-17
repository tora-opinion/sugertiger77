import type { Env, RequestAuth, UploadState } from '../../../../../src/types';
import { abortMultipartUpload, resumeMultipartUpload, uploadPart } from '../../../../../src/storage/r2';
import { getConfig } from '../../../../../src/config';
import {
  jsonResponse,
  errorResponse,
  optionsResponse,
} from '../../../../../src/utils/response';

interface Context {
  request: Request;
  env: Env;
  params: Record<string, string>;
  next: () => Promise<Response>;
  data: Record<string, unknown> & { auth?: RequestAuth };
}

// Verify the actual length before sending anything to R2. Never buffer more
// than the server-defined slot, even if Content-Length understates the body.
async function readPart(body: ReadableStream<Uint8Array>, expected: number) {
  const reader = body.getReader();
  const buffer = new ArrayBuffer(expected);
  const bytes = new Uint8Array(buffer);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return offset === expected ? buffer : 'short';
      if (offset + value.byteLength > expected) {
        void reader.cancel().catch(() => {});
        return 'oversized';
      }
      bytes.set(value, offset);
      offset += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

async function rejectSize(env: Env, state: UploadState, origin: string | null) {
  const sizeError = 'Part exceeds the allowed part or file size';
  try {
    await env.UPLOAD_STATE_KV.put(
      `upload:${state.uploadId}`,
      JSON.stringify({ ...state, status: 'aborted', sizeError }),
      { expirationTtl: 86400 },
    );
  } catch (err) {
    console.error('Failed to record part size violation', err);
  }
  try {
    const upload = await resumeMultipartUpload(env.FILE_BUCKET, state.fileId, state.uploadId);
    await abortMultipartUpload(upload);
  } catch (err) {
    console.error('Failed to abort oversized upload', err);
  }
  return errorResponse(sizeError, 413, origin, env);
}

export const onRequestOptions = (context: Context): Response => {
  return optionsResponse(context.request.headers.get('origin'), context.env);
};

export const onRequestPut = async (context: Context): Promise<Response> => {
  const origin = context.request.headers.get('origin');

  try {
    const { uploadId, partNumber } = context.params;
    if (!uploadId || !/^(?:[1-9]\d{0,3}|10000)$/.test(partNumber)) {
      return errorResponse('Invalid uploadId or partNumber', 400, origin, context.env);
    }

    const partNum = Number(partNumber);

    const auth = context.data.auth;
    if (!auth?.apiKeyId) {
      return errorResponse('Invalid or missing API key', 401, origin, context.env);
    }

    // Get upload state
    const stateJson = await context.env.UPLOAD_STATE_KV.get(
      `upload:${uploadId}`,
    );
    if (!stateJson) {
      return errorResponse('Upload not found', 404, origin, context.env);
    }

    const state = JSON.parse(stateJson) as UploadState;

    // Verify API key matches
    if (state.apiKeyId !== auth.apiKeyId) {
      return errorResponse('Unauthorized', 403, origin, context.env);
    }

    if (state.sizeError) return errorResponse(state.sizeError, 413, origin, context.env);
    if (state.status && state.status !== 'uploading') {
      return errorResponse('Upload is no longer active', 409, origin, context.env);
    }

    const contentLengthHeader = context.request.headers.get('content-length');
    if (contentLengthHeader === null) {
      return errorResponse('Content-Length header is required', 411, origin, context.env);
    }

    if (!context.request.body) {
      return errorResponse('Empty part data', 400, origin, context.env);
    }

    const contentLength = Number(contentLengthHeader);
    if (!Number.isInteger(contentLength) || contentLength <= 0) {
      return errorResponse(
        'Invalid Content-Length header',
        400,
        origin,
        context.env,
      );
    }
    // Fixed disjoint slots make the limit independent of KV visibility and
    // arrival order. Older uploads did not persist the negotiated part size.
    const cfg = getConfig(context.env);
    const partSize = state.partSize ?? cfg.partSize;
    const start = (partNum - 1) * partSize;
    const endOffset = start + contentLength;
    const expected = Math.min(partSize, state.size - start);
    if (contentLength > cfg.partSize || contentLength > expected || endOffset > cfg.maxFileSize) {
      return rejectSize(context.env, state, origin);
    }
    if (contentLength !== expected) {
      return errorResponse('Invalid part length', 400, origin, context.env);
    }
    const data = await readPart(context.request.body, expected);
    if (data === 'oversized') return rejectSize(context.env, state, origin);
    if (data === 'short') {
      return errorResponse('Incomplete part body', 400, origin, context.env);
    }

    const upload = await resumeMultipartUpload(
      context.env.FILE_BUCKET,
      state.fileId,
      uploadId,
    );

    const uploadedPart = await uploadPart(upload, partNum, data);

    // Summing these unique slots gives the uploaded bytes. Retrying the
    // same number cannot add bytes or overwrite a different part's record.
    const key = `part:${uploadId}:${partNum}`;
    const kv = context.env.UPLOAD_STATE_KV;
    if (!(await kv.get(key))) {
      await kv.put(key, JSON.stringify({ size: contentLength, endOffset }), { expirationTtl: 86400 });
    }

    return jsonResponse(
      {
        partNumber: partNum,
        etag: uploadedPart.etag,
      },
      200,
      undefined,
      origin,
      context.env,
    );
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Failed to upload part';
    console.error('Upload part error:', err);
    return errorResponse(message, 500, origin, context.env);
  }
};
