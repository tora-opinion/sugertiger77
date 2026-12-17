import type { Env, RequestAuth } from '../../../../src/types';
import { readUploadState, saveUploadState } from '../../../../src/storage/upload-state';
import {
  resumeMultipartUpload,
  abortMultipartUpload,
} from '../../../../src/storage/r2';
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
}

export const onRequestOptions = (context: Context): Response => {
  return optionsResponse(context.request.headers.get('origin'), context.env);
};

export const onRequestDelete = async (context: Context): Promise<Response> => {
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

    if (state.status === 'aborted' || state.status === 'rejected') {
      return jsonResponse({ success: true }, 200, undefined, origin, context.env);
    }
    if (state.status === 'completed' || state.status === 'completing' ||
        await context.env.FILE_BUCKET.head(state.fileId)) {
      return errorResponse('Upload is completing or completed', 409, origin, context.env);
    }

    // Only abort the multipart session. Never delete an object or a result.
    const upload = await resumeMultipartUpload(
      context.env.FILE_BUCKET,
      state.fileId,
      uploadId,
    );

    await abortMultipartUpload(upload);

    await saveUploadState(context.env, { ...state, status: 'aborted' });

    return jsonResponse({ success: true }, 200, undefined, origin, context.env);
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Failed to abort upload';
    console.error('Abort upload error:', err);
    return errorResponse(message, 500, origin, context.env);
  }
};
