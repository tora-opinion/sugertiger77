import '../../rate-limiter/tests/pages-imports.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';

const NativeResponse = globalThis.Response;
globalThis.Response = function TestResponse(body, init = {}) {
  if (init.status === 101) {
    return { status: 101, headers: new Headers(init.headers), webSocket: init.webSocket };
  }
  return new NativeResponse(body, init);
};
globalThis.Response.prototype = NativeResponse.prototype;

class FakeWebSocket {
  listeners = new Map();
  sent = [];
  readyState = 1;
  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }
  accept() { this.accepted = true; }
  send(data) {
    this.sent.push(data);
    this.peer?.emit('message', { data });
  }
  close(code, reason) {
    this.readyState = 3;
    this.emit('close', { code, reason });
    this.peer?.emit('close', { code, reason });
  }
  emit(type, event) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

const pairs = [];
globalThis.WebSocketPair = class {
  constructor() {
    const client = new FakeWebSocket();
    const server = new FakeWebSocket();
    client.peer = server;
    server.peer = client;
    this.client = client;
    this.server = server;
    pairs.push(this);
  }
};

const { onRequestGet } = await import('../functions/api/ws.ts');
const { onRequest: middleware } = await import('../functions/_middleware.ts');
const { onRequestPost: startHttp } = await import('../functions/api/upload/start.ts');
const { onRequestPut: putHttp } = await import('../functions/api/upload/[uploadId]/part/[partNumber].ts');
const key = `fsk_${'a'.repeat(32)}`;

function requestContext(env, protocol = `file-storage-v1, bearer.${key}`, origin = 'http://localhost:8788') {
  return {
    env,
    request: new Request('http://localhost:8788/api/ws', {
      headers: {
        upgrade: 'websocket',
        origin,
        ...(protocol ? { 'sec-websocket-protocol': protocol } : {}),
      },
    }),
    params: {},
    data: {},
    next: async () => new NativeResponse('ok'),
  };
}

async function connect(env, protocol, origin) {
  await env.API_KEYS_KV.put(`apikey:${key}`, JSON.stringify({ id: 'owner' }));
  env.RATE_LIMITER_UPLOAD ??= { async limit() { return { success: true }; } };
  env.RATE_LIMITER_PART ??= { async limit() { return { success: true }; } };
  const context = requestContext(env, protocol, origin);
  let index = 0;
  context.next = () => middleware[index++]?.(context) ?? onRequestGet(context);
  const response = await context.next();
  if (response.status === 101) {
    return { response, pair: pairs.at(-1) };
  }
  return { response, pair: null };
}

async function waitFor(pair, predicate) {
  for (let i = 0; i < 100; i += 1) {
    const message = pair.server.sent
      .filter(value => typeof value === 'string')
      .map(value => JSON.parse(value))
      .find(predicate);
    if (message) return message;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail(`Timed out waiting for WebSocket message: ${JSON.stringify(pair.server.sent)}`);
}

function send(pair, value) {
  pair.client.send(typeof value === 'string' ? value : JSON.stringify(value));
}

test('WebSocket rejects missing or invalid credentials and untrusted Origin before upgrade', async () => {
  pairs.length = 0;
  const { env } = fixture();
  const missing = await connect(env, '', 'http://localhost:8788');
  assert.equal(missing.response.status, 401);
  const invalid = await connect(env, `file-storage-v1, bearer.fsk_${'b'.repeat(32)}`);
  assert.equal(invalid.response.status, 401);
  const forbidden = await connect(env, `file-storage-v1, bearer.${key}`, 'https://evil.test');
  assert.equal(forbidden.response.status, 403);
  assert.equal(pairs.length, 0);
});

test('WebSocket authorization is checked before accepting a connection', async () => {
  pairs.length = 0;
  const { env } = fixture();
  const { response, pair } = await connect(env, `file-storage-v1, bearer.${key}`);
  assert.equal(response.status, 101);
  assert.equal(response.headers.get('sec-websocket-protocol'), 'file-storage-v1');
  assert.ok(pair.server.accepted);
  send(pair, { op: 'ping' });
  assert.deepEqual(await waitFor(pair, message => message.t === 'pong'), { t: 'pong' });
});

test('WebSocket start and part use the HTTP size, owner, and per-key limiter checks', async () => {
  pairs.length = 0;
  const { env, kv, upload, writes } = fixture();
  const calls = [];
  env.RATE_LIMITER_UPLOAD = { async limit(input) { calls.push(['upload', input.key]); return { success: true }; } };
  env.RATE_LIMITER_PART = { async limit(input) { calls.push(['part', input.key]); return { success: true }; } };
  const { pair } = await connect(env, `file-storage-v1, bearer.${key}`);

  send(pair, { op: 'start', rid: 1, filename: 'sample.bin', size: 8 });
  const started = await waitFor(pair, message => message.t === 'started');
  assert.equal(started.partSize, 8);
  assert.deepEqual(calls, [['upload', 'upload:owner']]);

  const state = await kv.get(`upload:${started.uploadId}`, 'json');
  await kv.put(`upload:${started.uploadId}`, JSON.stringify({ ...state, apiKeyId: 'someone-else' }));
  send(pair, { op: 'part', rid: 2, uploadId: started.uploadId, partNumber: 1, length: 8 });
  const denied = await waitFor(pair, message => message.t === 'error' && message.rid === 2);
  assert.equal(denied.code, 403);
  assert.deepEqual(calls, [['upload', 'upload:owner'], ['part', 'part:owner']]);
  assert.equal(writes.length, 0);
  assert.equal(upload.aborts, 0);
});

test('WebSocket rejects a part when its per-key rate limit is exhausted', async () => {
  pairs.length = 0;
  const { env, upload, writes } = fixture();
  const calls = [];
  env.FILE_BUCKET.put = async () => ({ uploaded: new Date(), etag: 'claim-etag' });
  env.FILE_BUCKET.delete = async () => undefined;
  env.RATE_LIMITER_PART = { async limit(input) { calls.push(input.key); return { success: false }; } };
  const { pair } = await connect(env, `file-storage-v1, bearer.${key}`);
  send(pair, { op: 'start', rid: 1, filename: 'limited.bin', size: 8 });
  const started = await waitFor(pair, message => message.t === 'started');

  send(pair, { op: 'part', rid: 2, uploadId: started.uploadId, partNumber: 1, length: 8 });
  const limited = await waitFor(pair, message => message.t === 'error' && message.rid === 2);
  assert.equal(limited.code, 429);
  assert.deepEqual(calls, ['part:owner']);
  assert.equal(writes.length, 0);

  send(pair, { op: 'abort', rid: 3, uploadId: started.uploadId });
  await waitFor(pair, message => message.t === 'aborted' && message.rid === 3);
  assert.equal(upload.aborts, 1);
});

test('WebSocket part streams through the shared HTTP part writer', async () => {
  pairs.length = 0;
  const { env, writes } = fixture();
  const { pair } = await connect(env, `file-storage-v1, bearer.${key}`);
  send(pair, { op: 'start', rid: 1, filename: 'streamed.bin', size: 8 });
  const started = await waitFor(pair, message => message.t === 'started');

  send(pair, { op: 'part', rid: 2, uploadId: started.uploadId, partNumber: 1, length: 8 });
  pair.client.send(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer);
  const part = await waitFor(pair, message => message.t === 'part' && message.rid === 2);

  assert.equal(part.partNumber, 1);
  assert.equal(typeof part.etag, 'string');
  assert.deepEqual(writes, [[1, 8]]);
});

test('WebSocket rejects oversized part declarations before writing to R2', async () => {
  pairs.length = 0;
  const { env, upload } = fixture();
  const { pair } = await connect(env, `file-storage-v1, bearer.${key}`);
  send(pair, { op: 'start', rid: 1, filename: 'sample.bin', size: 8 });
  const started = await waitFor(pair, message => message.t === 'started');

  send(pair, { op: 'part', rid: 2, uploadId: started.uploadId, partNumber: 1, length: 9 });
  const rejected = await waitFor(pair, message => message.t === 'error' && message.rid === 2);
  assert.equal(rejected.code, 413);
  assert.equal(upload.aborts, 1);
});

test('WebSocket bounds buffered direct uploads to the safe small-file window', async () => {
  pairs.length = 0;
  const { env, writes } = fixture();
  const { pair } = await connect(env, `file-storage-v1, bearer.${key}`);
  send(pair, {
    op: 'put',
    rid: 1,
    filename: 'too-large-for-buffer.bin',
    size: 2 * 1024 * 1024 + 1,
  });
  const rejected = await waitFor(pair, message => message.t === 'error' && message.rid === 1);
  assert.equal(rejected.code, 413);
  assert.equal(writes.length, 0);
});

test('disconnect aborts an incomplete R2 part; a new connection can fall back to HTTP', async () => {
  pairs.length = 0;
  const { env, upload, writes, context } = fixture();
  const r2Records = new Map();
  env.FILE_BUCKET.head = async key => r2Records.get(key) ?? null;
  env.FILE_BUCKET.put = async (key, value, options = {}) => {
    const previous = r2Records.get(key);
    if (options.onlyIf instanceof Headers && previous) return null;
    if (options.onlyIf?.etagMatches && previous?.etag !== options.onlyIf.etagMatches) return null;
    const record = { uploaded: new Date(), etag: String(value), customMetadata: options.customMetadata };
    r2Records.set(key, record);
    return record;
  };
  env.FILE_BUCKET.delete = async key => r2Records.delete(key);
  const { pair } = await connect(env, `file-storage-v1, bearer.${key}`);
  send(pair, { op: 'start', rid: 1, filename: 'sample.bin', size: 8 });
  const started = await waitFor(pair, message => message.t === 'started');
  send(pair, { op: 'part', rid: 2, uploadId: started.uploadId, partNumber: 1, length: 8 });
  await new Promise(resolve => setImmediate(resolve));
  pair.client.send(new Uint8Array([1, 2, 3, 4]).buffer);
  await new Promise(resolve => setImmediate(resolve));
  pair.client.close(1006, 'network cut');

  for (let i = 0; i < 100 && upload.aborts === 0; i += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(upload.aborts, 1);
  assert.equal(writes.length, 0);

  const reconnect = await connect(env, `file-storage-v1, bearer.${key}`);
  send(reconnect.pair, { op: 'ping' });
  assert.deepEqual(await waitFor(reconnect.pair, message => message.t === 'pong'), { t: 'pong' });

  const httpStart = await startHttp(context('POST', JSON.stringify({ filename: 'fallback.bin', size: 8 })));
  assert.equal(httpStart.status, 200);
  const httpStarted = await httpStart.json();
  const partContext = context('PUT', new Uint8Array(8), { 'content-length': '8' });
  partContext.params.partNumber = '1';
  assert.equal((await putHttp(partContext)).status, 200);
});

test('a failed start reply still aborts the new R2 upload on disconnect', async () => {
  pairs.length = 0;
  const { env, upload } = fixture();
  env.FILE_BUCKET.put = async () => ({ uploaded: new Date(), etag: 'claim-etag' });
  env.FILE_BUCKET.delete = async () => undefined;
  const { pair } = await connect(env, `file-storage-v1, bearer.${key}`);
  pair.server.send = () => { throw new Error('peer is gone'); };
  send(pair, { op: 'start', rid: 1, filename: 'lost.bin', size: 8 });
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
  pair.client.close(1006, 'network cut');
  for (let i = 0; i < 100 && upload.aborts === 0; i += 1) await new Promise(resolve => setImmediate(resolve));
  assert.equal(upload.aborts, 1);
});

test('a small file saved after the socket closed is deleted again', async () => {
  pairs.length = 0;
  const { env } = fixture();
  const objects = new Map();
  let closeDuringPut;
  env.FILE_BUCKET.put = async (id, _body, options = {}) => {
    objects.set(id, { customMetadata: options.customMetadata, etag: 'e', uploaded: new Date() });
    closeDuringPut?.();
    return objects.get(id);
  };
  env.FILE_BUCKET.head = async id => objects.get(id) ?? null;
  env.FILE_BUCKET.get = async id => objects.get(id) ?? null;
  env.FILE_BUCKET.delete = async id => { objects.delete(id); };
  const { pair } = await connect(env, `file-storage-v1, bearer.${key}`);
  let saves = 0;
  closeDuringPut = () => { saves += 1; pair.client.close(1006, 'network cut'); };
  send(pair, { op: 'put', rid: 1, filename: 'small.txt', contentType: 'text/plain', size: 4 });
  pair.client.send(new Uint8Array([1, 2, 3, 4]).buffer);
  for (let i = 0; i < 200 && (saves === 0 || objects.size > 0); i += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(saves, 1);
  assert.equal(objects.size, 0);
});

test('unacknowledged frames beyond the pending limit close the socket', async () => {
  pairs.length = 0;
  const { env } = fixture();
  const { pair } = await connect(env, `file-storage-v1, bearer.${key}`);
  let closed;
  pair.client.addEventListener('close', event => { closed = event.code; });
  const frame = new Uint8Array(2 * 1024 * 1024).buffer;
  for (let i = 0; i < 4; i += 1) pair.client.send(frame);
  assert.equal(closed, undefined);
  pair.client.send(frame);
  assert.equal(closed, 1009);
});
