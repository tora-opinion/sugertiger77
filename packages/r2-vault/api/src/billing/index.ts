// 担当E: Stripe課金。このファイルと billing/ 配下だけ編集してよい。
import Stripe from 'stripe';
import {
  AI_ADDON_ELIGIBLE_PLANS,
  AI_ADDON_MONTHLY_BUDGET_MICROUSD,
  AI_ADDON_PRICE_JPY,
  PAID_PLAN_IDS,
  effectiveLlmModel,
  isSubscriptionUsable,
  llmModelPriceUsdPerMillionTokens,
} from 'r2-vault-contracts';
import type {
  AiAddonResponse,
  ApiErrorCode,
  AuthedUser,
  PaidPlanId,
  SubscriptionRecord,
  SubscriptionStatus,
  SubscriptionStore,
} from 'r2-vault-contracts';
import {
  authenticate,
  createSubscriptionStore,
  type InternalSubscriptionRecord,
  type InternalSubscriptionStore,
} from '../auth/index.js';
import { isAccountUnavailable } from '../auth/account-state.js';
import type { Env } from '../env.js';

export interface BillingEnv extends Env {
  /** Comma-separated AI Price IDs for existing subscriptions only. */
  STRIPE_LEGACY_PRICE_AI?: string;
}

const STATE_EVENT_TYPES = new Set([
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.paid',
  'invoice.payment_failed',
]);
const BILLING_PATHS = new Set([
  '/v1/billing/checkout',
  '/v1/billing/ai-addon',
  '/v1/billing/portal',
  '/v1/billing/webhook',
]);

type Authenticator = (req: Request, env: Env) => Promise<AuthedUser | null>;

export interface BillingClock {
  now(): number;
}

export interface StripeLikeClient {
  customers: {
    create(
      params: Stripe.CustomerCreateParams,
      options?: Stripe.RequestOptions,
    ): Promise<Stripe.Customer>;
  };
  checkout: {
    sessions: {
      create(
        params: Stripe.Checkout.SessionCreateParams,
        options?: Stripe.RequestOptions,
      ): Promise<Stripe.Checkout.Session>;
      list(params: Stripe.Checkout.SessionListParams): Promise<{ data: unknown[]; has_more: boolean }>;
      expire(sessionId: string): Promise<unknown>;
    };
  };
  billingPortal: {
    sessions: {
      create(params: Stripe.BillingPortal.SessionCreateParams): Promise<Stripe.BillingPortal.Session>;
    };
  };
  subscriptions: {
    retrieve(subscriptionId: string): Promise<unknown>;
    update(
      subscriptionId: string,
      params: Stripe.SubscriptionUpdateParams,
      options?: Stripe.RequestOptions,
    ): Promise<unknown>;
    cancel(subscriptionId: string): Promise<unknown>;
    list(params: {
      customer: string;
      status: 'all';
      limit: number;
      starting_after?: string;
    }): Promise<{ data: unknown[]; has_more: boolean }>;
  };
  invoices: {
    retrieve(invoiceId: string): Promise<unknown>;
    listLineItems(
      invoiceId: string,
      params?: Stripe.InvoiceListLineItemsParams,
      options?: Stripe.RequestOptions,
    ): Promise<unknown>;
  };
  invoicePayments: {
    list(params: Stripe.InvoicePaymentListParams): Promise<unknown>;
  };
  charges: {
    retrieve(chargeId: string): Promise<unknown>;
    list(params: Stripe.ChargeListParams): Promise<unknown>;
  };
  disputes: {
    list(params: Stripe.DisputeListParams): Promise<unknown>;
  };
  webhooks: {
    constructEventAsync(
      payload: string,
      signature: string,
      secret: string,
      tolerance?: number,
      cryptoProvider?: Stripe.CryptoProvider,
    ): Promise<Stripe.Event>;
  };
}

export interface StripeEventRecord {
  id: string;
  eventCreated: number;
  eventType: string;
  customerId: string | null;
}

export type StripeEventClaim = 'claimed' | 'processed' | 'stale' | 'in_progress';

/**
 * A processed event store is deliberately separate from SubscriptionStore.
 * It gives tests an in-memory implementation and production a D1 implementation.
 */
export interface StripeEventStore {
  claim(event: StripeEventRecord): Promise<StripeEventClaim>;
  complete(eventId: string, processedAt: number): Promise<void>;
  release(eventId: string): Promise<void>;
}

export interface BillingDependencies {
  authenticate: Authenticator;
  store: InternalSubscriptionStore;
  stripe: StripeLikeClient;
  eventStore?: StripeEventStore;
  clock?: BillingClock;
  webhookCryptoProvider?: Stripe.CryptoProvider;
}

export type BillingHandler = (
  req: Request,
  env: BillingEnv,
  ctx: ExecutionContext,
) => Promise<Response | null>;

class BillingInputError extends Error {}
class BillingConfigurationError extends Error {}

const systemClock: BillingClock = { now: () => Date.now() };
const STRIPE_MINIMUM_INVOICE_AMOUNT_JPY = 50;
const AI_ADDON_CLOCK_ROUNDING_MARGIN_JPY = 10;
const MINIMUM_AI_ADDON_PRORATED_PAYMENT_JPY =
  STRIPE_MINIMUM_INVOICE_AMOUNT_JPY + AI_ADDON_CLOCK_ROUNDING_MARGIN_JPY;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPaidPlanId(value: unknown): value is PaidPlanId {
  return typeof value === 'string' && PAID_PLAN_IDS.includes(value as PaidPlanId);
}

function orderingCustomerId(event: StripeEventRecord): string | null {
  return STATE_EVENT_TYPES.has(event.eventType) ? event.customerId : null;
}

function apiError(
  status: number,
  code: ApiErrorCode,
  message: string,
): Response {
  return Response.json({ error: { code, message } }, { status });
}

function methodNotAllowed(): Response {
  return apiError(405, 'invalid_request', 'method not allowed');
}

function internalError(): Response {
  return apiError(500, 'internal', 'internal error');
}

function ok(): Response {
  return Response.json({ received: true }, { status: 200 });
}

function priceConfiguration(env: BillingEnv) {
  const salePrices: Record<PaidPlanId, string> = {
    plus: env.STRIPE_PRICE_PLUS,
    pro: env.STRIPE_PRICE_PRO,
    ultra: env.STRIPE_PRICE_ULTRA,
  };

  const plansByPrice = new Map<string, PaidPlanId>();
  function addPrice(id: string, plan: PaidPlanId) {
    if (!isNonEmptyString(id) || id !== id.trim()) {
      throw new BillingConfigurationError('stripe price is not configured');
    }
    if (plansByPrice.has(id)) {
      throw new BillingConfigurationError('stripe price is configured more than once');
    }
    plansByPrice.set(id, plan);
  }
  for (const plan of PAID_PLAN_IDS) addPrice(salePrices[plan], plan);

  if (env.STRIPE_LEGACY_PRICE_MAP !== undefined) {
    let legacy: unknown;
    try {
      legacy = JSON.parse(env.STRIPE_LEGACY_PRICE_MAP);
    } catch {
      throw new BillingConfigurationError('stripe legacy price map is invalid');
    }
    if (!isRecord(legacy)) throw new BillingConfigurationError('stripe legacy price map is invalid');
    for (const [id, plan] of Object.entries(legacy)) {
      if (!isPaidPlanId(plan)) throw new BillingConfigurationError('stripe legacy price plan is invalid');
      addPrice(id, plan);
    }
  }
  const aiSalePrice = isNonEmptyString(env.STRIPE_PRICE_AI) ? env.STRIPE_PRICE_AI : undefined;
  const aiPriceIds = new Set<string>();
  function addAiPrice(id: string) {
    if (!isNonEmptyString(id) || id !== id.trim() || plansByPrice.has(id) || aiPriceIds.has(id)) {
      throw new BillingConfigurationError('stripe AI price is invalid or configured more than once');
    }
    aiPriceIds.add(id);
  }
  if (aiSalePrice) addAiPrice(aiSalePrice);
  if (isNonEmptyString(env.STRIPE_LEGACY_PRICE_AI)) {
    for (const id of env.STRIPE_LEGACY_PRICE_AI.split(',')) addAiPrice(id.trim());
  }
  return { salePrices, plansByPrice, aiSalePrice, aiPriceIds };
}

type PriceConfiguration = ReturnType<typeof priceConfiguration>;

function requireAiSalePrice(prices: PriceConfiguration): string {
  if (!prices.aiSalePrice) throw new BillingConfigurationError('stripe AI price is not configured');
  return prices.aiSalePrice;
}

function appUrl(env: Env, path: string): string {
  if (!isNonEmptyString(env.APP_URL)) {
    throw new BillingConfigurationError('app url is not configured');
  }
  try {
    const base = new URL(env.APP_URL);
    if (base.protocol !== 'https:' && base.protocol !== 'http:') {
      throw new Error('unsupported app url protocol');
    }
    return new URL(path, base).toString();
  } catch {
    throw new BillingConfigurationError('app url is invalid');
  }
}

function readOptionalString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (value === undefined || value === null) return null;
  if (!isNonEmptyString(value)) throw new BillingInputError('invalid webhook payload');
  return value;
}

function readMetadata(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw new BillingInputError('invalid webhook payload');

  const metadata: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') throw new BillingInputError('invalid webhook payload');
    metadata[key] = item;
  }
  return metadata;
}

function readStripeId(value: unknown, required: boolean): string | null {
  if (value === undefined || value === null) {
    if (required) throw new BillingInputError('invalid webhook payload');
    return null;
  }
  if (isNonEmptyString(value)) return value;
  if (isRecord(value)) {
    const id = value.id;
    if (isNonEmptyString(id)) return id;
  }
  throw new BillingInputError('invalid webhook payload');
}

function periodEnd(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error('invalid Stripe billing period');
  }
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function subscriptionStatus(value: string): SubscriptionStatus {
  switch (value) {
    case 'active':
      return 'active';
    case 'trialing':
      return 'trialing';
    case 'past_due':
      return 'past_due';
    case 'canceled':
      return 'canceled';
    case 'incomplete':
    case 'unpaid':
    case 'paused':
      return 'past_due';
    case 'incomplete_expired':
      return 'canceled';
    default:
      return 'past_due';
  }
}

function priceIdFromItem(value: Record<string, unknown>): string {
  const price = value.price;
  if (isNonEmptyString(price)) return price;
  if (isRecord(price) && isNonEmptyString(price.id)) return price.id;
  throw new Error('invalid Stripe subscription item price');
}

type StripeCustomerItem = Record<string, unknown> & { id: string; status: string };

interface ParsedCheckoutEvent {
  kind: 'checkout';
  customerId: string | null;
  clientReferenceId: string | null;
  metadata: Record<string, string>;
}

interface ParsedSubscriptionEvent {
  kind: 'subscription';
  subscriptionId: string;
  customerId: string | null;
  userIdFromMetadata: string | null;
  deleted: boolean;
}

interface ParsedInvoiceEvent {
  kind: 'invoice';
  subscriptionId: string | null;
  customerId: string;
  paidInvoiceId: string | null;
}

interface ParsedInvoicePaymentEvent {
  kind: 'invoice-payment';
  invoiceId: string;
  invoicePaymentId: string;
}

interface ParsedChargeEvent {
  kind: 'charge';
  paymentIntentId: string | null;
}

interface ParsedUnknownEvent {
  kind: 'unknown';
  customerId: null;
}

type ParsedWebhookEvent =
  | ParsedCheckoutEvent
  | ParsedSubscriptionEvent
  | ParsedInvoiceEvent
  | ParsedInvoicePaymentEvent
  | ParsedChargeEvent
  | ParsedUnknownEvent;

interface ValidatedWebhookEvent {
  id: string;
  created: number;
  type: string;
  object: Record<string, unknown>;
}

function validateEvent(event: Stripe.Event): ValidatedWebhookEvent {
  const raw: unknown = event;
  if (!isRecord(raw)) throw new BillingInputError('invalid webhook payload');

  const id = raw.id;
  const created = raw.created;
  const type = raw.type;
  const data = raw.data;
  if (
    !isNonEmptyString(id) ||
    typeof created !== 'number' ||
    !Number.isSafeInteger(created) ||
    created < 0 ||
    !isNonEmptyString(type) ||
    !isRecord(data) ||
    !isRecord(data.object)
  ) {
    throw new BillingInputError('invalid webhook payload');
  }

  return { id, created, type, object: data.object };
}

function validateDisputeStatus(status: unknown): void {
  switch (status) {
    case 'needs_response':
    case 'under_review':
    case 'appeal_needs_response':
    case 'appeal_under_review':
    case 'lost':
    case 'won':
    case 'warning_closed':
    case 'warning_needs_response':
    case 'warning_under_review':
    case 'prevented':
      return;
    default:
      throw new Error('invalid Stripe dispute status');
  }
}

function parseChargeEvent({ type, object }: ValidatedWebhookEvent): ParsedChargeEvent {
  const dispute = type !== 'charge.refunded';
  if (!isNonEmptyString(object.id) ||
    (object.object !== undefined && object.object !== (dispute ? 'dispute' : 'charge')) ||
    (object.currency !== undefined && object.currency !== 'jpy')) {
    throw new BillingInputError('invalid webhook payload');
  }
  if (dispute) {
    readStripeId(object.charge, true);
    if (!isNonEmptyString(object.status)) throw new BillingInputError('invalid webhook payload');
  }
  // Validate supplied amounts, but never use the event snapshot for accounting.
  const amounts = dispute
    ? [object.amount]
    : [object.amount, object.amount_captured, object.amount_refunded].filter((amount) => amount !== undefined);
  for (const amount of amounts) {
    if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0) {
      throw new BillingInputError('invalid webhook payload');
    }
  }
  return { kind: 'charge', paymentIntentId: readStripeId(object.payment_intent, false) };
}

function parseEvent(event: ValidatedWebhookEvent): ParsedWebhookEvent {
  switch (event.type) {
    case 'charge.refunded':
    case 'charge.dispute.created':
    case 'charge.dispute.closed':
    case 'charge.dispute.funds_withdrawn':
    case 'charge.dispute.funds_reinstated':
      return parseChargeEvent(event);
    case 'checkout.session.completed': {
      const customerId = readStripeId(event.object.customer, false);
      const clientReferenceId = readOptionalString(event.object, 'client_reference_id');
      const metadata = readMetadata(event.object.metadata);
      return { kind: 'checkout', customerId, clientReferenceId, metadata };
    }
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      const subscriptionId = readOptionalString(event.object, 'id');
      if (subscriptionId === null) throw new BillingInputError('invalid webhook payload');
      const customerId = readStripeId(event.object.customer, false);
      const metadata = readMetadata(event.object.metadata);
      return {
        kind: 'subscription',
        subscriptionId,
        customerId,
        userIdFromMetadata: metadata.userId ?? null,
        deleted: event.type === 'customer.subscription.deleted',
      };
    }
    case 'invoice.paid':
    case 'invoice.payment_failed': {
      const customerId = readStripeId(event.object.customer, false);
      const paidInvoiceId = event.type === 'invoice.paid' ? readOptionalString(event.object, 'id') : null;
      if (event.type === 'invoice.paid' && paidInvoiceId === null) {
        throw new BillingInputError('invalid webhook payload');
      }
      if (customerId === null) return { kind: 'unknown', customerId: null };
      return {
        kind: 'invoice',
        customerId,
        subscriptionId: invoiceSubscriptionId(event.object),
        paidInvoiceId,
      };
    }
    case 'invoice_payment.paid': {
      const invoiceId = readStripeId(event.object.invoice, false);
      const invoicePaymentId = readOptionalString(event.object, 'id');
      if (invoiceId === null || invoicePaymentId === null) throw new BillingInputError('invalid webhook payload');
      return { kind: 'invoice-payment', invoiceId, invoicePaymentId };
    }
    default:
      return { kind: 'unknown', customerId: null };
  }
}

function invoiceSubscriptionId(invoice: Record<string, unknown>): string | null {
  const direct = invoice.subscription;
  if (direct !== undefined && direct !== null) return readStripeId(direct, false);
  const parent = invoice.parent;
  if (!isRecord(parent)) return null;
  const details = parent.subscription_details;
  if (!isRecord(details)) return null;
  const nested = details.subscription;
  if (nested === undefined || nested === null) return null;
  return readStripeId(nested, false);
}

function invoiceLinePriceId(line: Record<string, unknown>): string | null {
  let price = line.price;
  if (price === undefined || price === null) {
    const pricing = line.pricing;
    if (pricing === undefined || pricing === null) return null;
    if (!isRecord(pricing)) throw new Error('invalid Stripe invoice line pricing');
    const details = pricing.price_details;
    if (details === undefined || details === null) return null;
    if (!isRecord(details)) throw new Error('invalid Stripe invoice line pricing');
    price = details.price;
  }
  if (isNonEmptyString(price)) return price;
  if (isRecord(price) && isNonEmptyString(price.id)) return price.id;
  throw new Error('invalid Stripe invoice line price');
}

function invoiceLineIsProration(line: Record<string, unknown>): boolean {
  if (line.proration === true) return true;
  if (!isRecord(line.parent)) return false;
  const details = line.parent.subscription_item_details;
  return isRecord(details) && details.proration === true;
}

function stripeInvoiceInteger(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error('invalid Stripe invoice amount');
  }
  return value;
}

function invoiceLineBillingCreditJpy(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (!Array.isArray(value)) throw new Error('invalid Stripe invoice line credits');

  let creditJpy = 0;
  for (const credit of value) {
    if (!isRecord(credit) || !isNonEmptyString(credit.type)) {
      throw new Error('invalid Stripe invoice line credit');
    }
    // Stripe also reports these discounts in discount_amounts.
    if (credit.type === 'discount') continue;
    if (credit.type !== 'credit_balance_transaction') {
      throw new Error('unknown Stripe invoice line credit type');
    }
    const amount = stripeInvoiceInteger(credit.amount);
    if (amount < 0) throw new Error('invalid Stripe invoice line credit');
    creditJpy = stripeInvoiceInteger(creditJpy + amount);
  }
  return creditJpy;
}

function invoiceLineSignedNetJpy(line: Record<string, unknown>, amount: number): number {
  const discountAmounts = line.discount_amounts;
  if (discountAmounts !== undefined && discountAmounts !== null && !Array.isArray(discountAmounts)) {
    throw new Error('invalid Stripe invoice line discounts');
  }
  let discountJpy = 0;
  for (const discount of discountAmounts ?? []) {
    if (!isRecord(discount)) throw new Error('invalid Stripe invoice line discount');
    const discountAmount = stripeInvoiceInteger(discount.amount);
    if (discountAmount < 0) throw new Error('invalid Stripe invoice line discount');
    discountJpy = stripeInvoiceInteger(discountJpy + discountAmount);
  }

  let discountedJpy = amount;
  const subtotal = line.subtotal;
  if (subtotal !== undefined && subtotal !== null) {
    discountedJpy = Math.min(amount, stripeInvoiceInteger(subtotal) - discountJpy);
  } else if (amount < 0 || invoiceLineIsProration(line)) {
    discountedJpy -= discountJpy;
  }

  const billingCreditJpy = invoiceLineBillingCreditJpy(line.pretax_credit_amounts);
  if (amount < 0) return stripeInvoiceInteger(discountedJpy);
  return stripeInvoiceInteger(Math.max(0, discountedJpy - billingCreditJpy));
}

type StripeInvoiceListItem = Record<string, unknown> & { id: string };

function readInvoicePage(value: unknown, seenIds: Set<string>) {
  if (!isRecord(value) || !Array.isArray(value.data) || typeof value.has_more !== 'boolean') {
    throw new Error('invalid Stripe invoice list response');
  }
  const data: StripeInvoiceListItem[] = value.data.map((item: unknown) => {
    if (!isRecord(item) || !isNonEmptyString(item.id) || seenIds.has(item.id)) {
      throw new Error('invalid Stripe invoice list item');
    }
    seenIds.add(item.id);
    return { ...item, id: item.id };
  });
  if (value.has_more && data.length === 0) throw new Error('invalid Stripe invoice pagination');
  return { data, hasMore: value.has_more };
}

async function listInvoiceItems(
  list: (params: { limit: number; starting_after?: string }) => Promise<unknown>,
): Promise<StripeInvoiceListItem[]> {
  const items: StripeInvoiceListItem[] = [];
  const seenIds = new Set<string>();
  let params: { limit: number; starting_after?: string } = { limit: 100 };
  for (let pageCount = 0; pageCount < 100; pageCount += 1) {
    const page = readInvoicePage(await list(params), seenIds);
    items.push(...page.data);
    if (!page.hasMore) return items;
    params = { limit: 100, starting_after: page.data[page.data.length - 1].id };
  }
  throw new Error('Stripe invoice list exceeded the page limit');
}

function stripeResponseId(value: unknown): string {
  const id = isRecord(value) ? value.id : value;
  if (!isNonEmptyString(id)) throw new Error('invalid Stripe resource id');
  return id;
}

function nonnegativeJpy(value: unknown): bigint {
  const amount = stripeInvoiceInteger(value);
  if (amount < 0) throw new Error('negative Stripe payment amount');
  return BigInt(amount);
}

function disputeWithdrawnJpy(dispute: Record<string, unknown>): bigint {
  if (dispute.currency !== 'jpy') throw new Error('invalid Stripe dispute currency');
  validateDisputeStatus(dispute.status);
  const transactions = dispute.balance_transactions;
  if (!Array.isArray(transactions)) throw new Error('invalid Stripe dispute balance transactions');

  let netMovement = 0n;
  for (const transaction of transactions) {
    if (!isRecord(transaction) || transaction.currency !== 'jpy') {
      throw new Error('invalid Stripe dispute balance transaction');
    }
    const category = transaction.reporting_category;
    if (category === 'fee') continue;
    if (category !== 'dispute' && category !== 'dispute_reversal') {
      throw new Error('unknown Stripe dispute balance transaction category');
    }
    const amount = stripeInvoiceInteger(transaction.amount);
    if ((category === 'dispute' && amount >= 0) || (category === 'dispute_reversal' && amount <= 0)) {
      throw new Error('invalid Stripe dispute balance transaction amount');
    }
    netMovement += BigInt(amount);
  }
  return netMovement < 0n ? -netMovement : 0n;
}

async function paymentCharges(
  payment: Record<string, unknown>,
  stripe: StripeLikeClient,
): Promise<StripeInvoiceListItem[]> {
  if (payment.type === 'charge') {
    const id = stripeResponseId(payment.charge);
    const charge = await stripe.charges.retrieve(id);
    if (!isRecord(charge) || charge.id !== id) throw new Error('invalid Stripe charge response');
    return [{ ...charge, id }];
  }
  const paymentIntent = stripeResponseId(payment.payment_intent);
  return listInvoiceItems((params) => stripe.charges.list({ ...params, payment_intent: paymentIntent }));
}

async function paymentCashJpy(
  payment: Record<string, unknown>,
  amountPaid: bigint,
  stripe: StripeLikeClient,
): Promise<bigint> {
  let captured = 0n;
  let kept = 0n;
  for (const charge of await paymentCharges(payment, stripe)) {
    if (!isNonEmptyString(charge.status)) throw new Error('invalid Stripe charge status');
    if (charge.status !== 'succeeded') continue;
    if (charge.currency !== 'jpy') throw new Error('invalid Stripe charge currency');
    const amount = nonnegativeJpy(charge.amount_captured === undefined ? charge.amount : charge.amount_captured);
    let remaining = amount - nonnegativeJpy(charge.amount_refunded);
    const disputes = await listInvoiceItems((params) => stripe.disputes.list({ ...params, charge: charge.id }));
    for (const dispute of disputes) {
      remaining -= disputeWithdrawnJpy(dispute);
    }
    captured += amount;
    if (remaining > 0n) kept += remaining;
  }
  // One payment can cover several invoices. Attribute only this invoice's share.
  return captured === 0n ? 0n : amountPaid * kept / captured;
}

async function invoiceCashJpy(
  invoiceId: string,
  stripe: StripeLikeClient,
  requiredPaymentId?: string,
): Promise<bigint> {
  const payments = await listInvoiceItems((params) =>
    stripe.invoicePayments.list({ ...params, invoice: invoiceId, status: 'paid' }),
  );
  // A settled invoice can become visible before this payment appears in the list.
  if (requiredPaymentId !== undefined && !payments.some((item) => item.id === requiredPaymentId)) {
    throw new Error('Stripe invoice payment is not visible yet');
  }
  let cashJpy = 0n;
  for (const item of payments) {
    if (!isNonEmptyString(item.status) || !isNonEmptyString(item.currency) ||
      !isRecord(item.payment) || !isNonEmptyString(item.payment.type)) {
      throw new Error('invalid Stripe invoice payment');
    }
    if (item.status !== 'paid' || item.currency !== 'jpy') continue;
    if (item.payment.type !== 'payment_intent' && item.payment.type !== 'charge') continue;
    cashJpy += await paymentCashJpy(item.payment, nonnegativeJpy(item.amount_paid), stripe);
  }
  return cashJpy;
}

function positiveInvoiceAiNetByPeriod(
  aiPriceIds: ReadonlySet<string>,
  lineRecords: readonly StripeInvoiceListItem[],
): [periodEnd: string, netJpy: number][] {
  const netByPeriodEnd = new Map<string, number>();
  for (const rawLine of lineRecords) {
    const lineCurrency = rawLine.currency;
    if (!isNonEmptyString(lineCurrency)) throw new Error('invalid Stripe invoice line currency');
    if (lineCurrency !== 'jpy') return [];
    const priceId = invoiceLinePriceId(rawLine);
    if (priceId === null || !aiPriceIds.has(priceId)) continue;
    const amount = stripeInvoiceInteger(rawLine.amount);
    const period = rawLine.period;
    if (!isRecord(period)) throw new Error('invalid Stripe invoice line period');
    const periodEndIso = periodEnd(period.end);
    if (periodEndIso === null) throw new Error('invalid Stripe invoice line period');
    netByPeriodEnd.set(
      periodEndIso,
      stripeInvoiceInteger((netByPeriodEnd.get(periodEndIso) ?? 0) + invoiceLineSignedNetJpy(rawLine, amount)),
    );
  }
  return Array.from(netByPeriodEnd).filter(([, netJpy]) => netJpy > 0);
}

const AI_PRICE_IDS_METADATA_KEY = 'aiPriceIds';
const AI_PRICE_IDS_METADATA_KEY_PREFIX = `${AI_PRICE_IDS_METADATA_KEY}_`;
const STRIPE_METADATA_VALUE_LIMIT = 500;
const STRIPE_METADATA_KEY_LIMIT = 50;

function isAiPriceIdsMetadataKey(key: string): boolean {
  return key === AI_PRICE_IDS_METADATA_KEY || /^aiPriceIds_\d+$/.test(key);
}

function aiPriceIdsMetadataIndex(key: string): number {
  if (key === AI_PRICE_IDS_METADATA_KEY) return 0;
  return Number(key.slice(AI_PRICE_IDS_METADATA_KEY_PREFIX.length));
}

function splitAiPriceIdsMetadata(priceIds: readonly string[]): Record<string, string> | null {
  const values: string[] = [];
  let current = '';
  for (const priceId of priceIds) {
    if (!isNonEmptyString(priceId) || priceId.length > STRIPE_METADATA_VALUE_LIMIT) return null;
    const next = current.length === 0 ? priceId : `${current},${priceId}`;
    if (next.length > STRIPE_METADATA_VALUE_LIMIT) {
      values.push(current);
      current = priceId;
    } else {
      current = next;
    }
  }
  if (current.length > 0) values.push(current);
  if (values.length > STRIPE_METADATA_KEY_LIMIT) return null;
  return Object.fromEntries(values.map((value, index) => [
    index === 0 ? AI_PRICE_IDS_METADATA_KEY : `${AI_PRICE_IDS_METADATA_KEY_PREFIX}${index}`,
    value,
  ]));
}

async function retrieveBudgetInvoice(
  invoiceId: string,
  stripe: StripeLikeClient,
) {
  const invoice = await stripe.invoices.retrieve(invoiceId);
  if (!isRecord(invoice) || invoice.id !== invoiceId ||
    (invoice.status !== null && !isNonEmptyString(invoice.status)) || !isNonEmptyString(invoice.currency)) {
    throw new Error('invalid Stripe invoice response');
  }
  const amountRemaining = stripeInvoiceInteger(invoice.amount_remaining);
  return { invoiceId, invoice, settled: invoice.status === 'paid' && amountRemaining <= 0 };
}

type BudgetInvoice = Awaited<ReturnType<typeof retrieveBudgetInvoice>> & { requiredPaymentId?: string };

async function recordInvoiceAiBudget(
  env: Env,
  userId: string,
  { invoiceId, invoice, settled, requiredPaymentId }: BudgetInvoice,
  aiPriceIds: ReadonlySet<string>,
  deps: BillingDependencies,
  mode: 'increase-only' | 'authoritative',
): Promise<void> {
  if (mode === 'increase-only' && !settled) throw new Error('Stripe invoice state conflicts with invoice.paid');
  const totalJpy = stripeInvoiceInteger(invoice.total);
  if (invoice.currency !== 'jpy' || totalJpy <= 0) return;

  const embeddedLines = readInvoicePage(invoice.lines, new Set());
  const lineRecords = embeddedLines.hasMore
    ? await listInvoiceItems((params) => deps.stripe.invoices.listLineItems(invoiceId, params))
    : embeddedLines.data;
  const netByPeriod = positiveInvoiceAiNetByPeriod(aiPriceIds, lineRecords);
  if (netByPeriod.length === 0) return;
  const cashJpy = await invoiceCashJpy(invoiceId, deps.stripe, requiredPaymentId);
  if (mode === 'increase-only' && cashJpy === 0n) return;
  const total = BigInt(totalJpy);
  const cashAppliedJpy = cashJpy < total ? cashJpy : total;
  const createdAt = new Date().toISOString();
  for (const [periodEnd, netJpy] of netByPeriod) {
    const paidJpy = Number(BigInt(netJpy) * cashAppliedJpy / total);
    await env.DB.prepare(
      `INSERT INTO ai_budget_ledger
         (line_id, user_id, invoice_id, period_end, paid_jpy, granted_microusd, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT(line_id) DO UPDATE SET
         paid_jpy = excluded.paid_jpy,
         granted_microusd = excluded.granted_microusd
       WHERE ai_budget_ledger.user_id = excluded.user_id
         AND (?8 = 1 OR excluded.paid_jpy > ai_budget_ledger.paid_jpy)`,
    ).bind(
      `net:${invoiceId}:${periodEnd}`,
      userId,
      invoiceId,
      periodEnd,
      paidJpy,
      aiAddonBudgetMicroUsdForPaidJpy(paidJpy),
      createdAt,
      mode === 'authoritative' ? 1 : 0,
    ).run();
  }
  await env.DB.prepare(
    `UPDATE users SET
       ai_budget_period_end = CASE
         WHEN EXISTS (
           SELECT 1 FROM ai_budget_ledger
           WHERE user_id = users.id AND period_end = users.current_period_end
         ) THEN users.current_period_end
         ELSE ai_budget_period_end
       END,
       ai_budget_granted_microusd = CASE
         WHEN EXISTS (
           SELECT 1 FROM ai_budget_ledger
           WHERE user_id = users.id AND period_end = users.current_period_end
         ) THEN (
           SELECT CASE
             WHEN COALESCE(SUM(granted_microusd), 0) < ?2 THEN COALESCE(SUM(granted_microusd), 0)
             ELSE ?2
           END
           FROM ai_budget_ledger
           WHERE user_id = users.id AND period_end = users.current_period_end
         )
         ELSE ai_budget_granted_microusd
       END
     WHERE id = ?1 AND deletion_started_at IS NULL`,
  ).bind(userId, AI_ADDON_MONTHLY_BUDGET_MICROUSD).run();
}

function isBillingPath(pathname: string): boolean {
  return BILLING_PATHS.has(pathname);
}

async function authenticatedUser(
  req: Request,
  env: Env,
  deps: BillingDependencies,
): Promise<AuthedUser | Response> {
  const user = await deps.authenticate(req, env);
  if (!user || !isNonEmptyString(user.userId)) {
    return apiError(401, 'unauthorized', 'unauthorized');
  }
  if (await isAccountUnavailable(env, user.userId)) return unavailableAccount();
  return user;
}

function unavailableAccount(): Response {
  return apiError(410, 'not_found', 'account is unavailable');
}

const BILLING_LEASE_MS = 5 * 60 * 1000;
const CHECKOUT_ELIGIBLE_USER = `deletion_started_at IS NULL
  AND NOT (COALESCE(stripe_subscription_id, '') <> '' AND subscription_status IN ('active', 'trialing', 'past_due'))`;

function checkoutConflict(): Response {
  return apiError(409, 'invalid_request', 'A subscription or Checkout is already in progress. Use the billing management portal to manage your subscription.');
}

async function checkoutUnavailable(env: Env, userId: string): Promise<Response> {
  return await isAccountUnavailable(env, userId) ? unavailableAccount() : checkoutConflict();
}

async function acquireBillingLease(env: Env, userId: string, operation: 'checkout' | 'ai-addon'): Promise<string | null> {
  const now = Date.now();
  const leaseId = crypto.randomUUID();
  const eligible = operation === 'checkout' ? CHECKOUT_ELIGIBLE_USER : 'deletion_started_at IS NULL';
  await env.DB.prepare('DELETE FROM checkout_in_progress WHERE user_id = ? AND expires_at <= ?')
    .bind(userId, now).run();
  const lease = await env.DB.prepare(
    `INSERT INTO checkout_in_progress (user_id, lease_id, expires_at)
     SELECT id, ?1, ?2 FROM users
     WHERE id = ?3 AND ${eligible}
       AND NOT EXISTS (SELECT 1 FROM checkout_in_progress WHERE user_id = ?3 AND expires_at > ?4)`,
  ).bind(leaseId, now + BILLING_LEASE_MS, userId, now).run();
  return lease.meta.changes === 1 ? leaseId : null;
}

async function releaseBillingLease(env: Env, userId: string, leaseId: string): Promise<void> {
  await env.DB.prepare('DELETE FROM checkout_in_progress WHERE user_id = ? AND lease_id = ?')
    .bind(userId, leaseId).run();
}

async function checkout(
  req: Request,
  env: Env,
  deps: BillingDependencies,
): Promise<Response> {
  const userOrResponse = await authenticatedUser(req, env, deps);
  if (userOrResponse instanceof Response) return userOrResponse;
  const user = userOrResponse;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return apiError(400, 'invalid_request', 'invalid request');
  }
  if (!isRecord(body) || !isPaidPlanId(body.plan) ||
    (body.aiAddon !== undefined && typeof body.aiAddon !== 'boolean')) {
    return apiError(400, 'invalid_request', 'invalid request');
  }

  const plan = body.plan;
  if (body.aiAddon && !AI_ADDON_ELIGIBLE_PLANS.includes(plan)) {
    return apiError(403, 'plan_not_allowed', 'AI classification is not available for this plan');
  }
  const prices = priceConfiguration(env);
  const price = prices.salePrices[plan];
  const aiPrice = body.aiAddon ? requireAiSalePrice(prices) : undefined;
  const successUrl = appUrl(env, '/billing/success');
  const cancelUrl = appUrl(env, '/billing/cancel');
  const record = await deps.store.get(user.userId);
  if (!record) return apiError(401, 'unauthorized', 'unauthorized');

  const leaseId = await acquireBillingLease(env, user.userId, 'checkout');
  if (!leaseId) return checkoutUnavailable(env, user.userId);

  let creatingSession = false;
  try {
    // Re-read after acquiring the lease in case the previous request created the customer.
    const latest = await deps.store.get(user.userId);
    if (!latest) return unavailableAccount();
    const existingCustomerId = latest.stripeCustomerId;
    let customerId: string;
    const openSessions: StripeCustomerItem[] = [];
    if (isNonEmptyString(existingCustomerId)) {
      customerId = existingCustomerId;
      const sessions = customerStripeItems(customerId, (cursor) => deps.stripe.checkout.sessions.list({
        customer: customerId, status: 'open', limit: 100, ...(cursor ? { starting_after: cursor } : {}),
      }));
      for await (const session of sessions) openSessions.push(session);

      // A completed Checkout may already have a subscription while its webhook is still in transit.
      const subscriptions = customerStripeItems(customerId, (cursor) => deps.stripe.subscriptions.list({
        customer: existingCustomerId, status: 'all', limit: 100, ...(cursor ? { starting_after: cursor } : {}),
      }));
      for await (const subscription of subscriptions) {
        if (subscriptionStatus(subscription.status) !== 'canceled') return checkoutConflict();
      }
    } else {
      const email = await deps.store.getEmail(user.userId);
      const customerParams: Stripe.CustomerCreateParams = { metadata: { userId: user.userId } };
      if (isNonEmptyString(email)) customerParams.email = email;
      const customer = await deps.stripe.customers.create(customerParams, {
        idempotencyKey: `r2-vault-customer-${user.userId}`,
      });
      if (!isNonEmptyString(customer.id)) throw new BillingConfigurationError('stripe customer id missing');
      customerId = customer.id;
      await deps.store.update(user.userId, { stripeCustomerId: customerId });
    }

    // Stripe lookups may take time. Only a current lease can open or resume a payment page.
    const readyAt = Date.now();
    const renewed = await env.DB.prepare(
      `UPDATE checkout_in_progress SET expires_at = ?1
       WHERE user_id = ?2 AND lease_id = ?3 AND expires_at > ?4
         AND EXISTS (SELECT 1 FROM users WHERE id = ?2 AND ${CHECKOUT_ELIGIBLE_USER})`,
    ).bind(readyAt + BILLING_LEASE_MS, user.userId, leaseId, readyAt).run();
    if (renewed.meta.changes !== 1) return checkoutUnavailable(env, user.userId);

    if (openSessions.length > 0) {
      let reusableUrl: string | undefined;
      const expireSessionIds: string[] = [];
      for (const candidate of openSessions) {
        let ownedByCheckoutUser = false;
        try {
          ownedByCheckoutUser = candidate.status === 'open' && candidate.mode === 'subscription' &&
            readStripeId(candidate.customer, true) === customerId &&
            candidate.client_reference_id === user.userId;
        } catch {
          ownedByCheckoutUser = false;
        }
        if (!ownedByCheckoutUser) return checkoutConflict();

        const metadata = isRecord(candidate.metadata) ? candidate.metadata : {};
        const requestedPrices = metadata.priceId === price && metadata.aiPriceId === aiPrice;
        if (requestedPrices && reusableUrl === undefined && isNonEmptyString(candidate.url)) {
          reusableUrl = candidate.url;
        } else {
          expireSessionIds.push(candidate.id);
        }
      }
      for (const sessionId of expireSessionIds) {
        try {
          await deps.stripe.checkout.sessions.expire(sessionId);
        } catch {
          return checkoutConflict();
        }
      }
      if (reusableUrl !== undefined) return Response.json({ url: reusableUrl }, { status: 200 });
    }
    const lineItems = [{ price, quantity: 1 }];
    const metadata: Stripe.MetadataParam = { userId: user.userId, plan };
    if (aiPrice) {
      lineItems.push({ price: aiPrice, quantity: 1 });
      metadata.aiPriceId = aiPrice;
    }
    creatingSession = true;
    const session = await deps.stripe.checkout.sessions.create({
      mode: 'subscription',
      line_items: lineItems,
      customer: customerId,
      client_reference_id: user.userId,
      metadata: { ...metadata, priceId: price },
      subscription_data: { metadata },
      success_url: successUrl,
      cancel_url: cancelUrl,
    }, {
      idempotencyKey: `r2-vault-checkout-${leaseId}`,
      timeout: 60_000,
      maxNetworkRetries: 1,
    });
    const deleting = await isAccountUnavailable(env, user.userId);
    if (deleting) {
      try {
        await deps.stripe.checkout.sessions.expire(session.id);
      } catch {
        console.warn('checkout_expiration_after_account_deletion_failed');
      }
    }
    creatingSession = false;
    if (deleting) return unavailableAccount();
    if (!isNonEmptyString(session.url)) throw new BillingConfigurationError('stripe checkout url missing');
    return Response.json({ url: session.url }, { status: 200 });
  } finally {
    // Retain the lease until expiry if Stripe may have created a session whose state is unknown.
    if (!creatingSession) await releaseBillingLease(env, user.userId, leaseId);
  }
}

function addonConflict(): Response {
  return apiError(409, 'invalid_request', 'Subscription changed or billing operation in progress. Retry later.');
}

function inactiveSubscription(): Response {
  return apiError(402, 'subscription_inactive', 'subscription is not active');
}

// Match the same contract both immediately before touching Stripe and when
// persisting the result. A delayed response must not grant AI on a new contract.
const ADDON_WRITE_CONDITION = `
  id = ?1 AND stripe_subscription_id = ?2 AND stripe_customer_id IS ?3 AND plan = ?4
  AND deletion_started_at IS NULL AND subscription_status IN ('active', 'trialing')
  AND EXISTS (SELECT 1 FROM checkout_in_progress
              WHERE user_id = ?1 AND lease_id = ?5 AND expires_at > ?6)`;

export function aiAddonBudgetMicroUsdForPaidJpy(paidJpy: number): number {
  if (typeof paidJpy !== 'number' || !Number.isFinite(paidJpy) || paidJpy < 0) {
    throw new RangeError('invalid AI add-on payment amount');
  }
  return Math.floor(paidJpy * 1_000_000 / AI_ADDON_PRICE_JPY);
}

function expectedProratedAiAddonPaymentJpy(
  periodStartIso: string | null,
  periodEndIso: string | null,
  nowMs: number,
): number | null {
  if (periodStartIso === null || periodEndIso === null || !Number.isFinite(nowMs)) return null;
  const startMs = Date.parse(periodStartIso);
  const endMs = Date.parse(periodEndIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  const remainingMs = Math.max(0, endMs - nowMs);
  return Math.floor(AI_ADDON_PRICE_JPY * remainingMs / (endMs - startMs));
}

function paymentMethodRequired(): Response {
  return apiError(
    402,
    'payment_method_required',
    'The payment method could not be charged. Check it in the billing management portal.',
  );
}

function isStripePaymentMethodError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  const raw = isRecord(error.raw) ? error.raw : {};
  const type = error.type ?? raw.type;
  const code = error.code ?? raw.code;
  if (error.statusCode === 402 || error.status === 402 || raw.statusCode === 402 || raw.status === 402) return true;
  return type === 'StripeCardError' || type === 'card_error' ||
    code === 'card_declined' || code === 'authentication_required' || code === 'authentication_failure' ||
    code === 'payment_method_authentication_required' || code === 'payment_intent_action_required' ||
    code === 'invoice_payment_intent_requires_action' || code === 'insufficient_funds';
}

async function aiAddon(req: Request, env: Env, deps: BillingDependencies): Promise<Response> {
  const user = await authenticatedUser(req, env, deps);
  if (user instanceof Response) return user;
  const body: unknown = await req.json().catch(() => null);
  if (!isRecord(body) || typeof body.enabled !== 'boolean') {
    return apiError(400, 'invalid_request', 'invalid request');
  }
  const { enabled } = body;
  const { userId } = user;
  const leaseId = await acquireBillingLease(env, userId, 'ai-addon');
  if (!leaseId) return await isAccountUnavailable(env, userId) ? unavailableAccount() : addonConflict();

  const lockId = `ai-addon-${leaseId}`;
  let customerLocked = false;
  let updating = false;
  try {
    // Even a no-op must be serialized against a pending change in the opposite direction.
    const record = await deps.store.get(userId);
    if (!record) return unavailableAccount();
    const { plan, stripeSubscriptionId: subscriptionId, stripeCustomerId: customerId } = record;
    if (!plan || !AI_ADDON_ELIGIBLE_PLANS.includes(plan)) {
      return apiError(403, 'plan_not_allowed', 'AI classification is not available for this plan');
    }
    if (!isSubscriptionUsable(record.status) || !isNonEmptyString(subscriptionId)) return inactiveSubscription();
    const prices = priceConfiguration(env);
    const response: AiAddonResponse = { aiAddon: enabled };

    // Serialize even no-op requests with webhook reads and opposite-direction changes.
    if (customerId) {
      customerLocked = await acquireStripeCustomerLock(env.DB, customerId, lockId, (deps.clock ?? systemClock).now());
      if (!customerLocked) return addonConflict();
    }
    const current = await retrieveSubscriptionState(subscriptionId, deps, prices);
    if (!current || !isSubscriptionUsable(current.status)) return inactiveSubscription();
    if (customerId && current.customerId !== customerId) return internalError();
    const hasAi = subscriptionAiAddon(current);
    if (hasAi === undefined || (!enabled && current.unknownPrice)) {
      // An unidentified item could be another AI charge. Never guess which items to remove or add to.
      return apiError(409, 'invalid_request', 'Unable to identify the AI subscription item');
    }

    if (enabled && current.status === 'trialing') return inactiveSubscription();

    const guard = [userId, subscriptionId, customerId, plan, leaseId];
    if (enabled !== hasAi) {
      const price = enabled ? requireAiSalePrice(prices) : undefined;
      if (enabled) {
        const nowMs = (deps.clock ?? systemClock).now();
        const expectedPaymentJpy = expectedProratedAiAddonPaymentJpy(
          current.currentPeriodStart,
          current.currentPeriodEnd,
          nowMs,
        );
        if (expectedPaymentJpy === null) return internalError();
        if (llmModelPriceUsdPerMillionTokens(effectiveLlmModel(env.LLM_MODEL)) === null) {
          throw new BillingConfigurationError('LLM model is not priced');
        }
        if (expectedPaymentJpy < MINIMUM_AI_ADDON_PRORATED_PAYMENT_JPY) {
          return apiError(
            409,
            'ai_addon_period_ending',
            'The billing period ends soon. Add the AI option after the next period starts.',
          );
        }
      }
      const items: Stripe.SubscriptionUpdateParams.Item[] = price
        ? [{ price, quantity: 1 }]
        : current.aiItems.map(({ id }) => {
            if (!isNonEmptyString(id)) throw new Error('missing AI subscription item id');
            return { id, deleted: true };
          });
      const rememberedAiPriceIds = new Set(current.savedAiPriceIds);
      for (const configuredPrice of prices.aiPriceIds) {
        if (enabled || configuredPrice !== prices.aiSalePrice) rememberedAiPriceIds.add(configuredPrice);
      }
      for (const item of current.aiItems) rememberedAiPriceIds.add(priceIdFromItem(item));
      if (price) rememberedAiPriceIds.add(price);
      const priceHistoryMetadata = splitAiPriceIdsMetadata([...rememberedAiPriceIds]);
      const nonHistoryMetadataKeyCount = [...current.metadataKeys]
        .filter((key) => !isAiPriceIdsMetadataKey(key)).length;
      if (!priceHistoryMetadata ||
        nonHistoryMetadataKeyCount + Object.keys(priceHistoryMetadata).length > STRIPE_METADATA_KEY_LIMIT) {
        return apiError(409, 'invalid_request', 'Too many historical AI Prices to update the subscription');
      }
      const subscriptionMetadata: Record<string, string> = {
        ...(priceHistoryMetadata ?? {}),
        ...(enabled ? { aiPriceId: price! } : { aiPriceId: priceIdFromItem(current.aiItems[0]!) }),
      };
      for (const oldKey of current.savedAiPriceMetadataKeys) {
        if (!Object.hasOwn(priceHistoryMetadata ?? {}, oldKey)) subscriptionMetadata[oldKey] = '';
      }
      // Leave room for the 60s request and its retry even if the lookup was slow.
      const ready = await env.DB.prepare(`SELECT 1 AS ready FROM users WHERE ${ADDON_WRITE_CONDITION}`)
        .bind(...guard, Date.now() + BILLING_LEASE_MS / 2).first();
      if (!ready) return addonConflict();
      updating = true;
      let updated: unknown;
      try {
        updated = await deps.stripe.subscriptions.update(subscriptionId, {
          items,
          // Enabling bills the remaining period at once. Disabling never
          // refunds or credits the unused remainder.
          proration_behavior: enabled ? 'always_invoice' : 'none',
          ...(enabled ? { payment_behavior: 'error_if_incomplete' as const } : {}),
          metadata: subscriptionMetadata,
        }, {
          idempotencyKey: `r2-vault-${lockId}`,
          timeout: 60_000,
          maxNetworkRetries: 1,
        });
      } catch (error) {
        if (enabled && isStripePaymentMethodError(error)) {
          updating = false;
          return paymentMethodRequired();
        }
        throw error;
      }
      updating = false;
      // Keep the historical AI Prices on the subscription for later refund reconciliation.
      const confirmed = parseRetrievedSubscription(updated, { ...prices, aiPriceIds: current.aiPriceIds });
      if (confirmed.id !== subscriptionId || confirmed.customerId !== current.customerId ||
        subscriptionAiAddon(confirmed) !== enabled) return internalError();
      if (!isSubscriptionUsable(confirmed.status)) return inactiveSubscription();
    }
    const saved = await env.DB.prepare(
      `UPDATE users SET ai_addon = ?7
       WHERE ${ADDON_WRITE_CONDITION}`,
    )
      .bind(
        ...guard,
        Date.now(),
        Number(enabled),
      ).run();
    if (saved.meta.changes !== 1) return addonConflict();
    return Response.json(response);
  } finally {
    if (customerLocked) {
      await env.DB.prepare('DELETE FROM stripe_customer_locks WHERE event_id = ?1').bind(lockId).run();
    }
    // Keep the user lease on an ambiguous Stripe failure, but allow webhook reconciliation.
    if (!updating) await releaseBillingLease(env, userId, leaseId);
  }
}

async function portal(
  req: Request,
  env: Env,
  deps: BillingDependencies,
): Promise<Response> {
  const userOrResponse = await authenticatedUser(req, env, deps);
  if (userOrResponse instanceof Response) return userOrResponse;
  const record = await deps.store.get(userOrResponse.userId);
  if (!record) return apiError(401, 'unauthorized', 'unauthorized');
  if (!isNonEmptyString(record.stripeCustomerId)) {
    return apiError(400, 'invalid_request', 'billing customer is not configured');
  }

  if (await isAccountUnavailable(env, userOrResponse.userId)) return unavailableAccount();
  const session = await deps.stripe.billingPortal.sessions.create({
    customer: record.stripeCustomerId,
    return_url: appUrl(env, '/billing'),
  });
  if (await isAccountUnavailable(env, userOrResponse.userId)) return unavailableAccount();
  if (!isNonEmptyString(session.url)) throw new BillingConfigurationError('stripe portal url missing');
  return Response.json({ url: session.url }, { status: 200 });
}

async function findUserByCandidates(
  candidates: readonly (string | null)[],
  store: SubscriptionStore,
): Promise<SubscriptionRecord | null> {
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!isNonEmptyString(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);
    const record = await store.get(candidate);
    if (record) return record;
  }
  return null;
}

interface RetrievedSubscriptionState {
  id: string;
  customerId: string;
  plan?: PaidPlanId;
  aiPriceIds: Set<string>;
  savedAiPriceIds: Set<string>;
  savedAiPriceMetadataKeys: Set<string>;
  metadataKeys: Set<string>;
  aiItems: Record<string, unknown>[];
  unknownPrice: boolean;
  invalidItems: boolean;
  baseInterpretable: boolean;
  status: SubscriptionStatus;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
}

function subscriptionAiAddon({ aiItems, unknownPrice, invalidItems, baseInterpretable }: RetrievedSubscriptionState): boolean | undefined {
  if (invalidItems || !baseInterpretable) return undefined;
  if (aiItems.length > 0) return true;
  // Only an unidentified item can make the absence of AI uncertain.
  return unknownPrice ? undefined : false;
}

function parseRetrievedSubscription(value: unknown, prices: PriceConfiguration): RetrievedSubscriptionState {
  if (!isRecord(value)) throw new Error('invalid Stripe subscription response');
  const id = value.id;
  const status = value.status;
  if (!isNonEmptyString(id) || !isNonEmptyString(status)) {
    throw new Error('invalid Stripe subscription response');
  }
  let customerId: string;
  try {
    const parsedCustomerId = readStripeId(value.customer, true);
    if (parsedCustomerId === null) throw new Error('missing Stripe customer id');
    customerId = parsedCustomerId;
  } catch {
    throw new Error('invalid Stripe subscription response');
  }

  const items = value.items;
  if (!isRecord(items) || !Array.isArray(items.data) || items.has_more === true) {
    throw new Error('invalid Stripe subscription response');
  }
  // A saved Price belongs to this subscription only, even after sales rotate or stop.
  const metadata = isRecord(value.metadata) ? value.metadata : {};
  const aiPriceIds = new Set(prices.aiPriceIds);
  const savedAiPriceIds = new Set<string>();
  const savedAiPriceMetadataKeys = new Set<string>();
  const rememberAiPrice = (price: unknown) => {
    if (isNonEmptyString(price) && !prices.plansByPrice.has(price)) savedAiPriceIds.add(price);
  };
  rememberAiPrice(metadata.aiPriceId);
  const metadataEntries = Object.entries(metadata);
  const priceHistoryEntries = metadataEntries
    .filter(([key]) => isAiPriceIdsMetadataKey(key))
    .sort(([left], [right]) => aiPriceIdsMetadataIndex(left) - aiPriceIdsMetadataIndex(right));
  for (const [key, value] of priceHistoryEntries) {
    savedAiPriceMetadataKeys.add(key);
    if (isNonEmptyString(value)) {
      for (const price of value.split(',')) rememberAiPrice(price);
    }
  }
  for (const price of savedAiPriceIds) aiPriceIds.add(price);
  const aiItems: Record<string, unknown>[] = [];
  let plan: PaidPlanId | undefined;
  let baseItem: Record<string, unknown> | undefined;
  let baseItemCount = 0;
  let unknownPrice = false;
  let invalidItems = false;
  for (const item of items.data) {
    if (!isRecord(item)) throw new Error('invalid Stripe subscription item');
    const quantityValid = item.quantity === 1;
    const price = priceIdFromItem(item);
    if (aiPriceIds.has(price)) {
      aiItems.push(item);
      if (!quantityValid) invalidItems = true;
      continue;
    }
    const matchedPlan = prices.plansByPrice.get(price);
    if (matchedPlan === undefined) {
      unknownPrice = true;
      baseItem ??= item;
    } else {
      baseItemCount += 1;
      if (baseItemCount === 1) {
        plan = matchedPlan;
        baseItem = item;
      }
      if (baseItemCount !== 1 || !quantityValid) invalidItems = true;
    }
  }
  if (aiItems.length > 1) invalidItems = true;
  // A missing base item is only a real shape violation when it is masked by nothing at all
  // identifiable: a lone unrecognized item (price rotation, legacy Price) is handled by
  // unknownPrice below and must not also be flagged invalid, or entitlements would be
  // revoked on a benign Price change. But a base item missing while an AI item is present
  // is a shape worth logging either way, even though it does not revoke entitlements.
  const incompleteBaseShape = baseItemCount === 0 && aiItems.length > 0;
  if (unknownPrice || items.data.length === 0) console.warn('stripe_unknown_price');
  if (invalidItems || incompleteBaseShape) console.warn('stripe_subscription_item_shape_invalid');

  const rawPeriodStart = value.current_period_start ?? baseItem?.current_period_start;
  const rawPeriodEnd = value.current_period_end ?? baseItem?.current_period_end;
  let currentPeriodStart: string | null;
  let currentPeriodEnd: string | null;
  try {
    currentPeriodStart = periodEnd(rawPeriodStart);
    currentPeriodEnd = periodEnd(rawPeriodEnd);
  } catch {
    throw new Error('invalid Stripe subscription response');
  }

  return {
    id,
    customerId,
    ...(plan === undefined || invalidItems ? {} : { plan }),
    aiPriceIds,
    savedAiPriceIds,
    savedAiPriceMetadataKeys,
    metadataKeys: new Set(metadataEntries.map(([key]) => key)),
    aiItems,
    unknownPrice,
    invalidItems,
    baseInterpretable: baseItemCount === 1 && plan !== undefined && !invalidItems,
    status: subscriptionStatus(status),
    currentPeriodStart,
    currentPeriodEnd,
  };
}

function isStripeResourceMissing(error: unknown): boolean {
  if (!isRecord(error)) return false;
  if (error.statusCode === 404 || error.status === 404 || error.code === 'resource_missing') return true;
  return isRecord(error.raw) && error.raw.code === 'resource_missing';
}

async function retrieveSubscriptionState(
  subscriptionId: string,
  deps: BillingDependencies,
  prices: PriceConfiguration,
): Promise<RetrievedSubscriptionState | null> {
  let value: unknown;
  try {
    value = await deps.stripe.subscriptions.retrieve(subscriptionId);
  } catch (error) {
    if (isStripeResourceMissing(error)) return null;
    throw error;
  }
  const state = parseRetrievedSubscription(value, prices);
  if (state.id !== subscriptionId) throw new Error('Stripe returned a different subscription');
  return state;
}

interface PersistedSubscriptionSignal {
  user: InternalSubscriptionRecord;
  aiPriceIds: ReadonlySet<string>;
}

async function persistSubscriptionSignal(
  input: {
    subscriptionId: string;
    customerId: string | null;
    userIdFromMetadata?: string | null;
    deleted?: boolean;
  },
  deps: BillingDependencies,
  env: Env,
): Promise<PersistedSubscriptionSignal | null> {
  const prices = priceConfiguration(env);
  const current = await retrieveSubscriptionState(input.subscriptionId, deps, prices);
  const customerId = current?.customerId ?? input.customerId;
  const matchedByCustomer = customerId
    ? await deps.store.findByStripeCustomerId(customerId)
    : null;
  const user = matchedByCustomer ??
    (input.userIdFromMetadata ? await deps.store.get(input.userIdFromMetadata) : null);
  if (!user) return null;

  const status = (input.deleted ? 'canceled' : current?.status) ?? 'canceled';
  const savedSubscriptionId = user.stripeSubscriptionId;
  if (savedSubscriptionId !== null && savedSubscriptionId !== input.subscriptionId) {
    if (status === 'canceled') return null;

    const saved = await retrieveSubscriptionState(savedSubscriptionId, deps, prices);
    if (
      (user.stripeCustomerId !== null && user.stripeCustomerId !== customerId) ||
      (saved !== null && (saved.customerId !== customerId || saved.status !== 'canceled'))
    ) {
      throw new Error('previous Stripe subscription has not been confirmed ended for this customer');
    }
  }

  const applied = await deps.store.applyStripeSubscription(user.userId, input.subscriptionId, {
    ...(current?.plan === undefined ? {} : { plan: current.plan }),
    aiAddon: current ? subscriptionAiAddon(current) : undefined,
    status,
    currentPeriodEnd: current?.currentPeriodEnd ?? null,
    stripeCustomerId: customerId,
  }, savedSubscriptionId);
  if (!applied && !await isAccountUnavailable(env, user.userId)) {
    throw new Error('stored Stripe subscription changed during webhook processing');
  }
  return { user, aiPriceIds: current?.aiPriceIds ?? prices.aiPriceIds };
}

async function applyInvoiceSignal(
  { customerId, subscriptionId }: { customerId: string; subscriptionId: string | null },
  paidInvoice: string | BudgetInvoice | null,
  deps: BillingDependencies,
  env: Env,
): Promise<void> {
  const persisted = subscriptionId === null
    ? null
    : await persistSubscriptionSignal({ subscriptionId, customerId }, deps, env);
  if (paidInvoice === null) return;
  const user = persisted?.user ??
    (subscriptionId === null
      ? await deps.store.findByStripeCustomerId(customerId)
      : null);
  if (!user) return;
  const aiPriceIds = persisted?.aiPriceIds ?? priceConfiguration(env).aiPriceIds;
  const invoice = typeof paidInvoice === 'string'
    ? await retrieveBudgetInvoice(paidInvoice, deps.stripe)
    : paidInvoice;
  await recordInvoiceAiBudget(env, user.userId, invoice, aiPriceIds, deps, 'increase-only');
}

async function withInvoiceCustomerLock(
  customerId: string,
  deps: BillingDependencies,
  env: Env,
  apply: () => Promise<void>,
): Promise<void> {
  const lockId = `invoice-payment-${crypto.randomUUID()}`;
  if (!await acquireStripeCustomerLock(env.DB, customerId, lockId, (deps.clock ?? systemClock).now())) {
    throw new Error('Stripe customer is busy');
  }
  try {
    await apply();
  } finally {
    await env.DB.prepare('DELETE FROM stripe_customer_locks WHERE event_id = ?1').bind(lockId).run();
  }
}

function liveInvoiceReferences(invoice: Record<string, unknown>) {
  try {
    const customerId = readStripeId(invoice.customer, false);
    if (customerId === null) return null;
    return { customerId, subscriptionId: invoiceSubscriptionId(invoice) };
  } catch {
    // Invalid live Stripe data should retry even when the webhook itself is valid.
    throw new Error('invalid Stripe invoice response');
  }
}

async function applyInvoicePaymentSignal(
  { invoiceId, invoicePaymentId }: ParsedInvoicePaymentEvent,
  deps: BillingDependencies,
  env: Env,
): Promise<void> {
  const paidInvoice = await retrieveBudgetInvoice(invoiceId, deps.stripe);
  const { invoice, settled } = paidInvoice;
  // A void invoice is final. An uncollectible one can still be paid, so it retries like an open invoice.
  if (invoice.status === 'void') return;

  const references = liveInvoiceReferences(invoice);
  if (!references) return;
  if (!settled) throw new Error('Stripe invoice is not settled yet');

  // InvoicePayment identifies the invoice. The customer lock can be acquired
  // once the invoice supplies the customer, before reading subscription state.
  await withInvoiceCustomerLock(references.customerId, deps, env, () =>
    applyInvoiceSignal(
      references,
      { ...paidInvoice, requiredPaymentId: invoicePaymentId },
      deps,
      env,
    ),
  );
}

async function applyChargeSignal(
  { paymentIntentId }: ParsedChargeEvent,
  deps: BillingDependencies,
  env: Env,
): Promise<void> {
  if (paymentIntentId === null) {
    console.warn('stripe_missing_payment_intent');
    return;
  }
  const payments = await listInvoiceItems((params) => deps.stripe.invoicePayments.list({
    ...params,
    payment: { type: 'payment_intent', payment_intent: paymentIntentId },
  }));
  const invoiceIds = new Set(payments.map((payment) => stripeResponseId(payment.invoice)));
  for (const invoiceId of invoiceIds) {
    const budgetInvoice = await retrieveBudgetInvoice(invoiceId, deps.stripe);
    const references = liveInvoiceReferences(budgetInvoice.invoice);
    if (!references) continue;
    const { customerId, subscriptionId } = references;
    await withInvoiceCustomerLock(customerId, deps, env, async () => {
      const user = await deps.store.findByStripeCustomerId(customerId);
      if (!user) return;
      // Include a subscription's saved AI price without applying subscription state.
      const prices = priceConfiguration(env);
      const subscription = subscriptionId === null
        ? null
        : await retrieveSubscriptionState(subscriptionId, deps, prices);
      await recordInvoiceAiBudget(
        env, user.userId, budgetInvoice, subscription?.aiPriceIds ?? prices.aiPriceIds, deps, 'authoritative',
      );
    });
  }
}

async function applyWebhookEvent(
  parsed: ParsedWebhookEvent,
  deps: BillingDependencies,
  env: Env,
): Promise<void> {
  switch (parsed.kind) {
    case 'unknown':
      return;
    case 'checkout': {
      const userIdFromMetadata = parsed.metadata.userId ?? null;
      const record = await findUserByCandidates(
        [parsed.clientReferenceId, userIdFromMetadata],
        deps.store,
      );
      const user = record ??
        (parsed.customerId
          ? await deps.store.findByStripeCustomerId(parsed.customerId)
          : null);
      if (!user) return;
      if (parsed.customerId) {
        await deps.store.update(user.userId, { stripeCustomerId: parsed.customerId });
      }
      return;
    }
    case 'subscription': {
      await persistSubscriptionSignal(parsed, deps, env);
      return;
    }
    case 'invoice': {
      await applyInvoiceSignal(parsed, parsed.paidInvoiceId, deps, env);
      return;
    }
    case 'invoice-payment':
      await applyInvoicePaymentSignal(parsed, deps, env);
      return;
    case 'charge':
      await applyChargeSignal(parsed, deps, env);
      return;
  }
}

async function webhook(
  req: Request,
  env: Env,
  deps: BillingDependencies,
  eventStore: StripeEventStore,
  clock: BillingClock,
): Promise<Response> {
  const signature = req.headers.get('Stripe-Signature');
  if (!isNonEmptyString(signature)) {
    return apiError(400, 'invalid_request', 'invalid webhook signature');
  }
  if (!isNonEmptyString(env.STRIPE_WEBHOOK_SECRET)) return internalError();

  const rawBody = await req.text();
  let event: Stripe.Event;
  try {
    event = await deps.stripe.webhooks.constructEventAsync(
      rawBody,
      signature,
      env.STRIPE_WEBHOOK_SECRET,
      undefined,
      deps.webhookCryptoProvider,
    );
  } catch {
    return apiError(400, 'invalid_request', 'invalid webhook signature');
  }

  let validated: ValidatedWebhookEvent;
  let parsed: ParsedWebhookEvent;
  try {
    validated = validateEvent(event);
    parsed = parseEvent(validated);
  } catch (error) {
    if (error instanceof BillingConfigurationError) return internalError();
    return apiError(400, 'invalid_request', 'invalid webhook payload');
  }

  const orderingCustomerId = parsed.kind === 'subscription' || parsed.kind === 'invoice'
    ? parsed.customerId
    : null;
  const claim = await eventStore.claim({
    id: validated.id,
    eventCreated: validated.created,
    eventType: validated.type,
    // Payment and charge signals lock the live invoice customer separately
    // and must bypass the newer-event ordering fence.
    customerId: orderingCustomerId,
  });
  if (claim === 'processed') return ok();
  if (claim === 'in_progress') return internalError();

  try {
    // State events retrieve the latest Stripe subscription. An event for
    // another subscription must not suppress a signal for the current one.
    await applyWebhookEvent(parsed, deps, env);
    await eventStore.complete(validated.id, clock.now());
  } catch (error) {
    try {
      await eventStore.release(validated.id);
    } catch {
      // Keep the original failure private and return a retryable response.
    }
    if (error instanceof BillingInputError) {
      return apiError(400, 'invalid_request', 'invalid webhook payload');
    }
    return internalError();
  }
  return ok();
}

/** A small in-memory event store for DI tests and isolated callers. */
export function createMemoryStripeEventStore(clock: BillingClock = systemClock): StripeEventStore {
  type MemoryEvent = StripeEventRecord & {
    state: 'processing' | 'failed' | 'processed';
    processedAt: number;
    processingStartedAt: number | null;
  };
  interface MemoryLock {
    eventId: string;
    lockedAt: number;
  }
  const events = new Map<string, MemoryEvent>();
  const locks = new Map<string, MemoryLock>();
  const processingTimeoutMs = 5 * 60 * 1000;

  return {
    async claim(event): Promise<StripeEventClaim> {
      const now = clock.now();
      const customerId = orderingCustomerId(event);
      const normalizedEvent = { ...event, customerId };
      const existing = events.get(event.id);
      const inserted = existing === undefined;
      if (existing) {
        if (existing.state === 'processed' || existing.processedAt > 0) return 'processed';
        if (existing.state === 'failed') {
          existing.state = 'processing';
          existing.processingStartedAt = now;
        } else {
          const startedAt = existing.processingStartedAt ?? 0;
          if (now - startedAt <= processingTimeoutMs) {
            return 'in_progress';
          }
          existing.processingStartedAt = now;
        }
      } else {
        events.set(event.id, {
          ...normalizedEvent,
          state: 'processing',
          processedAt: 0,
          processingStartedAt: now,
        });
      }

      if (customerId !== null) {
        const existingLock = locks.get(customerId);
        if (
          existingLock &&
          existingLock.eventId !== event.id &&
          now - existingLock.lockedAt <= processingTimeoutMs
        ) {
          if (inserted) {
            events.delete(event.id);
          } else {
            const current = events.get(event.id);
            if (current?.state === 'processing' && current.processingStartedAt === now) {
              current.state = 'failed';
              current.processingStartedAt = null;
            }
          }
          return 'in_progress';
        }
        locks.set(customerId, { eventId: event.id, lockedAt: now });

        const hasNewer = Array.from(events.values()).some(
          (candidate) =>
            candidate.customerId === customerId &&
            candidate.eventCreated > event.eventCreated,
        );
        return hasNewer ? 'stale' : 'claimed';
      }
      return 'claimed';
    },
    async complete(eventId, processedAt): Promise<void> {
      const event = events.get(eventId);
      if (!event) throw new Error('event claim missing');
      event.state = 'processed';
      event.processedAt = processedAt;
      event.processingStartedAt = null;
      if (event.customerId !== null && locks.get(event.customerId)?.eventId === eventId) {
        locks.delete(event.customerId);
      }
    },
    async release(eventId): Promise<void> {
      const event = events.get(eventId);
      if (event && event.processedAt === 0) {
        event.state = 'failed';
        event.processingStartedAt = null;
      }
      if (event && event.customerId !== null && locks.get(event.customerId)?.eventId === eventId) {
        locks.delete(event.customerId);
      }
    },
  };
}

interface D1StripeEventRow {
  id: string;
  event_created: number;
  event_type: string;
  customer_id: string | null;
  processed_at: number;
  processing_state: 'processing' | 'failed' | 'processed';
  processing_started_at: number | null;
}

async function acquireStripeCustomerLock(
  db: D1Database, customerId: string, owner: string, startedAt: number,
): Promise<boolean> {
  const lock = await db.prepare(
    `INSERT INTO stripe_customer_locks (customer_id, event_id, locked_at)
     VALUES (?1, ?2, ?3)
     ON CONFLICT(customer_id) DO UPDATE SET
       event_id = excluded.event_id, locked_at = excluded.locked_at
     WHERE stripe_customer_locks.event_id = ?2 OR stripe_customer_locks.locked_at < ?4`,
  ).bind(customerId, owner, startedAt, startedAt - BILLING_LEASE_MS).run();
  return lock.meta.changes === 1;
}

/** Production event-store implementation. It never reads or writes the users table. */
export function createD1StripeEventStore(
  db: D1Database,
  clock: BillingClock = systemClock,
): StripeEventStore {
  const processingTimeoutMs = 5 * 60 * 1000;

  return {
    async claim(event): Promise<StripeEventClaim> {
      const startedAt = clock.now();
      const customerId = orderingCustomerId(event);
      const insert = await db
        .prepare(
          `INSERT INTO stripe_events
             (id, event_created, event_type, customer_id, processed_at, processing_state, processing_started_at)
           VALUES (?, ?, ?, ?, 0, 'processing', ?)
           ON CONFLICT(id) DO NOTHING`,
        )
        .bind(event.id, event.eventCreated, event.eventType, customerId, startedAt)
        .run();
      const row = await db
        .prepare(
          `SELECT id, event_created, event_type, customer_id, processed_at, processing_state, processing_started_at
           FROM stripe_events WHERE id = ?`,
        )
        .bind(event.id)
        .first<D1StripeEventRow>();
      if (!row) throw new Error('stripe event claim missing');
      if (row.processing_state === 'processed' || row.processed_at > 0) return 'processed';

      const inserted = insert.meta.changes > 0;
      if (!inserted) {
        if (row.processing_state === 'failed') {
          const reclaimed = await db
            .prepare(
              `UPDATE stripe_events
               SET processing_state = 'processing', processing_started_at = ?
               WHERE id = ? AND processed_at = 0 AND processing_state = 'failed'`,
            )
            .bind(startedAt, event.id)
            .run();
          if (reclaimed.meta.changes === 0) return 'in_progress';
        } else {
          const started = row.processing_started_at ?? 0;
          if (startedAt - started <= processingTimeoutMs) return 'in_progress';
          const recovered = await db
            .prepare(
              `UPDATE stripe_events
               SET processing_started_at = ?
               WHERE id = ? AND processed_at = 0 AND processing_state = 'processing'
                 AND (processing_started_at IS NULL OR processing_started_at < ?)`,
            )
            .bind(startedAt, event.id, startedAt - processingTimeoutMs)
            .run();
          if (recovered.meta.changes === 0) return 'in_progress';
        }
      }

      if (customerId !== null) {
        if (!await acquireStripeCustomerLock(db, customerId, event.id, startedAt)) {
          if (inserted) {
            await db
              .prepare(
                `DELETE FROM stripe_events
                 WHERE id = ?1 AND processed_at = 0
                   AND processing_state = 'processing'
                   AND processing_started_at = ?2`,
              )
              .bind(event.id, startedAt)
              .run();
          } else {
            await db
              .prepare(
                `UPDATE stripe_events
                 SET processing_state = 'failed', processing_started_at = NULL
                 WHERE id = ?1 AND processed_at = 0
                   AND processing_state = 'processing'
                   AND processing_started_at = ?2`,
              )
              .bind(event.id, startedAt)
              .run();
          }
          return 'in_progress';
        }

        const newer = await db
          .prepare(
            `SELECT id FROM stripe_events
             WHERE customer_id = ? AND event_created > ?
             LIMIT 1`,
          )
          .bind(customerId, event.eventCreated)
          .first<{ id: string }>();
        if (newer) return 'stale';
      }
      return 'claimed';
    },
    async complete(eventId, processedAt): Promise<void> {
      const [result] = await db.batch([
        db
          .prepare(
            `UPDATE stripe_events
             SET processed_at = ?1, processing_state = 'processed', processing_started_at = NULL
             WHERE id = ?2 AND processed_at = 0`,
          )
          .bind(processedAt, eventId),
        db.prepare(`DELETE FROM stripe_customer_locks WHERE event_id = ?1`).bind(eventId),
      ]);
      if (result.meta.changes === 0) throw new Error('stripe event completion failed');
    },
    async release(eventId): Promise<void> {
      await db.batch([
        db
          .prepare(
            `UPDATE stripe_events
             SET processing_state = 'failed', processing_started_at = NULL
             WHERE id = ?1 AND processed_at = 0`,
          )
          .bind(eventId),
        db.prepare(`DELETE FROM stripe_customer_locks WHERE event_id = ?1`).bind(eventId),
      ]);
    },
  };
}

export function createBillingHandler(deps: BillingDependencies): BillingHandler {
  const eventStore = deps.eventStore ?? createMemoryStripeEventStore();
  const clock = deps.clock ?? systemClock;

  return async (req, env, _ctx): Promise<Response | null> => {
    const pathname = new URL(req.url).pathname;
    if (!isBillingPath(pathname)) return null;
    if (req.method !== 'POST') return methodNotAllowed();
    if (pathname !== '/v1/billing/webhook' && !isNonEmptyString(env.STRIPE_SECRET_KEY)) {
      return apiError(503, 'billing_unavailable', 'billing is not available');
    }

    try {
      if (pathname === '/v1/billing/checkout') return await checkout(req, env, deps);
      if (pathname === '/v1/billing/ai-addon') return await aiAddon(req, env, deps);
      if (pathname === '/v1/billing/portal') return await portal(req, env, deps);
      return await webhook(req, env, deps, eventStore, clock);
    } catch (error) {
      // 申込み・変更・ポータルは、設定不備を利用者に分かる形で返す（Webhook は Stripe に再送させるため 500 のまま）
      if (error instanceof BillingConfigurationError && pathname !== '/v1/billing/webhook') {
        return apiError(503, 'billing_unavailable', 'billing is not available');
      }
      return internalError();
    }
  };
}

function stripeClientFor(env: Env): StripeLikeClient {
  if (!isNonEmptyString(env.STRIPE_SECRET_KEY)) throw new BillingConfigurationError('stripe secret key is not configured');
  return new Stripe(env.STRIPE_SECRET_KEY, {
    apiVersion: '2026-11-18.endive',
    httpClient: Stripe.createFetchHttpClient(),
  });
}

async function* customerStripeItems(
  customerId: string,
  list: (cursor: string | undefined) => Promise<{ data: unknown[]; has_more: boolean }>,
): AsyncGenerator<StripeCustomerItem> {
  let cursor: string | undefined;
  const seen = new Set<string>();
  while (true) {
    const page = await list(cursor);
    if (!isRecord(page) || !Array.isArray(page.data) || typeof page.has_more !== 'boolean') {
      throw new Error('invalid Stripe list response');
    }
    let lastId: string | undefined;
    for (const item of page.data) {
      if (!isRecord(item) || !isNonEmptyString(item.id) || !isNonEmptyString(item.status)
        || readStripeId(item.customer, true) !== customerId) {
        throw new Error('invalid Stripe customer list item');
      }
      lastId = item.id;
      yield item as StripeCustomerItem;
    }
    if (!page.has_more) return;
    if (!lastId || seen.has(lastId)) throw new Error('invalid Stripe pagination');
    seen.add(lastId);
    cursor = lastId;
  }
}

/** Close Stripe checkout and verify subscriptions before auth deletes local data. */
export async function cancelStripeSubscriptionsForAccount(
  userId: string,
  env: Env,
  stripeOverride?: StripeLikeClient,
): Promise<void> {
  const checkoutInProgress = await env.DB.prepare(
    'SELECT 1 AS in_progress FROM checkout_in_progress WHERE user_id = ? AND expires_at > ? LIMIT 1',
  ).bind(userId, Date.now()).first<{ in_progress: number }>();
  if (checkoutInProgress) throw new Error('Stripe checkout is still in progress');
  const account = await env.DB.prepare(
    'SELECT stripe_customer_id, stripe_subscription_id FROM users WHERE id = ?',
  )
    .bind(userId)
    .first<{ stripe_customer_id: string | null; stripe_subscription_id: string | null }>();
  if (!account || !isNonEmptyString(account.stripe_customer_id)) return;
  if (!stripeOverride && !isNonEmptyString(env.STRIPE_SECRET_KEY)) {
    throw new BillingConfigurationError('stripe secret key missing for linked customer');
  }
  const customerId = account.stripe_customer_id;

  const stripe = stripeOverride ?? stripeClientFor(env);
  const openSessions = customerStripeItems(customerId, (cursor) => stripe.checkout.sessions.list({
    customer: customerId, status: 'open', limit: 100, ...(cursor ? { starting_after: cursor } : {}),
  }));
  // Finish pagination before expiring sessions in the filtered result set.
  const sessionIds = new Set<string>();
  for await (const session of openSessions) {
    if (session.status !== 'open') throw new Error('invalid Stripe checkout session status');
    sessionIds.add(session.id);
  }
  for (const sessionId of sessionIds) await stripe.checkout.sessions.expire(sessionId);

  const subscriptions = () => customerStripeItems(customerId, (cursor) => stripe.subscriptions.list({
    customer: customerId, status: 'all', limit: 100, ...(cursor ? { starting_after: cursor } : {}),
  }));
  const handledSubscriptionIds = new Set<string>();
  const storedSubscriptionId = account.stripe_subscription_id;
  if (isNonEmptyString(storedSubscriptionId)) {
    try {
      const subscription = await stripe.subscriptions.retrieve(storedSubscriptionId);
      if (!isRecord(subscription) || subscription.id !== storedSubscriptionId) {
        throw new Error('invalid Stripe subscription response');
      }
      const actualCustomer = readStripeId(subscription.customer, true);
      if (actualCustomer !== customerId || !isNonEmptyString(subscription.status)) {
        throw new Error('Stripe subscription does not belong to account customer');
      }
      handledSubscriptionIds.add(storedSubscriptionId);
      if (subscription.status !== 'canceled' && subscription.status !== 'incomplete_expired') {
        await stripe.subscriptions.cancel(storedSubscriptionId);
      }
    } catch (error) {
      if (!isStripeResourceMissing(error)) throw error;
    }
  }

  for await (const subscription of subscriptions()) {
    if (handledSubscriptionIds.has(subscription.id)) continue;
    if (subscription.status !== 'canceled' && subscription.status !== 'incomplete_expired') {
      await stripe.subscriptions.cancel(subscription.id);
    }
    handledSubscriptionIds.add(subscription.id);
  }

  for await (const subscription of subscriptions()) {
    if (['active', 'trialing', 'past_due'].includes(subscription.status)) {
      throw new Error('Stripe customer still has a live subscription');
    }
  }
}

/** POST /v1/billing/checkout, /ai-addon, /portal, /webhook を担当 */
export async function handleBilling(
  req: Request,
  env: BillingEnv,
  ctx: ExecutionContext,
): Promise<Response | null> {
  if (!isBillingPath(new URL(req.url).pathname)) return null;
  let stripe: StripeLikeClient | undefined;
  const handler = createBillingHandler({
    authenticate,
    store: createSubscriptionStore(env),
    get stripe() { return stripe ??= stripeClientFor(env); },
    eventStore: createD1StripeEventStore(env.DB),
    webhookCryptoProvider: Stripe.createSubtleCryptoProvider(),
  });
  return handler(req, env, ctx);
}
