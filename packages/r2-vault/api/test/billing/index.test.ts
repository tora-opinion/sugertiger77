import { describe, expect, it, vi } from 'vitest';
import { FakeD1 } from '../auth/helpers.js';
import type Stripe from 'stripe';
import type { SubscriptionRecord, SubscriptionStore } from 'r2-vault-contracts';
import type { Env } from '../../src/env.js';
import {
  cancelStripeSubscriptionsForAccount,
  createBillingHandler,
  createMemoryStripeEventStore,
  type BillingClock,
  type BillingDependencies,
  type StripeLikeClient,
} from '../../src/billing/index.js';

const TEST_USER_ID = 'user-1';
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

function makeEnv(overrides: Partial<Env> = {}): Env {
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
    LLM_MODEL: 'model-test-only',
    LLM_MONTHLY_CALL_LIMIT: '10',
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
    status: 'none',
    stripeCustomerId: null,
    currentPeriodEnd: null,
    ...patch,
  };
}

class MemorySubscriptionStore implements SubscriptionStore {
  private readonly records = new Map<string, SubscriptionRecord>();
  readonly stripeSubscriptionIds = new Map<string, string | null>();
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

  async updateStripeSubscriptionId(userId: string, subscriptionId: string | null): Promise<void> {
    this.stripeSubscriptionIds.set(userId, subscriptionId);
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
  id = 'sub_123',
): Record<string, unknown> {
  return {
    id,
    customer,
    status,
    current_period_end: currentPeriodEnd,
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

function makeDeletionEnv(customerId: string, subscriptionId: string | null): Env {
  return makeEnv({ DB: billingStateDb('2026-12-01T00:00:00.000Z', customerId, subscriptionId).binding });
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
      expect(listCalls).toBe(0);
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
      expect(listCalls).toBe(1);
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
    for (const body of [{}, { plan: 'enterprise' }, { plan: 'free' }, { plan: 'basic' }, '{not-json']) {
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
    expect(await store.current()).toMatchObject({ plan: 'pro', status: 'canceled', currentPeriodEnd: '2027-05-11T01:46:40.000Z' });
    expect(store.updates.map((item) => item.patch)).toEqual([
      { plan: 'plus', status: 'active', currentPeriodEnd: '2027-01-15T08:00:00.000Z', stripeCustomerId: TEST_CUSTOMER_ID },
      { plan: 'pro', status: 'past_due', currentPeriodEnd: '2027-05-11T01:46:40.000Z', stripeCustomerId: TEST_CUSTOMER_ID },
      { plan: 'pro', status: 'canceled', currentPeriodEnd: '2027-05-11T01:46:40.000Z', stripeCustomerId: TEST_CUSTOMER_ID },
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

  it('stores a null plan when the retrieved Stripe price is unknown', async () => {
    const fixture = makeStripeFixture();
    const store = new MemorySubscriptionStore([makeRecord({ stripeCustomerId: TEST_CUSTOMER_ID })]);
    const handler = createBillingHandler(makeDependencies(store, fixture));
    fixture.setEvent(webhookEvent(
      'customer.subscription.updated',
      subscriptionObject(TEST_CUSTOMER_ID, 'active', 'price_unrecognized'),
      'evt_unknown_price',
      350,
    ));

    const response = await billingResponse(handler, request('/v1/billing/webhook', 'unknown-price', { 'Stripe-Signature': 'ok' }));

    expect(response.status).toBe(200);
    expect(await store.current()).toMatchObject({ plan: null, status: 'active' });
  });

  it('maps a missing retrieved subscription to canceled', async () => {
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
    expect(await store.current()).toMatchObject({ plan: null, status: 'canceled', currentPeriodEnd: null });
    expect(store.stripeSubscriptionIds.get(TEST_USER_ID)).toBe('sub_missing');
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

  it('ignores an older event for the same customer after a newer event', async () => {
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
    const response = await billingResponse(handler, request('/v1/billing/webhook', 'older', { 'Stripe-Signature': 'ok' }));

    expect(response.status).toBe(200);
    expect(await store.current()).toMatchObject({ plan: 'pro', status: 'active' });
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
    expect(await store.current()).toMatchObject({ plan: 'ultra', status: 'canceled' });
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
