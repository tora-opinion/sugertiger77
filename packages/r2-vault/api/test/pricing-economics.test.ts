import { expect, it } from 'vitest';
import {
  PAID_PLAN_IDS,
  PLAN_LLM_MONTHLY_BUDGET_MICROUSD,
  PLAN_PRICE_JPY,
  PLAN_QUOTA_BYTES,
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

function monthlyEconomics(plan: PlanId) {
  const priceJpy = PLAN_PRICE_JPY[plan];
  const netRevenueJpy = priceJpy / (1 + TAX_RATE) - priceJpy * STRIPE_FEE_RATE;
  const storageUsd = PLAN_QUOTA_BYTES[plan] / BYTES_PER_GB * R2_USD_PER_GB_MONTH;
  const aiUsd = PLAN_LLM_MONTHLY_BUDGET_MICROUSD[plan] / 1_000_000;
  const costJpy = (storageUsd + aiUsd) * JPY_PER_USD;
  return { netRevenueJpy, costJpy };
}

it.each(PAID_PLAN_IDS)('%s covers full storage and AI usage with the required monthly margin', (plan) => {
  const { netRevenueJpy, costJpy } = monthlyEconomics(plan);
  expect(costJpy).toBeLessThan(netRevenueJpy);
  expect(netRevenueJpy - costJpy).toBeGreaterThanOrEqual(MIN_MARGIN_JPY[plan]);
});

it('keeps the monthly loss on a full free account below 50 JPY', () => {
  // Free も 5 GiB を使い切ると月約 14.9 円の保存料が発生する。
  const { netRevenueJpy, costJpy } = monthlyEconomics('free');
  const lossJpy = costJpy - netRevenueJpy;
  expect(lossJpy).toBeGreaterThan(0);
  expect(lossJpy).toBeLessThan(50);
});
