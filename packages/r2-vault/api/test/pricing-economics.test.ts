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
import { aiAddonBudgetForRemainingPeriodMicroUsd } from '../src/billing/index.js';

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

// 日割り課金と日割り予算の採算ガード。予算の付与額は api/src/billing/index.ts の実装そのもので計算する。
const PERIOD_MS = 30 * 24 * 60 * 60 * 1000;
const PERIOD_START_ISO = '2027-01-01T00:00:00.000Z';
const PERIOD_END_ISO = '2027-01-31T00:00:00.000Z';
const PERIOD_START_MS = Date.parse(PERIOD_START_ISO);

function llmCostJpy(microusd: number): number {
  return microusd / 1_000_000 * JPY_PER_USD;
}

function proratedNetRevenueJpy(remainingMs: number): number {
  return netRevenueJpy(AI_ADDON_PRICE_JPY * remainingMs / PERIOD_MS);
}

it.each([
  ['one hour', 60 * 60 * 1000],
  ['one day', 24 * 60 * 60 * 1000],
  ['half the period', PERIOD_MS / 2],
  ['almost the whole period', PERIOD_MS - 60 * 1000],
])('stays profitable when the add-on is enabled %s before the period end, used up, and disabled at once', (_label, remainingMs) => {
  const nowMs = Date.parse(PERIOD_END_ISO) - remainingMs;
  const granted = aiAddonBudgetForRemainingPeriodMicroUsd(PERIOD_START_ISO, PERIOD_END_ISO, nowMs);
  expect(granted).not.toBeNull();
  // 最悪ケース: 付与された予算をすべて使い切り、すぐ解除する。返金はしないので売上は日割り分のまま。
  expect(llmCostJpy(granted!)).toBeLessThanOrEqual(proratedNetRevenueJpy(remainingMs));
});

it('stays profitable when the add-on is repeatedly enabled and disabled within one period', () => {
  // 最悪ケース: 再追加のたびに残り期間分が日割り請求され、予算は合計 1 ドルまで積み上がる。
  // 予算を毎回使い切っても、実コストは累計の日割り売上（税・手数料控除後）を超えない。
  let grantedTotal = 0;
  let revenueJpy = 0;
  const enableTimes = [0.9, 0.7, 0.5, 0.3, 0.1, 0.02].map((fraction) => PERIOD_START_MS + PERIOD_MS * fraction);
  for (const nowMs of enableTimes) {
    const remainingMs = Date.parse(PERIOD_END_ISO) - nowMs;
    const grant = aiAddonBudgetForRemainingPeriodMicroUsd(PERIOD_START_ISO, PERIOD_END_ISO, nowMs)!;
    grantedTotal = Math.min(grantedTotal + grant, AI_ADDON_MONTHLY_BUDGET_MICROUSD);
    revenueJpy += proratedNetRevenueJpy(remainingMs);
  }
  expect(grantedTotal).toBe(AI_ADDON_MONTHLY_BUDGET_MICROUSD);
  expect(llmCostJpy(grantedTotal)).toBeLessThanOrEqual(revenueJpy);
});

it('stays profitable per period even when usage straddles a renewal boundary', () => {
  // 最悪ケース: 期末ぎりぎりに予算を使い切り、更新直後に新しい期間の予算も使い切る。
  // どちらの期間も対応する請求（日割りまたは全額）があり、期間ごとの採算は変わらない。
  const endNow = Date.parse(PERIOD_END_ISO) - 60 * 1000;
  const tailGrant = aiAddonBudgetForRemainingPeriodMicroUsd(PERIOD_START_ISO, PERIOD_END_ISO, endNow)!;
  const tailRevenue = proratedNetRevenueJpy(Date.parse(PERIOD_END_ISO) - endNow);
  expect(llmCostJpy(tailGrant)).toBeLessThanOrEqual(tailRevenue);
  // 更新後の新期間: 全額請求に対して予算は最大 1 ドル（既存の満額テストと同じ比率）。
  expect(llmCostJpy(AI_ADDON_MONTHLY_BUDGET_MICROUSD)).toBeLessThanOrEqual(netRevenueJpy(AI_ADDON_PRICE_JPY));
});
