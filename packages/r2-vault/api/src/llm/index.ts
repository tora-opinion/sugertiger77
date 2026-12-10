// 担当E: LLMプロキシ。このファイルと llm/ 配下だけ編集してよい。
import type { Env } from '../env.js';

/** POST /v1/llm/classify を担当 */
export async function handleLlm(
  _req: Request,
  _env: Env,
  _ctx: ExecutionContext,
): Promise<Response | null> {
  return null; // E が実装
}
