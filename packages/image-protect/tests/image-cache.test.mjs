import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { extname } from 'node:path';
import { generateSignedUrl } from '../src/protection/signed-url.ts';

// Resolve extensionless TypeScript imports as the Pages bundler does.
const loader = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(
      specifier.startsWith('.') && !extname(specifier) ? specifier + '.ts' : specifier,
      context,
    );
  },
});
const { onRequestGet: cdn } = await import('../functions/cdn/[id].ts');
const { onRequestGet: signed } = await import('../functions/api/image/[id].ts');
loader.deregister();

const origin = 'https://images.example.test';
const id = '0123456789abcdef';
const url = `${origin}/cdn/${id}`;
const body = Uint8Array.of(1, 2, 3);
const metadata = { filename: 'sample.png', contentType: 'image/png', size: '3' };
const env = {
  SIGNING_SECRET: 'test-only',
  IMAGE_BUCKET: {
    get: async () => ({ body, customMetadata: metadata }),
    head: async () => ({ customMetadata: metadata }),
  },
};

async function request(handler, address, accept, agent = 'Mozilla/5.0') {
  const response = await handler({
    request: new Request(address, { headers: { accept, 'user-agent': agent } }),
    params: { id },
    env,
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return response;
}

test('embedded images and forced raw links return uncached bytes', async () => {
  for (const [address, accept] of [[url, 'image/png'], [url + '?raw=1', 'text/html']]) {
    const response = await request(cdn, address, accept);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), body);
  }
});

test('the viewer and social preview return uncached HTML with the raw image URL', async () => {
  for (const [accept, agent] of [['text/html', 'Mozilla/5.0'], ['*/*', 'Twitterbot']]) {
    const response = await request(cdn, url, accept, agent);
    assert.match(response.headers.get('content-type'), /^text\/html/);
    assert.ok((await response.text()).includes(url + '?raw=1'));
  }
});

test('a valid signed link also returns uncached bytes', async () => {
  const address = await generateSignedUrl(origin, id, env.SIGNING_SECRET, 60);
  const response = await request(signed, address, 'image/png');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), body);
});
