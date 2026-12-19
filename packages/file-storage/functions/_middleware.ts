import type { Env, RequestAuth } from '../src/types';
import { checkApiKeyRateLimit, checkRateLimit } from '../src/protection/rate-limiter';
import { errorResponse, corsHeaders } from '../src/utils/response';
import { getConfig } from '../src/config';
import { validateApiKey } from '../src/auth/api-key';

interface Context {
  request: Request;
  env: Env;
  next: () => Promise<Response>;
  data: Record<string, unknown> & { auth?: RequestAuth };
}

// /{id} および /{id}/raw の両方にマッチ
const CDN_PATH_PATTERN = /^\/[0-9a-f]{16}(\/raw)?$/;

// Domain-based routing middleware
async function domainRoutingMiddleware(context: Context): Promise<Response> {
  const url = new URL(context.request.url);
  const host = url.hostname;
  const cdnHost = context.env.CDN_HOST || 'cdn.sugertiger77.com';
  const uploadHost = context.env.UPLOAD_HOST || 'up.sugertiger77.com';

  // cdn.sugertiger77.com - CDN配信専用 (/{id} と /{id}/raw のみ許可)
  if (host === cdnHost) {
    if (!CDN_PATH_PATTERN.test(url.pathname)) {
      return errorResponse('Not found', 404, context.request.headers.get('origin'), context.env);
    }
  }

  // up.sugertiger77.com - アップロード/削除専用 (/{id} と /{id}/raw は不可)
  if (host === uploadHost) {
    if (CDN_PATH_PATTERN.test(url.pathname)) {
      return errorResponse(
        `File download not available on this domain. Use ${cdnHost}`,
        403,
        context.request.headers.get('origin'),
        context.env,
      );
    }
    return context.next();
  }

  // Allow localhost / 127.0.0.1 for local development
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]'
  ) {
    return context.next();
  }

  // Reject unrecognized hostnames (e.g., default *.pages.dev)
  if (host !== cdnHost) {
    return errorResponse(
      'Not found',
      404,
      context.request.headers.get('origin'),
      context.env,
    );
  }

  return context.next();
}

async function securityMiddleware(context: Context): Promise<Response> {
  const url = new URL(context.request.url);
  const isApiPath = url.pathname.startsWith('/api/');
  try {
    const response = await context.next();
    // Rebuilding a WebSocket upgrade response discards its attached socket.
    if (response.status === 101 || (response as Response & { webSocket?: unknown }).webSocket) {
      return response;
    }
    const origin = context.request.headers.get('origin');
    const cors = corsHeaders(origin, context.env);

    const headers = new Headers(response.headers);
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('X-Frame-Options', 'DENY');
    headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (isApiPath) {
      headers.set('Cache-Control', 'no-store');
    }
    for (const [k, v] of Object.entries(cors)) {
      if (v) headers.set(k, v);
    }

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch (err) {
    console.error('securityMiddleware error:', err);
    if (isApiPath) {
      return errorResponse('Internal Server Error', 500, context.request.headers.get('origin'), context.env);
    }
    return new Response('Internal Server Error', { status: 500 });
  }
}

async function rateLimitMiddleware(context: Context): Promise<Response> {
  try {
    const url = new URL(context.request.url);
    const cfg = getConfig(context.env);

    // Upload starts and part PUTs have independent per-key budgets.
    const isPart = context.request.method === 'PUT' &&
      /^\/api\/upload\/[^/]+\/part\/[^/]+\/?$/.test(url.pathname);
    let limiter: 'part' | 'upload' | 'cdn';
    let identity: string;
    if (isPart || url.pathname === '/api/upload' || url.pathname === '/api/upload/start') {
      const apiKeyId = context.data.auth?.apiKeyId;
      if (!apiKeyId) return context.next();
      limiter = isPart ? 'part' : 'upload';
      identity = apiKeyId;
    } else if (url.pathname.startsWith('/cdn/') || CDN_PATH_PATTERN.test(url.pathname)) {
      limiter = 'cdn';
      identity = context.request.headers.get('cf-connecting-ip') || 'unknown';
    } else {
      return context.next();
    }

    const result = limiter === 'cdn'
      ? await checkRateLimit(
        context.env,
        `cdn:${identity}`,
        cfg.rateLimits.cdn.max,
        cfg.rateLimits.cdn.windowSec,
        'cdn',
      )
      : await checkApiKeyRateLimit(context.env, limiter, identity);
    const origin = context.request.headers.get('origin');
    if (result.unavailable) return errorResponse('Rate limiter unavailable', 503, origin, context.env);
    if (!result.allowed) return errorResponse('Rate limit exceeded', 429, origin, context.env);
    return context.next();
  } catch (err) {
    console.error('rateLimitMiddleware error:', err);
    return errorResponse('Rate limiter unavailable', 503, context.request.headers.get('origin'), context.env);
  }
}

async function authMiddleware(context: Context): Promise<Response> {
  try {
    const url = new URL(context.request.url);

    if (!url.pathname.startsWith('/api/')) {
      return context.next();
    }

    const authHeader = context.request.headers.get('authorization');
    const auth = await validateApiKey(context.env.API_KEYS_KV, authHeader);
    context.data.auth = {
      apiKeyId: auth.valid && auth.keyId ? auth.keyId : null,
      keyData: auth.valid && auth.keyData ? auth.keyData : null,
    };

    return context.next();
  } catch (err) {
    console.error('authMiddleware error:', err);
    context.data.auth = { apiKeyId: null, keyData: null };
    return context.next();
  }
}

export const onRequest = [
  securityMiddleware,
  domainRoutingMiddleware,
  authMiddleware,
  rateLimitMiddleware,
];
