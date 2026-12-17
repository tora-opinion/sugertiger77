import type { Env, RequestAuth, UploadState } from '../../../../../src/types';
import { abortMultipartUpload, resumeMultipartUpload, uploadPart } from '../../../../../src/storage/r2';
import { getConfig } from '../../../../../src/config';
import { readUploadState, saveUploadState } from '../../../../../src/storage/upload-state';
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

class PartBodyLengthError extends Error {
  readonly kind: 'short' | 'oversized';

  constructor(kind: 'short' | 'oversized') {
    super(kind === 'short' ? 'Incomplete part body' : 'Part exceeds the allowed length');
    this.name = 'PartBodyLengthError';
    this.kind = kind;
  }
}

// Keep the Workers runtime's known length while passing the request body
// through with backpressure, so concurrent 8 MiB parts do not allocate full
// buffers in the Worker isolate.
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

async function rejectSize(env: Env, state: UploadState, origin: string | null) {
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
    const state = await readUploadState(context.env, uploadId);
    if (!state) {
      return errorResponse('Upload not found', 404, origin, context.env);
    }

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
    if (contentLength > expected || endOffset > cfg.maxFileSize) {
      return rejectSize(context.env, state, origin);
    }
    if (contentLength !== expected) {
      return errorResponse('Invalid part length', 400, origin, context.env);
    }
    const upload = await resumeMultipartUpload(
      context.env.FILE_BUCKET,
      state.fileId,
      uploadId,
    );

    let uploadedPart: R2UploadedPart;
    try {
      uploadedPart = await uploadPart(
        upload,
        partNum,
        streamExactLength(context.request.body, expected),
      );
    } catch (err) {
      if (err instanceof PartBodyLengthError && err.kind === 'oversized') {
        return rejectSize(context.env, state, origin);
      }
      if (err instanceof PartBodyLengthError && err.kind === 'short') {
        return errorResponse('Incomplete part body', 400, origin, context.env);
      }
      throw err;
    }

    // Summing these unique slots gives the uploaded bytes. Retrying the
    // same number cannot add bytes or overwrite a different part's record.
    const key = `part:${uploadId}:${partNum}`;
    const kv = context.env.UPLOAD_STATE_KV;
    // This record is advisory. Slot lengths were enforced before the R2 write.
    try {
      if (!(await kv.get(key))) {
        await kv.put(key, JSON.stringify({ size: contentLength, endOffset }), { expirationTtl: 86400 });
      }
    } catch (err) {
      console.error('Failed to record uploaded part', partNum, err);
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
