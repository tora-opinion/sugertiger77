import { describe, expect, it } from 'vitest';
import type Stripe from 'stripe';
import type { SubscriptionRecord, SubscriptionStore } from 'r2-vault-contracts';
import type { Env } from '../../src/env.js';
import {
  createBillingHandler,
  createMemoryStripeEventStore,
  type BillingClock,
  type BillingDependencies,
  type StripeLikeClient,
} from '../../src/billing/index.js';

const TEST_USER_ID = 'user-1';
const TEST_CUSTOMER_ID = 'cus_123';
const TEST_CRYPTO_PROVIDER = {} as Stripe.CryptoProvider;

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: {} as D1Database,
    BUCKET: {} as R2Bucket,
    JWT_SECRET: 'jwt-test-only',
    R2_ACCESS_KEY_ID: 'r2-key-test-only',
    R2_SECRET_ACCESS_KEY: 'r2-secret-test-only',
    STRIPE_SECRET_KEY: 'sk_test_only',
    STRIPE_WEBHOOK_SECRET: 'whsec_test_only',
    ANTHROPIC_API_KEY: 'anthropic-test-only',
    R2_ACCOUNT_ID: 'account-test-only',
    R2_BUCKET_NAME: 'bucket-test-only',
    APP_URL: 'https://app.example.test/',
    LLM_MODEL: 'model-test-only',
    LLM_MONTHLY_CALL_LIMIT: '10',
    STRIPE_PRICE_BASIC: 'price_basic',
    STRIPE_PRICE_PLUS: 'price_plus',
    STRIPE_PRICE_PRO: 'price_pro',
    ...overrides,
  };
}

function makeRecord(
  patch: Partial<SubscriptionRecord> = {},
): SubscriptionRecord {
  return {
    userId: TEST_USER_ID,
    plan: null,
    status: 'none',
    stripeCustomerId: null,
    currentPeriodEnd: null,
    ...patch,
  };
}

class MemorySubscriptionStore implements SubscriptionStore {
  private readonly records = new Map<string, SubscriptionRecord>();
  readonly updates: Array<{
    userId: string;
    patch: Partial<Omit<SubscriptionRecord, 'userId'>>;
  }> = [];

  constructor(records: SubscriptionRecord[] = [makeRecord()]) {
    for (const record of records) this.records.set(record.userId, { ...record });
  }

  async get(userId: string): Promise<SubscriptionRecord | null> {
    const record = this.records.get(userId);
    return record ? { ...record } : null;
  }

  async findByStripeCustomerId(customerId: string): Promise<SubscriptionRecord | null> {
    for (const record of this.records.values()) {
      if (record.stripeCustomerId === customerId) return { ...record };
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
}

function makeStripeFixture(): {
  stripe: StripeLikeClient;
  calls: StripeCalls;
  setEvent: (event: Stripe.Event) => void;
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
  };
  let event: Stripe.Event | null = null;
  let reject = false;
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
          return { url: 'https://checkout.example.test/session' } as Stripe.Checkout.Session;
        },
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
  store: MemorySubscriptionStore,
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

function webhookEvent(
  type: string,
  object: Record<string, unknown>,
  id: string,
  created: number,
): Stripe.Event {
  return {
    id,
    object: 'event',
    api_version: '2025-01-27.acacia',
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
): Record<string, unknown> {
  return {
    customer,
    status,
    items: {
      data: [{ price: { id: price }, current_period_end: currentPeriodEnd }],
    },
  };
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

describe('billing checkout and portal', () => {
  it('creates a customer and checkout session with the required parameters', async () => {
    const store = new MemorySubscriptionStore();
    const fixture = makeStripeFixture();
    const handler = createBillingHandler(makeDependencies(store, fixture));

    const response = await billingResponse(handler, request('/v1/billing/checkout', { plan: 'plus', ignored: true }));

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
      line_items: [{ price: 'price_plus', quantity: 1 }],
      customer: 'cus_new',
      client_reference_id: TEST_USER_ID,
      metadata: { userId: TEST_USER_ID, plan: 'plus' },
      subscription_data: { metadata: { userId: TEST_USER_ID, plan: 'plus' } },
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

    const response = await billingResponse(handler, request('/v1/billing/checkout', { plan: 'basic' }));

    expect(response.status).toBe(200);
    expect(fixture.calls.customerParams).toBeNull();
    expect(fixture.calls.checkoutParams).toMatchObject({
      customer: 'cus_existing',
      line_items: [{ price: 'price_basic', quantity: 1 }],
    });
    expect(store.updates).toHaveLength(0);
  });

  it('rejects unauthorized and malformed checkout requests', async () => {
    const fixture = makeStripeFixture();
    const unauthorized = createBillingHandler(
      makeDependencies(new MemorySubscriptionStore(), fixture, false),
    );
    const unauthorizedResponse = await billingResponse(
      unauthorized,
      request('/v1/billing/checkout', { plan: 'basic' }),
    );
    expect(unauthorizedResponse.status).toBe(401);
    expect(await json(unauthorizedResponse)).toMatchObject({ error: { code: 'unauthorized' } });

    const store = new MemorySubscriptionStore();
    const handler = createBillingHandler(makeDependencies(store, fixture));
    for (const body of [{}, { plan: 'enterprise' }, '{not-json']) {
      const response = await billingResponse(handler, request('/v1/billing/checkout', body));
      expect(response.status).toBe(400);
      expect(await json(response)).toMatchObject({ error: { code: 'invalid_request' } });
    }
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

describe('billing webhook', () => {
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
          metadata: { userId: TEST_USER_ID, plan: 'pro' },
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
          ...subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_basic'),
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
    expect(await store.current()).toMatchObject({ status: 'active', plan: 'basic' });
  });

  it('uses subscription metadata as a fallback user match and persists the customer id', async () => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore();
    const handler = createBillingHandler(makeDependencies(store, fixture));
    fixture.setEvent(
      webhookEvent(
        'customer.subscription.created',
        {
          ...subscriptionObject('cus_from_metadata', 'active', 'price_plus'),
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
      plan: 'plus',
      status: 'active',
    });
    expect(store.updates).toEqual([
      {
        userId: TEST_USER_ID,
        patch: {
          stripeCustomerId: 'cus_from_metadata',
          plan: 'plus',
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
        subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_basic'),
        'evt_created',
        100,
      ),
    );
    expect((await billingResponse(handler, request('/v1/billing/webhook', 'created', { 'Stripe-Signature': 'ok' }))).status).toBe(200);
    expect(await store.current()).toMatchObject({
      plan: 'basic',
      status: 'active',
      currentPeriodEnd: '2027-01-15T08:00:00.000Z',
    });

    fixture.setEvent(
      webhookEvent(
        'customer.subscription.updated',
        subscriptionObject(TEST_CUSTOMER_ID, 'past_due', 'price_plus', 1_810_000_000),
        'evt_updated',
        200,
      ),
    );
    expect((await billingResponse(handler, request('/v1/billing/webhook', 'updated', { 'Stripe-Signature': 'ok' }))).status).toBe(200);
    expect(await store.current()).toMatchObject({ plan: 'plus', status: 'past_due' });

    fixture.setEvent(
      webhookEvent(
        'customer.subscription.deleted',
        { customer: { id: TEST_CUSTOMER_ID } },
        'evt_deleted',
        300,
      ),
    );
    expect((await billingResponse(handler, request('/v1/billing/webhook', 'deleted', { 'Stripe-Signature': 'ok' }))).status).toBe(200);
    expect(await store.current()).toMatchObject({ plan: null, status: 'canceled', currentPeriodEnd: null });
    expect(store.updates.map((item) => item.patch)).toEqual([
      { plan: 'basic', status: 'active', currentPeriodEnd: '2027-01-15T08:00:00.000Z' },
      { plan: 'plus', status: 'past_due', currentPeriodEnd: '2027-05-11T01:46:40.000Z' },
      { plan: null, status: 'canceled', currentPeriodEnd: null },
    ]);
  });

  it('sets invoice.payment_failed to past_due while preserving plan and period', async () => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore([
      makeRecord({
        stripeCustomerId: TEST_CUSTOMER_ID,
        plan: 'pro',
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

    const response = await billingResponse(
      handler,
      request('/v1/billing/webhook', 'invoice', { 'Stripe-Signature': 'ok' }),
    );

    expect(response.status).toBe(200);
    expect(await store.current()).toMatchObject({
      plan: 'pro',
      status: 'past_due',
      currentPeriodEnd: '2030-01-01T00:00:00.000Z',
    });
  });

  it('is idempotent for the same event id', async () => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore([makeRecord({ stripeCustomerId: TEST_CUSTOMER_ID })]);
    const handler = createBillingHandler(makeDependencies(store, fixture));
    const event = webhookEvent(
      'customer.subscription.created',
      subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_basic'),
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

  it('ignores an older event for the same customer after a newer event', async () => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore([makeRecord({ stripeCustomerId: TEST_CUSTOMER_ID })]);
    const handler = createBillingHandler(makeDependencies(store, fixture));
    fixture.setEvent(
      webhookEvent(
        'customer.subscription.updated',
        subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_plus'),
        'evt_newer',
        600,
      ),
    );
    await billingResponse(handler, request('/v1/billing/webhook', 'newer', { 'Stripe-Signature': 'ok' }));

    fixture.setEvent(
      webhookEvent(
        'customer.subscription.updated',
        subscriptionObject(TEST_CUSTOMER_ID, 'canceled', 'price_basic'),
        'evt_older',
        599,
      ),
    );
    const response = await billingResponse(handler, request('/v1/billing/webhook', 'older', { 'Stripe-Signature': 'ok' }));

    expect(response.status).toBe(200);
    expect(await store.current()).toMatchObject({ plan: 'plus', status: 'active' });
    expect(store.updates).toHaveLength(1);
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

  it('fails safe to canceled for an unknown Stripe subscription status', async () => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore([makeRecord({ stripeCustomerId: TEST_CUSTOMER_ID })]);
    const handler = createBillingHandler(makeDependencies(store, fixture));
    fixture.setEvent(
      webhookEvent(
        'customer.subscription.updated',
        subscriptionObject(TEST_CUSTOMER_ID, 'future_status', 'price_pro'),
        'evt_unknown_status',
        800,
      ),
    );

    const response = await billingResponse(
      handler,
      request('/v1/billing/webhook', 'unknown-status', { 'Stripe-Signature': 'ok' }),
    );

    expect(response.status).toBe(200);
    expect(await store.current()).toMatchObject({ plan: 'pro', status: 'canceled' });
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
