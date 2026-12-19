import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const referenceDir = path.resolve(packageDir, '../../.ref-local/packages/file-storage');
const MiB = 1024 * 1024;

test('restored public HTML and CSS match the approved reference exactly', async () => {
  for (const name of ['index.html', 'style.css']) {
    const [actual, reference] = await Promise.all([
      readFile(path.join(packageDir, 'public', name)),
      readFile(path.join(referenceDir, 'public', name)),
    ]);
    assert.ok(actual.equals(reference), `${name} must remain byte-for-byte unchanged`);
  }
});

test('file storage uses the 95 MiB x 10,000 part limit and keeps a useful per-key part budget', async () => {
  const { config, getConfig } = await import('../src/config.ts');
  assert.equal(config.partSize, 95 * MiB);
  assert.equal(config.maxFileSize, 95 * MiB * 10_000);
  assert.equal(config.wsBufferedFileLimit, 2 * MiB);
  assert.equal(getConfig({}).rateLimits.part.max, 12_000);
  assert.equal(getConfig({ RATE_LIMIT_PART: '15' }).rateLimits.part.max, 15);
});

class FakeElement {
  constructor(id = '') {
    this.id = id;
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.classList = { add() {}, remove() {} };
    this.hidden = false;
    this.value = '';
  }
  addEventListener() {}
  appendChild(child) { this.children.push(child); return child; }
  click() {}
  set textContent(value) {
    this._text = String(value);
    if (value === '') this.children = [];
  }
  get textContent() { return this._text ?? ''; }
}

function makeBrowser(fetchImpl, WebSocketImpl) {
  const elements = new Map();
  const document = {
    addEventListener() {},
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new FakeElement(id));
      return elements.get(id);
    },
    querySelectorAll() { return []; },
    createElement(tag) { return new FakeElement(tag); },
  };
  class UnavailableWebSocket {
    constructor() { throw new Error('WebSocket unavailable'); }
  }
  const sandbox = {
    document,
    location: { protocol: 'https:', host: 'up.local.test' },
    navigator: { clipboard: { async writeText() {} } },
    window: { setTimeout, clearTimeout, setInterval, clearInterval },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    WebSocket: WebSocketImpl ?? UnavailableWebSocket,
    FormData,
    Blob,
    Response,
    fetch: fetchImpl,
    console,
  };
  sandbox.globalThis = sandbox;
  return { sandbox, elements };
}

test('multiple files fall back to HTTP and show each success and failure', async () => {
  let call = 0;
  const { sandbox, elements } = makeBrowser(async (_url, options) => {
    call += 1;
    assert.equal(options.method, 'POST');
    if (call === 1) {
      return new Response(JSON.stringify({ success: true, cdnUrl: 'https://cdn.test/a', deleteToken: 'token-a' }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: false, error: 'simulated failure' }), { status: 500 });
  });
  elements.get('apiKey');
  const source = await readFile(path.join(packageDir, 'public', 'upload.js'), 'utf8');
  vm.runInNewContext(`${source}\nglobalThis.__handleFiles = handleFiles;`, sandbox);
  sandbox.document.getElementById('apiKey').value = `fsk_${'a'.repeat(32)}`;
  const first = new Blob(['first']);
  Object.defineProperty(first, 'name', { value: 'first.txt' });
  const second = new Blob(['second']);
  Object.defineProperty(second, 'name', { value: 'second.txt' });

  await sandbox.__handleFiles([first, second]);

  assert.equal(call, 2);
  assert.equal(elements.get('resultTitle').textContent, 'Upload Finished (1 ok / 1 failed)');
  assert.equal(elements.get('resultList').children.length, 2);
  assert.equal(elements.get('resultList').children[1].className, 'upload-result-item upload-result-error');
});

test('a WebSocket cut during a file transfer retries that file over HTTP', async () => {
  let httpCalls = 0;
  class InterruptingWebSocket {
    constructor(_url, protocols) {
      this.protocols = protocols;
      this.readyState = 0;
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }
    send(value) {
      if (typeof value === 'string') {
        this.readyState = 3;
        this.onclose?.({ code: 1006 });
      }
    }
    close() {
      this.readyState = 3;
      this.onclose?.({ code: 1000 });
    }
  }
  const { sandbox, elements } = makeBrowser(async (_url, options) => {
    httpCalls += 1;
    assert.equal(options.method, 'POST');
    return new Response(JSON.stringify({ success: true, cdnUrl: 'https://cdn.test/recovered', deleteToken: 'token' }), { status: 200 });
  }, InterruptingWebSocket);
  const source = await readFile(path.join(packageDir, 'public', 'upload.js'), 'utf8');
  vm.runInNewContext(`${source}\nglobalThis.__handleFiles = handleFiles;`, sandbox);
  sandbox.document.getElementById('apiKey').value = `fsk_${'b'.repeat(32)}`;
  const file = new Blob(['network cut']);
  Object.defineProperty(file, 'name', { value: 'recovered.txt' });

  await sandbox.__handleFiles([file]);

  assert.equal(httpCalls, 1);
  assert.equal(elements.get('resultTitle').textContent, 'Upload Complete (1)');
});

test('small files above the buffered WebSocket limit use HTTP without buffering in the Worker', async () => {
  let httpCalls = 0;
  let websocketConnections = 0;
  const sentOps = [];
  class ReadyWebSocket {
    constructor() {
      websocketConnections += 1;
      this.readyState = 0;
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }
    send(value) {
      const message = JSON.parse(value);
      sentOps.push(message.op);
      if (message.op === 'put') {
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({
          t: 'done', rid: message.rid, success: true,
          cdnUrl: 'https://cdn.test/unexpected-ws', deleteToken: 'unexpected',
        }) }));
      }
    }
    close() {
      this.readyState = 3;
      this.onclose?.({ code: 1000 });
    }
  }
  const { sandbox, elements } = makeBrowser(async (_url, options) => {
    httpCalls += 1;
    assert.equal(options.method, 'POST');
    return new Response(JSON.stringify({ success: true, cdnUrl: 'https://cdn.test/fallback', deleteToken: 'token' }), { status: 200 });
  }, ReadyWebSocket);
  const source = await readFile(path.join(packageDir, 'public', 'upload.js'), 'utf8');
  vm.runInNewContext(`${source}\nglobalThis.__handleFiles = handleFiles;`, sandbox);
  sandbox.document.getElementById('apiKey').value = `fsk_${'c'.repeat(32)}`;
  const file = new Blob([new Uint8Array(3 * MiB)]);
  Object.defineProperty(file, 'name', { value: 'bounded.bin' });

  await sandbox.__handleFiles([file]);

  assert.equal(websocketConnections, 1);
  assert.deepEqual(sentOps, []);
  assert.equal(httpCalls, 1);
  assert.equal(elements.get('resultTitle').textContent, 'Upload Complete (1)');
});
