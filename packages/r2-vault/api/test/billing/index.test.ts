import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { FakeD1 } from '../auth/helpers.js';
import { createSqliteD1 } from '../auth/sqlite.js';
import type Stripe from 'stripe';
import { DEFAULT_LLM_MODEL, type SubscriptionRecord } from 'r2-vault-contracts';
import {
  createSubscriptionStore,
  handleAuth,
  type InternalSubscriptionRecord,
  type InternalSubscriptionStore,
} from '../../src/auth/index.js';
import {
  cancelStripeSubscriptionsForAccount,
  createBillingHandler,
  createD1StripeEventStore,
  createMemoryStripeEventStore,
  type BillingClock,
  type BillingDependencies,
  type BillingEnv,
  type StripeLikeClient,
} from '../../src/billing/index.js';

const TEST_USER_ID = '00000000-0000-4000-8000-000000000001';
const TEST_CUSTOMER_ID = 'cus_123';
const TEST_CRYPTO_PROVIDER = {} as Stripe.CryptoProvider;

function billingStateDb(deletionStartedAt: string | null = null, customerId = '', subscriptionId: string | null = null) {
  const db = new FakeD1();
  const user = db.addUser({
    id: TEST_USER_ID, deletion_started_at: deletionStartedAt,
    stripe_customer_id: customerId, stripe_subscription_id: subscriptionId,
  });
  return { db, user, binding: db as unknown as D1Database };
}

function makeEnv(overrides: Partial<BillingEnv> = {}): BillingEnv {
  return {
    DB: billingStateDb().binding,
    BUCKET: {} as R2Bucket,
    JWT_SECRET: 'jwt-test-only',
    R2_ACCESS_KEY_ID: 'r2-key-test-only',
    R2_SECRET_ACCESS_KEY: 'r2-secret-test-only',
    STRIPE_SECRET_KEY: 'sk_test_only',
    STRIPE_WEBHOOK_SECRET: 'whsec_test_only',
    OPENAI_API_KEY: 'openai-test-only',
    R2_ACCOUNT_ID: 'account-test-only',
    R2_BUCKET_NAME: 'bucket-test-only',
    APP_URL: 'https://app.example.test/',
    LLM_MODEL: DEFAULT_LLM_MODEL,
    STRIPE_PRICE_PLUS: 'price_plus',
    STRIPE_PRICE_PRO: 'price_pro',
    STRIPE_PRICE_ULTRA: 'price_ultra',
    ...overrides,
  };
}

function makeRecord(
  patch: Partial<SubscriptionRecord> = {},
): SubscriptionRecord {
  return {
    userId: TEST_USER_ID,
    plan: null,
    aiAddon: false,
    status: 'none',
    stripeCustomerId: null,
    currentPeriodEnd: null,
    ...patch,
  };
}

class MemorySubscriptionStore implements InternalSubscriptionStore {
  private readonly records = new Map<string, SubscriptionRecord>();
  readonly stripeSubscriptionIds = new Map<string, string | null>();
  readonly updates: Array<{
    userId: string;
    patch: Partial<Omit<SubscriptionRecord, 'userId'>>;
  }> = [];

  constructor(records: SubscriptionRecord[] = [makeRecord()]) {
    for (const record of records) this.records.set(record.userId, { ...record });
  }

  async get(userId: string): Promise<InternalSubscriptionRecord | null> {
    const record = this.records.get(userId);
    return record
      ? {
        ...record,
        stripeSubscriptionId: this.stripeSubscriptionIds.get(userId) ?? null,
        aiBudgetPeriodEnd: null,
        aiBudgetGrantedMicroUsd: 0,
      }
      : null;
  }

  async findByStripeCustomerId(customerId: string): Promise<InternalSubscriptionRecord | null> {
    for (const record of this.records.values()) {
      if (record.stripeCustomerId === customerId) return this.get(record.userId);
    }
    return null;
  }

  async update(
    userId: string,
    patch: Partial<Omit<SubscriptionRecord, 'userId'>>,
  ): Promise<void> {
    const record = this.records.get(userId);
    if (!record) throw new Error('missing test user');
    this.updates.push({ userId, patch: { ...patch } });
    this.records.set(userId, { ...record, ...patch });
  }

  async getEmail(userId: string): Promise<string | null> {
    return userId === TEST_USER_ID ? 'buyer@example.test' : null;
  }

  async applyStripeSubscription(
    userId: string,
    subscriptionId: string,
    state: Parameters<InternalSubscriptionStore['applyStripeSubscription']>[2],
    expectedSubscriptionId: string | null,
  ): Promise<boolean> {
    const record = this.records.get(userId);
    const savedId = this.stripeSubscriptionIds.get(userId) ?? null;
    if (!record || savedId !== expectedSubscriptionId) return false;
    const ended = state.status === 'canceled';
    const customerId = (ended ? record.stripeCustomerId : null) ?? state.stripeCustomerId;
    await this.update(userId, {
      ...(ended ? { plan: 'free', aiAddon: false } : state.plan === undefined ? {} : { plan: state.plan }),
      ...(!ended && state.aiAddon !== undefined ? { aiAddon: state.aiAddon } : {}),
      status: ended ? 'active' : state.status,
      currentPeriodEnd: ended ? null : state.currentPeriodEnd,
      ...(customerId === null ? {} : { stripeCustomerId: customerId }),
    });
    this.stripeSubscriptionIds.set(userId, ended ? null : subscriptionId);
    return true;
  }

  async current(): Promise<SubscriptionRecord> {
    const record = await this.get(TEST_USER_ID);
    if (!record) throw new Error('missing test user');
    return record;
  }
}

interface StripeCalls {
  customerParams: Stripe.CustomerCreateParams | null;
  customerOptions: Stripe.RequestOptions | null;
  checkoutParams: Stripe.Checkout.SessionCreateParams | null;
  portalParams: Stripe.BillingPortal.SessionCreateParams | null;
  webhookBody: string | null;
  webhookSignature: string | null;
  webhookSecret: string | null;
  webhookTolerance: number | undefined;
  webhookCryptoProvider: Stripe.CryptoProvider | undefined;
  retrievedSubscriptionIds: string[];
  canceledSubscriptionIds: string[];
  subscriptionListParams: Array<{ customer: string; status: 'all'; limit: number; starting_after?: string }>;
}

function makeStripeFixture(): {
  stripe: StripeLikeClient;
  calls: StripeCalls;
  setEvent: (event: Stripe.Event) => void;
  setInvoice: (id: string, invoice: unknown, payments: ReturnType<typeof invoicePayment>[]) => void;
  setSubscription: (id: string, response: unknown) => void;
  setRetrieveError: (id: string, error: unknown) => void;
  setListedSubscriptions: (subscriptions: unknown[]) => void;
  setCancelError: (error: unknown) => void;
  rejectWebhook: () => void;
} {
  const calls: StripeCalls = {
    customerParams: null,
    customerOptions: null,
    checkoutParams: null,
    portalParams: null,
    webhookBody: null,
    webhookSignature: null,
    webhookSecret: null,
    webhookTolerance: undefined,
    webhookCryptoProvider: undefined,
    retrievedSubscriptionIds: [],
    canceledSubscriptionIds: [],
    subscriptionListParams: [],
  };
  let event: Stripe.Event | null = null;
  let reject = false;
  let listedSubscriptions: unknown[] = [];
  let cancelError: unknown = null;
  const subscriptions = new Map<string, { response?: unknown; error?: unknown }>();
  const invoices = new Map<string, { invoice: unknown; payments: ReturnType<typeof invoicePayment>[] }>();
  const stripe: StripeLikeClient = {
    customers: {
      create: async (params, options) => {
        calls.customerParams = params;
        calls.customerOptions = options ?? null;
        return { id: 'cus_new' } as Stripe.Customer;
      },
    },
    checkout: {
      sessions: {
        create: async (params) => {
          calls.checkoutParams = params;
          return { id: 'cs_new', url: 'https://checkout.example.test/session' } as Stripe.Checkout.Session;
        },
        list: async () => ({ data: [], has_more: false }),
        expire: async () => ({}),
      },
    },
    billingPortal: {
      sessions: {
        create: async (params) => {
          calls.portalParams = params;
          return { url: 'https://billing.example.test/session' } as Stripe.BillingPortal.Session;
        },
      },
    },
    subscriptions: {
      retrieve: async (subscriptionId) => {
        calls.retrievedSubscriptionIds.push(subscriptionId);
        const stored = subscriptions.get(subscriptionId);
        if (stored?.error !== undefined) throw stored.error;
        if (stored?.response !== undefined) return structuredClone(stored.response);
        throw Object.assign(new Error('No such subscription'), { statusCode: 404, code: 'resource_missing' });
      },
      update: async (subscriptionId, params) => {
        const subscription = subscriptions.get(subscriptionId)?.response as Stripe.Subscription | undefined;
        if (!subscription) throw new Error('missing fixture subscription');
        for (const item of params.items ?? []) {
          if (item.deleted && item.id) {
            const index = subscription.items.data.findIndex((existing) => existing.id === item.id);
            if (index < 0) throw new Error('missing fixture item');
            subscription.items.data.splice(index, 1);
          } else if (item.price && !item.id) {
            subscription.items.data.push({
              id: `si_${item.price}`, price: { id: item.price }, quantity: item.quantity,
            } as Stripe.SubscriptionItem);
          } else {
            throw new Error('unexpected fixture item update');
          }
        }
        if (params.metadata) {
          subscription.metadata ??= {};
          for (const [key, value] of Object.entries(params.metadata)) {
            if (value === '') delete subscription.metadata[key];
            else subscription.metadata[key] = String(value);
          }
        }
        return structuredClone(subscription);
      },
      cancel: async (subscriptionId) => {
        if (cancelError !== null) throw cancelError;
        calls.canceledSubscriptionIds.push(subscriptionId);
        listedSubscriptions = listedSubscriptions.map((item) =>
          item && typeof item === 'object' && 'id' in item && item.id === subscriptionId
            ? { ...item, status: 'canceled' } : item);
        return {};
      },
      list: async (params) => {
        calls.subscriptionListParams.push(params);
        return { data: structuredClone(listedSubscriptions), has_more: false };
      },
    },
    invoices: {
      retrieve: async (id) => {
        const stored = invoices.get(id);
        if (!stored) throw new Error('missing fixture invoice');
        return structuredClone(stored.invoice);
      },
      listLineItems: async () => ({ data: [], has_more: false }),
    },
    invoicePayments: {
      list: async ({ invoice, payment }) => {
        if (payment?.type === 'payment_intent' && payment.payment_intent) {
          const data = Array.from(invoices).flatMap(([id, stored]) => stored.payments
            .filter((item) => item.payment.payment_intent === payment.payment_intent)
            .map((item) => ({ ...item, invoice: id })));
          return { data, has_more: false };
        }
        const stored = invoice === undefined ? undefined : invoices.get(invoice);
        if (!stored) throw new Error('missing fixture invoice payments');
        return { data: structuredClone(stored.payments), has_more: false };
      },
    },
    charges: {
      list: async ({ payment_intent }) => ({
        data: [chargeObject(`ch_${payment_intent}`, 300)], has_more: false,
      }),
      retrieve: async (id) => chargeObject(id, 300),
    },
    disputes: {
      list: async () => ({ data: [], has_more: false }),
    },
    webhooks: {
      constructEventAsync: async (payload, signature, secret, tolerance, cryptoProvider) => {
        calls.webhookBody = payload;
        calls.webhookSignature = signature;
        calls.webhookSecret = secret;
        calls.webhookTolerance = tolerance;
        calls.webhookCryptoProvider = cryptoProvider;
        if (reject || event === null) throw new Error('invalid signature');
        return event;
      },
    },
  };

  return {
    stripe,
    calls,
    setEvent: (nextEvent) => {
      event = nextEvent;
      reject = false;
      const raw: unknown = nextEvent.data.object;
      if (
        raw !== null && typeof raw === 'object' &&
        typeof (raw as Record<string, unknown>).id === 'string' &&
        Array.isArray(((raw as Record<string, unknown>).items as Record<string, unknown> | undefined)?.data)
      ) {
        const id = (raw as Record<string, unknown>).id as string;
        subscriptions.set(id, { response: raw });
      }
    },
    setSubscription: (id, response) => {
      subscriptions.set(id, { response });
    },
    setInvoice: (id, invoice, payments) => {
      invoices.set(id, { invoice, payments });
    },
    setRetrieveError: (id, error) => {
      subscriptions.set(id, { error });
    },
    setListedSubscriptions: (nextSubscriptions) => {
      listedSubscriptions = structuredClone(nextSubscriptions);
    },
    setCancelError: (error) => {
      cancelError = error;
    },
    rejectWebhook: () => {
      reject = true;
    },
  };
}

function makeClock(): BillingClock {
  return { now: () => 1_700_000_000_000 };
}

function makeDependencies(
  store: InternalSubscriptionStore,
  fixture: ReturnType<typeof makeStripeFixture>,
  authenticated = true,
): BillingDependencies {
  return {
    authenticate: async () => (authenticated ? { userId: TEST_USER_ID } : null),
    store,
    stripe: fixture.stripe,
    eventStore: createMemoryStripeEventStore(),
    clock: makeClock(),
    webhookCryptoProvider: TEST_CRYPTO_PROVIDER,
  };
}

function request(
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Request {
  const init: RequestInit = { method: 'POST', headers: { ...headers } };
  if (body !== undefined) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
  }
  return new Request(`https://api.example.test${path}`, init);
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

function base64UrlText(text: string): string {
  return btoa(text).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function signedTestJwt(secret: string, userId: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlText(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64UrlText(JSON.stringify({ sub: userId, iat: now, exp: now + 3600 }));
  const input = `${header}.${payload}`;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(input));
  let binary = '';
  for (const byte of new Uint8Array(signature)) binary += String.fromCharCode(byte);
  return `${input}.${btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')}`;
}

function webhookEvent(
  type: string,
  object: Record<string, unknown>,
  id: string,
  created: number,
  apiVersion = '2025-01-27.acacia',
): Stripe.Event {
  return {
    id,
    object: 'event',
    api_version: apiVersion,
    created,
    data: { object },
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    type,
  } as unknown as Stripe.Event;
}

function subscriptionObject(
  customer: string | Record<string, unknown>,
  status: string,
  price: string,
  currentPeriodEnd = 1_800_000_000,
  id = 'sub_123',
): Record<string, unknown> {
  return {
    id,
    customer,
    status,
    current_period_start: currentPeriodEnd - 2_592_000,
    current_period_end: currentPeriodEnd,
    items: {
      data: [{
        id: 'si_base', price: { id: price }, quantity: 1,
        current_period_start: currentPeriodEnd - 2_592_000,
        current_period_end: currentPeriodEnd,
      }],
    },
  };
}

function invoiceLine(
  id: string,
  price: string,
  amount: number,
  periodEnd: number,
): Record<string, unknown> {
  return {
    id,
    object: 'line_item',
    amount,
    currency: 'jpy',
    pretax_credit_amounts: null,
    pricing: { type: 'price_details', price_details: { price } },
    period: { start: periodEnd - 2_592_000, end: periodEnd },
    subtotal: amount,
  };
}

function invoiceObject(
  customer: string,
  subscriptionId: string,
  lines: Record<string, unknown>[],
  overrides: Record<string, unknown> & { id?: string; total?: number } = {},
) {
  const total = lines.reduce((sum, line) => sum + (typeof line.amount === 'number' ? line.amount : 0), 0);
  return {
    object: 'invoice',
    customer,
    parent: { type: 'subscription_details', subscription_details: { subscription: subscriptionId } },
    status: 'paid',
    currency: 'jpy',
    amount_remaining: 0,
    lines: { data: lines, has_more: false },
    ...overrides,
    id: overrides.id ?? 'in_test',
    total: overrides.total ?? total,
  };
}

function chargeObject(id: string, amount: number, refunded = 0) {
  return {
    id, object: 'charge', status: 'succeeded', currency: 'jpy',
    amount, amount_captured: amount, amount_refunded: refunded,
  };
}

function disputeBalanceTransaction(id: string, amount: number, category: string) {
  return {
    id, object: 'balance_transaction', amount, currency: 'jpy', reporting_category: category,
  };
}

function disputeObject(
  id: string,
  paymentIntent: string,
  charge: string,
  amount: number,
  status = 'needs_response',
  movements: { withdrawn?: number; reinstated?: number; fees?: number[] } = {},
) {
  const balanceTransactions = [
    ...(movements.withdrawn ? [disputeBalanceTransaction(`txn_${id}_out`, -movements.withdrawn, 'dispute')] : []),
    ...(movements.reinstated ? [disputeBalanceTransaction(`txn_${id}_back`, movements.reinstated, 'dispute_reversal')] : []),
    ...(movements.fees ?? []).map((fee, index) => disputeBalanceTransaction(`txn_${id}_fee_${index}`, -fee, 'fee')),
  ];
  return {
    id, object: 'dispute', payment_intent: paymentIntent, charge,
    currency: 'jpy', amount, status, balance_transactions: balanceTransactions,
  };
}

function invoicePayment(
  id: string,
  amountPaid: number | null,
  type = 'payment_intent',
  currency = 'jpy',
  status = 'paid',
) {
  return {
    id, object: 'invoice_payment', amount_paid: amountPaid, currency, status,
    payment: { type, [type]: `${id}_source` },
  };
}

function invoicePaidEvent(
  fixture: ReturnType<typeof makeStripeFixture>,
  invoice: ReturnType<typeof invoiceObject>,
  eventId: string,
  created: number,
  payments = invoice.total > 0 ? [invoicePayment(`inpay_${invoice.id}`, invoice.total)] : [],
): Stripe.Event {
  const { id, customer, parent, object } = invoice;
  fixture.setInvoice(id, invoice, payments);
  return webhookEvent('invoice.paid', { id, object, customer, parent }, eventId, created, '2026-11-18.endive');
}

function invoicePaymentPaidEvent(
  payment: ReturnType<typeof invoicePayment>,
  invoice: string | { id: string; object: 'invoice' },
  eventId: string,
  created: number,
): Stripe.Event {
  return webhookEvent('invoice_payment.paid', { ...payment, invoice }, eventId, created, '2026-11-18.endive');
}

async function billingResponse(
  handler: ReturnType<typeof createBillingHandler>,
  req: Request,
  env = makeEnv(),
): Promise<Response> {
  const response = await handler(req, env, {} as ExecutionContext);
  if (response === null) throw new Error('expected billing response');
  return response;
}

function makeDeletionEnv(customerId: string, subscriptionId: string | null): BillingEnv {
  return makeEnv({ DB: billingStateDb('2026-12-01T00:00:00.000Z', customerId, subscriptionId).binding });
}

function billingSqlite() {
  const { sqlite, binding } = createSqliteD1();
  const env = makeEnv({ DB: binding });
  const store = createSubscriptionStore(env);
  const fixture = makeStripeFixture();
  sqlite.prepare(
    `INSERT INTO users (id, email, password_hash, password_salt, created_at, plan, subscription_status, stripe_customer_id)
     VALUES (?, 'buyer@example.test', 'hash-placeholder', 'salt-placeholder', '2026-12-01', 'free', 'active', ?)`,
  ).run(TEST_USER_ID, TEST_CUSTOMER_ID);
  const handler = createBillingHandler({
    ...makeDependencies(store, fixture),
    eventStore: createD1StripeEventStore(binding, makeClock()),
  });
  return { sqlite, env, fixture, handler };
}

describe('billing checkout and portal', () => {
  it.each(['/v1/billing/checkout', '/v1/billing/portal'])('rejects %s for an account in deletion', async (route) => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore([makeRecord({ stripeCustomerId: TEST_CUSTOMER_ID })]);
    const handler = createBillingHandler(makeDependencies(store, fixture));
    const response = await billingResponse(handler, request(route, { plan: 'plus' }),
      makeEnv({ DB: billingStateDb('2026-12-01T00:00:00.000Z').binding }));
    expect(response.status).toBe(410);
    expect(fixture.calls.customerParams).toBeNull();
    expect(fixture.calls.checkoutParams).toBeNull();
    expect(fixture.calls.portalParams).toBeNull();
  });

  it.each([false, true])('blocks deletion during Checkout create and retries after expiry handling fails=%s', async (expireFails) => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore([makeRecord({ stripeCustomerId: TEST_CUSTOMER_ID })]);
    const handler = createBillingHandler(makeDependencies(store, fixture));
    const { db, user, binding } = billingStateDb(null, TEST_CUSTOMER_ID);
    const env = makeEnv({ DB: binding });
    const create = fixture.stripe.checkout.sessions.create;
    const openIds = new Set<string>();
    const expiredIds: string[] = [];
    let listCalls = 0;
    fixture.stripe.checkout.sessions.list = async ({ customer }) => {
      listCalls++;
      return { data: [...openIds].map((id) => ({ id, customer, status: 'open' })), has_more: false };
    };
    fixture.stripe.checkout.sessions.create = async (params) => {
      expect(db.checkoutLeases.size).toBe(1);
      user.deletion_started_at = new Date().toISOString();
      await expect(cancelStripeSubscriptionsForAccount(TEST_USER_ID, env, fixture.stripe))
        .rejects.toThrow('Stripe checkout is still in progress');
      expect(listCalls).toBe(1);
      const session = await create(params);
      openIds.add(session.id);
      return session;
    };
    fixture.stripe.checkout.sessions.expire = async (id) => {
      expiredIds.push(id);
      if (db.checkoutLeases.size && expireFails) throw new Error('transient Stripe failure');
      openIds.delete(id);
    };
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const response = await billingResponse(handler, request('/v1/billing/checkout', { plan: 'plus' }), env);
      expect(response.status).toBe(410);
      expect(db.checkoutLeases.size).toBe(0);
      expect(expiredIds).toEqual(['cs_new']);
      expect(openIds.has('cs_new')).toBe(expireFails);

      await expect(cancelStripeSubscriptionsForAccount(TEST_USER_ID, env, fixture.stripe)).resolves.toBeUndefined();
      expect(listCalls).toBe(2);
      expect([...openIds]).toEqual([]);
      expect(expiredIds).toEqual(expireFails ? ['cs_new', 'cs_new'] : ['cs_new']);
    } finally {
      warning.mockRestore();
    }
  });

  it('retains a lease after ambiguous create failure until deletion can retry after expiry', async () => {
    const fixture = makeStripeFixture();
    const { db, user, binding } = billingStateDb(null, TEST_CUSTOMER_ID);
    const env = makeEnv({ DB: binding });
    const store = new MemorySubscriptionStore([makeRecord({ stripeCustomerId: TEST_CUSTOMER_ID })]);
    const handler = createBillingHandler(makeDependencies(store, fixture));
    fixture.stripe.checkout.sessions.create = async () => { throw new Error('Stripe request timed out'); };
    const response = await billingResponse(handler, request('/v1/billing/checkout', { plan: 'plus' }), env);
    expect(response.status).toBe(500);
    expect(db.checkoutLeases.size).toBe(1);
    user.deletion_started_at = new Date().toISOString();
    await expect(cancelStripeSubscriptionsForAccount(TEST_USER_ID, env, fixture.stripe))
      .rejects.toThrow('Stripe checkout is still in progress');
    const lease = [...db.checkoutLeases.values()][0]!;
    lease.expires_at = Date.now();
    await expect(cancelStripeSubscriptionsForAccount(TEST_USER_ID, env, fixture.stripe)).resolves.toBeUndefined();
  });

  it('creates a customer and checkout session with the required parameters', async () => {
    const store = new MemorySubscriptionStore([makeRecord({ plan: 'free', status: 'active' })]);
    const fixture = makeStripeFixture();
    const handler = createBillingHandler(makeDependencies(store, fixture));

    const response = await billingResponse(handler, request('/v1/billing/checkout', { plan: 'ultra', ignored: true }));

    expect(response.status).toBe(200);
    expect(await json(response)).toEqual({ url: 'https://checkout.example.test/session' });
    expect(fixture.calls.customerParams).toEqual({
      email: 'buyer@example.test',
      metadata: { userId: TEST_USER_ID },
    });
    expect(fixture.calls.customerOptions).toEqual({
      idempotencyKey: `r2-vault-customer-${TEST_USER_ID}`,
    });
    expect(fixture.calls.checkoutParams).toMatchObject({
      mode: 'subscription',
      line_items: [{ price: 'price_ultra', quantity: 1 }],
      customer: 'cus_new',
      client_reference_id: TEST_USER_ID,
      metadata: { userId: TEST_USER_ID, plan: 'ultra' },
      subscription_data: { metadata: { userId: TEST_USER_ID, plan: 'ultra' } },
      success_url: 'https://app.example.test/billing/success',
      cancel_url: 'https://app.example.test/billing/cancel',
    });
    expect(await store.current()).toMatchObject({ stripeCustomerId: 'cus_new' });
    expect(store.updates).toEqual([
      { userId: TEST_USER_ID, patch: { stripeCustomerId: 'cus_new' } },
    ]);
  });

  it('reuses an existing customer without creating another one', async () => {
    const store = new MemorySubscriptionStore([makeRecord({ stripeCustomerId: 'cus_existing' })]);
    const fixture = makeStripeFixture();
    const handler = createBillingHandler(makeDependencies(store, fixture));

    const response = await billingResponse(handler, request('/v1/billing/checkout', { plan: 'plus' }));

    expect(response.status).toBe(200);
    expect(fixture.calls.customerParams).toBeNull();
    expect(fixture.calls.checkoutParams).toMatchObject({
      customer: 'cus_existing',
      line_items: [{ price: 'price_plus', quantity: 1 }],
    });
    expect(store.updates).toHaveLength(0);
  });

  it.each([undefined, ''])('requires the AI Price only for an opted-in Checkout when it is %j', async (aiPrice) => {
    const { sqlite, env, handler, fixture } = billingSqlite();
    env.STRIPE_PRICE_AI = aiPrice;
    const checkout = (aiAddon?: boolean) =>
      billingResponse(handler, request('/v1/billing/checkout', { plan: 'plus', aiAddon }), env);
    try {
      const failure = await checkout(true);
      expect(failure.status).toBe(503);
      expect(await json(failure)).toMatchObject({ error: { code: 'billing_unavailable' } });
      expect(fixture.calls.checkoutParams).toBeNull();
      expect(fixture.calls.subscriptionListParams).toEqual([]);
      expect((await checkout(false)).status).toBe(200);
      expect(fixture.calls.checkoutParams?.line_items).toEqual([{ price: 'price_plus', quantity: 1 }]);
      expect(fixture.calls.checkoutParams?.metadata).not.toHaveProperty('aiPriceId');
    } finally {
      sqlite.close();
    }
  });

  it.each(['active', 'trialing', 'past_due'])('blocks a new Checkout for a linked %s subscription', async (status) => {
    const { sqlite, env, handler, fixture } = billingSqlite();
    env.STRIPE_PRICE_AI = 'price_ai';
    try {
      sqlite.prepare("UPDATE users SET plan = NULL, stripe_subscription_id = 'sub_current', subscription_status = ?").run(status);
      for (const aiAddon of [false, true]) {
        const response = await billingResponse(handler, request('/v1/billing/checkout', { plan: 'plus', aiAddon }), env);
        expect(response.status).toBe(409);
        expect(await json(response)).toMatchObject({
          error: { code: 'invalid_request', message: expect.stringContaining('billing management portal') },
        });
      }
      expect(fixture.calls.customerParams).toBeNull();
      expect(fixture.calls.checkoutParams).toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it.each([false, true])('serializes Checkout and resumes only the requested plan and AI option (aiAddon=%s)', async (aiAddon) => {
    const { sqlite, env, handler, fixture } = billingSqlite();
    env.STRIPE_PRICE_AI = 'price_ai';
    let started!: () => void;
    const creating = new Promise<void>((resolve) => { started = resolve; });
    let releaseCreate!: () => void;
    const createReleased = new Promise<void>((resolve) => { releaseCreate = resolve; });
    const checkout = (plan = 'pro', enabled = aiAddon) =>
      billingResponse(handler, request('/v1/billing/checkout', { plan, aiAddon: enabled }), env);
    const create = fixture.stripe.checkout.sessions.create;
    let openSession: unknown;
    fixture.stripe.checkout.sessions.list = async () => ({ data: openSession ? [openSession] : [], has_more: false });
    const createSession = vi.spyOn(fixture.stripe.checkout.sessions, 'create').mockImplementation(async (params, options) => {
      started();
      await createReleased;
      const session = await create(params, options);
      openSession = { ...params, ...session, status: 'open' };
      return session;
    });
    try {
      const first = checkout();
      await Promise.race([creating, first.then(() => { throw new Error('Checkout finished before reaching Stripe'); })]);
      const duplicate = await checkout();
      expect(duplicate.status).toBe(409);
      releaseCreate();
      const initial = await first;
      const retried = await checkout();
      expect(initial.status).toBe(200);
      expect(retried.status).toBe(200);
      expect(await json(retried)).toEqual(await json(initial));
      expect(fixture.calls.checkoutParams?.line_items).toEqual([
        { price: 'price_pro', quantity: 1 },
        ...(aiAddon ? [{ price: 'price_ai', quantity: 1 }] : []),
      ]);
      for (const metadata of [fixture.calls.checkoutParams?.metadata, fixture.calls.checkoutParams?.subscription_data?.metadata]) {
        if (aiAddon) expect(metadata?.aiPriceId).toBe('price_ai');
        else expect(metadata).not.toHaveProperty('aiPriceId');
      }

      fixture.setListedSubscriptions([{ id: 'sub_just_paid', customer: TEST_CUSTOMER_ID, status: 'active' }]);
      expect((await checkout()).status).toBe(409);
      openSession = undefined;
      expect((await checkout()).status).toBe(409);
      expect(createSession).toHaveBeenCalledTimes(1);
      expect(createSession.mock.calls[0][1]?.idempotencyKey).toMatch(/^r2-vault-checkout-/);
    } finally {
      releaseCreate();
      sqlite.close();
    }
  });

  it.each([
    {
      name: 'a different plan',
      sessionPrice: 'price_plus',
      sessionAiPrice: undefined,
      body: { plan: 'pro' },
      expectedItems: [{ price: 'price_pro', quantity: 1 }],
    },
    {
      name: 'AI added',
      sessionPrice: 'price_plus',
      sessionAiPrice: undefined,
      body: { plan: 'plus', aiAddon: true },
      expectedItems: [{ price: 'price_plus', quantity: 1 }, { price: 'price_ai', quantity: 1 }],
    },
    {
      name: 'AI removed',
      sessionPrice: 'price_pro',
      sessionAiPrice: 'price_ai',
      body: { plan: 'pro', aiAddon: false },
      expectedItems: [{ price: 'price_pro', quantity: 1 }],
    },
  ] as const)('expires an unpaid Checkout and replaces it for $name', async ({
    sessionPrice,
    sessionAiPrice,
    body,
    expectedItems,
  }) => {
    const { sqlite, env, handler, fixture } = billingSqlite();
    env.STRIPE_PRICE_AI = 'price_ai';
    const staleSession: Record<string, unknown> = {
      id: 'cs_stale',
      customer: TEST_CUSTOMER_ID,
      status: 'open',
      mode: 'subscription',
      client_reference_id: TEST_USER_ID,
      metadata: {
        priceId: sessionPrice,
        ...(sessionAiPrice === undefined ? {} : { aiPriceId: sessionAiPrice }),
      },
      url: 'https://checkout.example.test/stale',
    };
    const expiredIds: string[] = [];
    fixture.stripe.checkout.sessions.list = async () => ({ data: [staleSession], has_more: false });
    fixture.stripe.checkout.sessions.expire = async (id) => {
      expiredIds.push(id);
      staleSession.status = 'expired';
    };
    try {
      const response = await billingResponse(handler, request('/v1/billing/checkout', body), env);
      expect(response.status).toBe(200);
      expect(await json(response)).toEqual({ url: 'https://checkout.example.test/session' });
      expect(expiredIds).toEqual(['cs_stale']);
      expect(fixture.calls.checkoutParams?.line_items).toEqual(expectedItems);
    } finally {
      sqlite.close();
    }
  });

  it('reuses an unpaid Checkout without expiring it when the plan and AI option match', async () => {
    const { sqlite, env, handler, fixture } = billingSqlite();
    env.STRIPE_PRICE_AI = 'price_ai';
    const openSession = {
      id: 'cs_reusable',
      customer: TEST_CUSTOMER_ID,
      status: 'open',
      mode: 'subscription',
      client_reference_id: TEST_USER_ID,
      metadata: { priceId: 'price_pro', aiPriceId: 'price_ai' },
      url: 'https://checkout.example.test/reusable',
    };
    let expireCalls = 0;
    fixture.stripe.checkout.sessions.list = async () => ({ data: [openSession], has_more: false });
    fixture.stripe.checkout.sessions.expire = async () => {
      expireCalls += 1;
    };
    try {
      const response = await billingResponse(
        handler,
        request('/v1/billing/checkout', { plan: 'pro', aiAddon: true }),
        env,
      );
      expect(response.status).toBe(200);
      expect(await json(response)).toEqual({ url: 'https://checkout.example.test/reusable' });
      expect(expireCalls).toBe(0);
      expect(fixture.calls.checkoutParams).toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it.each([
    { clientReferenceId: 'another-user', mode: 'subscription' },
    { clientReferenceId: TEST_USER_ID, mode: 'payment' },
  ])('keeps an open Checkout outside this subscription signup exclusive', async ({ clientReferenceId, mode }) => {
    const { sqlite, env, handler, fixture } = billingSqlite();
    const foreignSession = {
      id: 'cs_foreign',
      customer: TEST_CUSTOMER_ID,
      status: 'open',
      mode,
      client_reference_id: clientReferenceId,
      metadata: { priceId: 'price_plus' },
      url: 'https://checkout.example.test/foreign',
    };
    let expireCalls = 0;
    fixture.stripe.checkout.sessions.list = async () => ({ data: [foreignSession], has_more: false });
    fixture.stripe.checkout.sessions.expire = async () => {
      expireCalls += 1;
    };
    try {
      const response = await billingResponse(handler, request('/v1/billing/checkout', { plan: 'pro' }), env);
      expect(response.status).toBe(409);
      expect(expireCalls).toBe(0);
      expect(fixture.calls.checkoutParams).toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it('does not create a replacement Checkout when expiring the old one fails', async () => {
    const { sqlite, env, handler, fixture } = billingSqlite();
    const staleSession = {
      id: 'cs_maybe_paid',
      customer: TEST_CUSTOMER_ID,
      status: 'open',
      mode: 'subscription',
      client_reference_id: TEST_USER_ID,
      metadata: { priceId: 'price_plus' },
      url: 'https://checkout.example.test/maybe-paid',
    };
    fixture.stripe.checkout.sessions.list = async () => ({ data: [staleSession], has_more: false });
    fixture.stripe.checkout.sessions.expire = async () => {
      throw new Error('Checkout Session is already complete');
    };
    try {
      const response = await billingResponse(handler, request('/v1/billing/checkout', { plan: 'pro' }), env);
      expect(response.status).toBe(409);
      expect(await json(response)).toMatchObject({
        error: { code: 'invalid_request', message: expect.stringContaining('billing management portal') },
      });
      expect(fixture.calls.checkoutParams).toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it('does not open Stripe Checkout if its lease expires during the Stripe lookups', async () => {
    const { sqlite, env, handler, fixture } = billingSqlite();
    try {
      fixture.stripe.checkout.sessions.list = async () => {
        sqlite.exec('UPDATE checkout_in_progress SET expires_at = 0');
        return { data: [], has_more: false };
      };
      const response = await billingResponse(handler, request('/v1/billing/checkout', { plan: 'pro' }), env);
      expect(response.status).toBe(409);
      expect(fixture.calls.checkoutParams).toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it('rejects unauthorized and malformed checkout requests', async () => {
    const fixture = makeStripeFixture();
    const unauthorized = createBillingHandler(
      makeDependencies(new MemorySubscriptionStore(), fixture, false),
    );
    const unauthorizedResponse = await billingResponse(
      unauthorized,
      request('/v1/billing/checkout', { plan: 'plus' }),
    );
    expect(unauthorizedResponse.status).toBe(401);
    expect(await json(unauthorizedResponse)).toMatchObject({ error: { code: 'unauthorized' } });

    const store = new MemorySubscriptionStore();
    const handler = createBillingHandler(makeDependencies(store, fixture));
    for (const body of [
      {}, { plan: 'enterprise' }, { plan: 'free' }, { plan: 'basic' }, '{not-json',
      ...[null, 1, 'false', {}, []].map((aiAddon) => ({ plan: 'plus', aiAddon })),
    ]) {
      const response = await billingResponse(handler, request('/v1/billing/checkout', body));
      expect(response.status).toBe(400);
      expect(await json(response)).toMatchObject({ error: { code: 'invalid_request' } });
    }
    expect(fixture.calls.checkoutParams).toBeNull();
  });

  it('creates a portal session and rejects users without a customer', async () => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore([makeRecord({ stripeCustomerId: TEST_CUSTOMER_ID })]);
    const handler = createBillingHandler(makeDependencies(store, fixture));

    const success = await billingResponse(handler, request('/v1/billing/portal'));
    expect(success.status).toBe(200);
    expect(await json(success)).toEqual({ url: 'https://billing.example.test/session' });
    expect(fixture.calls.portalParams).toEqual({
      customer: TEST_CUSTOMER_ID,
      return_url: 'https://app.example.test/billing',
    });

    const noCustomer = createBillingHandler(
      makeDependencies(new MemorySubscriptionStore(), makeStripeFixture()),
    );
    const failure = await billingResponse(noCustomer, request('/v1/billing/portal'));
    expect(failure.status).toBe(400);
    expect(await json(failure)).toMatchObject({ error: { code: 'invalid_request' } });
  });
});

describe('billing AI add-on', () => {
  const path = '/v1/billing/ai-addon';

  function setup() {
    const { sqlite, env, fixture, handler } = billingSqlite();
    onTestFinished(() => sqlite.close());
    env.STRIPE_PRICE_AI = 'price_ai';
    sqlite.exec("UPDATE users SET plan = 'plus', stripe_subscription_id = 'sub_123'");
    fixture.setSubscription('sub_123', subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'));
    const toggle = (enabled: boolean) => billingResponse(handler, request(path, { enabled }), env);
    const deliverWebhook = () =>
      billingResponse(handler, request('/v1/billing/webhook', 'signal', { 'Stripe-Signature': 'ok' }), env);
    const update = vi.spyOn(fixture.stripe.subscriptions, 'update');
    const stored = () => sqlite.prepare('SELECT plan, ai_addon, subscription_status, stripe_subscription_id FROM users').get();
    const sync = async (created: number) => {
      fixture.setEvent(webhookEvent('customer.subscription.updated',
        { id: 'sub_123', customer: TEST_CUSTOMER_ID }, `evt_ai_${created}`, created));
      const response = await billingResponse(handler, request('/v1/billing/webhook', 'signal', { 'Stripe-Signature': 'ok' }), env);
      expect(response.status).toBe(200);
    };
    return { sqlite, env, fixture, handler, toggle, update, stored, sync, deliverWebhook };
  }

  it('requires authentication and a boolean enabled field before contacting Stripe', async () => {
    const { env, handler, fixture, sqlite, update } = setup();
    const unauthorized = createBillingHandler(makeDependencies(createSubscriptionStore(env), fixture, false));
    expect((await billingResponse(unauthorized, request(path, { enabled: true }), env)).status).toBe(401);
    expect((await billingResponse(handler, new Request(`https://api.example.test${path}`), env)).status).toBe(405);
    for (const body of ['{', null, [], {}, { enabled: 0 }, { enabled: 'true' }, { enabled: null }]) {
      const response = await billingResponse(handler, request(path, body), env);
      expect(response.status).toBe(400);
      expect(await json(response)).toMatchObject({ error: { code: 'invalid_request' } });
    }
    sqlite.exec("UPDATE users SET deletion_started_at = '2026-12-01'");
    expect((await billingResponse(handler, request(path, { enabled: true }), env)).status).toBe(410);
    expect(fixture.calls.retrievedSubscriptionIds).toEqual([]);
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    ['free', 'active', null, 403, 'plan_not_allowed'],
    [null, 'none', null, 403, 'plan_not_allowed'],
    ['plus', 'active', null, 402, 'subscription_inactive'],
    ['pro', 'past_due', 'sub_123', 402, 'subscription_inactive'],
    ['ultra', 'canceled', 'sub_123', 402, 'subscription_inactive'],
  ] as const)('denies %s/%s with subscription %s, including no-op requests', async (plan, status, id, http, code) => {
    const { sqlite, fixture, toggle } = setup();
    sqlite.prepare('UPDATE users SET plan = ?, subscription_status = ?, stripe_subscription_id = ?').run(plan, status, id);
    for (const enabled of [true, false]) {
      const response = await toggle(enabled);
      expect(response.status).toBe(http);
      expect(await json(response)).toMatchObject({ error: { code } });
    }
    expect(fixture.calls.retrievedSubscriptionIds).toEqual([]);
  });

  it.each(['plus', 'pro', 'ultra'])('rejects enabling AI on a %s trial because no paid invoice exists yet', async (plan) => {
    const { sqlite, fixture, toggle, update, stored } = setup();
    sqlite.prepare("UPDATE users SET plan = ?, subscription_status = 'trialing'").run(plan);
    fixture.setSubscription('sub_123', subscriptionObject(TEST_CUSTOMER_ID, 'trialing', `price_${plan}`));
    for (const enabled of [true, true, false, false, true]) {
      const response = await toggle(enabled);
      expect(response.status).toBe(enabled ? 402 : 200);
      expect(await json(response)).toEqual(enabled
        ? expect.objectContaining({ error: expect.objectContaining({ code: 'subscription_inactive' }) })
        : { aiAddon: false });
      expect(stored()).toEqual({
        plan, ai_addon: 0, subscription_status: 'trialing', stripe_subscription_id: 'sub_123',
      });
    }
    expect(fixture.calls.retrievedSubscriptionIds).toEqual(['sub_123', 'sub_123', 'sub_123', 'sub_123', 'sub_123']);
    expect(update).not.toHaveBeenCalled();
    expect(fixture.calls.checkoutParams).toBeNull();
  });

  it('does not grant budget from subscription state, then records paid invoice lines only once', async () => {
    const { sqlite, env, fixture, handler, toggle } = setup();
    // The fixed clock is 1_700_000_000_000 ms; this period ends exactly halfway through.
    const end = 1_700_000_000 + 1_296_000;
    const start = end - 2_592_000;
    const endIso = new Date(end * 1000).toISOString();
    fixture.setSubscription('sub_123', {
      ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
      current_period_start: start,
      current_period_end: end,
      items: { data: [{
        id: 'si_base', price: 'price_plus', quantity: 1,
        current_period_start: start, current_period_end: end,
      }] },
    });
    const budgetRow = () => sqlite.prepare(
      'SELECT ai_addon, ai_budget_period_end, ai_budget_granted_microusd FROM users',
    ).get() as { ai_addon: number; ai_budget_period_end: string | null; ai_budget_granted_microusd: number };
    const zeroBudget = { ai_addon: 0, ai_budget_period_end: null, ai_budget_granted_microusd: 0 };

    expect((await toggle(true)).status).toBe(200);
    expect(budgetRow()).toEqual({ ...zeroBudget, ai_addon: 1 });
    expect((await toggle(false)).status).toBe(200);
    expect(budgetRow()).toEqual(zeroBudget);
    expect((await toggle(true)).status).toBe(200);
    expect(budgetRow()).toEqual({ ...zeroBudget, ai_addon: 1 });

    const proratedLine = invoiceLine('li_ai_prorated', 'price_ai', 150, end);
    const invoice = invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      {
        ...proratedLine,
        parent: { type: 'subscription_item_details', subscription_item_details: { proration: true } },
        period: { start: 1_700_000_000, end },
      },
      invoiceLine('li_ai_zero', 'price_ai', 0, end),
    ]);
    for (const eventNumber of [1, 2]) {
      fixture.setEvent(invoicePaidEvent(fixture, invoice, `evt_invoice_paid_${eventNumber}`, eventNumber));
      const response = await billingResponse(
        handler,
        request('/v1/billing/webhook', 'signal', { 'Stripe-Signature': 'ok' }),
        env,
      );
      expect(response.status).toBe(200);
    }
    expect(budgetRow()).toEqual({
      ai_addon: 1, ai_budget_period_end: endIso, ai_budget_granted_microusd: 500_000,
    });
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM ai_budget_ledger').get()).toEqual({ count: 1 });

    // Renewal grants the newly paid line under the advanced period key; subscription sync alone does not reset it.
    const nextEnd = end + 2_592_000;
    const nextEndIso = new Date(nextEnd * 1000).toISOString();
    fixture.setSubscription('sub_123', {
      ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
      current_period_start: end,
      current_period_end: nextEnd,
      items: { data: [
        {
          id: 'si_base', price: 'price_plus', quantity: 1,
          current_period_start: end, current_period_end: nextEnd,
        },
        { id: 'si_price_ai', price: 'price_ai', quantity: 1 },
      ], },
      metadata: { aiPriceId: 'price_ai' },
    });
    fixture.setEvent(invoicePaidEvent(fixture, invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_base_renewal', 'price_plus', 500, nextEnd),
      invoiceLine('li_ai_renewal', 'price_ai', 300, nextEnd),
    ], { id: 'in_renewal' }), 'evt_invoice_renewal', 3));
    const renewalResponse = await billingResponse(
      handler,
      request('/v1/billing/webhook', 'signal', { 'Stripe-Signature': 'ok' }),
      env,
    );
    expect(renewalResponse.status).toBe(200);
    expect(budgetRow()).toEqual({
      ai_addon: 1, ai_budget_period_end: nextEndIso, ai_budget_granted_microusd: 1_000_000,
    });
  });

  it('caps paid grants for one billing period at one dollar across multiple invoices', async () => {
    const { sqlite, env, fixture, handler, toggle } = setup();
    expect((await toggle(true)).status).toBe(200);
    for (const [eventId, lineId, created] of [
      ['evt_cap_first', 'li_cap_first', 10],
      ['evt_cap_second', 'li_cap_second', 11],
    ] as const) {
      fixture.setEvent(invoicePaidEvent(fixture, invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
        invoiceLine(lineId, 'price_ai', 300, 1_800_000_000),
      ], { id: `in_${lineId}` }), eventId, created));
      expect((await billingResponse(
        handler,
        request('/v1/billing/webhook', 'signal', { 'Stripe-Signature': 'ok' }),
        env,
      )).status).toBe(200);
    }
    expect(sqlite.prepare('SELECT ai_budget_period_end, ai_budget_granted_microusd FROM users').get()).toEqual({
      ai_budget_period_end: new Date(1_800_000_000 * 1000).toISOString(),
      ai_budget_granted_microusd: 1_000_000,
    });
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM ai_budget_ledger').get()).toEqual({ count: 2 });
  });

  it.each([
    { firstCash: 0, invoiceReference: 'in_recovery' },
    { firstCash: 100, invoiceReference: { id: 'in_recovery', object: 'invoice' } as const },
  ])('recovers the full AI grant after initially seeing $firstCash yen', async ({ firstCash, invoiceReference }) => {
    const { sqlite, fixture, toggle, deliverWebhook } = setup();
    expect((await toggle(true)).status).toBe(200);
    const end = 1_800_000_000;
    const invoice = invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_recovery', 'price_ai', 300, end),
    ], { id: 'in_recovery' });
    const firstPayment = invoicePayment('inpay_recovery_first', firstCash);
    const firstPayments = firstCash === 0 ? [] : [firstPayment];
    const ledgerRows = () => sqlite.prepare(
      'SELECT line_id, paid_jpy, granted_microusd FROM ai_budget_ledger',
    ).all();
    const userBudget = () => sqlite.prepare('SELECT ai_budget_granted_microusd FROM users').get();
    const lineId = `net:${invoice.id}:${new Date(end * 1000).toISOString()}`;
    fixture.setEvent(invoicePaidEvent(fixture, invoice, 'evt_recovery_invoice', 12, firstPayments));
    expect((await deliverWebhook()).status).toBe(200);
    expect(ledgerRows()).toEqual(firstCash === 0 ? [] : [
      { line_id: lineId, paid_jpy: 100, granted_microusd: 333_333 },
    ]);
    expect(userBudget()).toEqual({ ai_budget_granted_microusd: firstCash === 0 ? 0 : 333_333 });

    const lastPayment = invoicePayment('inpay_recovery_last', 300 - firstCash);
    fixture.setInvoice(invoice.id, invoice, [...firstPayments, lastPayment]);
    fixture.setEvent(invoicePaymentPaidEvent(lastPayment, invoiceReference, 'evt_recovery_payment', 11));
    const list = vi.spyOn(fixture.stripe.invoicePayments, 'list');
    expect((await deliverWebhook()).status).toBe(200);
    expect((await deliverWebhook()).status).toBe(200);
    expect(list).toHaveBeenCalledExactlyOnceWith({ invoice: invoice.id, status: 'paid', limit: 100 });
    const fullGrant = { line_id: lineId, paid_jpy: 300, granted_microusd: 1_000_000 };
    expect(ledgerRows()).toEqual([fullGrant]);
    expect(userBudget()).toEqual({ ai_budget_granted_microusd: 1_000_000 });

    const smallerPayment = invoicePayment('inpay_recovery_smaller', 30);
    fixture.setInvoice(invoice.id, invoice, [smallerPayment]);
    fixture.setEvent(invoicePaymentPaidEvent(smallerPayment, invoice.id, 'evt_recovery_smaller', 13));
    expect((await deliverWebhook()).status).toBe(200);
    expect(ledgerRows()).toEqual([fullGrant]);
    expect(userBudget()).toEqual({ ai_budget_granted_microusd: 1_000_000 });
  });

  describe('AI budget after refunds and disputes', () => {
    const payment = invoicePayment('inpay_ai', 300);
    const intent = payment.payment.payment_intent;
    const charge = { ...chargeObject('ch_ai', 300), payment_intent: intent };
    const dispute = disputeObject('dp_ai', intent, charge.id, 300, 'needs_response', {
      withdrawn: 300, fees: [15],
    });

    async function granted(payments = [payment], total = 300) {
      const { fixture, sqlite, env, toggle, deliverWebhook } = setup();
      expect((await toggle(true)).status).toBe(200);
      const invoice = invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
        invoiceLine('li_ai', 'price_ai', 300, 1_800_000_000),
        ...(total > 300 ? [invoiceLine('li_base', 'price_plus', total - 300, 1_800_000_000)] : []),
      ], { id: 'in_ai' });
      const liveCharge = { ...charge, amount: total, amount_captured: total };
      const charges = vi.spyOn(fixture.stripe.charges, 'list').mockImplementation(async ({ payment_intent }) => {
        if (payment_intent !== intent) throw new Error('unexpected payment intent');
        return { data: [{ ...liveCharge }], has_more: false };
      });
      const disputes = vi.spyOn(fixture.stripe.disputes, 'list');
      function expectBudget(paidJpy: number) {
        const grant = Math.floor(paidJpy * 1_000_000 / 300);
        expect(sqlite.prepare('SELECT paid_jpy, granted_microusd FROM ai_budget_ledger').all())
          .toEqual([{ paid_jpy: paidJpy, granted_microusd: grant }]);
        expect(sqlite.prepare('SELECT ai_budget_granted_microusd FROM users').get())
          .toEqual({ ai_budget_granted_microusd: grant });
      }
      fixture.setEvent(invoicePaidEvent(fixture, invoice, 'evt_grant', 20, payments));
      expect((await deliverWebhook()).status).toBe(200);
      expectBudget(300);
      async function signal(type = 'charge.refunded', object: Record<string, unknown> = charge, id = 'evt_refund') {
        // An older trigger must still read current Stripe state.
        fixture.setEvent(webhookEvent(type, object, id, 10, '2026-11-18.endive'));
        return (await deliverWebhook()).status;
      }
      return { fixture, sqlite, env, toggle, invoice, liveCharge, charges, disputes, expectBudget, signal, deliverWebhook };
    }

    it('zeros the ledger and grant on a full refund, even for a reopened invoice, and deduplicates', async () => {
      const { fixture, sqlite, invoice, liveCharge, expectBudget, signal } = await granted();
      fixture.setInvoice(invoice.id, { ...invoice, status: 'open', amount_remaining: 300 }, [payment]);
      liveCharge.amount_refunded = 300;
      const list = vi.spyOn(fixture.stripe.invoicePayments, 'list');
      expect(await signal()).toBe(200);
      expectBudget(0);
      expect(await signal()).toBe(200);
      expectBudget(0);
      expect(list.mock.calls).toEqual([
        [{ payment: { type: 'payment_intent', payment_intent: intent }, limit: 100 }],
        [{ invoice: invoice.id, status: 'paid', limit: 100 }],
      ]);
      expect(sqlite.prepare("SELECT customer_id FROM stripe_events WHERE id = 'evt_refund'").get())
        .toEqual({ customer_id: null });
    });

    it('reconciles refunds after sales stop and the AI option is removed', async () => {
      const { fixture, env, toggle, liveCharge, expectBudget, signal } = await granted();
      delete env.STRIPE_PRICE_AI;
      expect((await toggle(false)).status).toBe(200);
      expect(await fixture.stripe.subscriptions.retrieve('sub_123')).toMatchObject({
        metadata: { aiPriceId: 'price_ai', aiPriceIds: 'price_ai' },
      });

      liveCharge.amount_refunded = 300;
      expect(await signal()).toBe(200);
      expectBudget(0);
    });

    it('retains a configured legacy AI Price on disable for later refund reconciliation', async () => {
      const { fixture, env, toggle, liveCharge, expectBudget, signal } = await granted();
      env.STRIPE_PRICE_AI = 'price_ai_v2';
      env.STRIPE_LEGACY_PRICE_AI = 'price_ai';
      fixture.setSubscription('sub_123', {
        ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
        metadata: { aiPriceId: 'price_ai_v2', aiPriceIds: 'price_ai_v2' },
        items: { data: [
          { id: 'si_base', price: 'price_plus', quantity: 1 },
          { id: 'si_price_ai_v2', price: 'price_ai_v2', quantity: 1 },
        ] },
      });

      expect((await toggle(false)).status).toBe(200);
      const disabled = await fixture.stripe.subscriptions.retrieve('sub_123');
      const saved = disabled && typeof disabled === 'object' && 'metadata' in disabled
        ? disabled.metadata as Record<string, unknown>
        : null;
      const history = saved && typeof saved === 'object' && typeof saved.aiPriceIds === 'string'
        ? saved.aiPriceIds.split(',').sort()
        : [];
      expect(history).toEqual(['price_ai', 'price_ai_v2']);

      delete env.STRIPE_LEGACY_PRICE_AI;
      liveCharge.amount_refunded = 300;
      expect(await signal()).toBe(200);
      expectBudget(0);
    });

    it('keeps the partial refund when a later invoice payment signal arrives', async () => {
      const { fixture, invoice, liveCharge, expectBudget, signal, deliverWebhook } = await granted();
      liveCharge.amount_refunded = 100;
      const paid = Math.floor(300 * (300 - 100) / 300);
      expect(await signal()).toBe(200);
      expectBudget(paid);
      fixture.setEvent(invoicePaymentPaidEvent(payment, invoice.id, 'evt_late_payment', 21));
      expect((await deliverWebhook()).status).toBe(200);
      expectBudget(paid);
    });

    it('retains the unaffected direct charge and prorates the remaining cash across AI and base lines', async () => {
      const direct = invoicePayment('inpay_other', 203, 'charge');
      const { fixture, liveCharge, expectBudget, signal } = await granted([payment, direct], 503);
      const retrieve = vi.spyOn(fixture.stripe.charges, 'retrieve')
        .mockResolvedValue(chargeObject(direct.payment.charge, 203));
      liveCharge.amount_captured = 300;
      liveCharge.amount_refunded = 300;
      expect(await signal()).toBe(200);
      expectBudget(Math.floor(300 * 203 / 503));
      expect(retrieve).toHaveBeenCalledExactlyOnceWith(direct.payment.charge);
    });

    it.each([
      [TEST_CUSTOMER_ID, 'price_plus'],
      ['cus_unknown', 'price_ai'],
    ])('ignores a refund for %s with %s when no grant applies', async (customer, price) => {
      const { fixture, expectBudget, signal } = await granted();
      const other = invoiceObject(customer, 'sub_other', [invoiceLine('li_other', price, 300, 1_800_000_000)]);
      const otherPayment = invoicePayment('inpay_other', 300);
      fixture.setInvoice(other.id, other, [otherPayment]);
      const retrieve = vi.spyOn(fixture.stripe.invoices, 'retrieve');
      expect(await signal('charge.refunded', { ...charge, payment_intent: otherPayment.payment.payment_intent })).toBe(200);
      expect(retrieve).toHaveBeenCalledExactlyOnceWith(other.id);
      expectBudget(300);
    });

    it.each(['won', 'lost'])('withdraws a disputed payment and reconciles the %s outcome', async (status) => {
      const { disputes, expectBudget, signal } = await granted();
      disputes.mockResolvedValue({ data: [dispute], has_more: false });
      expect(await signal('charge.dispute.created', dispute, 'evt_created')).toBe(200);
      expectBudget(0);
      const closed = disputeObject('dp_ai', intent, charge.id, 300, status, {
        withdrawn: 300,
        ...(status === 'won' ? { reinstated: 300 } : {}),
      });
      disputes.mockResolvedValue({ data: [closed], has_more: false });
      expect(await signal('charge.dispute.closed', closed, 'evt_closed')).toBe(200);
      expectBudget(status === 'won' ? 300 : 0);
    });

    it('does not treat a won or lost status itself as proof of the current cash position', async () => {
      const { disputes, expectBudget, signal } = await granted();
      const wonBeforeReinstatement = disputeObject('dp_ai', intent, charge.id, 300, 'won', { withdrawn: 300 });
      disputes.mockResolvedValue({ data: [wonBeforeReinstatement], has_more: false });
      expect(await signal('charge.dispute.closed', wonBeforeReinstatement, 'evt_closed')).toBe(200);
      expectBudget(0);
      const lateWithdrawalStillLost = disputeObject('dp_ai', intent, charge.id, 300, 'lost', {
        withdrawn: 300, reinstated: 300,
      });
      disputes.mockResolvedValue({ data: [lateWithdrawalStillLost], has_more: false });
      expect(await signal('charge.dispute.funds_reinstated', lateWithdrawalStillLost, 'evt_late')).toBe(200);
      expectBudget(300);
    });

    it('counts a partial dispute reversal toward the remaining cash', async () => {
      const { liveCharge, disputes, expectBudget, signal } = await granted();
      liveCharge.amount_refunded = 50;
      const partialReversal = disputeObject('dp_ai', intent, charge.id, 200, 'lost', {
        withdrawn: 200, reinstated: 50,
      });
      disputes.mockResolvedValue({ data: [partialReversal], has_more: false });
      expect(await signal('charge.dispute.closed', partialReversal, 'evt_closed')).toBe(200);
      expectBudget(100);
    });

    it.each([
      ['under_review', 0], ['appeal_needs_response', 0], ['appeal_under_review', 0],
      ['warning_needs_response', 300], ['warning_under_review', 300], ['warning_closed', 300], ['prevented', 300],
    ] as const)('uses live %s dispute funds even if the event is stale', async (status, paid) => {
      const { disputes, expectBudget, signal } = await granted();
      const live = disputeObject('dp_ai', intent, charge.id, 300, status, {
        ...(paid === 0 ? { withdrawn: 300 } : {}),
      });
      disputes.mockClear().mockResolvedValue({ data: [live], has_more: false });
      expect(await signal('charge.dispute.funds_withdrawn', dispute)).toBe(200);
      expectBudget(paid);
      expect(disputes).toHaveBeenCalledExactlyOnceWith({ charge: charge.id, limit: 100 });
      disputes.mockResolvedValue({ data: [], has_more: false });
      expect(await signal('charge.dispute.funds_reinstated', dispute, 'evt_back')).toBe(200);
      expectBudget(300);
    });

    it('paginates charges and disputes, skipping failed attempts and summing withdrawals per capture', async () => {
      const { charges, disputes, expectBudget, signal } = await granted();
      charges.mockClear()
        .mockResolvedValueOnce({ data: [{ ...charge, id: 'ch_failed', status: 'failed' }], has_more: true })
        .mockResolvedValueOnce({ data: [
          { ...charge, amount: 500, amount_captured: 200, amount_refunded: 50 },
          { ...charge, id: 'ch_other', amount: 100, amount_captured: undefined },
        ], has_more: false });
      disputes.mockClear()
        .mockResolvedValueOnce({ data: [disputeObject('dp_ai', intent, charge.id, 40, 'needs_response', { withdrawn: 40 })], has_more: true })
        .mockResolvedValueOnce({ data: [disputeObject('dp_two', intent, charge.id, 120, 'lost', { withdrawn: 120 })], has_more: false });
      expect(await signal()).toBe(200);
      expectBudget(100);
      expect(charges).toHaveBeenLastCalledWith({ payment_intent: intent, starting_after: 'ch_failed', limit: 100 });
      expect(disputes.mock.calls).toEqual([
        [{ charge: charge.id, limit: 100 }],
        [{ charge: charge.id, starting_after: dispute.id, limit: 100 }],
        [{ charge: 'ch_other', limit: 100 }],
      ]);
    });

    it('paginates the intent lookup, processing each invoice only once and prorating a shared payment', async () => {
      const { fixture, invoice, liveCharge, sqlite, signal } = await granted();
      const other = { ...invoice, id: 'in_second' };
      const second = { ...payment, id: 'inpay_two', amount_paid: 100 };
      fixture.setInvoice(other.id, other, [second]);
      vi.spyOn(fixture.stripe.invoicePayments, 'list')
        .mockResolvedValueOnce({ data: [{ ...payment, invoice: invoice.id }], has_more: true })
        .mockResolvedValueOnce({ data: [
          { ...payment, id: 'inpay_duplicate', invoice: invoice.id },
          { ...second, invoice: { id: other.id } },
        ], has_more: false });
      const retrieve = vi.spyOn(fixture.stripe.invoices, 'retrieve');
      liveCharge.amount_captured = 400;
      liveCharge.amount_refunded = 101;
      expect(await signal()).toBe(200);
      expect(retrieve.mock.calls).toEqual([[invoice.id], [other.id]]);
      expect(sqlite.prepare('SELECT paid_jpy FROM ai_budget_ledger ORDER BY invoice_id').all()).toEqual([
        { paid_jpy: Math.floor(300 * 299 / 400) }, { paid_jpy: Math.floor(100 * 299 / 400) },
      ]);
    });

    it('retries lock contention and releases the customer lock after invalid live data', async () => {
      const { sqlite, liveCharge, disputes, expectBudget, signal } = await granted();
      sqlite.prepare('INSERT INTO stripe_customer_locks (customer_id, event_id, locked_at) VALUES (?, ?, ?)')
        .run(TEST_CUSTOMER_ID, 'evt_other', makeClock().now());
      liveCharge.amount_refunded = 100;
      expect(await signal()).toBe(500);
      expectBudget(300);
      sqlite.exec("DELETE FROM stripe_customer_locks WHERE event_id = 'evt_other'");
      disputes.mockResolvedValueOnce({ data: [{ ...dispute, currency: 'usd' }], has_more: false });
      expect(await signal()).toBe(500);
      expect(sqlite.prepare('SELECT event_id FROM stripe_customer_locks').all()).toEqual([]);
      expectBudget(300);
      expect(await signal()).toBe(200);
      expectBudget(200);
    });

    it.each([
      ['charge.refunded', { ...charge, payment_intent: 42 }],
      ['charge.refunded', { ...charge, currency: 'usd' }],
      ['charge.refunded', { ...charge, amount_refunded: -1 }],
      ['charge.refunded', { ...charge, amount_captured: '300' }],
      ['charge.dispute.created', { ...dispute, charge: {} }],
      ['charge.dispute.closed', { ...dispute, amount: 0.5 }],
      ['charge.dispute.funds_reinstated', { ...dispute, status: null }],
      ['charge.dispute.funds_withdrawn', { ...dispute, currency: 'usd' }],
    ] as const)('rejects malformed or non-JPY %s payloads before claiming', async (type, object) => {
      const { sqlite, expectBudget, signal } = await granted();
      expect(await signal(type, object)).toBe(400);
      expect(sqlite.prepare("SELECT id FROM stripe_events WHERE id = 'evt_refund'").all()).toEqual([]);
      expectBudget(300);
    });

    it('retries a malformed subscription reference from the live invoice', async () => {
      const { fixture, invoice, liveCharge, signal, expectBudget } = await granted();
      liveCharge.amount_refunded = 300;
      vi.spyOn(fixture.stripe.invoices, 'retrieve').mockResolvedValueOnce({ ...invoice, subscription: {} });
      expect(await signal()).toBe(500);
      expectBudget(300);
      expect(await signal()).toBe(200);
      expectBudget(0);
    });

    it('can retry a later invoice failure after the first invoice was already reconciled', async () => {
      const { fixture, invoice, liveCharge, sqlite, signal, expectBudget } = await granted();
      const other = { ...invoice, id: 'in_later', customer: 'cus_another' };
      fixture.setInvoice(other.id, other, [{ ...payment, id: 'inpay_later' }]);
      sqlite.prepare('INSERT INTO stripe_customer_locks (customer_id, event_id, locked_at) VALUES (?, ?, ?)')
        .run(other.customer, 'evt_busy', makeClock().now());
      liveCharge.amount_refunded = 300;
      expect(await signal()).toBe(500);
      expectBudget(0);
      expect(sqlite.prepare('SELECT customer_id FROM stripe_customer_locks').all())
        .toEqual([{ customer_id: other.customer }]);
      sqlite.exec("DELETE FROM stripe_customer_locks WHERE event_id = 'evt_busy'");
      expect(await signal()).toBe(200);
      expectBudget(0);
      expect(sqlite.prepare('SELECT event_id FROM stripe_customer_locks').all()).toEqual([]);
    });

    it('acknowledges a missing payment intent once and logs only a constant tag', async () => {
      const { fixture, signal, expectBudget } = await granted();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => { warn.mockRestore(); });
      const list = vi.spyOn(fixture.stripe.invoicePayments, 'list');
      for (let i = 0; i < 2; i++) {
        expect(await signal('charge.refunded', { ...charge, payment_intent: null })).toBe(200);
      }
      expect(warn).toHaveBeenCalledExactlyOnceWith('stripe_missing_payment_intent');
      expect(list).not.toHaveBeenCalled();
      expectBudget(300);
    });
  });

  it('keeps the period budget capped when a prior grant increases', async () => {
    const { sqlite, fixture, toggle, deliverWebhook } = setup();
    expect((await toggle(true)).status).toBe(200);
    const end = 1_800_000_000;
    const invoice = invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_cap_recovery', 'price_ai', 240, end),
    ], { id: 'in_cap_recovery' });
    const firstPayment = invoicePayment('inpay_cap_first', 120);
    fixture.setEvent(invoicePaidEvent(fixture, invoice, 'evt_cap_recovery', 14, [firstPayment]));
    expect((await deliverWebhook()).status).toBe(200);
    fixture.setEvent(invoicePaidEvent(fixture, invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_cap_other', 'price_ai', 150, end),
    ], { id: 'in_cap_other' }), 'evt_cap_other', 15));
    expect((await deliverWebhook()).status).toBe(200);

    const userBudget = () => sqlite.prepare('SELECT ai_budget_granted_microusd FROM users').get();
    expect(userBudget()).toEqual({ ai_budget_granted_microusd: 900_000 });
    const lastPayment = invoicePayment('inpay_cap_last', 120);
    fixture.setInvoice(invoice.id, invoice, [firstPayment, lastPayment]);
    fixture.setEvent(invoicePaymentPaidEvent(lastPayment, invoice.id, 'evt_cap_payment', 16));
    expect((await deliverWebhook()).status).toBe(200);
    expect(sqlite.prepare(
      'SELECT invoice_id, paid_jpy, granted_microusd FROM ai_budget_ledger ORDER BY invoice_id',
    ).all()).toEqual([
      { invoice_id: 'in_cap_other', paid_jpy: 150, granted_microusd: 500_000 },
      { invoice_id: 'in_cap_recovery', paid_jpy: 240, granted_microusd: 800_000 },
    ]);
    expect(userBudget()).toEqual({ ai_budget_granted_microusd: 1_000_000 });
  });

  it('does not increase a ledger row belonging to a different user', async () => {
    const { sqlite, fixture, toggle, deliverWebhook } = setup();
    expect((await toggle(true)).status).toBe(200);
    const otherUserId = '00000000-0000-4000-8000-000000000002';
    const end = 1_800_000_000;
    const endIso = new Date(end * 1000).toISOString();
    const invoice = invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_other_owner', 'price_ai', 300, end),
    ]);
    sqlite.prepare(
      `INSERT INTO users (id, email, password_hash, password_salt, created_at)
       SELECT ?, 'other@example.test', password_hash, password_salt, created_at FROM users WHERE id = ?`,
    ).run(otherUserId, TEST_USER_ID);
    sqlite.prepare(
      `INSERT INTO ai_budget_ledger (line_id, user_id, invoice_id, period_end, paid_jpy, granted_microusd, created_at)
       VALUES (?, ?, ?, ?, 30, 100000, '2026-12-01')`,
    ).run(`net:${invoice.id}:${endIso}`, otherUserId, invoice.id, endIso);
    fixture.setEvent(invoicePaidEvent(fixture, invoice, 'evt_other_owner', 17));
    expect((await deliverWebhook()).status).toBe(200);
    expect(sqlite.prepare('SELECT user_id, paid_jpy, granted_microusd FROM ai_budget_ledger').all()).toEqual([
      { user_id: otherUserId, paid_jpy: 30, granted_microusd: 100_000 },
    ]);
    expect(sqlite.prepare('SELECT ai_budget_granted_microusd FROM users WHERE id = ?').get(TEST_USER_ID))
      .toEqual({ ai_budget_granted_microusd: 0 });
  });

  it.each([
    ['open', { status: 'open' }],
    ['uncollectible', { status: 'uncollectible', amount_remaining: 300 }],
    ['still has a balance', { amount_remaining: 1 }],
  ])('retries an invoice payment while the invoice is %s and recovers a stale invoice.paid payment list',
    async (_label, overrides) => {
      const { sqlite, fixture, toggle, deliverWebhook } = setup();
      expect((await toggle(true)).status).toBe(200);
      const invoice = invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
        invoiceLine('li_unsettled_payment', 'price_ai', 300, 1_800_000_000),
      ]);
      const payment = invoicePayment('inpay_unsettled', 300);
      const retrieveSubscription = vi.spyOn(fixture.stripe.subscriptions, 'retrieve');
      const listPayments = vi.spyOn(fixture.stripe.invoicePayments, 'list');
      fixture.setInvoice(invoice.id, { ...invoice, ...overrides }, [payment]);
      const paymentEvent = invoicePaymentPaidEvent(payment, invoice.id, 'evt_unsettled_payment', 18);
      fixture.setEvent(paymentEvent);
      expect((await deliverWebhook()).status).toBe(500);
      expect(retrieveSubscription).not.toHaveBeenCalled();
      expect(listPayments).not.toHaveBeenCalled();
      expect(sqlite.prepare('SELECT COUNT(*) AS count FROM ai_budget_ledger').get()).toEqual({ count: 0 });
      expect(sqlite.prepare(
        "SELECT processing_state, processed_at, processing_started_at FROM stripe_events WHERE id = 'evt_unsettled_payment'",
      ).get()).toEqual({ processing_state: 'failed', processed_at: 0, processing_started_at: null });
      expect(sqlite.prepare('SELECT COUNT(*) AS count FROM stripe_customer_locks').get()).toEqual({ count: 0 });

      // invoice.paid reads the settled invoice while the paid payment list is still stale.
      fixture.setInvoice(invoice.id, invoice, []);
      fixture.setEvent(invoicePaidEvent(fixture, invoice, 'evt_settled_invoice', 19, []));
      expect((await deliverWebhook()).status).toBe(200);
      expect(sqlite.prepare('SELECT COUNT(*) AS count FROM ai_budget_ledger').get()).toEqual({ count: 0 });

      // Stripe resends the earlier payment event once the payment list has caught up.
      fixture.setInvoice(invoice.id, invoice, [payment]);
      fixture.setEvent(paymentEvent);
      expect((await deliverWebhook()).status).toBe(200);
      expect(sqlite.prepare('SELECT paid_jpy, granted_microusd FROM ai_budget_ledger').all()).toEqual([
        { paid_jpy: 300, granted_microusd: 1_000_000 },
      ]);
      expect(sqlite.prepare('SELECT ai_budget_granted_microusd FROM users WHERE id = ?').get(TEST_USER_ID))
        .toEqual({ ai_budget_granted_microusd: 1_000_000 });
    });

  it('retries a settled invoice payment until the paid list includes that payment', async () => {
    const { sqlite, fixture, toggle, deliverWebhook } = setup();
    expect((await toggle(true)).status).toBe(200);
    const invoice = invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_stale_payment_list', 'price_ai', 300, 1_800_000_000),
    ]);
    const payment = invoicePayment('inpay_list_delayed', 200);
    const earlierPayment = invoicePayment('inpay_list_earlier', 100);
    const paymentEvent = invoicePaymentPaidEvent(payment, invoice.id, 'evt_list_delayed', 19);
    const eventRow = () => sqlite.prepare(
      "SELECT processing_state, processed_at, processing_started_at FROM stripe_events WHERE id = 'evt_list_delayed'",
    ).get();
    const ledgerRows = () => sqlite.prepare('SELECT paid_jpy, granted_microusd FROM ai_budget_ledger').all();
    const locks = () => sqlite.prepare('SELECT event_id FROM stripe_customer_locks').all();

    fixture.setInvoice(invoice.id, invoice, []);
    fixture.setEvent(paymentEvent);
    expect((await deliverWebhook()).status).toBe(500);
    expect(eventRow()).toEqual({ processing_state: 'failed', processed_at: 0, processing_started_at: null });
    expect(locks()).toEqual([]);
    expect(ledgerRows()).toEqual([]);

    fixture.setEvent(invoicePaidEvent(fixture, invoice, 'evt_list_delayed_invoice', 20, []));
    expect((await deliverWebhook()).status).toBe(200);
    expect(ledgerRows()).toEqual([]);
    expect(sqlite.prepare('SELECT ai_budget_granted_microusd FROM users').get())
      .toEqual({ ai_budget_granted_microusd: 0 });

    fixture.setEvent(paymentEvent);
    fixture.setInvoice(invoice.id, invoice, [earlierPayment]);
    expect((await deliverWebhook()).status).toBe(500);
    expect(eventRow()).toEqual({ processing_state: 'failed', processed_at: 0, processing_started_at: null });
    expect(locks()).toEqual([]);
    expect(ledgerRows()).toEqual([]);

    const list = vi.spyOn(fixture.stripe.invoicePayments, 'list')
      .mockResolvedValueOnce({ data: [earlierPayment], has_more: true })
      .mockResolvedValueOnce({ data: [payment], has_more: false });
    expect((await deliverWebhook()).status).toBe(200);
    expect((await deliverWebhook()).status).toBe(200);
    expect(list.mock.calls).toEqual([
      [{ invoice: invoice.id, status: 'paid', limit: 100 }],
      [{ invoice: invoice.id, status: 'paid', limit: 100, starting_after: earlierPayment.id }],
    ]);
    expect(eventRow()).toEqual({
      processing_state: 'processed', processed_at: makeClock().now(), processing_started_at: null,
    });
    expect(locks()).toEqual([]);
    expect(ledgerRows()).toEqual([{ paid_jpy: 300, granted_microusd: 1_000_000 }]);
    expect(sqlite.prepare('SELECT ai_budget_granted_microusd FROM users').get())
      .toEqual({ ai_budget_granted_microusd: 1_000_000 });
  });

  it.each([undefined, null, '', '  ', 123])('rejects an invoice payment with invalid ID %j', async (id) => {
    const { sqlite, fixture, deliverWebhook } = setup();
    const retrieveInvoice = vi.spyOn(fixture.stripe.invoices, 'retrieve');
    fixture.setEvent(webhookEvent('invoice_payment.paid', { id, invoice: 'in_test' }, 'evt_invalid_payment', 20));
    expect((await deliverWebhook()).status).toBe(400);
    expect(retrieveInvoice).not.toHaveBeenCalled();
    expect(sqlite.prepare('SELECT id FROM stripe_events').all()).toEqual([]);
  });

  it.each([
    invoicePayment('inpay_visible_external', 300, 'payment_record'),
    invoicePayment('inpay_visible_usd', 300, 'payment_intent', 'usd'),
  ])('acknowledges visible payment $id even when it does not count as cash in yen', async (payment) => {
    const { sqlite, fixture, toggle, deliverWebhook } = setup();
    expect((await toggle(true)).status).toBe(200);
    const invoice = invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_visible_non_cash', 'price_ai', 300, 1_800_000_000),
    ]);
    fixture.setInvoice(invoice.id, invoice, [payment]);
    fixture.setEvent(invoicePaymentPaidEvent(payment, invoice.id, 'evt_visible_non_cash', 20));
    expect((await deliverWebhook()).status).toBe(200);
    expect(sqlite.prepare('SELECT paid_jpy FROM ai_budget_ledger').all()).toEqual([]);
    expect(sqlite.prepare('SELECT event_id FROM stripe_customer_locks').all()).toEqual([]);
  });

  it.each([
    ['not in yen', { currency: 'usd' }],
    ['zero total', { total: 0 }],
    ['negative total', { total: -300 }],
  ] as const)('skips the payment list for a settled invoice with currency or total restriction (%s)', async (_label, overrides) => {
    const { sqlite, fixture, toggle, deliverWebhook } = setup();
    expect((await toggle(true)).status).toBe(200);
    const invoice = invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_skip_payment_list', 'price_ai', 300, 1_800_000_000),
    ], overrides);
    const payment = invoicePayment('inpay_skip_list', 300);
    const listPayments = vi.spyOn(fixture.stripe.invoicePayments, 'list');
    fixture.setInvoice(invoice.id, invoice, []);
    fixture.setEvent(invoicePaymentPaidEvent(payment, invoice.id, 'evt_skip_list', 20));
    expect((await deliverWebhook()).status).toBe(200);
    expect(listPayments).not.toHaveBeenCalled();
    expect(sqlite.prepare('SELECT paid_jpy FROM ai_budget_ledger').all()).toEqual([]);
    expect(sqlite.prepare('SELECT event_id FROM stripe_customer_locks').all()).toEqual([]);
  });

  it.each([
    ['void', { status: 'void' }],
    ['unlinked and open', { status: 'open', amount_remaining: 100, customer: null, parent: null }],
  ] as const)('acknowledges an invoice payment without granting budget when the invoice is %s', async (_label, overrides) => {
    const { sqlite, fixture, toggle, deliverWebhook } = setup();
    expect((await toggle(true)).status).toBe(200);
    const invoice = invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_ignored_payment', 'price_ai', 300, 1_800_000_000),
    ], overrides);
    const payment = invoicePayment('inpay_ignored', 100);
    const retrieveSubscription = vi.spyOn(fixture.stripe.subscriptions, 'retrieve');
    const listPayments = vi.spyOn(fixture.stripe.invoicePayments, 'list');
    fixture.setInvoice(invoice.id, invoice, [payment]);
    fixture.setEvent(invoicePaymentPaidEvent(payment, invoice.id, 'evt_ignored_payment', 20));
    expect((await deliverWebhook()).status).toBe(200);
    expect(sqlite.prepare("SELECT processing_state FROM stripe_events WHERE id = 'evt_ignored_payment'").get())
      .toEqual({ processing_state: 'processed' });
    expect(retrieveSubscription).not.toHaveBeenCalled();
    expect(listPayments).not.toHaveBeenCalled();
    expect(sqlite.prepare('SELECT paid_jpy FROM ai_budget_ledger').all()).toEqual([]);
    expect(sqlite.prepare('SELECT event_id FROM stripe_customer_locks').all()).toEqual([]);
  });

  it.each([
    ['invoice.paid', 'sub_123'],
    ['invoice.paid', null],
    ['invoice.payment_failed', 'sub_123'],
    ['invoice.payment_failed', null],
    ['invoice_payment.paid', 'sub_123'],
    ['invoice_payment.paid', null],
  ] as const)('acknowledges %s with a null customer and subscription %s', async (type, subscription) => {
    const { sqlite, env, fixture, stored, deliverWebhook } = setup();
    const subscriptionBefore = stored();
    const prepare = vi.spyOn(env.DB, 'prepare');
    const retrieveSubscription = vi.spyOn(fixture.stripe.subscriptions, 'retrieve');
    const retrieveInvoice = vi.spyOn(fixture.stripe.invoices, 'retrieve');
    const listPayments = vi.spyOn(fixture.stripe.invoicePayments, 'list');
    const invoice = invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_no_customer', 'price_ai', 300, 1_800_000_000),
    ], {
      customer: null,
      customer_account: 'acct_invoice_customer',
      parent: subscription === null ? null : { type: 'subscription_details', subscription_details: { subscription } },
    });
    const payment = invoicePayment('inpay_no_customer', 300);
    fixture.setInvoice(invoice.id, invoice, [payment]);
    const eventId = 'evt_invoice_no_customer';
    fixture.setEvent(type === 'invoice_payment.paid'
      ? invoicePaymentPaidEvent(payment, invoice.id, eventId, 20)
      : webhookEvent(type, invoice, eventId, 20));

    expect((await deliverWebhook()).status).toBe(200);
    expect(sqlite.prepare(
      'SELECT processing_state, processing_started_at, customer_id FROM stripe_events WHERE id = ?',
    ).get(eventId)).toEqual({ processing_state: 'processed', processing_started_at: null, customer_id: null });
    expect(retrieveSubscription).not.toHaveBeenCalled();
    expect(retrieveInvoice).toHaveBeenCalledTimes(type === 'invoice_payment.paid' ? 1 : 0);
    expect(listPayments).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalledWith(expect.stringContaining('INSERT INTO stripe_customer_locks'));
    expect(stored()).toEqual(subscriptionBefore);
    expect(sqlite.prepare('SELECT paid_jpy FROM ai_budget_ledger').all()).toEqual([]);
    expect(sqlite.prepare('SELECT event_id FROM stripe_customer_locks').all()).toEqual([]);
  });

  it.each([
    ['invoice_payment.paid', 'base plan only', []],
    ['invoice_payment.paid', 'AI offset by a credit line', [
      invoiceLine('li_ai_charge', 'price_ai', 300, 1_800_000_000),
      invoiceLine('li_ai_credit', 'price_ai', -300, 1_800_000_000),
    ]],
    ['invoice.paid', 'AI fully covered by billing credits', [{
      ...invoiceLine('li_ai_covered', 'price_ai', 300, 1_800_000_000),
      pretax_credit_amounts: [{ amount: 300, type: 'credit_balance_transaction' }],
    }]],
  ] as const)('skips the payment list for %s with %s', async (type, _label, aiLines) => {
    const { sqlite, fixture, deliverWebhook } = setup();
    const invoice = invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_base_only', 'price_plus', 500, 1_800_000_000),
      ...aiLines,
    ], { total: 500 });
    const payment = invoicePayment('inpay_base', 500);
    const listPayments = vi.spyOn(fixture.stripe.invoicePayments, 'list');
    const eventId = 'evt_no_positive_ai';
    fixture.setInvoice(invoice.id, invoice, []);
    fixture.setEvent(type === 'invoice_payment.paid'
      ? invoicePaymentPaidEvent(payment, invoice.id, eventId, 20)
      : webhookEvent(type, invoice, eventId, 20, '2026-11-18.endive'));

    expect((await deliverWebhook()).status).toBe(200);
    expect(listPayments).not.toHaveBeenCalled();
    expect(sqlite.prepare('SELECT processing_state FROM stripe_events WHERE id = ?').get(eventId))
      .toEqual({ processing_state: 'processed' });
    expect(sqlite.prepare('SELECT paid_jpy FROM ai_budget_ledger').all()).toEqual([]);
    expect(sqlite.prepare('SELECT event_id FROM stripe_customer_locks').all()).toEqual([]);
  });

  it('retries invoice_payment.paid when another event holds the invoice customer lock', async () => {
    const { sqlite, fixture, toggle, deliverWebhook } = setup();
    expect((await toggle(true)).status).toBe(200);
    const invoice = invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_payment_lock', 'price_ai', 300, 1_800_000_000),
    ]);
    const payment = invoicePayment('inpay_lock', 300);
    fixture.setInvoice(invoice.id, invoice, [payment]);
    fixture.setEvent(invoicePaymentPaidEvent(payment, invoice.id, 'evt_payment_lock', 19));
    sqlite.prepare('INSERT INTO stripe_customer_locks (customer_id, event_id, locked_at) VALUES (?, ?, ?)')
      .run(TEST_CUSTOMER_ID, 'evt_other_lock', makeClock().now());
    const listPayments = vi.spyOn(fixture.stripe.invoicePayments, 'list');
    expect((await deliverWebhook()).status).toBe(500);
    expect(listPayments).not.toHaveBeenCalled();
    expect(sqlite.prepare('SELECT event_id FROM stripe_customer_locks').all()).toEqual([{ event_id: 'evt_other_lock' }]);

    sqlite.prepare('DELETE FROM stripe_customer_locks WHERE event_id = ?').run('evt_other_lock');
    expect((await deliverWebhook()).status).toBe(200);
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM stripe_customer_locks').get()).toEqual({ count: 0 });
    expect(sqlite.prepare('SELECT paid_jpy, granted_microusd FROM ai_budget_ledger').all()).toEqual([
      { paid_jpy: 300, granted_microusd: 1_000_000 },
    ]);
  });

  it.each([
    ['an unpaid invoice', { status: 'open', amount_remaining: 0 }],
    ['a paid invoice with an outstanding balance', { amount_remaining: 1 }],
    ['an undefined amount remaining', { amount_remaining: undefined }],
    ['a null amount remaining', { amount_remaining: null }],
    ['a fractional amount remaining', { amount_remaining: 0.5 }],
    ['a string amount remaining', { amount_remaining: '0' }],
  ] as const)('releases the claim for %s and grants on redelivery', async (_label, overrides) => {
    const { sqlite, fixture, toggle, deliverWebhook } = setup();
    expect((await toggle(true)).status).toBe(200);
    const invoice = invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_unpaid_ai', 'price_ai', 300, 1_800_000_000),
    ]);
    fixture.setEvent(invoicePaidEvent(fixture, invoice, 'evt_paid_invoice_retry', 20));
    const retrieve = vi.spyOn(fixture.stripe.invoices, 'retrieve');
    retrieve.mockResolvedValueOnce({ ...invoice, ...overrides });
    const eventRow = () => sqlite.prepare(
      "SELECT processing_state, processed_at, processing_started_at FROM stripe_events WHERE id = 'evt_paid_invoice_retry'",
    ).get();
    const ledgerRows = () => sqlite.prepare('SELECT paid_jpy, granted_microusd FROM ai_budget_ledger').all();

    expect((await deliverWebhook()).status).toBe(500);
    expect(eventRow()).toEqual({ processing_state: 'failed', processed_at: 0, processing_started_at: null });
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM stripe_customer_locks').get()).toEqual({ count: 0 });
    expect(sqlite.prepare('SELECT ai_budget_period_end, ai_budget_granted_microusd FROM users').get())
      .toEqual({ ai_budget_period_end: null, ai_budget_granted_microusd: 0 });
    expect(ledgerRows()).toEqual([]);

    expect((await deliverWebhook()).status).toBe(200);
    expect(eventRow()).toEqual({
      processing_state: 'processed', processed_at: makeClock().now(), processing_started_at: null,
    });
    expect(ledgerRows()).toEqual([{ paid_jpy: 300, granted_microusd: 1_000_000 }]);
    expect(sqlite.prepare('SELECT ai_budget_granted_microusd FROM users').get())
      .toEqual({ ai_budget_granted_microusd: 1_000_000 });
  });

  it('does not grant or record budget for a zero-cash invoice', async () => {
    const { sqlite, env, fixture, handler, toggle } = setup();
    expect((await toggle(true)).status).toBe(200);
    fixture.setEvent(invoicePaidEvent(fixture, invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_zero_only', 'price_ai', 0, 1_800_000_000),
    ], { id: 'in_zero_only' }), 'evt_zero_only', 21));
    const response = await billingResponse(
      handler,
      request('/v1/billing/webhook', 'signal', { 'Stripe-Signature': 'ok' }),
      env,
    );
    expect(response.status).toBe(200);
    expect(sqlite.prepare('SELECT ai_budget_period_end, ai_budget_granted_microusd FROM users').get()).toEqual({
      ai_budget_period_end: null,
      ai_budget_granted_microusd: 0,
    });
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM ai_budget_ledger').get()).toEqual({ count: 0 });
  });

  it('ignores a credit AI line without granting budget', async () => {
    const { sqlite, env, fixture, handler, toggle } = setup();
    expect((await toggle(true)).status).toBe(200);
    fixture.setEvent(invoicePaidEvent(fixture, invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_credit_ai', 'price_ai', -100, 1_800_000_000),
    ], { id: 'in_credit' }), 'evt_credit', 22));
    const response = await billingResponse(
      handler,
      request('/v1/billing/webhook', 'signal', { 'Stripe-Signature': 'ok' }),
      env,
    );
    expect(response.status).toBe(200);
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM ai_budget_ledger').get()).toEqual({ count: 0 });
    expect(sqlite.prepare('SELECT ai_budget_period_end, ai_budget_granted_microusd FROM users').get())
      .toEqual({ ai_budget_period_end: null, ai_budget_granted_microusd: 0 });
  });

  it.each([
    { reason: 'there are no payments', total: 300, overrides: {}, payments: [] },
    { reason: 'the amount is carried over', total: 20, overrides: { amount_due: 0, ending_balance: 20 }, payments: [] },
    { reason: 'a customer balance covers the total', total: 300, overrides: { starting_balance: -300 }, payments: [] },
    { reason: 'Stripe records an external payment', total: 300, overrides: {},
      payments: [invoicePayment('inpay_external', 300, 'payment_record')] },
    { reason: 'the payment type is unknown', total: 300, overrides: {},
      payments: [invoicePayment('inpay_future', 300, 'future_type')] },
    { reason: 'the payment is not in jpy', total: 300, overrides: {},
      payments: [invoicePayment('inpay_usd', 300, 'payment_intent', 'usd')] },
    { reason: 'the payment is still open', total: 300, overrides: {},
      payments: [invoicePayment('inpay_open', null, 'payment_intent', 'jpy', 'open')] },
  ])('does not grant AI budget when $reason', async ({ total, overrides, payments }) => {
    const { sqlite, fixture, toggle, deliverWebhook } = setup();
    expect((await toggle(true)).status).toBe(200);
    const invoice = invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_uncollected_ai', 'price_ai', total, 1_800_000_000),
    ], { ...overrides, total, amount_paid: total });
    fixture.setEvent(invoicePaidEvent(fixture, invoice, 'evt_uncollected', 23, payments));
    expect((await deliverWebhook()).status).toBe(200);
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM ai_budget_ledger').get()).toEqual({ count: 0 });
    expect(sqlite.prepare('SELECT ai_budget_period_end, ai_budget_granted_microusd FROM users').get())
      .toEqual({ ai_budget_period_end: null, ai_budget_granted_microusd: 0 });
  });

  it.each([
    ['null', { price_details: null }],
    ['omitted', {}],
  ])('grants the AI line when a one-off line has %s price details', async (_label, priceDetails) => {
    const { sqlite, fixture, toggle, deliverWebhook } = setup();
    expect((await toggle(true)).status).toBe(200);
    const end = 1_800_000_000;
    fixture.setEvent(invoicePaidEvent(fixture, invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      {
        ...invoiceLine('li_one_off', 'price_plus', 500, end),
        parent: { type: 'invoice_item_details' },
        pricing: { type: 'price_details', ...priceDetails },
      },
      invoiceLine('li_ai_with_one_off', 'price_ai', 150, end),
    ]), 'evt_one_off_with_ai', 24));
    expect((await deliverWebhook()).status).toBe(200);
    expect(sqlite.prepare('SELECT paid_jpy, granted_microusd FROM ai_budget_ledger').all()).toEqual([
      { paid_jpy: 150, granted_microusd: 500_000 },
    ]);
  });

  it('deducts billing credits from the AI line when the full invoice total is paid in cash', async () => {
    const { sqlite, fixture, toggle, deliverWebhook } = setup();
    expect((await toggle(true)).status).toBe(200);
    const line = invoiceLine('li_credit_grant_ai', 'price_ai', 300, 1_800_000_000);
    const credits = [{ amount: 150, type: 'credit_balance_transaction', credit_balance_transaction: 'cbtxn_test' }];
    fixture.setEvent(invoicePaidEvent(fixture, invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      { ...line, pretax_credit_amounts: credits },
    ], { total: 150, total_pretax_credit_amounts: credits }), 'evt_line_credit_grant', 24, [
      invoicePayment('inpay_after_billing_credit', 150),
    ]));
    expect((await deliverWebhook()).status).toBe(200);
    expect(sqlite.prepare('SELECT paid_jpy, granted_microusd FROM ai_budget_ledger').get()).toEqual({
      paid_jpy: 150,
      granted_microusd: 500_000,
    });
  });

  it('floors a positive AI line after credits before adding other AI lines for the period', async () => {
    const { sqlite, fixture, toggle, deliverWebhook } = setup();
    expect((await toggle(true)).status).toBe(200);
    const end = 1_800_000_000;
    fixture.setEvent(invoicePaidEvent(fixture, invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      {
        ...invoiceLine('li_fully_credited_ai', 'price_ai', 100, end),
        pretax_credit_amounts: [{ amount: 110, type: 'credit_balance_transaction' }],
      },
      invoiceLine('li_cash_ai', 'price_ai', 150, end),
    ], { total: 150 }), 'evt_fully_credited_ai_line', 24));
    expect((await deliverWebhook()).status).toBe(200);
    expect(sqlite.prepare('SELECT paid_jpy, granted_microusd FROM ai_budget_ledger').all()).toEqual([
      { paid_jpy: 150, granted_microusd: 500_000 },
    ]);
  });

  it('nets a negative AI line without deducting its billing credit', async () => {
    const { sqlite, fixture, toggle, deliverWebhook } = setup();
    expect((await toggle(true)).status).toBe(200);
    const end = 1_800_000_000;
    fixture.setEvent(invoicePaidEvent(fixture, invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_ai_charge', 'price_ai', 300, end),
      {
        ...invoiceLine('li_ai_proration_credit', 'price_ai', -150, end),
        pretax_credit_amounts: [{ amount: 30, type: 'credit_balance_transaction' }],
      },
    ]), 'evt_negative_line_credit', 25));
    expect((await deliverWebhook()).status).toBe(200);
    expect(sqlite.prepare('SELECT paid_jpy, granted_microusd FROM ai_budget_ledger').all()).toEqual([
      { paid_jpy: 150, granted_microusd: 500_000 },
    ]);
  });

  it.each([
    ['invoice', 'usd', 'jpy'],
    ['line', 'jpy', 'usd'],
  ] as const)('does not grant AI budget for non-jpy %s currency', async (_label, invoiceCurrency, lineCurrency) => {
    const { sqlite, env, fixture, handler, toggle } = setup();
    expect((await toggle(true)).status).toBe(200);
    const line = invoiceLine('li_foreign_currency_ai', 'price_ai', 300, 1_800_000_000);
    line.currency = lineCurrency;
    fixture.setEvent(invoicePaidEvent(fixture, invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      line,
    ], { id: `in_currency_${invoiceCurrency}`, currency: invoiceCurrency }), `evt_currency_${invoiceCurrency}`, 25));
    const response = await billingResponse(
      handler,
      request('/v1/billing/webhook', 'signal', { 'Stripe-Signature': 'ok' }),
      env,
    );
    expect(response.status).toBe(200);
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM ai_budget_ledger').get()).toEqual({ count: 0 });
    expect(sqlite.prepare('SELECT ai_budget_granted_microusd FROM users').get())
      .toEqual({ ai_budget_granted_microusd: 0 });
  });

  it.each([
    ['fully offset', -300, 0],
    ['partially offset', -150, 500_000],
  ] as const)('nets positive and negative AI lines before granting when %s', async (_label, creditAmount, expectedGrant) => {
    const { sqlite, env, fixture, handler, toggle } = setup();
    expect((await toggle(true)).status).toBe(200);
    const end = 1_800_000_000;
    fixture.setEvent(invoicePaidEvent(fixture, invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_base_net', 'price_plus', 300, end),
      invoiceLine('li_ai_positive_net', 'price_ai', 300, end),
      invoiceLine('li_ai_negative_net', 'price_ai', creditAmount, end),
    ], { id: `in_net_${Math.abs(creditAmount)}` }), `evt_net_${Math.abs(creditAmount)}`, 26));
    const response = await billingResponse(
      handler,
      request('/v1/billing/webhook', 'signal', { 'Stripe-Signature': 'ok' }),
      env,
    );
    expect(response.status).toBe(200);
    expect(sqlite.prepare('SELECT COALESCE(SUM(granted_microusd), 0) AS granted FROM ai_budget_ledger').get())
      .toEqual({ granted: expectedGrant });
    expect(sqlite.prepare('SELECT ai_budget_granted_microusd FROM users').get())
      .toEqual({ ai_budget_granted_microusd: expectedGrant });
  });

  it('scales the net AI amount when customer credit covers part of the invoice', async () => {
    const { sqlite, fixture, toggle, deliverWebhook } = setup();
    expect((await toggle(true)).status).toBe(200);
    fixture.setEvent(invoicePaidEvent(fixture, invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_cash_fraction_ai', 'price_ai', 300, 1_800_000_000),
      invoiceLine('li_base_cash_fraction', 'price_plus', 500, 1_800_000_000),
    ], { id: 'in_cash_fraction', starting_balance: -400 }), 'evt_cash_fraction', 27, [
      invoicePayment('inpay_after_customer_credit', 400),
    ]));
    expect((await deliverWebhook()).status).toBe(200);
    expect(sqlite.prepare('SELECT paid_jpy, granted_microusd FROM ai_budget_ledger').get()).toEqual({
      paid_jpy: 150,
      granted_microusd: 500_000,
    });
  });

  it('sums qualifying payments across pages and rounds the mixed-payment grant down to a whole yen', async () => {
    const { sqlite, fixture, toggle, deliverWebhook } = setup();
    expect((await toggle(true)).status).toBe(200);
    const end = 1_800_000_000;
    const invoice = invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_ai_mixed', 'price_ai', 300, end),
      invoiceLine('li_base_mixed', 'price_plus', 500, end),
    ], { id: 'in_mixed', amount_paid: 800 });
    const event = invoicePaidEvent(fixture, invoice, 'evt_mixed', 28);
    const retrieve = vi.spyOn(fixture.stripe.invoices, 'retrieve');
    const list = vi.spyOn(fixture.stripe.invoicePayments, 'list')
      .mockResolvedValueOnce({
      data: [invoicePayment('inpay_card', 202), invoicePayment('inpay_external', 300, 'payment_record')],
        has_more: true,
      })
      .mockResolvedValueOnce({
      data: [invoicePayment('inpay_charge', 201, 'charge'), invoicePayment('inpay_unknown', 97, 'future_type')],
        has_more: false,
      });

    // Financial fields on the event must have no effect on a paid, yen-denominated invoice.
    fixture.setEvent({
      ...event,
      data: { object: { ...event.data.object, status: 'open', currency: 'usd', total: 0 } },
    } as Stripe.Event);
    expect((await deliverWebhook()).status).toBe(200);
    expect(retrieve).toHaveBeenCalledExactlyOnceWith('in_mixed');
    expect(list.mock.calls).toEqual([
      [{ invoice: 'in_mixed', status: 'paid', limit: 100 }],
      [{ invoice: 'in_mixed', status: 'paid', limit: 100, starting_after: 'inpay_external' }],
    ]);
    expect(sqlite.prepare('SELECT line_id, paid_jpy, granted_microusd FROM ai_budget_ledger').get()).toEqual({
      line_id: `net:in_mixed:${new Date(end * 1000).toISOString()}`,
      paid_jpy: 151,
      granted_microusd: 503_333,
    });
  });

  it.each([0, -10])('caps the cash fraction at one with an overpayment and %i yen remaining', async (amountRemaining) => {
    const { sqlite, fixture, toggle, deliverWebhook } = setup();
    expect((await toggle(true)).status).toBe(200);
    fixture.setEvent(invoicePaidEvent(fixture, invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_ai_overpaid', 'price_ai', 150, 1_800_000_000),
    ], { amount_remaining: amountRemaining }), 'evt_overpaid', 28, [invoicePayment('inpay_overpaid', 160)]));
    expect((await deliverWebhook()).status).toBe(200);
    expect(sqlite.prepare('SELECT paid_jpy, granted_microusd FROM ai_budget_ledger').get()).toEqual({
      paid_jpy: 150,
      granted_microusd: 500_000,
    });
  });

  it('paginates incomplete invoice line lists before granting budget', async () => {
    const { sqlite, env, fixture, handler, toggle } = setup();
    expect((await toggle(true)).status).toBe(200);
    const end = 1_800_000_000;
    const baseLine = invoiceLine('li_base_page', 'price_plus', 300, end);
    const aiLine = invoiceLine('li_ai_second_page', 'price_ai', 300, end);
    const listParams: Array<Stripe.InvoiceListLineItemsParams | undefined> = [];
    fixture.stripe.invoices.listLineItems = async (_invoiceId, params?) => {
      listParams.push(params ? { ...params } : params);
      return listParams.length === 1
        ? { data: [structuredClone(baseLine)], has_more: true }
        : { data: [structuredClone(aiLine)], has_more: false };
    };
    fixture.setEvent(invoicePaidEvent(fixture, invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      baseLine,
    ], {
      id: 'in_paged_lines',
      total: 600,
      lines: { data: [baseLine], has_more: true },
    }), 'evt_paged_lines', 28));
    const response = await billingResponse(
      handler,
      request('/v1/billing/webhook', 'signal', { 'Stripe-Signature': 'ok' }),
      env,
    );
    expect(response.status).toBe(200);
    expect(listParams).toEqual([{ limit: 100 }, { limit: 100, starting_after: 'li_base_page' }]);
    expect(sqlite.prepare('SELECT paid_jpy, granted_microusd FROM ai_budget_ledger').get()).toEqual({
      paid_jpy: 300,
      granted_microusd: 1_000_000,
    });
  });

  it.each([
    'invoice retrieval failure',
    'payment list failure on the second page',
    'line list failure on the second page',
    'malformed invoice total',
    'malformed payment amount',
    'malformed line period',
    'unknown pretax credit type',
    'malformed line list',
    'payment list with a repeated item',
    'payment list past the page limit',
  ])('releases the webhook claim after %s and grants on redelivery', async (failure) => {
    const { sqlite, fixture, toggle, deliverWebhook } = setup();
    expect((await toggle(true)).status).toBe(200);
    const end = 1_800_000_000;
    const baseLine = invoiceLine('li_retry_base', 'price_plus', 500, end);
    const aiLine = invoiceLine('li_retry_ai', 'price_ai', 300, end);
    const invoice = invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [baseLine, aiLine]);
    fixture.setEvent(invoicePaidEvent(fixture, invoice, 'evt_cash_retry', 29));
    const retrieve = vi.spyOn(fixture.stripe.invoices, 'retrieve');
    const listLines = vi.spyOn(fixture.stripe.invoices, 'listLineItems');
    const listPayments = vi.spyOn(fixture.stripe.invoicePayments, 'list');
    const cash = invoicePayment('inpay_retry_card', 800);
    const eventRow = () => sqlite.prepare(
      "SELECT processing_state, processed_at FROM stripe_events WHERE id = 'evt_cash_retry'",
    ).get();
    const ledgerRows = () => sqlite.prepare('SELECT paid_jpy, granted_microusd FROM ai_budget_ledger').all();

    switch (failure) {
      case 'invoice retrieval failure':
        retrieve.mockRejectedValueOnce(Object.assign(new Error('Stripe unavailable'), { statusCode: 503 }));
        break;
      case 'payment list failure on the second page':
        listPayments.mockResolvedValueOnce({ data: [cash], has_more: true })
          .mockRejectedValueOnce(Object.assign(new Error('Stripe rate limit'), { statusCode: 429 }));
        break;
      case 'line list failure on the second page':
        retrieve.mockResolvedValueOnce({ ...invoice, lines: { data: [baseLine], has_more: true } });
        listLines.mockResolvedValueOnce({ data: [baseLine], has_more: true })
          .mockRejectedValueOnce(new Error('Stripe network error'));
        break;
      case 'malformed invoice total':
        retrieve.mockResolvedValueOnce({ ...invoice, total: '800' });
        break;
      case 'malformed payment amount':
        listPayments.mockResolvedValueOnce({ data: [{ ...cash, amount_paid: null }], has_more: false });
        break;
      case 'malformed line period':
        retrieve.mockResolvedValueOnce({
          ...invoice, lines: { data: [{ ...aiLine, period: { end: 'invalid' } }], has_more: false },
        });
        break;
      case 'unknown pretax credit type':
        retrieve.mockResolvedValueOnce({
          ...invoice,
          lines: { data: [baseLine, {
            ...aiLine, pretax_credit_amounts: [{ amount: 30, type: 'future_credit' }],
          }], has_more: false },
        });
        break;
      case 'malformed line list':
        retrieve.mockResolvedValueOnce({ ...invoice, lines: { data: [baseLine], has_more: true } });
        listLines.mockResolvedValueOnce({ data: [], has_more: true });
        break;
      case 'payment list with a repeated item':
        listPayments.mockResolvedValueOnce({ data: [cash], has_more: true })
          .mockResolvedValueOnce({ data: [cash], has_more: false });
        break;
      case 'payment list past the page limit':
        for (let i = 0; i < 100; i += 1) {
          listPayments.mockResolvedValueOnce({
            data: [invoicePayment(`inpay_page_${i}`, 1)],
            has_more: true,
          });
        }
        break;
    }

    expect((await deliverWebhook()).status).toBe(500);
    expect(eventRow()).toEqual({ processing_state: 'failed', processed_at: 0 });
    expect(ledgerRows()).toEqual([]);
    if (failure === 'payment list past the page limit') expect(listPayments).toHaveBeenCalledTimes(100);

    // Redeliver the same event ID after Stripe recovers.
    expect((await deliverWebhook()).status).toBe(200);
    expect(eventRow()).toEqual({ processing_state: 'processed', processed_at: makeClock().now() });
    expect(ledgerRows()).toEqual([{ paid_jpy: 300, granted_microusd: 1_000_000 }]);
    expect(sqlite.prepare('SELECT ai_budget_granted_microusd FROM users').get())
      .toEqual({ ai_budget_granted_microusd: 1_000_000 });
  });

  it('grants a mismatched paid ledger entry once the subscription period catches up', async () => {
    const { sqlite, env, fixture, handler, toggle } = setup();
    const oldEnd = 1_800_000_000;
    const newEnd = oldEnd + 2_592_000;
    const newEndIso = new Date(newEnd * 1000).toISOString();
    const subscriptionAt = (end: number) => ({
      ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus', end),
      items: { data: [
        {
          id: 'si_base', price: 'price_plus', quantity: 1,
          current_period_start: end - 2_592_000,
          current_period_end: end,
        },
        { id: 'si_price_ai', price: 'price_ai', quantity: 1 },
      ] },
      metadata: { aiPriceId: 'price_ai' },
    });
    fixture.setSubscription('sub_123', subscriptionAt(oldEnd));
    expect((await toggle(true)).status).toBe(200);

    fixture.setEvent(invoicePaidEvent(fixture, invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      invoiceLine('li_early_period_ai', 'price_ai', 300, newEnd),
    ], { id: 'in_early_period' }), 'evt_early_period_invoice', 30));
    expect((await billingResponse(
      handler,
      request('/v1/billing/webhook', 'signal', { 'Stripe-Signature': 'ok' }),
      env,
    )).status).toBe(200);
    expect(sqlite.prepare('SELECT current_period_end, ai_budget_period_end, ai_budget_granted_microusd FROM users').get())
      .toEqual({
        current_period_end: new Date(oldEnd * 1000).toISOString(),
        ai_budget_period_end: null,
        ai_budget_granted_microusd: 0,
      });
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM ai_budget_ledger').get()).toEqual({ count: 1 });

    fixture.setSubscription('sub_123', subscriptionAt(newEnd));
    fixture.setEvent(webhookEvent('customer.subscription.updated',
      { id: 'sub_123', customer: TEST_CUSTOMER_ID }, 'evt_period_caught_up', 31));
    expect((await billingResponse(
      handler,
      request('/v1/billing/webhook', 'signal', { 'Stripe-Signature': 'ok' }),
      env,
    )).status).toBe(200);
    expect(sqlite.prepare('SELECT current_period_end, ai_budget_period_end, ai_budget_granted_microusd FROM users').get())
      .toEqual({
        current_period_end: newEndIso,
        ai_budget_period_end: newEndIso,
        ai_budget_granted_microusd: 1_000_000,
      });
  });

  it('grants only the discounted amount from a modern invoice line with inclusive tax', async () => {
    const { sqlite, env, fixture, handler, toggle } = setup();
    expect((await toggle(true)).status).toBe(200);
    const line = {
      ...invoiceLine('li_discounted_ai', 'price_ai', 300, 1_800_000_000),
      parent: { type: 'subscription_item_details', subscription_item_details: { proration: true } },
      discount_amounts: [{ amount: 60, discount: 'di_test' }],
      pretax_credit_amounts: [{ amount: 60, type: 'discount' }],
      taxes: [{
        amount: 22,
        tax_behavior: 'inclusive',
        tax_rate_details: { tax_rate: 'txr_test' },
        taxability_reason: 'standard_rated',
        taxable_amount: 218,
        type: 'tax_rate_details',
      }],
    };
    fixture.setEvent(invoicePaidEvent(fixture, invoiceObject(TEST_CUSTOMER_ID, 'sub_123', [
      line,
    ], { id: 'in_discounted', total: 240 }), 'evt_discounted', 22));
    const response = await billingResponse(
      handler,
      request('/v1/billing/webhook', 'signal', { 'Stripe-Signature': 'ok' }),
      env,
    );
    expect(response.status).toBe(200);
    expect(sqlite.prepare('SELECT paid_jpy, granted_microusd FROM ai_budget_ledger').get()).toEqual({
      paid_jpy: 240, granted_microusd: 800_000,
    });
    expect(sqlite.prepare('SELECT ai_budget_granted_microusd FROM users').get()).toEqual({
      ai_budget_granted_microusd: 800_000,
    });
  });

  it('requires a configured AI Price for signup only and remembers which Stripe item to remove', async () => {
    const { env, fixture, toggle, update, stored } = setup();
    env.STRIPE_PRICE_AI = '';
    expect((await toggle(false)).status).toBe(200);
    expect((await toggle(true)).status).toBe(503);
    env.STRIPE_PRICE_AI = 'price_pro';
    expect((await toggle(true)).status).toBe(503);
    expect(fixture.calls.retrievedSubscriptionIds).toEqual(['sub_123', 'sub_123']);
    expect(update).not.toHaveBeenCalled();
    env.STRIPE_PRICE_AI = 'price_ai';
    expect((await toggle(true)).status).toBe(200);
    delete env.STRIPE_PRICE_AI;
    expect((await toggle(false)).status).toBe(200);
    expect(update.mock.calls[1][1].items).toEqual([{ id: 'si_price_ai', deleted: true }]);
    expect(stored()?.ai_addon).toBe(0);
  });

  it('removes the saved AI Price after rotation, syncs the removal and sells only the new Price', async () => {
    const { sqlite, env, fixture, toggle, update, stored, sync } = setup();
    env.STRIPE_PRICE_AI = 'price_ai_v1';
    expect((await toggle(true)).status).toBe(200);
    env.STRIPE_PRICE_AI = 'price_ai_v2';
    expect((await toggle(false)).status).toBe(200);
    expect(update.mock.calls.map(([, params]) => params.items)).toEqual([
      [{ price: 'price_ai_v1', quantity: 1 }],
      [{ id: 'si_price_ai_v1', deleted: true }],
    ]);
    expect(stored()?.ai_addon).toBe(0);
    const removed = await fixture.stripe.subscriptions.retrieve('sub_123');
    expect(removed).toMatchObject({ metadata: { aiPriceId: 'price_ai_v1', aiPriceIds: 'price_ai_v1' } });
    expect(removed).toMatchObject({ items: { data: [{ price: { id: 'price_plus' } }] } });

    // A delayed webhook must reconcile even a stale local grant against the latest items.
    sqlite.exec('UPDATE users SET ai_addon = 1');
    await sync(100);
    expect(stored()).toMatchObject({ plan: 'plus', ai_addon: 0 });
    expect((await toggle(true)).status).toBe(200);
    expect(await fixture.stripe.subscriptions.retrieve('sub_123')).toMatchObject({
      metadata: { aiPriceId: 'price_ai_v2', aiPriceIds: 'price_ai_v1,price_ai_v2' },
      items: { data: [{ price: { id: 'price_plus' } }, { price: { id: 'price_ai_v2' } }] },
    });
  });

  it('retains configured legacy AI Prices when a subscription has no saved price history', async () => {
    const { env, fixture, toggle, update } = setup();
    env.STRIPE_PRICE_AI = 'price_ai_v2';
    env.STRIPE_LEGACY_PRICE_AI = 'price_ai_v0,price_ai_v1';
    fixture.setSubscription('sub_123', {
      ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
      metadata: {},
    });

    expect((await toggle(true)).status).toBe(200);
    const metadata = update.mock.calls[0][1].metadata;
    expect(metadata).toMatchObject({ aiPriceId: 'price_ai_v2' });
    const retainedAiPriceIds = metadata && typeof metadata === 'object' && typeof metadata.aiPriceIds === 'string'
      ? metadata.aiPriceIds
      : '';
    expect(retainedAiPriceIds?.split(',').sort()).toEqual([
      'price_ai_v0', 'price_ai_v1', 'price_ai_v2',
    ]);

    delete env.STRIPE_LEGACY_PRICE_AI;
    expect((await toggle(false)).status).toBe(200);
    const disabledMetadata = update.mock.calls[1][1].metadata;
    const disabledAiPriceIds = disabledMetadata && typeof disabledMetadata === 'object' &&
      typeof disabledMetadata.aiPriceIds === 'string'
      ? disabledMetadata.aiPriceIds
      : '';
    expect(disabledAiPriceIds?.split(',').sort()).toEqual([
      'price_ai_v0', 'price_ai_v1', 'price_ai_v2',
    ]);
  });

  it('stores AI Price history across Stripe metadata fields beyond the single-value limit', async () => {
    const { fixture, env, toggle, update } = setup();
    const priceIds = Array.from({ length: 15 }, (_, index) =>
      `price_ai_${String(index).padStart(28, '0')}`);
    env.STRIPE_PRICE_AI = priceIds.at(-1)!;
    env.STRIPE_LEGACY_PRICE_AI = priceIds.slice(0, -1).join(',');
    expect(priceIds.join(',').length).toBeGreaterThan(500);

    expect((await toggle(true)).status).toBe(200);
    const savedMetadata = update.mock.calls[0][1].metadata as Record<string, string>;
    expect(savedMetadata.aiPriceIds.length).toBeLessThanOrEqual(500);
    expect(savedMetadata.aiPriceIds_1.length).toBeGreaterThan(0);
    expect([
      ...savedMetadata.aiPriceIds.split(','),
      ...savedMetadata.aiPriceIds_1.split(','),
    ].sort()).toEqual([...priceIds].sort());

    delete env.STRIPE_LEGACY_PRICE_AI;
    expect((await toggle(false)).status).toBe(200);
    expect(update.mock.calls[1][1].items).toEqual([{ id: `si_${priceIds.at(-1)}`, deleted: true }]);
    const disabledMetadata = await fixture.stripe.subscriptions.retrieve('sub_123');
    expect(disabledMetadata).toMatchObject({
      metadata: {
        aiPriceIds: savedMetadata.aiPriceIds,
        aiPriceIds_1: savedMetadata.aiPriceIds_1,
      },
    });
  });

  it.each(['price_ai_v2', undefined])('reconciles an existing AI item without adding a second one with sale Price %j', async (salePrice) => {
    const { env, fixture, toggle, update, stored } = setup();
    env.STRIPE_PRICE_AI = salePrice;
    fixture.setSubscription('sub_123', {
      ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
      metadata: { aiPriceId: 'price_ai_v1' },
      items: { data: [{ id: 'si_base', price: 'price_plus', quantity: 1 }, { id: 'si_old', price: { id: 'price_ai_v1' }, quantity: 1 }] },
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await json(await toggle(true))).toEqual({ aiAddon: true });
      expect(stored()?.ai_addon).toBe(1);
    }
    // Every request, including the no-op second attempt, re-confirms the latest Stripe
    // state before deciding there is nothing to change (see the no-op serialization fix).
    expect(fixture.calls.retrievedSubscriptionIds).toEqual(['sub_123', 'sub_123']);
    expect(update).not.toHaveBeenCalled();
  });

  it.each(['price_ai_v2', undefined])('tracks the saved Price and portal removal with sale Price %j', async (salePrice) => {
    const { sqlite, env, fixture, toggle, stored, sync } = setup();
    env.STRIPE_PRICE_AI = 'price_ai_v1';
    expect((await toggle(true)).status).toBe(200);
    env.STRIPE_PRICE_AI = salePrice;
    sqlite.exec('UPDATE users SET ai_addon = 0');
    await sync(100);
    expect(stored()?.ai_addon).toBe(1);
    fixture.setSubscription('sub_123', {
      ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
      metadata: { aiPriceId: 'price_ai_v1' },
    });
    await sync(200);
    expect(stored()).toMatchObject({ plan: 'plus', ai_addon: 0 });
  });

  it('refuses to touch a subscription with duplicate AI items instead of guessing which to remove', async () => {
    const { env, fixture, toggle, update, stored } = setup();
    env.STRIPE_LEGACY_PRICE_AI = 'price_ai_v0, price_ai_v1';
    const base = { id: 'si_base', price: { id: 'price_plus' }, quantity: 1 };
    fixture.setSubscription('sub_123', {
      ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
      metadata: { aiPriceId: 'price_ai_v2' },
      items: { data: [
        { id: 'si_legacy', price: 'price_ai_v1', quantity: 1 }, base,
        { id: 'si_saved', price: 'price_ai_v2', quantity: 1 }, { id: 'si_current', price: 'price_ai', quantity: 1 },
      ] },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    expect(stored()?.ai_addon).toBe(0);
    for (const enabled of [false, true]) {
      expect((await toggle(enabled)).status).toBe(409);
    }
    expect(update).not.toHaveBeenCalled();
    expect(stored()?.ai_addon).toBe(0);
    expect(warn).toHaveBeenCalledWith('stripe_subscription_item_shape_invalid');
  });

  it.each([
    ['a base item with quantity 2', {
      items: { data: [
        { id: 'si_base', price: 'price_plus', quantity: 2 },
        { id: 'si_ai', price: 'price_ai', quantity: 1 },
      ] },
    }],
    ['two base plan items', {
      items: { data: [
        { id: 'si_base', price: 'price_plus', quantity: 1 },
        { id: 'si_base2', price: 'price_pro', quantity: 1 },
        { id: 'si_ai', price: 'price_ai', quantity: 1 },
      ] },
    }],
    ['an AI item with quantity 3', {
      items: { data: [
        { id: 'si_base', price: 'price_plus', quantity: 1 },
        { id: 'si_ai', price: 'price_ai', quantity: 3 },
      ] },
    }],
  ])('does not widen entitlements for %s', async (_label, shape) => {
    const { sqlite, fixture, toggle, update, stored, sync } = setup();
    fixture.setSubscription('sub_123', {
      ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
      ...shape,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    // The webhook must not adopt the malformed plan or AI item: it keeps whatever was
    // already stored (here, the plus plan and no add-on seeded by setup()) rather than
    // widening or narrowing entitlement from an unreadable item shape.
    await sync(100);
    expect(stored()?.plan).toBe('plus');
    expect(stored()?.ai_addon).toBe(0);
    // The AI API refuses both directions rather than guessing.
    for (const enabled of [true, false]) {
      expect((await toggle(enabled)).status).toBe(409);
    }
    expect(update).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('stripe_subscription_item_shape_invalid');
    void sqlite;
  });

  it.each([
    ['an AI-only subscription', [
      { id: 'si_ai', price: 'price_ai', quantity: 1 },
    ]],
    ['an unknown base item with AI', [
      { id: 'si_base', price: 'price_unknown_base', quantity: 1 },
      { id: 'si_ai', price: 'price_ai', quantity: 1 },
    ]],
    ['a subscription without any items', []],
  ])('does not widen AI entitlement for %s', async (_label, items) => {
    const { fixture, stored, sync } = setup();
    fixture.setSubscription('sub_123', {
      ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
      items: { data: items },
    });
    await sync(100);
    expect(stored()?.ai_addon).toBe(0);
  });

  it('syncs a legacy AI item without a sale Price and never treats a saved base Price as AI', async () => {
    const { env, fixture, toggle, update, stored, sync } = setup();
    delete env.STRIPE_PRICE_AI;
    env.STRIPE_LEGACY_PRICE_AI = 'price_ai_v0,price_ai_v1';
    env.STRIPE_LEGACY_PRICE_MAP = '{"price_old_plus":"plus"}';
    fixture.setSubscription('sub_123', {
      ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_old_plus'),
      metadata: { aiPriceId: 'price_old_plus' },
      items: { data: [{ id: 'si_base', price: 'price_old_plus', quantity: 1 }, { id: 'si_old', price: 'price_ai_v0', quantity: 1 }] },
    });
    await sync(100);
    expect(stored()).toMatchObject({ plan: 'plus', ai_addon: 1 });
    expect((await toggle(false)).status).toBe(200);
    expect(update.mock.calls[0][1].items).toEqual([{ id: 'si_old', deleted: true }]);
    expect((await toggle(true)).status).toBe(503);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('does not remove an unknown item or report cancellation without an identifiable AI Price', async () => {
    const { sqlite, env, fixture, toggle, update, stored } = setup();
    sqlite.exec('UPDATE users SET ai_addon = 1');
    delete env.STRIPE_PRICE_AI;
    fixture.setSubscription('sub_123', {
      ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
      metadata: { aiPriceId: 'price_plus' },
      items: { data: [{ id: 'base', price: 'price_plus', quantity: 1 }, { id: 'other', price: 'price_other', quantity: 1 }] },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    expect((await toggle(false)).status).toBe(409);
    expect(update).not.toHaveBeenCalled();
    expect(stored()?.ai_addon).toBe(1);
  });

  it('preserves AI on an unknown item and refuses to cancel or double bill even with a sale Price', async () => {
    const { sqlite, fixture, toggle, update, stored, sync } = setup();
    sqlite.exec('UPDATE users SET ai_addon = 1');
    fixture.setSubscription('sub_123', {
      ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
      items: { data: [{ id: 'si_base', price: 'price_plus', quantity: 1 }, { id: 'si_unknown', price: 'price_unknown', quantity: 1 }] },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    expect((await toggle(false)).status).toBe(409);
    expect(stored()?.ai_addon).toBe(1);
    await sync(100);
    expect(stored()?.ai_addon).toBe(1);
    sqlite.exec('UPDATE users SET ai_addon = 0');
    expect((await toggle(true)).status).toBe(409);
    expect((await toggle(false)).status).toBe(409);
    expect(stored()?.ai_addon).toBe(0);
    expect(update).not.toHaveBeenCalled();
  });

  it('recognizes a known AI item but refuses partial cancellation alongside an unknown charge', async () => {
    const { fixture, toggle, update, stored, sync } = setup();
    fixture.setSubscription('sub_123', {
      ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
      items: { data: [
        { id: 'si_base', price: 'price_plus', quantity: 1 }, { id: 'si_ai', price: 'price_ai', quantity: 1 },
        { id: 'si_unknown', price: 'price_unknown', quantity: 1 },
      ] },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    await sync(100);
    expect(stored()?.ai_addon).toBe(1);
    expect((await toggle(false)).status).toBe(409);
    expect(stored()?.ai_addon).toBe(1);
    expect(update).not.toHaveBeenCalled();
  });

  it('reconciles drift in both directions without a second Stripe mutation', async () => {
    const { fixture, toggle, update, stored } = setup();
    fixture.setSubscription('sub_123', {
      ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
      items: { data: [{ id: 'ai', price: 'price_ai', quantity: 1 }, { id: 'base', price: 'price_plus', quantity: 1 }] },
    });
    expect((await toggle(true)).status).toBe(200);
    expect(stored()?.ai_addon).toBe(1);
    fixture.setSubscription('sub_123', subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'));
    expect((await toggle(false)).status).toBe(200);
    expect(stored()?.ai_addon).toBe(0);
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', 402], ['past_due', 402], ['wrong customer', 500], ['wrong id', 500],
    ['incomplete item list', 500], ['unavailable', 500],
  ] as const)('does not modify a Stripe subscription that is %s', async (condition, expected) => {
    const { fixture, toggle, update, stored } = setup();
    const subscription = subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus');
    if (condition === 'wrong id') subscription.id = 'sub_elsewhere';
    if (condition === 'wrong customer') subscription.customer = 'cus_elsewhere';
    if (condition === 'past_due') subscription.status = 'past_due';
    if (condition === 'incomplete item list') subscription.items = { has_more: true, data: [] };
    fixture.setSubscription('sub_123', subscription);
    if (condition === 'missing') fixture.setRetrieveError('sub_123', { statusCode: 404 });
    if (condition === 'unavailable') fixture.setRetrieveError('sub_123', new Error('transient failure'));
    const response = await toggle(true);
    expect(response.status).toBe(expected);
    expect(await json(response)).toMatchObject({ error: { code: expected === 402 ? 'subscription_inactive' : 'internal' } });
    expect(update).not.toHaveBeenCalled();
    expect(stored()?.ai_addon).toBe(0);
  });

  it('uses error_if_incomplete and leaves the subscription unchanged when immediate payment fails', async () => {
    const { fixture, toggle, update, stored } = setup();
    update.mockRejectedValueOnce({ type: 'StripeCardError', code: 'card_declined', message: 'Your card was declined' });
    const response = await toggle(true);
    expect(response.status).toBe(402);
    expect(await json(response)).toEqual({
      error: {
        code: 'payment_method_required',
        message: 'The payment method could not be charged. Check it in the billing management portal.',
      },
    });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][1]).toMatchObject({
      proration_behavior: 'always_invoice',
      payment_behavior: 'error_if_incomplete',
    });
    expect(await fixture.stripe.subscriptions.retrieve('sub_123')).toMatchObject({
      items: { data: [{ price: { id: 'price_plus' } }] },
    });
    expect(stored()?.ai_addon).toBe(0);
  });

  it('rejects an addition too near the period end before creating a charge', async () => {
    const { fixture, toggle, update, stored } = setup();
    const end = 1_700_000_000 + 3_600;
    fixture.setSubscription('sub_123', {
      ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
      current_period_start: end - 2_592_000,
      current_period_end: end,
      items: { data: [{
        id: 'si_base', price: 'price_plus', quantity: 1,
        current_period_start: end - 2_592_000,
        current_period_end: end,
      }] },
    });
    const response = await toggle(true);
    expect(response.status).toBe(409);
    expect(await json(response)).toEqual({
      error: {
        code: 'ai_addon_period_ending',
        message: 'The billing period ends soon. Add the AI option after the next period starts.',
      },
    });
    expect(update).not.toHaveBeenCalled();
    expect(stored()?.ai_addon).toBe(0);
  });

  it.each([
    ['59 yen', 509_760, 409],
    ['60 yen', 518_400, 200],
  ] as const)('handles the expected proration boundary for %s', async (_label, remainingSeconds, expectedStatus) => {
    const { fixture, toggle, update, stored } = setup();
    const end = 1_700_000_000 + remainingSeconds;
    fixture.setSubscription('sub_123', {
      ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
      current_period_start: end - 2_592_000,
      current_period_end: end,
      items: { data: [{
        id: 'si_base', price: 'price_plus', quantity: 1,
        current_period_start: end - 2_592_000,
        current_period_end: end,
      }] },
    });
    const response = await toggle(true);
    expect(response.status).toBe(expectedStatus);
    expect(update).toHaveBeenCalledTimes(expectedStatus === 200 ? 1 : 0);
    expect(stored()?.ai_addon).toBe(expectedStatus === 200 ? 1 : 0);
  });

  it('leaves an in-flight webhook lock intact and allows a retry once it completes', async () => {
    const { env, fixture, toggle, update } = setup();
    const events = createD1StripeEventStore(env.DB, makeClock());
    expect(await events.claim({
      id: 'evt_pending', customerId: TEST_CUSTOMER_ID, eventType: 'customer.subscription.updated', eventCreated: 100,
    })).toBe('claimed');
    expect((await toggle(true)).status).toBe(409);
    expect((await toggle(true)).status).toBe(409);
    expect(fixture.calls.retrievedSubscriptionIds).toEqual([]);
    await events.complete('evt_pending', makeClock().now());
    expect((await toggle(true)).status).toBe(200);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('blocks concurrent on/off and makes a webhook retry after the change', async () => {
    const { sqlite, env, fixture, handler, toggle, update } = setup();
    const event = webhookEvent('customer.subscription.updated', { id: 'sub_123', customer: TEST_CUSTOMER_ID }, 'evt_ai', 100);
    const deliver = () => billingResponse(handler, request('/v1/billing/webhook', 'signal', { 'Stripe-Signature': 'ok' }), env);
    fixture.setEvent(event);
    const results: number[] = [];
    const retrieve = fixture.stripe.subscriptions.retrieve;
    fixture.stripe.subscriptions.retrieve = async (id) => {
      fixture.stripe.subscriptions.retrieve = retrieve;
      results.push((await toggle(false)).status, (await toggle(true)).status, (await deliver()).status);
      return retrieve(id);
    };
    expect((await toggle(true)).status).toBe(200);
    expect(results).toEqual([409, 409, 500]);
    expect(update).toHaveBeenCalledTimes(1);
    expect((await deliver()).status).toBe(200);
    expect(sqlite.prepare('SELECT ai_addon FROM users').get()).toEqual({ ai_addon: 1 });
  });

  it.each(['lookup', 'update', 'expired lease', 'expiring lease'])('checks the lease and subscription id across Stripe %s', async (phase) => {
    const { sqlite, fixture, toggle, update, stored } = setup();
    const replace = () => sqlite.exec("UPDATE users SET stripe_subscription_id = 'sub_replacement'");
    if (phase === 'update') {
      update.mockImplementationOnce(async () => {
        replace();
        return {
          ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
          items: { data: [
            { id: 'si_base', price: 'price_plus', quantity: 1 },
            { id: 'si_price_ai', price: 'price_ai', quantity: 1 },
          ] },
        };
      });
    } else {
      const retrieve = fixture.stripe.subscriptions.retrieve;
      fixture.stripe.subscriptions.retrieve = async (id) => {
        if (phase === 'lookup') replace();
        else if (phase === 'expiring lease') sqlite.prepare('UPDATE checkout_in_progress SET expires_at = ?').run(Date.now() + 1000);
        else sqlite.exec('UPDATE checkout_in_progress SET expires_at = 0');
        return retrieve(id);
      };
    }
    expect((await toggle(true)).status).toBe(409);
    expect(update).toHaveBeenCalledTimes(phase === 'update' ? 1 : 0);
    expect(stored()?.ai_addon).toBe(0);
  });

  it('verifies the AI item is gone even when the update clears the only saved Price reference', async () => {
    const { env, toggle, update, stored } = setup();
    expect((await toggle(true)).status).toBe(200);
    env.STRIPE_PRICE_AI = '';
    update.mockResolvedValueOnce({
      ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
      items: { data: [
        { id: 'si_base', price: 'price_plus', quantity: 1 },
        { id: 'si_price_ai', price: 'price_ai', quantity: 1 },
      ] },
    });
    expect((await toggle(false)).status).toBe(500);
    expect(stored()?.ai_addon).toBe(1);
  });

  it('keeps a lease on an ambiguous mutation error, then reconciles without charging twice', async () => {
    const { sqlite, fixture, toggle, update, stored } = setup();
    update.mockImplementationOnce(async () => {
      fixture.setSubscription('sub_123', {
        ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
        items: { data: [
          { id: 'si_base', price: 'price_plus', quantity: 1 },
          { id: 'si_price_ai', price: 'price_ai', quantity: 1 },
        ] },
      });
      throw new Error('transient failure');
    });
    const response = await toggle(true);
    expect(response.status).toBe(500);
    expect(await json(response)).toEqual({ error: { code: 'internal', message: 'internal error' } });
    expect(stored()?.ai_addon).toBe(0);
    expect((await toggle(true)).status).toBe(409);
    sqlite.exec('UPDATE checkout_in_progress SET expires_at = 0');
    expect((await toggle(true)).status).toBe(200);
    expect(stored()?.ai_addon).toBe(1);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('also enforces the lease and conditional update in the D1 test double', async () => {
    const { db, binding, user } = billingStateDb(null, TEST_CUSTOMER_ID, 'sub_123');
    const env = makeEnv({ DB: binding, STRIPE_PRICE_AI: 'price_ai' });
    const fixture = makeStripeFixture();
    fixture.setSubscription('sub_123', subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'));
    const handler = createBillingHandler(makeDependencies(createSubscriptionStore(env), fixture));
    expect((await billingResponse(handler, request(path, { enabled: true }), env)).status).toBe(200);
    expect(user.ai_addon).toBe(1);
    expect(db.checkoutLeases.size).toBe(0);
    expect(db.stripeCustomerLocks.size).toBe(0);
  });
});

describe('account subscription cancellation', () => {
  it('expires all open Checkout pages before cancellation and fails if a live subscription remains', async () => {
    const fixture = makeStripeFixture();
    const calls: string[] = [];
    fixture.stripe.checkout.sessions.list = async ({ customer, status, starting_after }) => {
      expect(customer).toBe(TEST_CUSTOMER_ID);
      expect(status).toBe('open');
      calls.push(starting_after ? 'checkout-next' : 'checkout-first');
      return {
        data: [{ id: starting_after ? 'cs_second' : 'cs_first', customer, status }],
        has_more: starting_after === undefined,
      };
    };
    fixture.stripe.checkout.sessions.expire = async (id) => { calls.push(`expire:${id}`); };
    fixture.stripe.subscriptions.list = async ({ customer }) => {
      calls.push('list-subscriptions');
      return { data: [{ id: 'sub_remaining', customer, status: 'past_due' }], has_more: false };
    };
    fixture.stripe.subscriptions.cancel = async (id) => { calls.push(`cancel:${id}`); };

    await expect(cancelStripeSubscriptionsForAccount(TEST_USER_ID, makeDeletionEnv(TEST_CUSTOMER_ID, null), fixture.stripe))
      .rejects.toThrow('Stripe customer still has a live subscription');
    expect(calls).toEqual([
      'checkout-first', 'checkout-next', 'expire:cs_first', 'expire:cs_second',
      'list-subscriptions', 'cancel:sub_remaining', 'list-subscriptions',
    ]);
  });

  it('skips Stripe cleanup without an associated customer', async () => {
    const fixture = makeStripeFixture();
    await expect(cancelStripeSubscriptionsForAccount(TEST_USER_ID, makeEnv({ STRIPE_SECRET_KEY: '' }))).resolves.toBeUndefined();
    fixture.stripe.checkout.sessions.list = async () => { throw new Error('unexpected checkout lookup'); };
    await expect(cancelStripeSubscriptionsForAccount(TEST_USER_ID, makeDeletionEnv('', null), fixture.stripe))
      .resolves.toBeUndefined();
  });

  it('cancels the stored subscription and lists legacy customer subscriptions when no id is stored', async () => {
    const fixture = makeStripeFixture();
    fixture.setSubscription('sub_stored', subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus', 1_800_000_000, 'sub_stored'));
    await cancelStripeSubscriptionsForAccount(TEST_USER_ID, makeDeletionEnv(TEST_CUSTOMER_ID, 'sub_stored'), fixture.stripe);
    expect(fixture.calls.canceledSubscriptionIds).toEqual(['sub_stored']);
    expect(fixture.calls.subscriptionListParams).toEqual([
      { customer: TEST_CUSTOMER_ID, status: 'all', limit: 100 },
      { customer: TEST_CUSTOMER_ID, status: 'all', limit: 100 },
    ]);

    const legacy = makeStripeFixture();
    legacy.setListedSubscriptions([
      subscriptionObject(TEST_CUSTOMER_ID, 'trialing', 'price_pro', 1_800_000_000, 'sub_legacy_active'),
      subscriptionObject(TEST_CUSTOMER_ID, 'canceled', 'price_plus', 1_800_000_000, 'sub_legacy_canceled'),
    ]);
    await cancelStripeSubscriptionsForAccount(TEST_USER_ID, makeDeletionEnv(TEST_CUSTOMER_ID, null), legacy.stripe);
    expect(legacy.calls.subscriptionListParams).toEqual([
      { customer: TEST_CUSTOMER_ID, status: 'all', limit: 100 },
      { customer: TEST_CUSTOMER_ID, status: 'all', limit: 100 },
    ]);
    expect(legacy.calls.canceledSubscriptionIds).toEqual(['sub_legacy_active']);
  });
});

describe('billing webhook', () => {
  it('reads the base plan and its period separately from the AI item in the latest Stripe response', async () => {
    const { sqlite, env, handler, fixture } = billingSqlite();
    env.STRIPE_PRICE_AI = 'price_ai';
    env.STRIPE_LEGACY_PRICE_MAP = '{"price_old_plus":"pro"}';
    const ai = {
      id: 'si_ai', price: { id: 'price_ai' }, quantity: 1,
      current_period_start: 1_893_456_000 - 2_592_000, current_period_end: 1_893_456_000,
    };
    const base = {
      id: 'si_base', price: 'price_plus', quantity: 1,
      current_period_start: 1_800_000_000 - 2_592_000, current_period_end: 1_800_000_000,
    };
    const signal = async (created: number, data: unknown[], status = 'active') => {
      fixture.setEvent(webhookEvent('customer.subscription.updated',
        subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_ultra'), `evt_${created}`, created));
      fixture.setSubscription('sub_123', {
        id: 'sub_123', customer: TEST_CUSTOMER_ID, status, items: { data, has_more: false },
      });
      const response = await billingResponse(handler, request('/v1/billing/webhook', 'items', { 'Stripe-Signature': 'ok' }), env);
      expect(response.status).toBe(200);
    };
    const stored = sqlite.prepare('SELECT plan, ai_addon, subscription_status, current_period_end FROM users');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await signal(100, [ai, base]);
      expect(stored.get()).toEqual({
        plan: 'plus', ai_addon: 1, subscription_status: 'active', current_period_end: '2027-01-15T08:00:00.000Z',
      });
      await signal(200, [{ ...base, price: 'price_old_plus' }, ai], 'trialing');
      expect(stored.get()).toMatchObject({ plan: 'pro', ai_addon: 1, subscription_status: 'trialing' });
      await signal(300, [ai]);
      // A subscription without exactly one base item is an invalid shape: entitlements are preserved, not widened.
      expect(stored.get()).toMatchObject({ plan: 'pro', ai_addon: 1 });
      expect(warning.mock.calls).toEqual([['stripe_subscription_item_shape_invalid']]);

      await signal(400, [base]);
      expect(stored.get()).toMatchObject({ plan: 'plus', ai_addon: 0 });
      await signal(500, [ai, { ...base, price: 'price_unknown' }], 'past_due');
      // An unknown base Price makes the AI interpretation undecidable: keep the previous ai_addon=0, never widen it.
      expect(stored.get()).toMatchObject({ plan: 'plus', ai_addon: 0, subscription_status: 'past_due' });
      expect(warning.mock.calls).toEqual([
        ['stripe_subscription_item_shape_invalid'],
        ['stripe_unknown_price'],
        ['stripe_subscription_item_shape_invalid'],
      ]);

      await signal(600, [ai, base], 'canceled');
      expect(stored.get()).toEqual({
        plan: 'free', ai_addon: 0, subscription_status: 'active', current_period_end: null,
      });
    } finally {
      warning.mockRestore();
      sqlite.close();
    }
  });

  it.each(['canceled', 'incomplete_expired', 'missing'])(
    'applies a new subscription before the old deletion webhook when Stripe reports the old subscription as %s',
    async (oldStatus) => {
      const { sqlite, env, handler, fixture } = billingSqlite();
      const newEvent = webhookEvent('customer.subscription.created',
        { id: 'sub_new', customer: TEST_CUSTOMER_ID }, 'evt_new', 200);
      const oldEvent = webhookEvent('customer.subscription.deleted',
        { id: 'sub_old', customer: TEST_CUSTOMER_ID }, 'evt_old', 100);
      const deliver = (event: Stripe.Event) => {
        fixture.setEvent(event);
        return billingResponse(handler, request('/v1/billing/webhook', 'signal', { 'Stripe-Signature': 'ok' }), env);
      };
      try {
        sqlite.exec("UPDATE users SET plan = 'plus', stripe_subscription_id = 'sub_old'");
        fixture.setSubscription('sub_new',
          subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_pro', 1_800_000_000, 'sub_new'));
        if (oldStatus === 'missing') {
          fixture.setRetrieveError('sub_old', { statusCode: 404, code: 'resource_missing' });
        } else {
          fixture.setSubscription('sub_old',
            subscriptionObject(TEST_CUSTOMER_ID, oldStatus, 'price_plus', 1_800_000_000, 'sub_old'));
        }
        const stored = sqlite.prepare('SELECT plan, subscription_status, stripe_subscription_id FROM users');
        const applied = { plan: 'pro', subscription_status: 'active', stripe_subscription_id: 'sub_new' };

        expect((await deliver(newEvent)).status).toBe(200);
        expect(stored.get()).toEqual(applied);
        expect((await deliver(oldEvent)).status).toBe(200);
        expect(stored.get()).toEqual(applied);
        expect((await deliver(newEvent)).status).toBe(200);
        expect(stored.get()).toEqual(applied);
        expect(fixture.calls.retrievedSubscriptionIds).toEqual(['sub_new', 'sub_old', 'sub_old']);
      } finally {
        sqlite.close();
      }
    },
  );

  it.each(['active', 'unavailable', 'changed'])(
    'retries the same new subscription event after the old contract check is %s',
    async (oldCheck) => {
      const { sqlite, env, handler, fixture } = billingSqlite();
      const newEvent = webhookEvent('customer.subscription.created',
        { id: 'sub_new', customer: TEST_CUSTOMER_ID }, 'evt_new', 200);
      const deliver = (event: Stripe.Event) => {
        fixture.setEvent(event);
        return billingResponse(handler, request('/v1/billing/webhook', 'signal', { 'Stripe-Signature': 'ok' }), env);
      };
      const savedId = oldCheck === 'changed' ? 'sub_concurrent' : 'sub_old';
      try {
        sqlite.exec("UPDATE users SET plan = 'plus', stripe_subscription_id = 'sub_old'");
        fixture.setSubscription('sub_new',
          subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_pro', 1_800_000_000, 'sub_new'));
        if (oldCheck === 'unavailable') {
          fixture.setRetrieveError('sub_old', new Error('Stripe unavailable'));
        } else {
          const oldStatus = oldCheck === 'active' ? 'active' : 'canceled';
          fixture.setSubscription('sub_old',
            subscriptionObject(TEST_CUSTOMER_ID, oldStatus, 'price_plus', 1_800_000_000, 'sub_old'));
        }
        if (oldCheck === 'changed') {
          const retrieve = fixture.stripe.subscriptions.retrieve;
          fixture.stripe.subscriptions.retrieve = async (id) => {
            const subscription = await retrieve(id);
            if (id === 'sub_old') {
              sqlite.exec("UPDATE users SET stripe_subscription_id = 'sub_concurrent'");
            }
            return subscription;
          };
        }
        const stored = sqlite.prepare('SELECT plan, stripe_subscription_id FROM users');
        const eventState = sqlite.prepare("SELECT processing_state, processed_at FROM stripe_events WHERE id = 'evt_new'");

        expect((await deliver(newEvent)).status).toBe(500);
        expect(stored.get()).toEqual({ plan: 'plus', stripe_subscription_id: savedId });
        expect(eventState.get()).toEqual({ processing_state: 'failed', processed_at: 0 });

        fixture.setSubscription(savedId,
          subscriptionObject(TEST_CUSTOMER_ID, 'canceled', 'price_plus', 1_800_000_000, savedId));
        expect((await deliver(webhookEvent('customer.subscription.deleted',
          { id: savedId, customer: TEST_CUSTOMER_ID }, 'evt_old', 100))).status).toBe(200);
        expect(stored.get()).toEqual({ plan: 'free', stripe_subscription_id: null });

        expect((await deliver(newEvent)).status).toBe(200);
        expect(stored.get()).toEqual({ plan: 'pro', stripe_subscription_id: 'sub_new' });
        expect(eventState.get()).toEqual({ processing_state: 'processed', processed_at: makeClock().now() });
      } finally {
        sqlite.close();
      }
    },
  );

  it.each([
    ['price_old_basic', 'plus'],
    ['price_old_plus', 'pro'],
    ['price_old_pro', 'ultra'],
  ])('maps the legacy Price %s to %s without using it for new sales', async (priceId, plan) => {
    const { sqlite, env, handler, fixture } = billingSqlite();
    env.STRIPE_LEGACY_PRICE_MAP = JSON.stringify({
      price_old_basic: 'plus', price_old_plus: 'pro', price_old_pro: 'ultra',
    });
    try {
      expect((await billingResponse(handler, request('/v1/billing/checkout', { plan }), env)).status).toBe(200);
      expect(fixture.calls.checkoutParams?.line_items).toEqual([{ price: `price_${plan}`, quantity: 1 }]);
      fixture.setEvent(webhookEvent(
        'customer.subscription.updated', subscriptionObject(TEST_CUSTOMER_ID, 'active', priceId), 'evt_legacy', 100,
      ));
      expect((await billingResponse(handler, request('/v1/billing/webhook', 'legacy', { 'Stripe-Signature': 'ok' }), env)).status).toBe(200);
      expect(sqlite.prepare('SELECT plan, stripe_subscription_id FROM users').get()).toEqual({
        plan, stripe_subscription_id: 'sub_123',
      });
    } finally {
      sqlite.close();
    }
  });

  it.each<Partial<BillingEnv>>([
    { STRIPE_PRICE_PRO: 'price_plus' },
    { STRIPE_PRICE_AI: 'price_plus' },
    { STRIPE_PRICE_AI: 'price_pro' },
    { STRIPE_PRICE_AI: 'price_ultra' },
    { STRIPE_PRICE_AI: 'price_old', STRIPE_LEGACY_PRICE_MAP: '{"price_old":"pro"}' },
    { STRIPE_LEGACY_PRICE_AI: 'price_plus' },
    { STRIPE_LEGACY_PRICE_AI: 'price_old', STRIPE_LEGACY_PRICE_MAP: '{"price_old":"plus"}' },
    { STRIPE_LEGACY_PRICE_AI: 'price_old, price_ai', STRIPE_PRICE_AI: 'price_ai' },
    { STRIPE_LEGACY_PRICE_AI: 'price_old, price_old' },
    { STRIPE_LEGACY_PRICE_AI: 'price_old,,price_older' },
    { STRIPE_LEGACY_PRICE_MAP: '{"price_ultra":"pro"}' },
    { STRIPE_LEGACY_PRICE_MAP: '{"price_old":"free"}' },
    { STRIPE_LEGACY_PRICE_MAP: '[' },
    { STRIPE_PRICE_PLUS: '' },
  ])('fails closed on invalid price configuration %j', async (configuration) => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore([makeRecord({ stripeCustomerId: TEST_CUSTOMER_ID })]);
    const handler = createBillingHandler(makeDependencies(store, fixture));
    const env = makeEnv(configuration);
    fixture.setEvent(webhookEvent(
      'customer.subscription.updated', subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'), 'evt_bad_config', 100,
    ));
    const checkout = await billingResponse(handler, request('/v1/billing/checkout', { plan: 'plus' }), env);
    const webhook = await billingResponse(handler, request('/v1/billing/webhook', 'bad-config', { 'Stripe-Signature': 'ok' }), env);
    // 申込みは利用者に分かる 503、Webhook は Stripe に再送させる 500
    expect(checkout.status).toBe(503);
    expect(await json(checkout)).toMatchObject({ error: { code: 'billing_unavailable' } });
    for (const response of [webhook]) {
      expect(response.status).toBe(500);
      expect(await json(response)).toMatchObject({ error: { code: 'internal' } });
    }
    expect(fixture.calls.checkoutParams).toBeNull();
    expect(fixture.calls.retrievedSubscriptionIds).toEqual([]);
    expect(store.updates).toEqual([]);
  });

  it('returns billing_unavailable for customer-facing billing paths when the Stripe secret key is empty', async () => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore([makeRecord({ stripeCustomerId: TEST_CUSTOMER_ID })]);
    const handler = createBillingHandler(makeDependencies(store, fixture));
    const env = makeEnv({ STRIPE_SECRET_KEY: '' });
    for (const [path, body] of [
      ['/v1/billing/checkout', { plan: 'plus' }],
      ['/v1/billing/ai-addon', { enabled: true }],
      ['/v1/billing/portal', null],
    ] as const) {
      const response = await billingResponse(handler, body === null
        ? request(path)
        : request(path, body), env);
      expect(response.status).toBe(503);
      expect(await json(response)).toMatchObject({ error: { code: 'billing_unavailable' } });
    }
    expect(fixture.calls.checkoutParams).toBeNull();
    expect(fixture.calls.portalParams).toBeNull();
    expect(fixture.calls.retrievedSubscriptionIds).toEqual([]);
  });

  it('preserves the current subscription across a different ending event and returns it to Free when it ends', async () => {
    const { sqlite, env, handler, fixture } = billingSqlite();
    env.STRIPE_PRICE_AI = '';
    const signal = async (type: string, subscriptionId: string, status: string, created: number) => {
      fixture.setEvent(webhookEvent(type,
        subscriptionObject(TEST_CUSTOMER_ID, status, 'price_pro', 1_800_000_000, subscriptionId),
        `evt_${created}`, created));
      expect((await billingResponse(handler, request('/v1/billing/webhook', 'signal', { 'Stripe-Signature': 'ok' }), env)).status).toBe(200);
    };
    try {
      sqlite.prepare(`UPDATE users SET bytes_used = 6000000000,
        stripe_subscription_id = 'sub_previously_ended', subscription_status = 'canceled'`).run();
      sqlite.prepare('INSERT INTO object_usage (user_id, object_key, size, updated_at) VALUES (?, ?, ?, ?)')
        .run(TEST_USER_ID, 'saved.enc', 6_000_000_000, '2026-12-01');
      await signal('customer.subscription.created', 'sub_current', 'active', 100);
      sqlite.exec('UPDATE users SET ai_addon = 1');
      await signal('customer.subscription.deleted', 'sub_old', 'canceled', 300);
      const current = sqlite.prepare('SELECT plan, ai_addon, subscription_status, stripe_subscription_id, stripe_customer_id, bytes_used FROM users');
      expect(current.get()).toEqual({
        plan: 'pro', ai_addon: 1, subscription_status: 'active', stripe_subscription_id: 'sub_current',
        stripe_customer_id: TEST_CUSTOMER_ID, bytes_used: 6_000_000_000,
      });
      await signal('customer.subscription.updated', 'sub_current', 'past_due', 150);
      expect(current.get()).toMatchObject({ plan: 'pro', ai_addon: 0, subscription_status: 'past_due', stripe_subscription_id: 'sub_current' });
      await signal('customer.subscription.updated', 'sub_current', 'incomplete_expired', 200);
      expect(current.get()).toEqual({
        plan: 'free', ai_addon: 0, subscription_status: 'active', stripe_subscription_id: null,
        stripe_customer_id: TEST_CUSTOMER_ID, bytes_used: 6_000_000_000,
      });
      expect(sqlite.prepare('SELECT object_key, size FROM object_usage').get())
        .toEqual({ object_key: 'saved.enc', size: 6_000_000_000 });
      await signal('customer.subscription.created', 'sub_new', 'active', 400);
      expect(current.get()).toMatchObject({ plan: 'pro', subscription_status: 'active', stripe_subscription_id: 'sub_new' });
    } finally {
      sqlite.close();
    }
  });

  it('verifies the raw body and returns 400 for an invalid signature', async () => {
    const fixture = makeStripeFixture();
    fixture.rejectWebhook();
    const store = new MemorySubscriptionStore();
    const handler = createBillingHandler(makeDependencies(store, fixture));

    const response = await billingResponse(
      handler,
      request('/v1/billing/webhook', '{"type":"checkout.session.completed"}', {
        'Stripe-Signature': 'bad-signature',
      }),
    );

    expect(response.status).toBe(400);
    expect(await json(response)).toMatchObject({ error: { code: 'invalid_request' } });
    expect(fixture.calls.webhookBody).toBe('{"type":"checkout.session.completed"}');
    expect(fixture.calls.webhookSignature).toBe('bad-signature');
    expect(fixture.calls.webhookSecret).toBe('whsec_test_only');
    expect(fixture.calls.webhookTolerance).toBeUndefined();
    expect(fixture.calls.webhookCryptoProvider).toBe(TEST_CRYPTO_PROVIDER);
    expect(store.updates).toHaveLength(0);
  });

  it('persists the customer from checkout.session.completed through store.update', async () => {
    const fixture = makeStripeFixture();
    fixture.setEvent(
      webhookEvent(
        'checkout.session.completed',
        {
          customer: { id: TEST_CUSTOMER_ID },
          client_reference_id: TEST_USER_ID,
          metadata: { userId: TEST_USER_ID, plan: 'ultra' },
        },
        'evt_checkout',
        100,
      ),
    );
    const store = new MemorySubscriptionStore();
    const handler = createBillingHandler(makeDependencies(store, fixture));

    const response = await billingResponse(
      handler,
      request('/v1/billing/webhook', 'raw-checkout', { 'Stripe-Signature': 'valid-signature' }),
    );

    expect(response.status).toBe(200);
    expect(await store.current()).toMatchObject({ stripeCustomerId: TEST_CUSTOMER_ID, status: 'none' });
    expect(store.updates).toEqual([
      { userId: TEST_USER_ID, patch: { stripeCustomerId: TEST_CUSTOMER_ID } },
    ]);
  });

  it('does not let checkout ordering suppress an older subscription.created event', async () => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore();
    const handler = createBillingHandler(makeDependencies(store, fixture));

    fixture.setEvent(
      webhookEvent(
        'checkout.session.completed',
        {
          customer: TEST_CUSTOMER_ID,
          client_reference_id: TEST_USER_ID,
          metadata: { userId: TEST_USER_ID },
        },
        'evt_checkout_newer',
        200,
      ),
    );
    expect((await billingResponse(handler, request('/v1/billing/webhook', 'checkout', { 'Stripe-Signature': 'ok' }))).status).toBe(200);

    fixture.setEvent(
      webhookEvent(
        'customer.subscription.created',
        {
          ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
          metadata: { userId: TEST_USER_ID },
        },
        'evt_subscription_older',
        199,
      ),
    );
    const response = await billingResponse(
      handler,
      request('/v1/billing/webhook', 'subscription', { 'Stripe-Signature': 'ok' }),
    );

    expect(response.status).toBe(200);
    expect(await store.current()).toMatchObject({ status: 'active', plan: 'plus' });
  });

  it('uses subscription metadata as a fallback user match and persists the customer id', async () => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore();
    const handler = createBillingHandler(makeDependencies(store, fixture));
    fixture.setEvent(
      webhookEvent(
        'customer.subscription.created',
        {
          ...subscriptionObject('cus_from_metadata', 'active', 'price_pro'),
          metadata: { userId: TEST_USER_ID },
        },
        'evt_metadata_fallback',
        250,
      ),
    );

    const response = await billingResponse(
      handler,
      request('/v1/billing/webhook', 'metadata', { 'Stripe-Signature': 'ok' }),
    );

    expect(response.status).toBe(200);
    expect(await store.current()).toMatchObject({
      stripeCustomerId: 'cus_from_metadata',
      plan: 'pro',
      status: 'active',
    });
    expect(store.updates).toEqual([
      {
        userId: TEST_USER_ID,
        patch: {
          stripeCustomerId: 'cus_from_metadata',
          plan: 'pro',
          aiAddon: false,
          status: 'active',
          currentPeriodEnd: '2027-01-15T08:00:00.000Z',
        },
      },
    ]);
  });

  it('applies subscription created, updated, and deleted transitions', async () => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore([makeRecord({ stripeCustomerId: TEST_CUSTOMER_ID })]);
    const handler = createBillingHandler(makeDependencies(store, fixture));

    fixture.setEvent(
      webhookEvent(
        'customer.subscription.created',
        subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
        'evt_created',
        100,
      ),
    );
    expect((await billingResponse(handler, request('/v1/billing/webhook', 'created', { 'Stripe-Signature': 'ok' }))).status).toBe(200);
    expect(await store.current()).toMatchObject({
      plan: 'plus',
      status: 'active',
      currentPeriodEnd: '2027-01-15T08:00:00.000Z',
    });

    fixture.setEvent(
      webhookEvent(
        'customer.subscription.updated',
        subscriptionObject(TEST_CUSTOMER_ID, 'past_due', 'price_pro', 1_810_000_000),
        'evt_updated',
        200,
      ),
    );
    expect((await billingResponse(handler, request('/v1/billing/webhook', 'updated', { 'Stripe-Signature': 'ok' }))).status).toBe(200);
    expect(await store.current()).toMatchObject({ plan: 'pro', status: 'past_due' });

    fixture.setEvent(
      webhookEvent(
        'customer.subscription.deleted',
        subscriptionObject(TEST_CUSTOMER_ID, 'canceled', 'price_pro', 1_810_000_000),
        'evt_deleted',
        300,
      ),
    );
    expect((await billingResponse(handler, request('/v1/billing/webhook', 'deleted', { 'Stripe-Signature': 'ok' }))).status).toBe(200);
    expect(await store.current()).toMatchObject({ plan: 'free', status: 'active', currentPeriodEnd: null });
    expect(store.stripeSubscriptionIds.get(TEST_USER_ID)).toBeNull();
    expect(store.updates.map((item) => item.patch)).toEqual([
      { plan: 'plus', aiAddon: false, status: 'active', currentPeriodEnd: '2027-01-15T08:00:00.000Z', stripeCustomerId: TEST_CUSTOMER_ID },
      { plan: 'pro', aiAddon: false, status: 'past_due', currentPeriodEnd: '2027-05-11T01:46:40.000Z', stripeCustomerId: TEST_CUSTOMER_ID },
      { plan: 'free', aiAddon: false, status: 'active', currentPeriodEnd: null, stripeCustomerId: TEST_CUSTOMER_ID },
    ]);
  });

  it('uses the latest retrieved state for out-of-order events created in the same second', async () => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore([makeRecord({ stripeCustomerId: TEST_CUSTOMER_ID })]);
    const handler = createBillingHandler(makeDependencies(store, fixture));
    const latest = subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_ultra', 1_893_456_000);
    const oldPayload = subscriptionObject(TEST_CUSTOMER_ID, 'past_due', 'price_plus', 1_800_000_000);

    fixture.setEvent(webhookEvent('customer.subscription.updated', oldPayload, 'evt_same_second_a', 900));
    fixture.setSubscription('sub_123', latest);
    expect((await billingResponse(handler, request('/v1/billing/webhook', 'first', { 'Stripe-Signature': 'ok' }))).status).toBe(200);

    fixture.setEvent(webhookEvent('customer.subscription.updated', oldPayload, 'evt_same_second_b', 900));
    fixture.setSubscription('sub_123', latest);
    expect((await billingResponse(handler, request('/v1/billing/webhook', 'second', { 'Stripe-Signature': 'ok' }))).status).toBe(200);

    expect(await store.current()).toMatchObject({
      plan: 'ultra',
      status: 'active',
      currentPeriodEnd: '2030-01-01T00:00:00.000Z',
    });
    expect(fixture.calls.retrievedSubscriptionIds).toEqual(['sub_123', 'sub_123']);
    expect(store.stripeSubscriptionIds.get(TEST_USER_ID)).toBe('sub_123');
  });

  it('lets an unknown-price subscriber reach the portal when Checkout is refused', async () => {
    const { sqlite, env, handler, fixture } = billingSqlite();
    const unknownSubscription = subscriptionObject(
      TEST_CUSTOMER_ID,
      'active',
      'price_unrecognized',
      1_800_000_000,
      'sub_unknown',
    );
    fixture.setEvent(webhookEvent(
      'customer.subscription.created',
      unknownSubscription,
      'evt_unknown_price_portal',
      349,
    ));
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const webhookResponse = await billingResponse(
        handler,
        request('/v1/billing/webhook', 'unknown-price-portal', { 'Stripe-Signature': 'ok' }),
        env,
      );
      expect(webhookResponse.status).toBe(200);
      expect(sqlite.prepare('SELECT plan, subscription_status, stripe_subscription_id, stripe_customer_id FROM users').get())
        .toEqual({
          plan: 'free',
          subscription_status: 'active',
          stripe_subscription_id: 'sub_unknown',
          stripe_customer_id: TEST_CUSTOMER_ID,
        });

      const token = await signedTestJwt(env.JWT_SECRET, TEST_USER_ID);
      const me = await handleAuth(
        new Request('https://api.example.test/v1/me', { headers: { Authorization: `Bearer ${token}` } }),
        env,
        {} as ExecutionContext,
      );
      expect(me?.status).toBe(200);
      expect(await me!.json()).toMatchObject({
        plan: 'free',
        subscriptionStatus: 'active',
        billing: { portalAvailable: true },
      });

      const checkoutResponse = await billingResponse(handler, request('/v1/billing/checkout', { plan: 'plus' }), env);
      expect(checkoutResponse.status).toBe(409);
      expect(await json(checkoutResponse)).toMatchObject({
        error: { code: 'invalid_request', message: expect.stringContaining('billing management portal') },
      });

      const portalResponse = await billingResponse(handler, request('/v1/billing/portal'), env);
      expect(portalResponse.status).toBe(200);
      expect(await json(portalResponse)).toEqual({ url: 'https://billing.example.test/session' });
      expect(fixture.calls.portalParams).toEqual({
        customer: TEST_CUSTOMER_ID,
        return_url: 'https://app.example.test/billing',
      });
      expect(warning.mock.calls).toEqual([['stripe_unknown_price']]);
    } finally {
      warning.mockRestore();
      sqlite.close();
    }
  });

  it('keeps the current plan and applies the other fields when the retrieved Stripe price is unknown', async () => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore([makeRecord({
      stripeCustomerId: TEST_CUSTOMER_ID, plan: 'pro', status: 'active',
    })]);
    const handler = createBillingHandler(makeDependencies(store, fixture));
    fixture.setEvent(webhookEvent(
      'customer.subscription.updated',
      subscriptionObject(TEST_CUSTOMER_ID, 'past_due', 'price_unrecognized'),
      'evt_unknown_price',
      350,
    ));

    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const response = await billingResponse(handler, request('/v1/billing/webhook', 'unknown-price', { 'Stripe-Signature': 'ok' }));
      expect(response.status).toBe(200);
      expect(await store.current()).toMatchObject({
        plan: 'pro', status: 'past_due', currentPeriodEnd: '2027-01-15T08:00:00.000Z',
      });
      expect(warning.mock.calls).toEqual([['stripe_unknown_price']]);
    } finally {
      warning.mockRestore();
    }
  });

  it('returns an account to Free when its retrieved subscription is missing', async () => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore([makeRecord({
      stripeCustomerId: TEST_CUSTOMER_ID,
      plan: 'pro',
      status: 'active',
    })]);
    const handler = createBillingHandler(makeDependencies(store, fixture));
    fixture.setEvent(webhookEvent(
      'customer.subscription.deleted',
      { id: 'sub_missing', customer: TEST_CUSTOMER_ID },
      'evt_deleted_missing',
      351,
    ));

    const response = await billingResponse(handler, request('/v1/billing/webhook', 'missing', { 'Stripe-Signature': 'ok' }));

    expect(response.status).toBe(200);
    expect(await store.current()).toMatchObject({
      plan: 'free', status: 'active', currentPeriodEnd: null, stripeCustomerId: TEST_CUSTOMER_ID,
    });
    expect(store.stripeSubscriptionIds.get(TEST_USER_ID)).toBeNull();
  });

  it('retries non-missing retrieve failures instead of completing the event', async () => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore([makeRecord({ stripeCustomerId: TEST_CUSTOMER_ID })]);
    const handler = createBillingHandler(makeDependencies(store, fixture));
    const event = webhookEvent(
      'customer.subscription.updated',
      subscriptionObject(TEST_CUSTOMER_ID, 'past_due', 'price_plus', 1_800_000_000, 'sub_retry'),
      'evt_retrieve_retry',
      352,
    );
    fixture.setEvent(event);
    fixture.setRetrieveError('sub_retry', new Error('Stripe unavailable'));
    const failed = await billingResponse(handler, request('/v1/billing/webhook', 'retry-1', { 'Stripe-Signature': 'ok' }));
    expect(failed.status).toBe(500);
    expect(store.updates).toHaveLength(0);

    fixture.setEvent(event);
    fixture.setSubscription('sub_retry', subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_ultra', 1_893_456_000, 'sub_retry'));
    const retried = await billingResponse(handler, request('/v1/billing/webhook', 'retry-2', { 'Stripe-Signature': 'ok' }));
    expect(retried.status).toBe(200);
    expect(fixture.calls.retrievedSubscriptionIds).toEqual(['sub_retry', 'sub_retry']);
    expect(await store.current()).toMatchObject({ plan: 'ultra', status: 'active' });
  });

  it('retrieves the invoice subscription instead of trusting the event as final state', async () => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore([
      makeRecord({
        stripeCustomerId: TEST_CUSTOMER_ID,
        plan: 'ultra',
        status: 'active',
        currentPeriodEnd: '2030-01-01T00:00:00.000Z',
      }),
    ]);
    const handler = createBillingHandler(makeDependencies(store, fixture));
    fixture.setEvent(
      webhookEvent(
        'invoice.payment_failed',
        { customer: TEST_CUSTOMER_ID, subscription: 'sub_123' },
        'evt_invoice',
        400,
      ),
    );
    fixture.setSubscription('sub_123', subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_ultra', 1_893_456_000));

    const response = await billingResponse(
      handler,
      request('/v1/billing/webhook', 'invoice', { 'Stripe-Signature': 'ok' }),
    );

    expect(response.status).toBe(200);
    expect(await store.current()).toMatchObject({
      plan: 'ultra',
      status: 'active',
      currentPeriodEnd: '2030-01-01T00:00:00.000Z',
    });
    expect(fixture.calls.retrievedSubscriptionIds).toEqual(['sub_123']);
  });

  it('ignores invoice.payment_failed when it has no subscription id', async () => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore([makeRecord({ stripeCustomerId: TEST_CUSTOMER_ID, status: 'active' })]);
    const handler = createBillingHandler(makeDependencies(store, fixture));
    fixture.setEvent(webhookEvent('invoice.payment_failed', { customer: TEST_CUSTOMER_ID }, 'evt_no_sub', 401));

    const response = await billingResponse(handler, request('/v1/billing/webhook', 'invoice-no-sub', { 'Stripe-Signature': 'ok' }));

    expect(response.status).toBe(200);
    expect(await store.current()).toMatchObject({ status: 'active' });
    expect(fixture.calls.retrievedSubscriptionIds).toHaveLength(0);
    expect(store.updates).toHaveLength(0);
  });

  it('is idempotent for the same event id', async () => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore([makeRecord({ stripeCustomerId: TEST_CUSTOMER_ID })]);
    const handler = createBillingHandler(makeDependencies(store, fixture));
    const event = webhookEvent(
      'customer.subscription.created',
      subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
      'evt_once',
      500,
    );
    fixture.setEvent(event);
    const first = await billingResponse(handler, request('/v1/billing/webhook', 'same', { 'Stripe-Signature': 'ok' }));
    fixture.setEvent(event);
    const second = await billingResponse(handler, request('/v1/billing/webhook', 'same', { 'Stripe-Signature': 'ok' }));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(store.updates).toHaveLength(1);
  });

  it('applies the live Stripe state when an older event arrives after a newer event', async () => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore([makeRecord({ stripeCustomerId: TEST_CUSTOMER_ID })]);
    const handler = createBillingHandler(makeDependencies(store, fixture));
    fixture.setEvent(
      webhookEvent(
        'customer.subscription.updated',
        subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_pro'),
        'evt_newer',
        600,
      ),
    );
    await billingResponse(handler, request('/v1/billing/webhook', 'newer', { 'Stripe-Signature': 'ok' }));

    fixture.setEvent(
      webhookEvent(
        'customer.subscription.updated',
        subscriptionObject(TEST_CUSTOMER_ID, 'canceled', 'price_plus'),
        'evt_older',
        599,
      ),
    );
    fixture.setSubscription('sub_123', subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_pro'));
    const response = await billingResponse(handler, request('/v1/billing/webhook', 'older', { 'Stripe-Signature': 'ok' }));

    expect(response.status).toBe(200);
    expect(await store.current()).toMatchObject({ plan: 'pro', status: 'active' });
    expect(store.updates).toHaveLength(2);
  });

  it('returns 200 for unknown event types without changing state', async () => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore([makeRecord({ stripeCustomerId: TEST_CUSTOMER_ID })]);
    const handler = createBillingHandler(makeDependencies(store, fixture));
    fixture.setEvent(
      webhookEvent('customer.updated', { id: TEST_CUSTOMER_ID }, 'evt_unknown', 700),
    );

    const response = await billingResponse(
      handler,
      request('/v1/billing/webhook', 'unknown', { 'Stripe-Signature': 'ok' }),
    );

    expect(response.status).toBe(200);
    expect(store.updates).toHaveLength(0);
  });

  it('keeps the linked subscription inactive for an unknown Stripe status', async () => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore([makeRecord({ stripeCustomerId: TEST_CUSTOMER_ID })]);
    const handler = createBillingHandler(makeDependencies(store, fixture));
    fixture.setEvent(
      webhookEvent(
        'customer.subscription.updated',
        subscriptionObject(TEST_CUSTOMER_ID, 'future_status', 'price_ultra'),
        'evt_unknown_status',
        800,
      ),
    );

    const response = await billingResponse(
      handler,
      request('/v1/billing/webhook', 'unknown-status', { 'Stripe-Signature': 'ok' }),
    );

    expect(response.status).toBe(200);
    expect(await store.current()).toMatchObject({ plan: 'ultra', status: 'past_due' });
  });
});

describe('memory Stripe event serialization', () => {
  it('serializes state events per customer while allowing different customers', async () => {
    const store = createMemoryStripeEventStore();
    const first = await store.claim({
      id: 'evt_customer_1_a',
      eventCreated: 100,
      eventType: 'customer.subscription.created',
      customerId: 'cus_1',
    });
    const overlapping = await store.claim({
      id: 'evt_customer_1_b',
      eventCreated: 101,
      eventType: 'customer.subscription.updated',
      customerId: 'cus_1',
    });
    const differentCustomer = await store.claim({
      id: 'evt_customer_2_a',
      eventCreated: 100,
      eventType: 'customer.subscription.created',
      customerId: 'cus_2',
    });

    expect(first).toBe('claimed');
    expect(overlapping).toBe('in_progress');
    expect(differentCustomer).toBe('claimed');

    await store.complete('evt_customer_1_a', 1_700_000_000_000);
    expect(await store.claim({
      id: 'evt_customer_1_b',
      eventCreated: 101,
      eventType: 'customer.subscription.updated',
      customerId: 'cus_1',
    })).toBe('claimed');
  });

  it('recovers a stale customer lock', async () => {
    let now = 1_700_000_000_000;
    const store = createMemoryStripeEventStore({ now: () => now });
    expect(await store.claim({
      id: 'evt_stale_a',
      eventCreated: 100,
      eventType: 'customer.subscription.created',
      customerId: 'cus_stale',
    })).toBe('claimed');

    now += 5 * 60 * 1000 + 1;
    expect(await store.claim({
      id: 'evt_stale_b',
      eventCreated: 101,
      eventType: 'customer.subscription.updated',
      customerId: 'cus_stale',
    })).toBe('claimed');
  });

  it('fences an older event behind a newer event whose processing lock is stale', async () => {
    let now = 1_700_000_000_000;
    const store = createMemoryStripeEventStore({ now: () => now });
    expect(await store.claim({
      id: 'evt_newer_processing',
      eventCreated: 200,
      eventType: 'customer.subscription.updated',
      customerId: 'cus_fenced',
    })).toBe('claimed');

    now += 5 * 60 * 1000 + 1;
    expect(await store.claim({
      id: 'evt_older_than_processing',
      eventCreated: 199,
      eventType: 'customer.subscription.updated',
      customerId: 'cus_fenced',
    })).toBe('stale');
  });

  it('keeps a released newer event as a fence and allows it to be reclaimed', async () => {
    let now = 1_700_000_000_000;
    const store = createMemoryStripeEventStore({ now: () => now });
    const newer = {
      id: 'evt_newer_failed',
      eventCreated: 300,
      eventType: 'customer.subscription.updated',
      customerId: 'cus_failed_fence',
    };
    expect(await store.claim(newer)).toBe('claimed');
    await store.release(newer.id);

    now += 5 * 60 * 1000 + 1;
    expect(await store.claim({
      id: 'evt_older_than_failed',
      eventCreated: 299,
      eventType: 'customer.subscription.updated',
      customerId: 'cus_failed_fence',
    })).toBe('stale');
    await store.complete('evt_older_than_failed', now);

    expect(await store.claim(newer)).toBe('claimed');
    await store.complete(newer.id, now);
    expect(await store.claim(newer)).toBe('processed');
  });

  it('returns a lock-rejected reclaimed event to retryable failed state', async () => {
    let now = 1_700_000_000_000;
    const store = createMemoryStripeEventStore({ now: () => now });
    const older = {
      id: 'evt_retry_older',
      eventCreated: 100,
      eventType: 'customer.subscription.updated',
      customerId: 'cus_retry_lock',
    };
    const newer = {
      id: 'evt_lock_holder',
      eventCreated: 200,
      eventType: 'customer.subscription.updated',
      customerId: 'cus_retry_lock',
    };

    expect(await store.claim(older)).toBe('claimed');
    await store.release(older.id);
    expect(await store.claim(newer)).toBe('claimed');

    expect(await store.claim(older)).toBe('in_progress');
    await store.complete(newer.id, now);

    now += 1_000;
    expect(await store.claim(older)).toBe('stale');
  });
});
