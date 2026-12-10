// 担当D: ストレージ。このファイルと storage/ 配下だけ編集してよい。
import type { Env } from '../env.js';

/** POST /v1/storage/upload-urls, /download-urls, /commit を担当 */
export async function handleStorage(
  _req: Request,
  _env: Env,
  _ctx: ExecutionContext,
): Promise<Response | null> {
  return null; // D が実装
}
