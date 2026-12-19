import type { Env, UploadState } from '../types';
import { getConfig } from '../config';
import { abortMultipartUpload, resumeMultipartUpload, uploadPart } from './r2';
import { readUploadState, saveUploadState } from './upload-state';
import { errorResponse, jsonResponse } from '../utils/response';

export interface PreparedMultipartPart {
  state: UploadState;
  partNumber: number;
  contentLength: number;
  expectedLength: number;
  endOffset: number;
}

class PartBodyLengthError extends Error {
  readonly kind: 'short' | 'oversized';

  constructor(kind: 'short' | 'oversized') {
    super(kind === 'short' ? 'Incomplete part body' : 'Part exceeds the allowed length');
    this.name = 'PartBodyLengthError';
    this.kind = kind;
  }
}

// Keep the Workers runtime's known length while passing the body through with
// backpressure. A 95 MiB part never becomes a 95 MiB Worker buffer.
function streamExactLength(body: ReadableStream<Uint8Array>, expected: number): ReadableStream<Uint8Array> {
  const fixedLength = new FixedLengthStream(expected);
  const reader = body.getReader();
  const writer = fixedLength.writable.getWriter();
  let length = 0;
  void (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          if (length !== expected) throw new PartBodyLengthError('short');
          await writer.close();
          return;
        }
        if (length + value.byteLength > expected) {
          await reader.cancel().catch(() => undefined);
          throw new PartBodyLengthError('oversized');
        }
        length += value.byteLength;
        await writer.write(value);
      }
    } catch (err) {
      await writer.abort(err).catch(() => undefined);
    } finally {
      reader.releaseLock();
    }
  })();
  return fixedLength.readable;
}

async function rejectSize(env: Env, state: UploadState, origin: string | null): Promise<Response> {
  const sizeError = 'Part exceeds the allowed part or file size';
  await saveUploadState(env, { ...state, status: 'aborted', sizeError });
  try {
    const upload = await resumeMultipartUpload(env.FILE_BUCKET, state.fileId, state.uploadId);
    await abortMultipartUpload(upload);
  } catch (err) {
    console.error('Failed to abort oversized upload', err);
  }
  return errorResponse(sizeError, 413, origin, env);
}

export async function prepareMultipartPart(
  env: Env,
  input: {
    uploadId: string;
    partNumber: string;
    apiKeyId: string | null;
    contentLengthHeader: string | null;
    hasBody: boolean;
    origin: string | null;
  },
): Promise<PreparedMultipartPart | Response> {
  const { uploadId, partNumber, apiKeyId, contentLengthHeader, hasBody, origin } = input;
  if (!uploadId || !/^(?:[1-9]\d{0,3}|10000)$/.test(partNumber)) {
    return errorResponse('Invalid uploadId or partNumber', 400, origin, env);
  }

  if (!apiKeyId) return errorResponse('Invalid or missing API key', 401, origin, env);

  const partNum = Number(partNumber);
  const state = await readUploadState(env, uploadId);
  if (!state) return errorResponse('Upload not found', 404, origin, env);
  if (state.apiKeyId !== apiKeyId) return errorResponse('Unauthorized', 403, origin, env);
  if (state.sizeError) return errorResponse(state.sizeError, 413, origin, env);
  if (state.status && state.status !== 'uploading') {
    return errorResponse('Upload is no longer active', 409, origin, env);
  }
  if (contentLengthHeader === null) {
    return errorResponse('Content-Length header is required', 411, origin, env);
  }
  if (!hasBody) return errorResponse('Empty part data', 400, origin, env);

  const contentLength = Number(contentLengthHeader);
  if (!Number.isInteger(contentLength) || contentLength <= 0) {
    return errorResponse('Invalid Content-Length header', 400, origin, env);
  }

  // Persisted partSize preserves the layout negotiated at start. Legacy
  // sessions use today's setting because they did not save a layout.
  const cfg = getConfig(env);
  const partSize = state.partSize ?? cfg.partSize;
  const start = (partNum - 1) * partSize;
  const endOffset = start + contentLength;
  const expectedLength = Math.min(partSize, state.size - start);
  if (contentLength > expectedLength || endOffset > cfg.maxFileSize) {
    return rejectSize(env, state, origin);
  }
  if (contentLength !== expectedLength) {
    return errorResponse('Invalid part length', 400, origin, env);
  }

  return { state, partNumber: partNum, contentLength, expectedLength, endOffset };
}

export async function uploadPreparedPart(
  env: Env,
  prepared: PreparedMultipartPart,
  body: ReadableStream<Uint8Array>,
  origin: string | null,
): Promise<Response> {
  const { state, partNumber, contentLength, expectedLength, endOffset } = prepared;
  try {
    const upload = await resumeMultipartUpload(env.FILE_BUCKET, state.fileId, state.uploadId);
    const uploadedPart = await uploadPart(
      upload,
      partNumber,
      streamExactLength(body, expectedLength),
    );

    // Records are advisory; the exact body length was enforced before R2.
    const key = `part:${state.uploadId}:${partNumber}`;
    try {
      if (!(await env.UPLOAD_STATE_KV.get(key))) {
        await env.UPLOAD_STATE_KV.put(
          key,
          JSON.stringify({ size: contentLength, endOffset }),
          { expirationTtl: 86400 },
        );
      }
    } catch (err) {
      console.error('Failed to record uploaded part', partNumber, err);
    }

    return jsonResponse(
      { partNumber, etag: uploadedPart.etag },
      200,
      undefined,
      origin,
      env,
    );
  } catch (err) {
    if (err instanceof PartBodyLengthError && err.kind === 'oversized') {
      return rejectSize(env, state, origin);
    }
    if (err instanceof PartBodyLengthError && err.kind === 'short') {
      return errorResponse('Incomplete part body', 400, origin, env);
    }
    throw err;
  }
}
