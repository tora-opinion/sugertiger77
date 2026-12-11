// 司令塔が管理するルーター。各担当は自分のモジュール(auth/storage/billing/llm)だけ実装する。
// 各ハンドラは「自分の担当パスでなければ null」を返し、担当なら Response を返す。
import type { Env } from './env.js';
import { handleAuth } from './auth/index.js'; //       D
import { handleStorage } from './storage/index.js'; // D
import { handleBilling } from './billing/index.js'; // E
import { handleLlm } from './llm/index.js'; //         E
import { sweepOrphans } from './storage/index.js';

export type Handler = (req: Request, env: Env, ctx: ExecutionContext) => Promise<Response | null>;

const handlers: Handler[] = [handleAuth, handleStorage, handleBilling, handleLlm];

async function fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  try {
    for (const h of handlers) {
      const res = await h(req, env, ctx);
      if (res) return res;
    }
    return Response.json(
      { error: { code: 'not_found', message: 'not found' } },
      { status: 404 },
    );
  } catch (e) {
    console.error('unhandled', e instanceof Error ? e.message : String(e));
    return Response.json(
      { error: { code: 'internal', message: 'internal error' } },
      { status: 500 },
    );
  }
}

export async function scheduled(
  controller: ScheduledController,
  env: Env,
  _ctx: ExecutionContext,
): Promise<void> {
  await sweepOrphans(env, new Date(controller.scheduledTime));
}

export default {
  fetch,
  scheduled,
} satisfies ExportedHandler<Env>;
