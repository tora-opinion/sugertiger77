import { expect, it } from 'vitest';
import {
  AI_ADDON_MONTHLY_BUDGET_MICROUSD,
  AI_ADDON_PRICE_JPY,
  PAID_PLAN_IDS,
  PLAN_LLM_MONTHLY_BUDGET_MICROUSD,
  PLAN_PRICE_JPY,
  PLAN_QUOTA_BYTES,
  llmMonthlyBudgetMicroUsd,
  type PaidPlanId,
  type PlanId,
} from 'r2-vault-contracts';

// Cloudflare R2 料金表（T25 の前提にある 2027 年以降の Standard 保存単価）。
// https://developers.cloudflare.com/r2/pricing/
// 安全側に倒して 1 GB = 10^9 bytes とし、アカウント共通の無料枠 10 GB は引かない。
const R2_USD_PER_GB_MONTH = 0.0185;
const BYTES_PER_GB = 1000 ** 3;

// T25 の月次試算で固定した為替と消費税率。Stripe 手数料は税込価格に掛ける。
const JPY_PER_USD = 150;
const TAX_RATE = 0.10;
const STRIPE_FEE_RATE = 0.036; // https://stripe.com/jp/pricing
const MIN_MARGIN_JPY: Record<PaidPlanId, number> = { plus: 0, pro: 300, ultra: 300 };

function netRevenueJpy(priceJpy: number): number {
  return priceJpy / (1 + TAX_RATE) - priceJpy * STRIPE_FEE_RATE;
}

function baseMarginJpy(plan: PlanId): number {
  const storageUsd = PLAN_QUOTA_BYTES[plan] / BYTES_PER_GB * R2_USD_PER_GB_MONTH;
  return netRevenueJpy(PLAN_PRICE_JPY[plan]) - storageUsd * JPY_PER_USD;
}

const addonMarginJpy = netRevenueJpy(AI_ADDON_PRICE_JPY) - AI_ADDON_MONTHLY_BUDGET_MICROUSD / 1_000_000 * JPY_PER_USD;

it.each(PAID_PLAN_IDS)('%s alone meets its monthly margin at full storage', (plan) => {
  expect(PLAN_LLM_MONTHLY_BUDGET_MICROUSD[plan]).toBe(0);
  expect(baseMarginJpy(plan)).toBeGreaterThanOrEqual(MIN_MARGIN_JPY[plan]);
});

it('retains at least 100 JPY per month on the AI add-on at full budget', () => {
  expect(addonMarginJpy).toBeGreaterThanOrEqual(100);
});

it.each(PAID_PLAN_IDS)('%s with the AI add-on remains profitable at full storage and AI usage', (plan) => {
  expect(llmMonthlyBudgetMicroUsd(plan, true)).toBe(AI_ADDON_MONTHLY_BUDGET_MICROUSD);
  expect(baseMarginJpy(plan) + addonMarginJpy).toBeGreaterThan(0);
});

it('keeps the monthly loss on a full free account below 50 JPY', () => {
  // Free も 5 GiB を使い切ると月約 14.9 円の保存料が発生する。
  expect(llmMonthlyBudgetMicroUsd('free', true)).toBe(0);
  const lossJpy = -baseMarginJpy('free');
  expect(lossJpy).toBeGreaterThan(0);
  expect(lossJpy).toBeLessThan(50);
});
