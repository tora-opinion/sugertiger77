import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scratchRoot = path.resolve(packageDir, '.wrangler');
const smokeRoot = path.resolve(scratchRoot, `local-smoke-${process.pid}`);
const projectRoot = path.join(smokeRoot, 'file-storage');
const rateLimiterRoot = path.join(smokeRoot, 'rate-limiter');
const stateDir = path.join(smokeRoot, 'state');
const wrangler = path.join(packageDir, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const port = 8788;
const baseUrl = `http://127.0.0.1:${port}`;
const origin = `http://localhost:${port}`;
const apiKey = `fsk_${'c'.repeat(32)}`;

function ensureContained(pathToCheck, parent) {
  const absolute = path.resolve(pathToCheck);
  const relative = path.relative(path.resolve(parent), absolute);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Refusing to use a path outside the isolated Wrangler scratch area: ${absolute}`);
  }
  return absolute;
}

function localEnvironment() {
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    HOME: smokeRoot,
    USERPROFILE: smokeRoot,
    APPDATA: path.join(smokeRoot, 'appdata'),
    LOCALAPPDATA: path.join(smokeRoot, 'localappdata'),
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
    CLOUDFLARE_INCLUDE_PROCESS_ENV: 'false',
    WRANGLER_SEND_METRICS: 'false',
    CI: '1',
  };
  return Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined));
}

function patternedBytes(size, seed) {
  const bytes = Buffer.allocUnsafe(size);
  for (let index = 0; index < size; index += 1) bytes[index] = (index * 31 + seed) & 255;
  return bytes;
}

async function waitForServer(server, logs, url, requireOk = true) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 30_000) {
    if (server.exitCode !== null) throw new Error(`wrangler pages dev exited early: ${logs.join('')}`);
    try {
      const response = await fetch(url);
      if (!requireOk || response.ok) return;
    } catch {
      // Wrangler is still binding its local listener.
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out starting wrangler pages dev: ${logs.join('')}`);
}

function responseMessage(message, rid) {
  if (message.t === 'error') {
    const error = new Error(message.error || 'WebSocket request failed');
    error.code = message.code;
    return error;
  }
  if (rid !== undefined && message.rid !== rid) return null;
  return message;
}

class WsClient {
  constructor() {
    this.socket = new WebSocket(
      `ws://127.0.0.1:${port}/api/ws`,
      ['file-storage-v1', `bearer.${apiKey}`],
      { origin },
    );
    this.nextRid = 0;
    this.pending = new Map();
    this.currentTransfer = null;
    this.socket.on('error', error => { this.lastSocketError = error; });
    this.socket.on('message', data => this.onMessage(JSON.parse(data.toString())));
  }

  async open() {
    await new Promise((resolve, reject) => {
      this.socket.once('open', resolve);
      this.socket.once('error', reject);
      this.socket.once('unexpected-response', (_request, response) => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => reject(new Error(
          `WebSocket handshake failed (${response.statusCode}): ${Buffer.concat(chunks).toString()}\n${logs.join('')}`,
        )));
      });
    });
  }

  onMessage(message) {
    if (message.t === 'ack' && this.currentTransfer) {
      this.currentTransfer.acked += message.n || 0;
      const waiters = this.currentTransfer.waiters.splice(0);
      waiters.forEach(resolve => resolve());
      return;
    }
    const pending = this.pending.get(message.rid);
    if (!pending) return;
    this.pending.delete(message.rid);
    const result = responseMessage(message, pending.rid);
    if (result instanceof Error) pending.reject(result);
    else if (result) pending.resolve(result);
  }

  request(message) {
    const rid = ++this.nextRid;
    const promise = new Promise((resolve, reject) => {
      this.pending.set(rid, { rid, resolve, reject });
    });
    this.socket.send(JSON.stringify({ ...message, rid }));
    return promise;
  }

  async transfer(message, bytes) {
    const rid = ++this.nextRid;
    const transfer = { rid, acked: 0, waiters: [] };
    this.currentTransfer = transfer;
    const promise = new Promise((resolve, reject) => {
      this.pending.set(rid, { rid, resolve, reject });
    });
    this.socket.send(JSON.stringify({ ...message, rid }));
    for (let offset = 0; offset < bytes.byteLength; offset += 2 * 1024 * 1024) {
      while (offset - transfer.acked > 4 * 1024 * 1024) {
        await new Promise(resolve => transfer.waiters.push(resolve));
      }
      this.socket.send(bytes.subarray(offset, Math.min(offset + 2 * 1024 * 1024, bytes.byteLength)));
    }
    const result = await promise;
    this.currentTransfer = null;
    return result;
  }

  async close() {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    if (this.socket.readyState === WebSocket.CONNECTING) {
      this.socket.terminate();
      return;
    }
    this.socket.close();
    await Promise.race([once(this.socket, 'close'), new Promise(resolve => setTimeout(resolve, 1000))]);
  }
}

async function httpJson(pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...options,
    headers: { origin, ...(options.headers || {}) },
  });
  return { response, data: await response.json() };
}

async function uploadHttp(bytes, filename, multipart) {
  let data;
  if (!multipart) {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: 'application/octet-stream' }), filename);
    const result = await httpJson('/api/upload', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}` },
      body: form,
    });
    assert.equal(result.response.status, 200, JSON.stringify(result.data));
    data = result.data;
  } else {
    const started = await httpJson('/api/upload/start', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ filename, contentType: 'application/octet-stream', size: bytes.byteLength }),
    });
    assert.equal(started.response.status, 200, JSON.stringify(started.data));
    const partResponse = await fetch(`${baseUrl}/api/upload/${started.data.uploadId}/part/1`, {
      method: 'PUT',
      headers: {
        origin,
        authorization: `Bearer ${apiKey}`,
        'content-length': String(bytes.byteLength),
      },
      body: bytes,
    });
    const part = await partResponse.json();
    assert.equal(partResponse.status, 200, JSON.stringify(part));
    const completed = await httpJson(`/api/upload/${started.data.uploadId}/complete`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ parts: [{ partNumber: 1, etag: part.etag }] }),
    });
    assert.equal(completed.response.status, 200, JSON.stringify(completed.data));
    data = completed.data;
  }
  assert.equal(data.success, true);
  return data;
}

async function uploadWs(bytes, filename, multipart) {
  const client = new WsClient();
  try {
    await client.open();
  } catch (error) {
    await client.close();
    throw new Error(`${error instanceof Error ? error.message : error}\n${logs.join('')}`);
  }
  try {
    let result;
    if (!multipart) {
      result = await client.transfer({
        op: 'put', filename, contentType: 'application/octet-stream', size: bytes.byteLength,
      }, bytes);
    } else {
      const started = await client.request({
        op: 'start', filename, contentType: 'application/octet-stream', size: bytes.byteLength,
      });
      const part = await client.transfer({
        op: 'part', uploadId: started.uploadId, partNumber: 1, length: bytes.byteLength,
      }, bytes);
      result = await client.request({
        op: 'complete',
        uploadId: started.uploadId,
        parts: [{ partNumber: 1, etag: part.etag }],
      });
    }
    assert.equal(result.success, true);
    return result;
  } finally {
    await client.close();
  }
}

async function verifyAndDelete(result, expected) {
  const downloaded = await fetch(`${baseUrl}/${result.id}`);
  assert.equal(downloaded.status, 200);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), expected);
  const deletion = await httpJson(`/api/files/${result.id}`, {
    method: 'DELETE',
    headers: { 'x-delete-token': result.deleteToken },
  });
  assert.equal(deletion.response.status, 200, JSON.stringify(deletion.data));
  const missing = await fetch(`${baseUrl}/${result.id}`);
  assert.equal(missing.status, 404);
}

async function stop(server) {
  if (!server || server.exitCode !== null) return;
  server.kill();
  await Promise.race([once(server, 'exit'), new Promise(resolve => setTimeout(resolve, 5000))]);
}

const safeSmokeRoot = ensureContained(smokeRoot, scratchRoot);
const localEnv = localEnvironment();
let server;
const logs = [];

try {
  await rm(safeSmokeRoot, { recursive: true, force: true });
  await mkdir(path.join(projectRoot, 'src'), { recursive: true });
  await mkdir(path.join(rateLimiterRoot, 'src'), { recursive: true });
  await cp(path.join(packageDir, 'functions'), path.join(projectRoot, 'functions'), { recursive: true });
  await cp(path.join(packageDir, 'src'), path.join(projectRoot, 'src'), { recursive: true });
  await cp(path.join(packageDir, 'public'), path.join(projectRoot, 'public'), { recursive: true });
  await cp(path.resolve(packageDir, '../rate-limiter/src'), path.join(rateLimiterRoot, 'src'), { recursive: true });
  const localLimiterPath = path.join(projectRoot, 'src', 'protection', 'rate-limiter.ts');
  const localLimiter = (await readFile(localLimiterPath, 'utf8')).replace(/\r\n/g, '\n');
  const limiterAnchor = "export type LimiterName = 'upload' | 'part' | 'cdn';";
  assert.ok(localLimiter.includes(limiterAnchor));
  const localLimiterWithAdapter = localLimiter.replace(limiterAnchor, `${limiterAnchor}

// Pages dev cannot resolve this project's external Durable Object locally.
const smokeWindows = new Map<string, { count: number; resetAt: number }>();
function smokeRateLimit(key: string, max: number, windowSec: number) {
  const now = Math.floor(Date.now() / 1000);
  let window = smokeWindows.get(key);
  if (!window || now >= window.resetAt) {
    window = { count: 0, resetAt: now + windowSec };
    smokeWindows.set(key, window);
  }
  if (window.count >= max) return { allowed: false, remaining: 0, resetAt: window.resetAt };
  window.count += 1;
  return { allowed: true, remaining: max - window.count, resetAt: window.resetAt };
}`);
  const rateCheckAnchor = `export async function checkRateLimit(
  env: Env,
  key: string,
  max: number,
  windowSec: number,
  limiterName: LimiterName,
): Promise<RateLimitResult> {
  try {`;
  assert.ok(localLimiterWithAdapter.includes(rateCheckAnchor));
  await writeFile(localLimiterPath, localLimiterWithAdapter.replace(rateCheckAnchor, `${rateCheckAnchor}
    return smokeRateLimit(key, max, windowSec);`));
  await writeFile(path.join(projectRoot, 'functions', 'api', 'local-smoke-seed.js'), `
export async function onRequestPost({ env }) {
  await env.API_KEYS_KV.put('apikey:${apiKey}', JSON.stringify({ id: 'local-smoke' }));
  return new Response('ok');
}
`);
  await mkdir(path.join(smokeRoot, 'appdata'), { recursive: true });
  await mkdir(path.join(smokeRoot, 'localappdata'), { recursive: true });

  await writeFile(path.join(projectRoot, 'wrangler.toml'), `
name = "file-storage-local-smoke"
compatibility_date = "2025-06-01"
compatibility_flags = ["nodejs_compat"]
pages_build_output_dir = "public"

[[r2_buckets]]
binding = "FILE_BUCKET"
bucket_name = "file-storage-local-smoke"
preview_bucket_name = "file-storage-local-smoke-preview"

[[kv_namespaces]]
binding = "API_KEYS_KV"
id = "00000000000000000000000000000001"

[[kv_namespaces]]
binding = "UPLOAD_STATE_KV"
id = "00000000000000000000000000000002"

[vars]
MAX_FILE_SIZE = "996147200000"
PART_SIZE = "99614720"
RATE_LIMIT_UPLOAD = "100"
RATE_LIMIT_PART = "12000"
RATE_LIMIT_CDN = "200"
CDN_HOST = "cdn.local"
UPLOAD_HOST = "up.local"
`);

  server = spawn(process.execPath, [
    wrangler, 'pages', 'dev', 'public',
    '--ip', '127.0.0.1',
    '--port', String(port),
    '--persist-to', stateDir,
    '--log-level', 'info',
    '--show-interactive-dev-session', 'false',
  ], { cwd: projectRoot, env: localEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', chunk => logs.push(chunk.toString()));
  server.stderr.on('data', chunk => logs.push(chunk.toString()));
  await waitForServer(server, logs, `${baseUrl}/`, false);
  let seeded;
  let seededBody = '';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    seeded = await fetch(`${baseUrl}/api/local-smoke-seed`, { method: 'POST', headers: { origin } });
    seededBody = await seeded.text();
    if (seeded.status !== 500 || !seededBody.includes('Network connection lost')) break;
  }
  assert.equal(seeded.status, 200, seededBody);

  const small = patternedBytes(32 * 1024, 17);
  const medium = patternedBytes(10 * 1024 * 1024 + 257, 91);
  await verifyAndDelete(await uploadWs(small, 'ws-small.bin', false), small);
  await verifyAndDelete(await uploadWs(medium, 'ws-medium.bin', true), medium);
  await verifyAndDelete(await uploadHttp(small, 'http-small.bin', false), small);
  await verifyAndDelete(await uploadHttp(medium, 'http-medium.bin', true), medium);
  process.stdout.write('wrangler pages dev local smoke: WS/HTTP small and multipart uploads matched, downloaded, and deleted.\n');
} catch (error) {
  process.stderr.write(`Local smoke failed. Wrangler output:\n${logs.join('')}\n`);
  throw error;
} finally {
  await stop(server);
  try {
    await rm(safeSmokeRoot, { recursive: true, force: true });
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EBUSY')) throw error;
    process.stderr.write('Local smoke scratch files stayed locked after the server exited.\n');
  }
}
