import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { RateLimiter } from '../src/index.ts';
import { checkWindow } from '../src/window.ts';
import { checkDurableRateLimit } from '../src/client.ts';
import { createNamespace, createStorage } from './fixture.mjs';

test('fixed window charges up to max and resets exactly at resetAt', () => {
  const first = checkWindow(undefined, 100, 2, 60);
  assert.deepEqual(first, { count: 1, allowed: true, remaining: 1, resetAt: 160 });
  const last = checkWindow(first, 159, 2, 60);
  assert.deepEqual(last, { count: 2, allowed: true, remaining: 0, resetAt: 160 });
  assert.deepEqual(checkWindow(last, 159, 2, 60), { ...last, allowed: false });
  assert.deepEqual(checkWindow(last, 160, 2, 60), {
    count: 1, allowed: true, remaining: 1, resetAt: 220,
  });
  assert.equal(checkWindow(last, 999, 1, 60).resetAt, 1059);
});

const post = body => new Request('https://rate-limiter.internal/check', { method: 'POST', body });

test('only the DO accepts checks and invalid requests do not consume quota', async () => {
  const limiter = new RateLimiter({ storage: createStorage() });
  const valid = JSON.stringify({ max: 1, windowSec: 60 });
  assert.equal((await worker.fetch(post(valid))).status, 404);
  assert.equal((await limiter.fetch(new Request('https://rate-limiter.internal/'))).status, 405);
  for (const body of ['{', 'null', '[]', '{}', '42', '{"max":1}', '{"windowSec":60}']) {
    assert.equal((await limiter.fetch(post(body))).status, 400);
  }
  for (const key of ['max', 'windowSec']) {
    for (const value of [0, -1, 1.25, true, '1', null, Number.MAX_SAFE_INTEGER + 1]) {
      const body = JSON.stringify({ max: 1, windowSec: 60, [key]: value });
      assert.equal((await limiter.fetch(post(body))).status, 400);
    }
  }
  assert.equal((await (await limiter.fetch(post(valid))).json()).allowed, true);
});

test('SQLite window survives object recreation and expires without extending on rejection', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  const storage = createStorage();
  async function check() {
    const limiter = new RateLimiter({ storage });
    const response = await limiter.fetch(post('{"max":1,"windowSec":60}'));
    return response.json();
  }
  assert.deepEqual(await check(), { allowed: true, remaining: 0, resetAt: 160 });
  t.mock.timers.tick(59999);
  assert.deepEqual(await check(), { allowed: false, remaining: 0, resetAt: 160 });
  t.mock.timers.tick(1);
  assert.deepEqual(await check(), { allowed: true, remaining: 0, resetAt: 220 });
});

test('concurrent requests share one quota per name', async () => {
  const namespace = createNamespace();
  const check = key => checkDurableRateLimit(namespace, key, 3, 60);
  const results = await Promise.all(Array.from({ length: 20 }, () => check('a')));
  assert.equal(results.filter(r => r.allowed).length, 3);
  assert.equal(results.filter(r => !r.allowed && !r.unavailable).length, 17);
  assert.equal((await check('b')).remaining, 2);
});

test('non-OK and malformed DO responses cannot authorize a request', async () => {
  for (const response of [
    new Response(null, { status: 503 }),
    new Response('invalid JSON'),
    Response.json({ allowed: true }),
    Response.json({ allowed: 'false', remaining: 0, resetAt: 1 }),
    Response.json({ allowed: true, remaining: -1, resetAt: 1 }),
  ]) {
    const namespace = { idFromName: key => key, get: () => ({ fetch: async () => response }) };
    const result = await checkDurableRateLimit(namespace, 'a', 1, 60);
    assert.equal(result.allowed, false);
    assert.equal(result.unavailable, true);
  }
});

test('a failed SQLite write is unavailable, never an uncounted success', async () => {
  const storage = createStorage();
  const limiter = new RateLimiter({ storage });
  const exec = storage.sql.exec;
  let writes = 0;
  storage.sql.exec = (query, ...bindings) => {
    if (query.startsWith('INSERT')) {
      writes++;
      throw new Error('SQLite write failed');
    }
    return exec(query, ...bindings);
  };
  const namespace = {
    idFromName: name => name,
    get: () => ({ fetch: (url, init) => limiter.fetch(new Request(url, init)) }),
  };
  const result = await checkDurableRateLimit(namespace, 'a', 1, 60);
  assert.equal(writes, 1);
  assert.equal(result.allowed, false);
  assert.equal(result.unavailable, true);
});

test('the two Pages apps have independent CDN quotas for the same IP', async () => {
  await import('./pages-imports.mjs');
  const files = await import('../../file-storage/src/protection/rate-limiter.ts');
  const images = await import('../../image-protect/src/protection/rate-limiter.ts');
  const env = { RATE_LIMITER_DO: createNamespace() };
  const key = 'cdn:127.0.0.1';
  assert.equal((await files.checkRateLimit(env, key, 1, 60, 'cdn')).allowed, true);
  assert.equal((await images.checkRateLimit(env, key, 1, 60)).allowed, true);
  assert.equal((await files.checkRateLimit(env, key, 1, 60, 'cdn')).allowed, false);
  assert.equal((await images.checkRateLimit(env, key, 1, 60)).allowed, false);
});
