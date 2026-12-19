import type { ApiKeyInfo, Env, RequestAuth } from '../../src/types';
import { validateApiKey } from '../../src/auth/api-key';
import { getConfig } from '../../src/config';
import { checkApiKeyRateLimit } from '../../src/protection/rate-limiter';
import { prepareMultipartPart, uploadPreparedPart } from '../../src/storage/multipart-part';
import { onRequestPost as uploadSmall } from './upload';
import { onRequestPost as startUpload } from './upload/start';
import { onRequestPost as completeUpload } from './upload/[uploadId]/complete';
import { onRequestDelete as abortUpload } from './upload/[uploadId]/abort';
import { onRequestDelete as deleteFile } from './files/[id]';
import { errorResponse } from '../../src/utils/response';

interface Context {
  request: Request;
  env: Env;
  params: Record<string, string>;
  next: () => Promise<Response>;
  data: Record<string, unknown> & { auth?: RequestAuth };
  waitUntil: (promise: Promise<unknown>) => void;
}

type Message = Record<string, unknown>;
type ApiResult = { ok: true; response: Response } | { ok: false; error: unknown };

interface ActiveTransfer {
  kind: 'part' | 'put';
  rid: unknown;
  remaining: number;
  writer?: WritableStreamDefaultWriter<Uint8Array>;
  chunks?: Uint8Array[];
  result?: Promise<ApiResult>;
  partNumber?: number;
  uploadId?: string;
  filename?: string;
  contentType?: string;
  aborting?: boolean;
}

const MAX_FRAME_BYTES = 2 * 1024 * 1024;
// The browser client keeps at most 4 MiB plus one frame in flight.
const MAX_PENDING_BYTES = 8 * 1024 * 1024;
const MAX_MULTIPART_PARTS = 10_000;
const FILE_ID_PATTERN = /^[0-9a-f]{16}$/;
const WS_PROTOCOL = 'file-storage-v1';

class WsError extends Error {
  readonly code: number;

  constructor(message: string, code = 400) {
    super(message);
    this.code = code;
  }
}

function toResult(promise: Promise<Response>): Promise<ApiResult> {
  return promise.then(
    response => ({ ok: true as const, response }),
    error => ({ ok: false as const, error }),
  );
}

function requestFor(
  method: string,
  path: string,
  origin: string,
  apiKey: string,
  body?: BodyInit | null,
  contentType?: string,
): Request {
  const headers = new Headers({ authorization: `Bearer ${apiKey}` });
  if (origin) headers.set('origin', origin);
  if (contentType) headers.set('content-type', contentType);
  const init = {
    method,
    headers,
    ...(body !== undefined ? { body, duplex: 'half' } : {}),
  } as RequestInit;
  return new Request(new URL(path, origin || 'http://localhost:8788'), init);
}

function routeContext(
  env: Env,
  apiKeyId: string,
  keyData: ApiKeyInfo,
  request: Request,
  params: Record<string, string> = {},
): Context {
  return {
    request,
    env,
    params,
    next: async () => new Response('Not found', { status: 404 }),
    data: { auth: { apiKeyId, keyData } },
    waitUntil: promise => { void promise.catch(err => console.error('Deferred upload cleanup failed', err)); },
  };
}

async function sendResponse(
  ws: WebSocket,
  response: Response,
  type: string,
  rid: unknown,
  beforeSend?: (payload: Record<string, unknown>) => void,
): Promise<Record<string, unknown>> {
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = await response.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    // Keep the HTTP status when a handler has no JSON body.
  }
  if (!response.ok || payload.success === false) {
    ws.send(JSON.stringify({
      t: 'error',
      error: typeof payload.error === 'string' ? payload.error : 'Request failed',
      code: response.status,
      rid,
    }));
    return payload;
  }
  beforeSend?.(payload);
  const result = { ...payload, t: type, rid };
  ws.send(JSON.stringify(result));
  return payload;
}

async function sendRateLimitError(
  ws: WebSocket,
  env: Env,
  limiter: 'upload' | 'part',
  apiKeyId: string,
  rid: unknown,
): Promise<boolean> {
  const result = await checkApiKeyRateLimit(env, limiter, apiKeyId);
  if (result.unavailable) {
    ws.send(JSON.stringify({ t: 'error', error: 'Rate limiter unavailable', code: 503, rid }));
    return false;
  }
  if (!result.allowed) {
    ws.send(JSON.stringify({ t: 'error', error: 'Rate limit exceeded', code: 429, rid }));
    return false;
  }
  return true;
}

function apiKeyFromProtocols(header: string | null): string | null {
  const protocols = (header || '').split(',').map(value => value.trim());
  if (!protocols.includes(WS_PROTOCOL)) return null;
  for (const protocol of protocols) {
    const match = /^bearer\.(fsk_[a-f0-9]{32})$/i.exec(protocol);
    if (match) return match[1];
  }
  return null;
}

function handleSocket(
  ws: WebSocket,
  env: Env,
  apiKey: string,
  initialKeyId: string,
  initialKeyData: ApiKeyInfo,
  origin: string,
): void {
  const cfg = getConfig(env);
  let apiKeyId = initialKeyId;
  let keyData = initialKeyData;
  let active: ActiveTransfer | null = null;
  let queue: Promise<void> = Promise.resolve();
  let socketClosed = false;
  let cleanupStarted = false;
  let pendingBytes = 0;
  const startedUploads = new Set<string>();

  const send = (value: Record<string, unknown>) => {
    try {
      ws.send(JSON.stringify(value));
    } catch {
      // The peer may have disconnected between a write and its response.
    }
  };

  const sendError = (err: unknown, rid: unknown) => {
    const message = err instanceof Error ? err.message : 'Internal error';
    const code = err instanceof WsError ? err.code : 500;
    if (!(err instanceof WsError)) console.error('ws error:', err);
    send({ t: 'error', error: message, code, rid });
  };

  const refreshAuth = async (): Promise<RequestAuth> => {
    const auth = await validateApiKey(env.API_KEYS_KV, `Bearer ${apiKey}`);
    if (!auth.valid || !auth.keyId || !auth.keyData) {
      throw new WsError('Invalid or missing API key', 401);
    }
    apiKeyId = auth.keyId;
    keyData = auth.keyData;
    return { apiKeyId, keyData };
  };

  const context = (request: Request, params: Record<string, string> = {}) =>
    routeContext(env, apiKeyId, keyData, request, params);

  const abortSession = async (uploadId: string): Promise<void> => {
    const request = requestFor('DELETE', `/api/upload/${encodeURIComponent(uploadId)}/abort`, origin, apiKey);
    const response = await abortUpload(context(request, { uploadId }));
    if (response.status < 500) startedUploads.delete(uploadId);
  };

  const dropActive = async (transfer = active): Promise<void> => {
    if (!transfer || transfer.aborting) return;
    transfer.aborting = true;
    if (active === transfer) active = null;
    transfer.chunks = undefined;
    if (transfer.writer) {
      try {
        await transfer.writer.abort('WebSocket transfer interrupted');
      } catch {
        // The body may already have failed or closed.
      }
    }
    if (transfer.result) await transfer.result;
    if (transfer.kind === 'part' && transfer.uploadId) {
      try {
        await abortSession(transfer.uploadId);
      } catch (err) {
        console.error('Failed to abort disconnected WebSocket upload', err);
      }
    }
  };

  const removeFile = async (id: string, deleteToken: string): Promise<Response> => {
    const headers = new Headers({ 'x-delete-token': deleteToken, authorization: `Bearer ${apiKey}`, origin });
    return deleteFile(context(new Request(
      new URL(`/api/files/${id}`, origin),
      { method: 'DELETE', headers },
    ), { id }));
  };

  const deleteSaved = async (saved: Record<string, unknown>): Promise<void> => {
    if (typeof saved.id !== 'string' || typeof saved.deleteToken !== 'string') return;
    try {
      const response = await removeFile(saved.id, saved.deleteToken);
      if (!response.ok) console.error('Failed to delete unreported WebSocket upload', response.status);
    } catch (err) {
      console.error('Failed to delete unreported WebSocket upload', err);
    }
  };

  const makeStartRequest = (msg: Message) => requestFor(
    'POST',
    '/api/upload/start',
    origin,
    apiKey,
    JSON.stringify({ filename: msg.filename, contentType: msg.contentType, size: msg.size }),
    'application/json',
  );

  const handleText = async (msg: Message): Promise<void> => {
    const rid = msg.rid;
    const op = msg.op;
    if (op === 'ping') {
      send({ t: 'pong' });
      return;
    }
    const auth = await refreshAuth();

    if (op === 'start') {
      if (!(await sendRateLimitError(ws, env, 'upload', auth.apiKeyId!, rid))) return;
      const response = await startUpload(context(makeStartRequest(msg)));
      // Record the upload before replying: a failed reply must still leave it for cleanup.
      await sendResponse(ws, response, 'started', rid, payload => {
        if (typeof payload.uploadId === 'string') startedUploads.add(payload.uploadId);
      });
      return;
    }

    if (op === 'part') {
      if (active) throw new WsError('Another transfer is in progress');
      const uploadId = typeof msg.uploadId === 'string' ? msg.uploadId : '';
      const partNumber = typeof msg.partNumber === 'number' ? String(msg.partNumber) : '';
      const length = msg.length;
      if (!Number.isSafeInteger(length) || (length as number) <= 0) {
        throw new WsError('Invalid length');
      }
      if (!(await sendRateLimitError(ws, env, 'part', auth.apiKeyId!, rid))) return;
      const prepared = await prepareMultipartPart(env, {
        uploadId,
        partNumber,
        apiKeyId: auth.apiKeyId,
        contentLengthHeader: String(length),
        hasBody: true,
        origin,
      });
      if (prepared instanceof Response) {
        await sendResponse(ws, prepared, 'part', rid);
        return;
      }

      const stream = new FixedLengthStream(length as number);
      const result = toResult(uploadPreparedPart(env, prepared, stream.readable, origin));
      active = {
        kind: 'part',
        rid,
        remaining: length as number,
        writer: stream.writable.getWriter(),
        result,
        partNumber: prepared.partNumber,
        uploadId,
      };
      return;
    }

    if (op === 'put') {
      if (active) throw new WsError('Another transfer is in progress');
      const length = msg.size;
      if (!Number.isSafeInteger(length) || (length as number) <= 0) throw new WsError('Invalid length');
      if ((length as number) > cfg.wsBufferedFileLimit) {
        throw new WsError('File too large for buffered WebSocket upload', 413);
      }
      if (typeof msg.filename !== 'string' || msg.filename.trim().length === 0) throw new WsError('Invalid filename');
      if (!(await sendRateLimitError(ws, env, 'upload', auth.apiKeyId!, rid))) return;
      active = {
        kind: 'put',
        rid,
        remaining: length as number,
        chunks: [],
        filename: msg.filename,
        contentType: typeof msg.contentType === 'string' && msg.contentType.trim()
          ? msg.contentType
          : 'application/octet-stream',
      };
      return;
    }

    if (op === 'complete') {
      const uploadId = typeof msg.uploadId === 'string' ? msg.uploadId : '';
      const request = requestFor(
        'POST',
        `/api/upload/${encodeURIComponent(uploadId)}/complete`,
        origin,
        apiKey,
        JSON.stringify({ parts: msg.parts }),
        'application/json',
      );
      const response = await completeUpload(context(request, { uploadId }));
      const result = await sendResponse(ws, response, 'done', rid);
      if (response.ok && result.success === true) startedUploads.delete(uploadId);
      return;
    }

    if (op === 'abort') {
      const uploadId = typeof msg.uploadId === 'string' ? msg.uploadId : '';
      const response = await abortUpload(context(
        requestFor('DELETE', `/api/upload/${encodeURIComponent(uploadId)}/abort`, origin, apiKey),
        { uploadId },
      ));
      const result = await sendResponse(ws, response, 'aborted', rid);
      if (response.ok) startedUploads.delete(uploadId);
      return;
    }

    if (op === 'delete') {
      const id = typeof msg.id === 'string' ? msg.id : '';
      if (!FILE_ID_PATTERN.test(id)) throw new WsError('Invalid file ID');
      const response = await removeFile(id, typeof msg.deleteToken === 'string' ? msg.deleteToken : '');
      await sendResponse(ws, response, 'deleted', rid);
      return;
    }

    throw new WsError('Unknown op');
  };

  const handleBinary = async (data: ArrayBuffer): Promise<void> => {
    const transfer = active;
    if (!transfer) return;
    if (data.byteLength === 0 || data.byteLength > MAX_FRAME_BYTES || data.byteLength > transfer.remaining) {
      await dropActive(transfer);
      throw Object.assign(new WsError('Invalid frame size'), { rid: transfer.rid });
    }

    try {
      const chunk = new Uint8Array(data);
      if (transfer.kind === 'part') {
        await transfer.writer!.write(chunk);
      } else {
        transfer.chunks!.push(chunk);
      }
    } catch (err) {
      await dropActive(transfer);
      const reason = err instanceof Error ? err.message : 'Transfer failed';
      throw Object.assign(new WsError(reason, 500), { rid: transfer.rid });
    }
    if (transfer.aborting || active !== transfer) return;

    transfer.remaining -= data.byteLength;
    send({ t: 'ack', n: data.byteLength });
    if (transfer.remaining > 0) return;
    active = null;

    if (transfer.kind === 'part') {
      try {
        await transfer.writer!.close();
      } catch {
        // The response promise below carries any R2 body failure.
      }
      const result = await transfer.result!;
      if (!result.ok) {
        const message = result.error instanceof Error ? result.error.message : 'Transfer failed';
        throw Object.assign(new WsError(message, 500), { rid: transfer.rid });
      }
      await sendResponse(ws, result.response, 'part', transfer.rid);
      return;
    }

    const fileParts = transfer.chunks!.map(chunk => new Uint8Array(chunk).buffer);
    const file = new File(fileParts, transfer.filename!, { type: transfer.contentType });
    const form = new FormData();
    form.append('file', file);
    const request = requestFor('POST', '/api/upload', origin, apiKey, form);
    const response = await uploadSmall(context(request));
    let saved: Record<string, unknown> | undefined;
    try {
      await sendResponse(ws, response, 'done', transfer.rid, payload => {
        saved = payload;
        if (socketClosed) throw new WsError('WebSocket closed before the upload was reported');
      });
    } catch (err) {
      // The client never saw this file and will retry over HTTP, so do not leave a copy behind.
      if (saved) await deleteSaved(saved);
      throw err;
    }
  };

  const cleanup = () => {
    if (cleanupStarted) return;
    cleanupStarted = true;
    socketClosed = true;
    void (async () => {
      await dropActive();
      // Let any start operation already in the event queue record its id.
      await queue.catch(() => undefined);
      for (const uploadId of [...startedUploads]) {
        try {
          await abortSession(uploadId);
        } catch (err) {
          console.error('Failed to abort disconnected upload session', err);
        }
      }
      startedUploads.clear();
    })();
  };

  ws.addEventListener('message', (event: MessageEvent) => {
    if (socketClosed) return;
    const data = event.data;
    const bytes = typeof data === 'string' ? data.length : data instanceof ArrayBuffer ? data.byteLength : 0;
    if (pendingBytes + bytes > MAX_PENDING_BYTES) {
      ws.close(1009, 'too much unacknowledged data');
      cleanup();
      return;
    }
    pendingBytes += bytes;
    queue = queue
      .then(async () => {
        if (socketClosed) return;
        if (typeof data === 'string') {
          let msg: Message;
          try {
            const parsed: unknown = JSON.parse(data);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
            msg = parsed as Message;
          } catch {
            throw new WsError('Invalid JSON');
          }
          try {
            await handleText(msg);
          } catch (err) {
            throw Object.assign(err instanceof Error ? err : new Error('error'), { rid: msg.rid });
          }
        } else if (data instanceof ArrayBuffer) {
          await handleBinary(data);
        } else {
          throw new WsError('Invalid frame data');
        }
      })
      .catch(err => sendError(err, (err as { rid?: unknown }).rid))
      .finally(() => { pendingBytes -= bytes; });
  });
  ws.addEventListener('close', cleanup);
  ws.addEventListener('error', cleanup);
}

export const onRequestGet = async (context: Context): Promise<Response> => {
  const origin = context.request.headers.get('origin');
  if (context.request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
    return errorResponse('Expected WebSocket', 426, origin, context.env);
  }
  if (!origin || !getConfig(context.env).corsOrigins.includes(origin)) {
    return errorResponse('Forbidden origin', 403, origin, context.env);
  }
  const apiKey = apiKeyFromProtocols(context.request.headers.get('sec-websocket-protocol'));
  if (!apiKey) return errorResponse('Invalid or missing API key', 401, origin, context.env);

  let auth: Awaited<ReturnType<typeof validateApiKey>>;
  try {
    auth = await validateApiKey(context.env.API_KEYS_KV, `Bearer ${apiKey}`);
  } catch (err) {
    console.error('WebSocket API key lookup failed', err);
    return errorResponse('Authentication unavailable', 503, origin, context.env);
  }
  if (!auth.valid || !auth.keyId || !auth.keyData) {
    return errorResponse('Invalid or missing API key', 401, origin, context.env);
  }

  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
  server.accept();
  handleSocket(server, context.env, apiKey, auth.keyId, auth.keyData, origin);
  return new Response(null, {
    status: 101,
    webSocket: client,
    headers: { 'Sec-WebSocket-Protocol': WS_PROTOCOL },
  });
};
