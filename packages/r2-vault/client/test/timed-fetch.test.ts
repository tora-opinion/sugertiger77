import { getEventListeners } from 'node:events';
import { Readable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { createTimedFetch } from '../src/service.js';

const url = 'https://storage.test/part';

afterEach(() => { vi.useRealTimers(); });

it('keeps a buffered PUT alive while the transport pulls chunks over more than 30 seconds', async () => {
  vi.useFakeTimers();
  const parent = new AbortController();
  const bytes = Buffer.alloc(160 * 1024, 42);
  const chunks: Uint8Array[] = [];
  const transport: typeof fetch = async (input, init) => {
    expect(init).toMatchObject({ duplex: 'half' });
    const request = new Request(input, init);
    expect(request.headers.get('Content-Length')).toBe(String(bytes.byteLength));
    const reader = request.body!.getReader();
    try {
      for (;;) {
        await new Promise<void>((resolve) => setTimeout(resolve, 15_000));
        init?.signal?.throwIfAborted();
        const next = await reader.read();
        if (next.done) break;
        expect(next.value.byteLength).toBeLessThan(bytes.byteLength);
        chunks.push(next.value);
      }
      return new Response(null, { status: 200 });
    } finally {
      reader.releaseLock();
    }
  };
  const response = createTimedFetch(transport, parent.signal)(url, {
    method: 'PUT', body: bytes, headers: { 'Content-Length': String(bytes.byteLength) },
  });
  const completed = expect(response).resolves.toMatchObject({ status: 200 });
  await vi.advanceTimersByTimeAsync(60_000);
  await completed;
  expect(chunks).toHaveLength(3);
  expect(Buffer.concat(chunks)).toEqual(bytes);
  expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['timeout', 'parent abort', 'request abort'] as const)('cancels a stalled PUT on %s and releases its resources', async (stop) => {
  vi.useFakeTimers();
  const parent = new AbortController();
  const perRequest = new AbortController();
  const cancel = vi.fn();
  const source = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array([42])); },
    cancel,
  });
  let fetchSignal: AbortSignal | undefined;
  const transport: typeof fetch = async (_input, init) => {
    fetchSignal = init?.signal ?? undefined;
    const reader = (init?.body as ReadableStream<Uint8Array>).getReader();
    try {
      expect((await reader.read()).value).toEqual(new Uint8Array([42]));
      await reader.read();
      throw new Error('expected the stalled read to abort');
    } finally {
      reader.releaseLock();
    }
  };
  const response = createTimedFetch(transport, parent.signal)(url, {
    method: 'PUT', body: source, signal: perRequest.signal,
  });
  const rejected = stop === 'timeout'
    ? expect(response).rejects.toThrow('Request timed out')
    : expect(response).rejects.toMatchObject({ name: 'AbortError' });
  await vi.advanceTimersByTimeAsync(29_999);
  expect(fetchSignal?.aborted).toBe(false);
  expect(source.locked).toBe(true);
  if (stop === 'timeout') await vi.advanceTimersByTimeAsync(1);
  else if (stop === 'parent abort') parent.abort();
  else perRequest.abort();
  await rejected;
  expect(fetchSignal?.aborted).toBe(true);
  expect(cancel).toHaveBeenCalledOnce();
  expect(source.locked).toBe(false);
  expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
  expect(getEventListeners(perRequest.signal, 'abort')).toHaveLength(0);
  expect(getEventListeners(fetchSignal!, 'abort')).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('times out waiting for response headers after a Node stream finishes uploading', async () => {
  vi.useFakeTimers();
  const parent = new AbortController();
  const transport: typeof fetch = async (_input, init) => {
    expect(await new Response(init?.body).text()).toBe('uploaded');
    const signal = init!.signal!;
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  const body = Readable.from([Buffer.from('uploaded')]);
  const response = createTimedFetch(transport, parent.signal)(url, { method: 'PUT', body: body as unknown as BodyInit });
  const rejected = expect(response).rejects.toThrow('Request timed out');
  await vi.advanceTimersByTimeAsync(30_000);
  await rejected;
  expect(body.readableEnded).toBe(true);
  expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('cancels the source on an early PUT rejection and keeps the error response readable', async () => {
  vi.useFakeTimers();
  const parent = new AbortController();
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ cancel });
  const problem = { error: { code: 'upload_limit_exceeded' } };
  const transport: typeof fetch = async () => Response.json(problem, { status: 403 });
  const response = await createTimedFetch(transport, parent.signal)(url, { method: 'PUT', body });
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual(problem);
  expect(cancel).toHaveBeenCalledOnce();
  expect(body.locked).toBe(false);
  expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});
