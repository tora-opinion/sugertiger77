import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';

const { onRequestPost: start } = await import('../functions/api/upload/start.ts');
const { onRequestPut } = await import('../functions/api/upload/[uploadId]/part/[partNumber].ts');
const { onRequest } = await import('../functions/_middleware.ts');
const { getConfig } = await import('../src/config.ts');
const { checkRateLimit } = await import('../src/protection/rate-limiter.ts');

test('file-storage admits only one parallel request at max=1', async () => {
  const { env } = fixture();
  const check = () => checkRateLimit(env, 'part:a', 1, 60, 'part');
  const results = await Promise.all([check(), check()]);
  assert.deepEqual(results.map(r => r.allowed).sort(), [false, true]);
});

async function started(size) {
  const f = fixture();
  const res = await start(f.context('POST', JSON.stringify({ filename: 'sample', size })));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).partSize, 8);
  function put(n, bytes, declared = bytes) {
    const ctx = f.context('PUT', new Uint8Array(bytes), { 'content-length': String(declared) });
    ctx.params.partNumber = String(n);
    return onRequestPut(ctx);
  }
  return { ...f, put };
}

test('six parallel PUTs and a retry keep one byte record per part', async () => {
  const { kv, put, env } = await started(43);
  env.PART_SIZE = '10'; // keep the layout returned at start
  const responses = await Promise.all([6, 2, 3, 5, 1, 4].map(n => put(n, n === 6 ? 3 : 8)));
  for (const res of responses) assert.equal(res.status, 200);
  assert.equal((await put(2, 8)).status, 200);
  const records = [...kv.values].filter(([k]) => k.startsWith('part:test-upload:'));
  assert.equal(records.length, 6);
  assert.equal(records.reduce((sum, [, value]) => sum + JSON.parse(value).size, 0), 43);
  assert.deepEqual(await kv.get('part:test-upload:6', 'json'), { size: 3, endOffset: 43 });
});

test('part bodies are streamed to R2 with the server-defined content length', async () => {
  const { put, uploadCalls } = await started(8);
  assert.equal((await put(1, 8)).status, 200);
  assert.deepEqual(uploadCalls, [{ streaming: true, knownLength: 8, contentLength: undefined }]);
});

for (const [name, size, n, bytes, max, header] of [
  ['one byte above partSize', 20, 1, 9],
  ['last part exceeds declared total', 11, 2, 4],
  ['extra part', 16, 3, 1],
  ['MAX_FILE_SIZE lowered after start', 16, 2, 8, '15'],
  ['body longer than Content-Length', 11, 2, 4, undefined, 3],
]) {
  test(name + ' is rejected before R2 and aborts the upload', async () => {
    const { env, put, upload, writes } = await started(size);
    if (max) env.MAX_FILE_SIZE = max;
    if (n > 1) assert.equal((await put(1, 8)).status, 200);
    const before = writes.length;
    assert.equal((await put(n, bytes, header)).status, 413);
    assert.equal(upload.aborts, 1);
    assert.equal((await put(1, 8)).status, 413);
    assert.equal(writes.length, before);
  });
}

test('short nonfinal part can be corrected', async () => {
  const { put, writes } = await started(11);
  assert.equal((await put(1, 7)).status, 400);
  assert.equal(writes.length, 0);
  assert.equal((await put(1, 8)).status, 200);
});

async function requestResponse(env, path, method = 'PUT', id = 'a') {
  const token = 'fsk_' + id.repeat(32);
  await env.API_KEYS_KV.put('apikey:' + token, JSON.stringify({ id }));
  const ctx = {
    env, data: {},
    request: new Request(new URL(path, 'http://localhost/api/upload/'), {
      method, headers: { authorization: 'Bearer ' + token },
    }),
    next: () => onRequest[index++]?.(ctx) ?? new Response('ok'),
  };
  let index = 0;
  return ctx.next();
}

async function request(...args) {
  return (await requestResponse(...args)).status;
}

test('part DO limit is per API key across uploads and applies only to PUT part', async () => {
  const { env } = fixture();
  assert.deepEqual(getConfig(env).rateLimits.part, { max: 12_000, windowSec: 60 });
  env.RATE_LIMIT_PART = '1';
  assert.equal(await request(env, 'x/part/1'), 200);
  assert.equal(await request(env, 'y/part/2'), 429);
  assert.equal(await request(env, 'y/part/2', 'PUT', 'b'), 200);
  assert.equal(await request(env, 'x/part/1', 'OPTIONS'), 200);
  assert.equal(await request(env, 'x/complete', 'POST'), 200);
  assert.equal(await request(env, 'x/other/1'), 200);
});

test('part binding receives the authenticated API key id', async () => {
  const { env } = fixture();
  const calls = [];
  env.RATE_LIMITER_PART = { async limit(arg) { calls.push(arg); return { success: false }; } };
  assert.equal(await request(env, 'x/part/1'), 429);
  assert.deepEqual(calls, [{ key: 'part:a' }]);
});

test('missing DO denies part, upload, and CDN with 503', async () => {
  const { env } = fixture();
  delete env.RATE_LIMITER_DO;
  const result = await checkRateLimit(env, 'part:a', 1, 60, 'part');
  assert.equal(result.allowed, false);
  assert.equal(result.unavailable, true);
  for (const [path, method] of [['x/part/1', 'PUT'], ['start', 'POST'], ['/0123456789abcdef/raw', 'GET']]) {
    const response = await requestResponse(env, path, method);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, 'Rate limiter unavailable');
  }
});

test('CDN denies DO failures and never retries a failed native check via DO', async () => {
  const { env } = fixture();
  const path = '/0123456789abcdef';
  env.RATE_LIMITER_CDN = { async limit() { throw new Error('native unavailable'); } };
  assert.equal(await request(env, path, 'GET'), 503);
  delete env.RATE_LIMITER_CDN;
  env.RATE_LIMITER_DO.get = () => ({ async fetch() { throw new Error('DO unavailable'); } });
  assert.equal(await request(env, path, 'GET'), 503);
});

test('audit 6: part replay returns the R2 etag even when the KV record write is throttled', async () => {
  const { kv, put, writes } = await started(8);
  assert.equal((await put(1, 8)).status, 200);
  const read = kv.get.bind(kv);
  kv.get = (key, type) => key.startsWith('part:') ? null : read(key, type);
  kv.put = async () => { throw Error('KV write rate exceeded'); };
  const retry = await put(1, 8);
  assert.equal(writes.length, 2);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { partNumber: 1, etag: 'etag-1' });
});

test('audit 7: decreasing PART_SIZE keeps the layout returned by start', async () => {
  const { env, put, upload, writes } = await started(13);
  env.PART_SIZE = '4';
  assert.equal((await put(1, 8)).status, 200);
  assert.equal((await put(2, 5)).status, 200);
  assert.equal(upload.aborts, 0);
  assert.deepEqual(writes, [[1, 8], [2, 5]]);
});
