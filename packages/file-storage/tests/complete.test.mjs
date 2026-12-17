import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';

const { onRequestPost: start } = await import('../functions/api/upload/start.ts');
const { onRequestPost: complete } = await import('../functions/api/upload/[uploadId]/complete.ts');
const { onRequestDelete: abort } = await import('../functions/api/upload/[uploadId]/abort.ts');
const { onRequestPut: put } = await import('../functions/api/upload/[uploadId]/part/[partNumber].ts');

async function setup() {
  const f = fixture();
  const { bucket, upload, context, kv } = f;
  const res = await start(context('POST', JSON.stringify({ filename: 'sample', size: 8 })));
  assert.equal(res.status, 200);
  const state = await kv.get('upload:test-upload', 'json');
  upload.completes = 0;
  upload.complete = async () => {
    upload.completes++;
    if (bucket.object) throw Error('No such upload');
    bucket.object = { size: bucket.bytes ?? 8, customMetadata: bucket.metadata };
    return bucket.object;
  };
  bucket.head = async () => bucket.object ?? null;
  bucket.deletes = 0;
  bucket.delete = async () => { bucket.deletes++; bucket.object = null; };
  function finish(owner = 'owner') {
    const ctx = context('POST', JSON.stringify({ parts: [{ partNumber: 1, etag: 'etag-1' }] }));
    ctx.data.auth.apiKeyId = owner;
    return complete(ctx);
  }
  return { ...f, state, finish, cancel: () => abort(context('DELETE')) };
}

test('retry returns the same id, URL and token without a second R2 complete', async () => {
  const { finish, state, env, kv, upload } = await setup();
  const first = await finish();
  assert.equal(first.status, 200);
  const result = await first.json();
  assert.deepEqual(result, {
    success: true, id: state.fileId, deleteToken: state.deleteToken,
    cdnUrl: 'https://cdn.test/' + state.fileId,
  });
  env.CDN_HOST = 'new.test';
  const retry = await finish();
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), result);
  assert.equal(upload.completes, 1);
  assert.equal((await finish('other')).status, 403);
  const saved = [...kv.values].find(([, v]) => JSON.parse(v).status === 'completed');
  assert.ok(saved);
  assert.equal(kv.ttl.get(saved[0]), 86400);
});

for (const [bytes, max] of [[9, '100'], [8, '7']]) {
  test('oversize 413 is replayed after object cleanup, size=' + bytes + ' max=' + max, async () => {
    const { finish, env, bucket, upload, cancel } = await setup();
    env.MAX_FILE_SIZE = max;
    bucket.bytes = bytes;
    const first = await finish();
    assert.equal(first.status, 413);
    await cancel();
    const second = await finish();
    assert.equal(second.status, 413);
    assert.deepEqual(await second.json(), await first.json());
    assert.equal(upload.completes, 1);
    assert.equal(bucket.deletes, 1);
  });
}

test('R2 metadata recovers success when the final KV write failed', async () => {
  const { finish, upload, kv, cancel, bucket } = await setup();
  const save = kv.put.bind(kv);
  kv.put = async (key, value, opts) => {
    if (JSON.parse(value).status === 'completed') throw Error('simulated KV failure');
    return save(key, value, opts);
  };
  const first = await finish();
  assert.equal(first.status, 200);
  kv.put = save;
  await cancel();
  assert.ok(bucket.object);
  const retry = await finish();
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), await first.json());
  assert.equal(upload.completes, 1);
  assert.equal(upload.aborts, 0);
});

test('stale legacy state can recover a matching object without R2 complete', async () => {
  const { state, kv, bucket, finish, upload } = await setup();
  delete state.status;
  delete state.partSize;
  await kv.put('upload:test-upload', JSON.stringify(state));
  bucket.object = { size: 8, customMetadata: bucket.metadata };
  const res = await finish();
  assert.equal(res.status, 200);
  assert.equal((await res.json()).deleteToken, state.deleteToken);
  assert.equal(upload.completes, 0);
});

test('an unrelated object must never be adopted or deleted', async () => {
  const { bucket, finish, upload } = await setup();
  bucket.object = { size: 101, customMetadata: { ...bucket.metadata, deleteToken: 'other' } };
  assert.equal((await finish()).status, 409);
  assert.equal(upload.completes, 0);
  assert.equal(bucket.deletes, 0);
});

test('abort and part after completion cannot change the result', async () => {
  const { finish, cancel, context, bucket, upload, writes } = await setup();
  const result = await (await finish()).json();
  await cancel();
  const ctx = context('PUT', new Uint8Array(8), { 'content-length': '8' });
  ctx.params.partNumber = '1';
  assert.equal((await put(ctx)).status, 409);
  assert.equal(writes.length, 0);
  assert.equal(upload.aborts, 0);
  assert.ok(bucket.object);
  assert.deepEqual(await (await finish()).json(), result);
});

test('abort before completion blocks complete and preserves state', async () => {
  const { finish, cancel, upload } = await setup();
  assert.equal((await cancel()).status, 200);
  assert.equal((await finish()).status, 409);
  assert.equal(upload.completes, 0);
});

test('R2 committed despite an error response from complete', async () => {
  const { finish, upload } = await setup();
  const commit = upload.complete;
  upload.complete = async () => { await commit(); throw Error('response lost'); };
  assert.equal((await finish()).status, 200);
  assert.equal((await finish()).status, 200);
  assert.equal(upload.completes, 1);
});

test('visible in-flight complete blocks abort and a second R2 call', async () => {
  const { finish, cancel, upload } = await setup();
  const commit = upload.complete;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let calls = 0;
  upload.complete = async () => {
    if (++calls > 1) throw Error('duplicate complete');
    started.resolve();
    await release.promise;
    return commit();
  };
  const pending = finish();
  await started.promise;
  try {
    assert.equal((await cancel()).status, 409);
    assert.equal((await finish()).status, 409);
    assert.equal(calls, 1);
    assert.equal(upload.aborts, 0);
  } finally {
    release.resolve();
    await pending;
  }
  assert.equal((await finish()).status, 200);
  assert.equal(calls, 1);
});

test('a transient KV failure does not lose the 413 after R2 deletion', async () => {
  const { finish, kv, bucket, upload } = await setup();
  bucket.bytes = 9;
  const save = kv.put.bind(kv);
  kv.put = async (key, value, opts) => {
    if (JSON.parse(value).status === 'rejected') {
      kv.put = save;
      throw Error('transient KV failure');
    }
    return save(key, value, opts);
  };
  assert.equal((await finish()).status, 413);
  assert.equal((await finish()).status, 413);
  assert.equal(upload.completes, 1);
  assert.equal(bucket.deletes, 1);
});

test('a crashed complete does not block retries indefinitely', async () => {
  const { state, kv, finish, upload } = await setup();
  await kv.put('upload:test-upload', JSON.stringify({
    ...state, status: 'completing', completingUntil: Date.now() - 1,
  }));
  assert.equal((await finish()).status, 200);
  assert.equal(upload.completes, 1);
});
