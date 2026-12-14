import { afterEach, expect, it, vi } from 'vitest';
import { AI_ADDON_MONTHLY_BUDGET_MICROUSD } from 'r2-vault-contracts';
import { createSubscriptionStore } from '../../src/auth/index.js';
import { estimateMaximumRequestCostMicroUsd } from '../../src/llm/index.js';
import { bearer } from '../storage/helpers.js';
import { apiJson, makeRouterHarness, registerAndLogin } from './helpers.js';

const llmRequest = { items: [{ ext: '.zxq', size: 24, parentDir: '~/Projects' }] };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('routes authenticated AI requests and serializes even a no-op retry against Stripe state', async () => {
  const harness = makeRouterHarness();
  const { userId, token } = await registerAndLogin(harness, 'addon-retry@e2e.invalid');
  const route = '/v1/billing/ai-addon';
  const retry = () => apiJson(harness, token, route, { enabled: true });
  const outbound = vi.fn(async () => { throw new Error('unexpected external request'); });
  vi.stubGlobal('fetch', outbound);
  expect((await harness.routerFetch(`https://api.example.test${route}`, { method: 'POST' })).status).toBe(401);
  expect((await retry()).status).toBe(403);
  harness.env.STRIPE_PRICE_AI = 'price-ai';
  await createSubscriptionStore(harness.env).applyStripeSubscription(userId, 'sub_paid', {
    plan: 'plus', status: 'active', stripeCustomerId: 'cus_paid', aiAddon: true, currentPeriodEnd: null,
  }, null);
  // Even though the local flag already says enabled, the no-op path must confirm the
  // latest Stripe subscription. Without network access to Stripe it cannot silently succeed.
  const response = await retry();
  expect(response.status).not.toBe(200);
  expect(outbound).toHaveBeenCalled();
});

it('keeps profile and AI access in sync while upload access only requires a usable subscription', async () => {
  const harness = makeRouterHarness();
  const { userId, token } = await registerAndLogin(harness, 'plan-state@e2e.invalid');
  const store = createSubscriptionStore(harness.env);
  const upstream = vi.fn(async () => Response.json({
    status: 'completed',
    output: [{ type: 'message', content: [{
      type: 'output_text', text: JSON.stringify({ results: [{ index: 0, verdict: 'keep', confidence: 0.8 }] }),
    }] }],
  }));
  vi.stubGlobal('fetch', upstream);

  const profile = () => harness.routerFetch('https://api.example.test/v1/me', { headers: bearer(token) });
  const classify = () => apiJson(harness, token, '/v1/llm/classify', llmRequest);
  const reserveUpload = (objectKey: string) => apiJson(harness, token, '/v1/storage/upload-urls', {
    objects: [{ objectKey, size: 4 }],
  });

  const freeProfile = await profile();
  expect(freeProfile.status).toBe(200);
  expect(await freeProfile.json()).toMatchObject({
    plan: 'free', subscriptionStatus: 'active',
    limits: { monthlySyncLimit: 1, syncsUsedThisMonth: 0, aiAddon: false, llmEnabled: false },
  });
  expect((await reserveUpload('free-data.enc')).status).toBe(200);
  const free = await classify();
  expect(free.status).toBe(403);
  expect(await free.json()).toMatchObject({ error: { code: 'plan_not_allowed' } });
  expect(upstream).toHaveBeenCalledTimes(0);
  expect(harness.db.llmUsage.size).toBe(0);

  await store.update(userId, { plan: 'pro', status: 'active' });
  expect(await (await profile()).json()).toMatchObject({
    plan: 'pro', subscriptionStatus: 'active', limits: { monthlySyncLimit: null, aiAddon: false, llmEnabled: false },
  });
  expect((await reserveUpload('paid-data.enc')).status).toBe(200);
  expect((await classify()).status).toBe(403);
  expect(upstream).not.toHaveBeenCalled();
  expect(harness.db.llmUsage.size).toBe(0);

  await store.update(userId, { aiAddon: true });
  // The add-on flag alone is not enough: the budget only exists inside a paid-up billing period.
  const futurePeriodEnd = '2099-01-15T00:00:00.000Z';
  const budgetedUser = harness.db.users.get(userId)!;
  budgetedUser.current_period_end = futurePeriodEnd;
  budgetedUser.ai_budget_period_end = futurePeriodEnd;
  budgetedUser.ai_budget_granted_microusd = AI_ADDON_MONTHLY_BUDGET_MICROUSD;
  expect(await (await profile()).json()).toMatchObject({ limits: { aiAddon: true, llmEnabled: true } });
  expect((await classify()).status).toBe(200);
  expect(upstream).toHaveBeenCalledTimes(1);

  await store.update(userId, { aiAddon: false });
  expect(await (await profile()).json()).toMatchObject({ limits: { aiAddon: false, llmEnabled: false } });
  expect((await classify()).status).toBe(403);
  expect(upstream).toHaveBeenCalledTimes(1);

  await store.update(userId, { status: 'canceled' });
  expect(await (await profile()).json()).toMatchObject({ plan: 'pro', subscriptionStatus: 'canceled' });
  const canceled = await classify();
  expect(canceled.status).toBe(402);
  expect(await canceled.json()).toMatchObject({ error: { code: 'subscription_inactive' } });
  const blockedUpload = await reserveUpload('canceled-data.enc');
  expect(blockedUpload.status).toBe(402);
  expect(await blockedUpload.json()).toMatchObject({ error: { code: 'subscription_inactive' } });
  expect(upstream).toHaveBeenCalledTimes(1);
});

it('disables classification without an OpenAI key even for active Ultra accounts with the add-on', async () => {
  const harness = makeRouterHarness();
  harness.env.OPENAI_API_KEY = '';
  const { userId, token } = await registerAndLogin(harness, 'local-ultra@e2e.invalid');
  await createSubscriptionStore(harness.env).update(userId, { plan: 'ultra', status: 'active', aiAddon: true });
  const upstream = vi.fn();
  vi.stubGlobal('fetch', upstream);

  const profile = await harness.routerFetch('https://api.example.test/v1/me', { headers: bearer(token) });
  expect(await profile.json()).toMatchObject({ plan: 'ultra', limits: { aiAddon: true, llmEnabled: false } });
  const response = await apiJson(harness, token, '/v1/llm/classify', llmRequest);
  expect(response.status).toBe(503);
  expect(upstream).not.toHaveBeenCalled();
});

it.each(['plus', 'pro', 'ultra'] as const)('admits one of two concurrent %s requests when only one estimate fits the AI add-on budget', async (plan) => {
  const budget = AI_ADDON_MONTHLY_BUDGET_MICROUSD;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-15T01:02:03Z'));
  const harness = makeRouterHarness();
  const { userId, token } = await registerAndLogin(harness, 'llm-budget@e2e.invalid');
  await createSubscriptionStore(harness.env).update(userId, { plan, status: 'active', aiAddon: true });
  // Usage is keyed by the Stripe billing period end, and the granted budget caps it.
  const month = '2027-01-15T00:00:00.000Z';
  const budgetedUser = harness.db.users.get(userId)!;
  budgetedUser.current_period_end = month;
  budgetedUser.ai_budget_period_end = month;
  budgetedUser.ai_budget_granted_microusd = budget;
  const classify = () => apiJson(harness, token, '/v1/llm/classify', llmRequest);
  let upstreamBody = '';
  const upstream = vi.fn<typeof fetch>(async (input, init) => {
    upstreamBody = await new Request(input, init).text();
    return Response.json({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: '{"results":[]}' }] }],
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
    });
  });
  vi.stubGlobal('fetch', upstream);

  expect((await classify()).status).toBe(200);
  expect(upstream).toHaveBeenCalledTimes(1);
  const reservation = estimateMaximumRequestCostMicroUsd(upstreamBody);
  const key = `${userId}\0${month}`;
  const usage = harness.db.llmUsage.get(key)!;
  expect(usage).toMatchObject({ monthly_cost_microusd: 2, minute_count: 1 });
  harness.db.llmUsage.set(key, { ...usage, monthly_cost_microusd: budget - reservation });

  const responses = await Promise.all([classify(), classify()]);
  expect(responses.map(({ status }) => status).sort()).toEqual([200, 429]);
  expect(await responses.find(({ status }) => status === 429)!.json()).toMatchObject({
    error: { code: 'llm_budget_exceeded' },
  });
  expect(upstream).toHaveBeenCalledTimes(2);
  expect(harness.db.llmUsage.get(key)).toMatchObject({
    monthly_cost_microusd: budget - reservation + 2,
    minute_count: 2,
  });
});
