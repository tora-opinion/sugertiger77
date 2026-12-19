import type { Env, RequestAuth } from '../../../../../src/types';
import { prepareMultipartPart, uploadPreparedPart } from '../../../../../src/storage/multipart-part';
import { errorResponse, optionsResponse } from '../../../../../src/utils/response';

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

export const onRequestPut = async (context: Context): Promise<Response> => {
  const origin = context.request.headers.get('origin');

  try {
    const prepared = await prepareMultipartPart(context.env, {
      uploadId: context.params.uploadId,
      partNumber: context.params.partNumber,
      apiKeyId: context.data.auth?.apiKeyId ?? null,
      contentLengthHeader: context.request.headers.get('content-length'),
      hasBody: context.request.body !== null,
      origin,
    });
    if (prepared instanceof Response) return prepared;

    return await uploadPreparedPart(context.env, prepared, context.request.body!, origin);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to upload part';
    console.error('Upload part error:', err);
    return errorResponse(message, 500, origin, context.env);
  }
};
