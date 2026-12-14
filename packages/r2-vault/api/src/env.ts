// 司令塔が管理。変更が必要なら報告に書くこと。
export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;

  // secrets
  JWT_SECRET: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
  STRIPE_SECRET_KEY: string;
  STRIPE_WEBHOOK_SECRET: string;
  OPENAI_API_KEY: string;

  // vars
  R2_ACCOUNT_ID: string;
  R2_BUCKET_NAME: string;
  DOWNLOAD_MODE?: string;
  UPLOAD_OPS_LIMIT_FREE?: string;
  UPLOAD_OPS_LIMIT_PLUS?: string;
  UPLOAD_OPS_LIMIT_PRO?: string;
  UPLOAD_OPS_LIMIT_ULTRA?: string;
  MANIFEST_OPS_LIMIT?: string;
  APP_URL: string;
  LLM_MODEL: string;
  STRIPE_PRICE_PLUS: string;
  STRIPE_PRICE_PRO: string;
  STRIPE_PRICE_ULTRA: string;
  STRIPE_PRICE_AI?: string;
  STRIPE_LEGACY_PRICE_MAP?: string;
  /** 販売を切り替えた後も、既存契約の旧 AI Price を識別するためのカンマ区切り一覧（任意） */
  STRIPE_LEGACY_PRICE_AI?: string;
}
