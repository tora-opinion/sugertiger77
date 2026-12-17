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
    if (bucket.object || upload.completes > 1 || upload.aborts) throw Error('No such upload');
    bucket.object = { size: bucket.bytes ?? 8, customMetadata: bucket.metadata };
    return bucket.object;
  };
  // Keep the uploaded file separate from internal R2 records.
  const records = new Map();
  bucket.head = async key => key === state.fileId ? bucket.object ?? null : records.get(key) ?? null;
  bucket.put = async (key, value, { onlyIf, customMetadata }) => {
    const previous = records.get(key);
    if (onlyIf instanceof Headers) {
      assert.equal(onlyIf.get('If-None-Match'), '*');
      if (previous) return null;
    } else if (onlyIf && previous?.etag !== onlyIf.etagMatches) {
      return null;
    }
    const object = { customMetadata, uploaded: new Date(), etag: value };
    records.set(key, object);
    return object;
  };
  bucket.deletes = 0;
  bucket.delete = async key => {
    if (key !== state.fileId) return records.delete(key);
    bucket.deletes++;
    bucket.object = null;
  };
  function finish(owner = 'owner') {
    const ctx = context('POST', JSON.stringify({ parts: [{ partNumber: 1, etag: 'etag-1' }] }));
    ctx.data.auth.apiKeyId = owner;
    return complete(ctx);
  }
  return { ...f, state, finish, cancel: () => abort(context('DELETE')) };
}

test('retry returns the same id, URL and token without a second R2 complete', async () => {
  const { finish, state, env, kv, upload, bucket } = await setup();
  const first = await finish();
  assert.equal(first.status, 200);
  const result = await first.json();
  const policy = await bucket.head('_multipart/completion-limits/' + state.fileId);
  assert.deepEqual(policy.customMetadata, {
    fileId: state.fileId, uploadId: state.uploadId, maxFileSize: '100',
  });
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

test('audit 1: stale KV and a lower max cannot revoke an already committed file', async () => {
  const { env, finish, bucket, kv, upload } = await setup();
  const first = await finish();
  assert.equal(first.status, 200);
  const read = kv.get.bind(kv);
  kv.get = (key, type) => key.startsWith('result:') ? null : read(key, type);
  env.MAX_FILE_SIZE = '7';
  const retry = await finish();
  assert.deepEqual([retry.status, bucket.deletes, upload.completes], [200, 0, 1]);
  assert.deepEqual(await retry.json(), await first.json());
  assert.ok(bucket.object);
});

test('audit 2: a complete losing to abort must not resurrect uploading', async () => {
  const { finish, cancel, state, kv, upload } = await setup();
  assert.equal((await cancel()).status, 200);
  const read = kv.get.bind(kv);
  // The other request already had the pre-abort snapshot.
  kv.get = (key, type) => {
    if (key === 'upload:test-upload') {
      kv.get = read;
      return JSON.stringify(state);
    }
    return read(key, type);
  };
  upload.complete = async () => { throw Error('No such upload'); };
  const response = await finish();
  const saved = await read('upload:test-upload', 'json');
  assert.deepEqual([response.status, saved.status], [409, 'aborted']);
  assert.equal((await finish()).status, 409);
});

test('audit 2: simultaneous completes consume the multipart session once', async () => {
  const { finish, upload, bucket } = await setup();
  const responses = await Promise.all([finish(), finish()]);
  assert.equal(upload.completes, 1);
  assert.ok(responses.some(r => r.status === 200));
  const result = await (await finish()).json();
  for (const response of responses) {
    if (response.status === 200) assert.deepEqual(await response.json(), result);
    else assert.equal(response.status, 409);
  }
  assert.ok(bucket.object);
});

test('audit 3: a legacy upload must not leave a truncated object', async () => {
  const { state, kv, bucket, finish, upload } = await setup();
  delete state.partSize;
  delete state.status;
  await kv.put('upload:test-upload', JSON.stringify(state));
  bucket.bytes = 7;
  assert.equal((await finish()).status, 409);
  assert.equal(bucket.deletes, 1);
  assert.equal(bucket.object, null);
  assert.equal((await finish()).status, 409);
  assert.equal(upload.completes, 1);
});

for (const stale of [false, true]) {
  test('audit 4: 413 survives a cached result miss after cleanup, stale upload=' + stale, async () => {
    const { finish, kv, upload, bucket, state } = await setup();
    bucket.bytes = 9;
    const read = kv.get.bind(kv);
    kv.get = (key, type) => {
      if (key.startsWith('result:')) return null;
      if (stale && key.startsWith('upload:')) return JSON.stringify(state);
      return read(key, type);
    };
    const first = await finish();
    assert.equal(first.status, 413);
    assert.equal(bucket.object, null);
    const retry = await finish();
    assert.deepEqual([retry.status, upload.completes], [413, 1]);
    assert.deepEqual(await retry.json(), await first.json());
  });
}

test('audit 5: a transient complete error does not force a second KV write or block retry', async () => {
  const { finish, kv, upload } = await setup();
  const seen = new Set();
  const save = kv.put.bind(kv);
  let conflicts = 0;
  kv.put = async (key, value, options) => {
    if (seen.has(key)) {
      conflicts++;
      throw Error('KV write rate exceeded');
    }
    seen.add(key);
    return save(key, value, options);
  };
  const commit = upload.complete;
  upload.complete = async () => { upload.complete = commit; throw Error('transient R2 failure'); };
  const first = await finish();
  assert.ok(first.status >= 500);
  const retry = await finish();
  assert.deepEqual([conflicts, retry.status], [0, 200]);
});

test('a new completion still enforces the current max if its R2 response is lost', async () => {
  const { env, finish, bucket, upload } = await setup();
  env.MAX_FILE_SIZE = '7';
  const commit = upload.complete;
  upload.complete = async () => { await commit(); throw Error('response lost'); };
  assert.equal((await finish()).status, 413);
  assert.equal(bucket.deletes, 1);
  assert.equal((await finish()).status, 413);
  assert.equal(upload.completes, 1);
});

test('a recovered but not yet validated object still enforces the current max', async () => {
  const { env, finish, bucket, upload, state } = await setup();
  env.MAX_FILE_SIZE = '7';
  const commit = upload.complete;
  upload.complete = async () => { await commit(); throw Error('response lost'); };
  const head = bucket.head.bind(bucket);
  let fileHeads = 0;
  bucket.head = async key => {
    if (key === state.fileId && ++fileHeads === 2) throw Error('transient post-commit HEAD failure');
    return head(key);
  };

  const first = await finish();
  assert.equal(first.status, 500);
  const retry = await finish();
  assert.equal(retry.status, 413);
  assert.equal(bucket.object, null);
  assert.equal(upload.completes, 1);
  assert.equal(await bucket.head('_multipart/completion-limits/' + state.fileId), null);
});

test('a stale edge KV miss cannot bypass the completion size limit', async () => {
  const { env, finish, bucket, upload, state, kv } = await setup();
  env.MAX_FILE_SIZE = '7';
  const commit = upload.complete;
  upload.complete = async () => { await commit(); throw Error('response lost'); };
  const head = bucket.head.bind(bucket);
  let fileHeads = 0;
  bucket.head = async key => {
    if (key === state.fileId && ++fileHeads === 2) throw Error('transient post-commit HEAD failure');
    return head(key);
  };

  assert.equal((await finish()).status, 500);
  const read = kv.get.bind(kv);
  kv.get = (key, type) => key.startsWith('completion-limit:') ? null : read(key, type);
  const retry = await finish();
  assert.equal(retry.status, 413);
  assert.equal(bucket.object, null);
  assert.equal(upload.completes, 1);
});

test('abort in progress excludes a concurrent completion even before KV is updated', async () => {
  const { finish, cancel, upload } = await setup();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  upload.abort = async () => {
    started.resolve();
    await release.promise;
    upload.aborts++;
  };
  const pending = cancel();
  await started.promise;
  try {
    assert.equal((await finish()).status, 409);
    assert.equal(upload.completes, 0);
  } finally {
    release.resolve();
    assert.equal((await pending).status, 200);
  }
  assert.equal((await finish()).status, 409);
});

test('only one retry takes over an expired R2 claim', async () => {
  const { state, bucket, finish, upload } = await setup();
  const key = '_multipart/claims/' + state.fileId;
  const claim = await bucket.put(key, 'previous-owner', {});
  assert.equal((await finish()).status, 409);
  claim.uploaded = new Date(Date.now() - 61000);
  const responses = await Promise.all([finish(), finish()]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  assert.equal(upload.completes, 1);
  assert.equal(await bucket.head(key), null);
});
