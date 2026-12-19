import '../../rate-limiter/tests/pages-imports.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { onRequestHead: headFile } = await import('../functions/[id].ts');
const { onRequestHead: headRaw } = await import('../functions/[id]/raw.ts');

function context(id) {
  const bytes = new TextEncoder().encode('file bytes');
  const metadata = {
    id,
    filename: 'note.txt',
    contentType: 'text/plain',
    size: bytes.length,
    uploadedAt: '2026-01-01T00:00:00.000Z',
    deleteToken: 'local-token',
  };
  return {
    request: new Request(`https://cdn.local/${id}`, { method: 'HEAD' }),
    params: { id },
    env: {
      FILE_BUCKET: {
        async head(key) {
          return key === id ? { size: bytes.length, customMetadata: metadata } : null;
        },
      },
    },
    next: async () => new Response('not found', { status: 404 }),
  };
}

test('standard and raw file routes answer HEAD from metadata with the full representation length', async () => {
  const id = '0123456789abcdef';
  for (const head of [headFile, headRaw]) {
    const response = await head(context(id));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(response.headers.get('content-length'), '10');
    assert.equal(response.headers.get('accept-ranges'), 'bytes');
    assert.equal(response.body, null);
  }
});
