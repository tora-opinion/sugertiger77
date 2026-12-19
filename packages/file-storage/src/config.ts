export const config = {
  maxFileSize: 95 * 1024 * 1024 * 10_000, // ~927GiB (95MiB x 10,000 multipart parts)
  partSize: 95 * 1024 * 1024, // 95MiB, below Cloudflare's 100MB request limit
  smallFileThreshold: 10 * 1024 * 1024, // 10MB
  wsBufferedFileLimit: 2 * 1024 * 1024, // Keep eight simultaneous buffered WebSocket uploads below Worker memory limits.
  rateLimits: {
    upload: { max: 100, windowSec: 60 },
    part: { max: 12_000, windowSec: 60 },
    cdn: { max: 200, windowSec: 60 },
  },
  corsOrigins: [
    'https://cdn.sugertiger77.com',
    'https://up.sugertiger77.com',
    'http://localhost:8788',
  ],
} as const;

export function getConfig(env: {
  MAX_FILE_SIZE?: string;
  PART_SIZE?: string;
  RATE_LIMIT_UPLOAD?: string;
  RATE_LIMIT_PART?: string;
  RATE_LIMIT_CDN?: string;
  CDN_HOST?: string;
  UPLOAD_HOST?: string;
}) {
  const cdnHost = env.CDN_HOST || 'cdn.sugertiger77.com';
  const uploadHost = env.UPLOAD_HOST || 'up.sugertiger77.com';
  const requestedPartSize = Number(env.PART_SIZE);
  const partSize = Number.isSafeInteger(requestedPartSize) && requestedPartSize > 0
    ? Math.min(requestedPartSize, config.partSize)
    : config.partSize;
  const requestedMaxFileSize = Number(env.MAX_FILE_SIZE);
  const maxFileSize = Number.isSafeInteger(requestedMaxFileSize) && requestedMaxFileSize > 0
    ? Math.min(requestedMaxFileSize, partSize * 10_000)
    : Math.min(config.maxFileSize, partSize * 10_000);
  return {
    maxFileSize,
    partSize,
    smallFileThreshold: config.smallFileThreshold,
    wsBufferedFileLimit: config.wsBufferedFileLimit,
    rateLimits: {
      upload: {
        max: Number(env.RATE_LIMIT_UPLOAD) || config.rateLimits.upload.max,
        windowSec: 60,
      },
      part: {
        max: Number(env.RATE_LIMIT_PART) || config.rateLimits.part.max,
        windowSec: config.rateLimits.part.windowSec,
      },
      cdn: {
        max: Number(env.RATE_LIMIT_CDN) || config.rateLimits.cdn.max,
        windowSec: 60,
      },
    },
    corsOrigins: [
      `https://${cdnHost}`,
      `https://${uploadHost}`,
      'http://localhost:8788',
    ],
  };
}
