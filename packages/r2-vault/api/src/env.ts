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
  ANTHROPIC_API_KEY: string;

  // vars
  R2_ACCOUNT_ID: string;
  R2_BUCKET_NAME: string;
  APP_URL: string;
  LLM_MODEL: string;
  LLM_MONTHLY_CALL_LIMIT: string;
  STRIPE_PRICE_BASIC: string;
  STRIPE_PRICE_PLUS: string;
  STRIPE_PRICE_PRO: string;
}
