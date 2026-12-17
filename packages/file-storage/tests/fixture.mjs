import '../../rate-limiter/tests/pages-imports.mjs';
import { createNamespace } from '../../rate-limiter/tests/fixture.mjs';

const fixedLengthStreamSizes = new WeakMap();
const NativeFixedLengthStream = globalThis.FixedLengthStream;
globalThis.FixedLengthStream = NativeFixedLengthStream
  ? class extends NativeFixedLengthStream {
      constructor(length) {
        super(length);
        fixedLengthStreamSizes.set(this.readable, length);
      }
    }
  : class {
      constructor(length) {
        let written = 0;
        const stream = new TransformStream({
          transform(chunk, controller) {
            written += chunk.byteLength;
            if (written > length) throw new RangeError('FixedLengthStream overflow');
            controller.enqueue(chunk);
          },
          flush() {
            if (written !== length) throw new RangeError('FixedLengthStream incomplete');
          },
        });
        this.readable = stream.readable;
        this.writable = stream.writable;
        fixedLengthStreamSizes.set(this.readable, length);
      }
    };

class MemoryKV {
  values = new Map();
  ttl = new Map();
  async get(key, type) {
    const value = this.values.get(key) ?? null;
    return type === 'json' ? JSON.parse(value) : value;
  }
  async put(key, value, options) {
    this.values.set(key, value);
    this.ttl.set(key, options?.expirationTtl);
  }
  async delete(key) {
    this.values.delete(key);
  }
}

export function fixture() {
  const kv = new MemoryKV();
  const writes = [];
  const uploadCalls = [];
  const upload = {
    uploadId: 'test-upload',
    aborts: 0,
    async abort() { this.aborts++; },
    async uploadPart(partNumber, data, options) {
      const knownLength = fixedLengthStreamSizes.get(data);
      uploadCalls.push({ streaming: data instanceof ReadableStream, knownLength, contentLength: options?.contentLength });
      if (knownLength === undefined || options?.contentLength !== undefined) {
        throw new TypeError('R2 uploadPart requires a runtime-known length on the input stream');
      }
      const size = (await new Response(data).arrayBuffer()).byteLength;
      writes.push([partNumber, size]);
      return { partNumber, etag: 'etag-' + partNumber };
    },
  };
  const bucket = {
    async createMultipartUpload(key, options) {
      this.metadata = options.customMetadata;
      return upload;
    },
    resumeMultipartUpload() { return upload; },
    async head() { return null; },
  };
  const env = {
    FILE_BUCKET: bucket, UPLOAD_STATE_KV: kv,
    RATE_LIMITER_DO: createNamespace(), API_KEYS_KV: new MemoryKV(),
    PART_SIZE: '8', MAX_FILE_SIZE: '100', CDN_HOST: 'cdn.test',
  };
  function context(method, body, headers) {
    return {
      env, params: { uploadId: upload.uploadId },
      data: { auth: { apiKeyId: 'owner' } },
      request: new Request('http://localhost/', { method, body, headers }),
    };
  }
  return { env, kv, upload, bucket, writes, uploadCalls, context };
}
