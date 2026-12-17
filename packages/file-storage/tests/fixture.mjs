import { registerHooks } from 'node:module';

// Pages bundles extensionless relative imports. Resolve them for Node's TS loader.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && !specifier.endsWith('.ts') && context.parentURL?.endsWith('.ts')) {
      return next(specifier + '.ts', context);
    }
    return next(specifier, context);
  },
});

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
  const upload = {
    uploadId: 'test-upload',
    aborts: 0,
    async abort() { this.aborts++; },
    async uploadPart(partNumber, data) {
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
    RATE_LIMIT_KV: new MemoryKV(), API_KEYS_KV: new MemoryKV(),
    PART_SIZE: '8', MAX_FILE_SIZE: '100', CDN_HOST: 'cdn.test',
  };
  function context(method, body, headers) {
    return {
      env, params: { uploadId: upload.uploadId },
      data: { auth: { apiKeyId: 'owner' } },
      request: new Request('http://localhost/', { method, body, headers }),
    };
  }
  return { env, kv, upload, bucket, writes, context };
}
