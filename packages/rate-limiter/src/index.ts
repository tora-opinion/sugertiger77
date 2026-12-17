import { checkWindow, type WindowState } from './window.ts';

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export class RateLimiter implements DurableObject {
  private readonly storage: DurableObjectStorage;

  constructor(state: DurableObjectState) {
    this.storage = state.storage;
    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS rate_window (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        count INTEGER NOT NULL,
        resetAt INTEGER NOT NULL
      )
    `);
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const body = await request.json<unknown>().catch(() => null);
    if (!body || typeof body !== 'object' || !('max' in body) || !('windowSec' in body)) {
      return new Response('Invalid rate limit', { status: 400 });
    }
    const { max, windowSec } = body;
    const now = Math.floor(Date.now() / 1000);
    if (!positiveInteger(max) || !positiveInteger(windowSec) || !Number.isSafeInteger(now + windowSec)) {
      return new Response('Invalid rate limit', { status: 400 });
    }

    // One object per key. No await between reading the window and charging it.
    const result = this.storage.transactionSync(() => {
      const sql = this.storage.sql;
      const [previous] = sql.exec<WindowState>('SELECT count, resetAt FROM rate_window WHERE id = 1').toArray();
      const { count, allowed, remaining, resetAt } = checkWindow(previous, now, max, windowSec);
      if (allowed) {
        sql.exec('INSERT OR REPLACE INTO rate_window (id, count, resetAt) VALUES (1, ?, ?)', count, resetAt);
      }
      return { allowed, remaining, resetAt };
    });
    return Response.json(result);
  }
}

export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
} satisfies ExportedHandler;
