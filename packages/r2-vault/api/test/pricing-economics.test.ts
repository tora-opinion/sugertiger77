import { expect, it } from 'vitest';
import {
  AI_ADDON_MONTHLY_BUDGET_MICROUSD,
  AI_ADDON_PRICE_JPY,
  PAID_PLAN_IDS,
  PLAN_LLM_MONTHLY_BUDGET_MICROUSD,
  PLAN_MONTHLY_UPLOAD_OPS,
  PLAN_PRICE_JPY,
  PLAN_QUOTA_BYTES,
  llmMonthlyBudgetMicroUsd,
  type PaidPlanId,
  type PlanId,
} from 'r2-vault-contracts';
import { aiAddonBudgetMicroUsdForPaidJpy } from '../src/billing/index.js';
import { DEFAULT_MANIFEST_OPS_LIMIT } from '../src/storage/upload-ops.js';

// Cloudflare R2 料金表（T25 の前提にある 2027 年以降の Standard 保存単価）。
// https://developers.cloudflare.com/r2/pricing/
// 安全側に倒して 1 GB = 10^9 bytes とし、アカウント共通の無料枠 10 GB は引かない。
const R2_USD_PER_GB_MONTH = 0.0185;
const R2_USD_PER_MILLION_CLASS_A = 4.50;
const BYTES_PER_GB = 1000 ** 3;

// T25 の月次試算で固定した為替と消費税率。Stripe 手数料は税込価格に掛ける。
// 本体プランと AI オプションのサブスク売上には、
// 決済手数料 3.6% に加えて Stripe Billing 0.7% を差し引く。
const JPY_PER_USD = 150;
const TAX_RATE = 0.10;
const STRIPE_PAYMENTS_FEE_RATE = 0.036; // https://stripe.com/jp/pricing
const STRIPE_BILLING_FEE_RATE = 0.007;
const STRIPE_FEE_RATE = STRIPE_PAYMENTS_FEE_RATE + STRIPE_BILLING_FEE_RATE;
const MIN_MARGIN_JPY: Record<PaidPlanId, number> = { plus: 0, pro: 300, ultra: 300 };

function netRevenueJpy(priceJpy: number): number {
  return priceJpy / (1 + TAX_RATE) - priceJpy * STRIPE_FEE_RATE;
}

function baseMarginJpy(plan: PlanId): number {
  const storageUsd = PLAN_QUOTA_BYTES[plan] / BYTES_PER_GB * R2_USD_PER_GB_MONTH;
  return netRevenueJpy(PLAN_PRICE_JPY[plan]) - storageUsd * JPY_PER_USD;
}

function marginAtFullUploadUsageJpy(plan: PlanId): number {
  // R2 の無料枠は引かない。Class B、Workers、D1 の費用はこの試算の対象外。
  const operations = PLAN_MONTHLY_UPLOAD_OPS[plan] + DEFAULT_MANIFEST_OPS_LIMIT;
  const classACostJpy = operations / 1_000_000 * R2_USD_PER_MILLION_CLASS_A * JPY_PER_USD;
  return baseMarginJpy(plan) - classACostJpy;
}

function llmCostJpy(microusd: number): number {
  return microusd / 1_000_000 * JPY_PER_USD;
}

function ledgerGrantMicroUsd(paidLinesJpy: readonly number[]): number {
  return Math.min(
    paidLinesJpy.reduce((sum, paidJpy) => sum + aiAddonBudgetMicroUsdForPaidJpy(paidJpy), 0),
    AI_ADDON_MONTHLY_BUDGET_MICROUSD,
  );
}

function expectAiLedgerProfitable(paidLinesJpy: readonly number[]): void {
  const paidTotalJpy = paidLinesJpy.reduce((sum, paidJpy) => sum + paidJpy, 0);
  expect(llmCostJpy(ledgerGrantMicroUsd(paidLinesJpy))).toBeLessThanOrEqual(netRevenueJpy(paidTotalJpy));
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
  expect(llmMonthlyBudgetMicroUsd('free', true)).toBe(0);
  const lossJpy = -baseMarginJpy('free');
  expect(lossJpy).toBeGreaterThan(0);
  expect(lossJpy).toBeLessThan(50);
});

it.each([['plus', 0], ['pro', 200], ['ultra', 200]] as const)(
  '%s meets its margin floor at full storage and both upload limits', (plan, marginFloor) => {
    expect(marginAtFullUploadUsageJpy(plan)).toBeGreaterThanOrEqual(marginFloor);
  },
);

it('budgets for 10,000 monthly manifest writes per account', () => {
  expect(DEFAULT_MANIFEST_OPS_LIMIT).toBe(10_000);
  expect(DEFAULT_MANIFEST_OPS_LIMIT / 1_000_000 * R2_USD_PER_MILLION_CLASS_A * JPY_PER_USD).toBe(6.75);
});

it('keeps free account losses below 50 JPY at full storage and both upload limits', () => {
  expect(-marginAtFullUploadUsageJpy('free')).toBeLessThan(50);
});

it.each([
  ['zero yen', [0]],
  ['one yen', [1]],
  ['a fractional yen calculation before Stripe rounding', [0.37]],
  ['a discounted full-month line', [240]],
  ['a prorated line', [150]],
  ['multiple invoices in one period', [150, 100, 50]],
  ['discounted lines across multiple invoices', [120, 119, 1]],
  ['payments above the monthly price capped at one dollar', [300, 300]],
] as const)('keeps AI cost within net revenue for %s', (_label, paidLinesJpy) => {
  expectAiLedgerProfitable(paidLinesJpy);
});

it('converts paid yen with the same floor rule as the ledger', () => {
  expect(aiAddonBudgetMicroUsdForPaidJpy(0)).toBe(0);
  expect(aiAddonBudgetMicroUsdForPaidJpy(1)).toBe(3_333);
  expect(aiAddonBudgetMicroUsdForPaidJpy(150)).toBe(500_000);
  expect(aiAddonBudgetMicroUsdForPaidJpy(AI_ADDON_PRICE_JPY)).toBe(AI_ADDON_MONTHLY_BUDGET_MICROUSD);
});
