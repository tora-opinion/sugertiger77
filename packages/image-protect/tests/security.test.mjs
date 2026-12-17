import test from 'node:test';
import assert from 'node:assert/strict';
import { readBodyWithinLimit } from '../src/utils/body.ts';
import {
  detectImageContentType,
  isAllowedImageUpload,
} from '../src/protection/image-validation.ts';
import { generateSignedUrl, validateSignedUrl } from '../src/protection/signed-url.ts';
import '../../rate-limiter/tests/pages-imports.mjs';
import { createNamespace } from '../../rate-limiter/tests/fixture.mjs';
import { getConfig, config } from '../src/config.ts';
import { parseAdminAuthBody } from '../src/utils/auth-body.ts';

const { checkRateLimit } = await import('../src/protection/rate-limiter.ts');
const { onRequest } = await import('../functions/_middleware.ts');

test('image-protect admits only one parallel request at max=1', async () => {
  const env = { RATE_LIMITER_DO: createNamespace() };
  const check = () => checkRateLimit(env, 'upload:127.0.0.1', 1, 60);
  const results = await Promise.all([check(), check()]);
  assert.deepEqual(results.map(r => r.allowed).sort(), [false, true]);
});

test('image type detection checks file signatures and declared type', () => {
  const cases = [
    [[0xff, 0xd8, 0xff, 0x00], 'image/jpeg'],
    [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'image/png'],
    [[0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 'image/gif'],
    [[0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50], 'image/webp'],
  ];

  for (const [signature, contentType] of cases) {
    const bytes = new Uint8Array(signature);
    assert.equal(detectImageContentType(bytes), contentType);
    assert.equal(isAllowedImageUpload(contentType, bytes, [contentType]), true);
    const mismatchedType = contentType === 'image/png' ? 'image/jpeg' : 'image/png';
    assert.equal(isAllowedImageUpload(mismatchedType, bytes, [mismatchedType]), false);
  }

  assert.equal(detectImageContentType(new TextEncoder().encode('<html>')), null);
});

test('bounded body reader accepts the limit and rejects larger input', async () => {
  const accepted = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2]));
      controller.enqueue(new Uint8Array([3]));
      controller.close();
    },
  });
  assert.deepEqual(await readBodyWithinLimit(accepted, 3), new Uint8Array([1, 2, 3]));

  const rejected = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3, 4]));
    },
  });
  assert.equal(await readBodyWithinLimit(rejected, 3), null);
});

test('signed image URL is bound to the requested image ID', async () => {
  const signedUrl = await generateSignedUrl(
    'https://images.example.test',
    '0123456789abcdef',
    'test-secret',
    3600,
  );
  const validRequest = new Request(signedUrl);
  assert.equal(
    (await validateSignedUrl(validRequest, 'test-secret', '0123456789abcdef')).valid,
    true,
  );

  const alteredUrl = new URL(signedUrl);
  alteredUrl.pathname = '/api/image/fedcba9876543210';
  assert.equal(
    (await validateSignedUrl(new Request(alteredUrl), 'test-secret', 'fedcba9876543210')).valid,
    false,
  );
});

async function upload(env) {
  let index = 0;
  const context = {
    env,
    request: new Request('http://localhost/api/upload', {
      method: 'POST',
      headers: { 'user-agent': 'Mozilla/5.0', 'cf-connecting-ip': '127.0.0.1' },
    }),
    next: () => onRequest[index++]?.(context) ?? new Response('ok'),
  };
  return context.next();
}

test('upload delegates to a per-IP DO and returns 429 only for quota exhaustion', async () => {
  const namespace = createNamespace();
  const env = { RATE_LIMITER_DO: namespace, RATE_LIMIT_UPLOAD: '1' };
  const names = [];
  namespace.idFromName = name => { names.push(name); return name; };
  assert.equal((await upload(env)).status, 200);
  assert.equal((await upload(env)).status, 429);
  assert.deepEqual(names, ['image-protect:upload:127.0.0.1', 'image-protect:upload:127.0.0.1']);
});

test('missing or failed DO denies requests with 503', async () => {
  const namespace = createNamespace();
  namespace.get = () => ({ async fetch() { throw new Error('DO unavailable'); } });
  for (const env of [{}, { RATE_LIMITER_DO: namespace }]) {
    const result = await checkRateLimit(env, 'upload:127.0.0.1', 10, 60);
    assert.equal(result.allowed, false);
    assert.equal(result.unavailable, true);
    const response = await upload(env);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, 'Rate limiter unavailable');
  }
});

test('auth body parser rejects JSON without an object string password', () => {
  const invalidBodies = [
    null,
    [],
    'password',
    {},
    { password: null },
    { password: 1 },
    { password: '' },
  ];

  for (const body of invalidBodies) {
    assert.equal(parseAdminAuthBody(JSON.stringify(body)), null);
  }

  assert.equal(parseAdminAuthBody('not json'), null);
  assert.deepEqual(parseAdminAuthBody('{"password":"secret"}'), {
    password: 'secret',
  });
});

test('configuration rejects unsafe limits and normalizes allowed types', () => {
  const safe = getConfig({
    MAX_FILE_SIZE: '-1',
    RATE_LIMIT_UPLOAD: 'Infinity',
    SIGNED_URL_EXPIRY: '999999999',
    ALLOWED_TYPES: ' image/png, image/jpeg, ,image/png ',
  });
  assert.equal(safe.maxFileSize, config.maxFileSize);
  assert.equal(safe.rateLimits.upload.max, config.rateLimits.upload.max);
  assert.equal(safe.signedUrlExpiry, config.signedUrlExpiry);
  assert.deepEqual(safe.allowedTypes, ['image/png', 'image/jpeg']);
});
