import test from 'node:test'
import assert from 'node:assert/strict'

import { BssError } from '../bss.mjs'
import { BailianBillingPlugin, _internal } from '../index.mjs'

const FIXED_NOW = Date.parse('2026-12-20T12:00:00Z')
const API_KEY = 'sk-unit-test-bailian-key'
const AK = 'LTAI_TEST_ACCESS_KEY_1234'
const SECRET = 'TEST_SECRET_VALUE_123456'

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const balanceBody = {
  Code: '200',
  Success: true,
  Data: {
    AvailableAmount: '1,234.50',
    AvailableCashAmount: '234.50',
    CreditAmount: '0.00',
    Currency: 'CNY',
  },
}

const couponsBody = {
  Code: 'Success',
  Success: true,
  Data: {
    CashCoupon: [
      {
        Balance: '200.00',
        Status: 'Available',
        EffectiveTime: '2026-12-01T00:00:00Z',
        ExpiryTime: '2026-12-31T23:59:59Z',
      },
      {
        Balance: '63.68',
        Status: 'Available',
        EffectiveTime: '2026-12-01T00:00:00Z',
        ExpiryTime: '2026-12-25T00:00:00Z',
      },
    ],
  },
}

const modelsBody = {
  object: 'list',
  data: [
    { id: 'qwen-plus', display_name: 'Qwen Plus', created: 1_765_000_000 },
    { id: 'qwen3-vl-plus', created: 1_765_000_000 },
    { id: 'text-embedding-v4' },
  ],
  first_id: 'qwen-plus',
  last_id: 'text-embedding-v4',
  has_more: false,
}

const makeFetch = (options = {}) => {
  const calls = []
  const fetchImpl = async (url) => {
    const parsed = new URL(String(url))
    const action = parsed.searchParams.get('Action') || (parsed.pathname.endsWith('/models') ? 'models' : 'other')
    calls.push({ url: String(url), action })
    if (action === 'models') {
      if (options.modelsStatus) return jsonResponse({ error: 'models' }, options.modelsStatus)
      return jsonResponse(modelsBody)
    }
    if (action === 'QueryAccountBalance') {
      if (options.balanceStatus) return jsonResponse({ Code: 'Error', Message: 'balance' }, options.balanceStatus)
      return jsonResponse(balanceBody)
    }
    if (action === 'QueryCashCoupons') {
      if (options.couponsStatus) return jsonResponse({ Code: 'Error', Message: 'coupons' }, options.couponsStatus)
      return jsonResponse(couponsBody)
    }
    throw new Error('unexpected URL ' + url)
  }
  return { calls, fetchImpl }
}

const deps = (fetchImpl, overrides = {}) => ({
  fetchImpl,
  now: () => FIXED_NOW,
  timeoutMs: 1000,
  retryDelayMs: 0,
  cacheTtlMs: 60_000,
  ...overrides,
})

test('formatMoney supports CNY, USD, JPY, and unknown currencies', () => {
  assert.deepEqual(_internal.formatMoney(1234.5, 'CNY'), {
    balance: 1234.5,
    text: '¥1,234.50',
    unit: 'CNY',
  })
  assert.equal(_internal.formatMoney(12, 'USD').text, '$12.00')
  assert.equal(_internal.formatMoney(1200, 'JPY').text, 'JP¥1,200')
  assert.equal(_internal.formatMoney(3.5, 'HKD').text, '3.50 HKD')
})

test('maskAccessKeyId and scrub never expose an AccessKey, Secret, or API Key', () => {
  assert.equal(_internal.maskAccessKeyId(AK), 'LTAI****1234')
  const raw = `failed ${SECRET} ${API_KEY} AccessKeyId=${AK}&Signature=abc`
  const scrubbed = _internal.scrub(raw, [SECRET, API_KEY, AK])
  assert.equal(scrubbed.includes(SECRET), false)
  assert.equal(scrubbed.includes(API_KEY), false)
  assert.equal(scrubbed.includes(AK), false)
  assert.match(scrubbed, /\[redacted\]/)
})

test('buildUsage maps available amount, cash balance, and coupons to aside windows', () => {
  const usage = _internal.buildUsage({
    balance: { available: 1234.5, cash: 234.5, currency: 'CNY' },
    coupons: [
      {
        amount: 200,
        status: 'Available',
        effective: FIXED_NOW - 1,
        expiry: Date.parse('2026-12-31T23:59:59Z'),
      },
      {
        amount: 63.68,
        status: 'Available',
        effective: FIXED_NOW - 1,
        expiry: Date.parse('2026-12-25T00:00:00Z'),
      },
    ],
    user: 'LTAI****1234',
    now: FIXED_NOW,
  })
  assert.equal(usage.plan, 'Alibaba Cloud · Pay-As-You-Go')
  assert.equal(usage.user, 'LTAI****1234')
  assert.equal(usage.signIn, 'kept')
  assert.equal(usage.windows.length, 3)
  assert.equal(usage.windows[0].name, '可用额度')
  assert.equal(usage.windows[0].balance, 1234.5)
  assert.equal(usage.windows[0].balanceText, '¥1,234.50')
  assert.equal(usage.windows[1].name, '现金余额')
  assert.equal(usage.windows[1].balance, 234.5)
  assert.equal(usage.windows[2].name, '有效代金券')
  assert.equal(usage.windows[2].balance, 263.68)
  assert.equal(usage.windows[2].runsOutAt, '2026-12-25T00:00:00.000Z')
  assert.equal(usage.windows[2].runsOut, 63.68)
  assert.ok(usage.windows.every((window) => window.aside === true))
})

test('buildUsage shows a coupon error row while keeping balance rows', () => {
  const error = new BssError('no permission', { kind: 'permission', bssCode: 'NotAuthorized' })
  const usage = _internal.buildUsage({
    balance: { available: 10, cash: 10, currency: 'CNY' },
    coupons: null,
    couponError: error,
    now: FIXED_NOW,
  })
  assert.equal(usage.windows.length, 3)
  assert.equal(usage.windows[2].name, '有效代金券')
  assert.match(usage.windows[2].display, /读取失败/)
})

test('normalizeEndpoints accept https and reject unsafe or malformed URLs', () => {
  assert.equal(_internal.normalizeEndpoint('https://business.aliyuncs.com'), 'https://business.aliyuncs.com/')
  assert.throws(() => _internal.normalizeEndpoint('http://business.aliyuncs.com'))
  assert.throws(() => _internal.normalizeEndpoint('not a url'))
  assert.throws(() => _internal.normalizeEndpoint('https://user@example.com/'))
  assert.equal(
    _internal.normalizeBaseURL('https://dashscope.aliyuncs.com/compatible-mode/v1/'),
    'https://dashscope.aliyuncs.com/compatible-mode/v1',
  )
})

test('plugin exposes two login methods and configures a complete provider', async () => {
  const hooks = await BailianBillingPlugin(
    {},
    { baseURL: 'https://cn-beijing.maas.qianwenaiapi.com/compatible-mode/v1' },
  )
  const cfg = {
    provider: {
      bailian: { api: 'https://keep.example/v1', models: { keep: { id: 'keep' } } },
      'bailian-billing': {
        name: 'Bailian Billing',
        api: 'https://cn-beijing.maas.qianwenaiapi.com/compatible-mode/v1',
        models: { qwen: { id: 'qwen' } },
      },
    },
  }
  await hooks.config(cfg)
  assert.equal(cfg.provider.bailian.api, 'https://keep.example/v1')
  assert.deepEqual(cfg.provider.bailian.models, { keep: { id: 'keep' } })
  assert.deepEqual(cfg.provider['bailian-billing'], {
    name: 'Bailian Complete',
    api: 'https://cn-beijing.maas.qianwenaiapi.com/compatible-mode/v1',
    npm: '@ai-sdk/openai-compatible',
    billing: 'payg',
    models: { qwen: { id: 'qwen' } },
  })
  assert.equal(hooks.auth.provider, 'bailian-billing')
  assert.equal(hooks.provider.id, 'bailian-billing')
  assert.equal(hooks.auth.methods.length, 2)
  assert.deepEqual(
    hooks.auth.methods[0].prompts.map((prompt) => prompt.key),
    ['apiKey', 'accessKeyId', 'accessKeySecret'],
  )
  assert.equal(hooks.auth.methods[0].prompts[0].type, 'password')
  assert.equal(hooks.auth.methods[0].prompts[2].type, 'password')
  assert.deepEqual(
    hooks.auth.methods[1].prompts.map((prompt) => prompt.key),
    ['apiKey'],
  )
})

test('config preserves a user-selected provider name and custom API URL', async () => {
  const cfg = {
    provider: {
      'bailian-billing': {
        name: 'My Bailian',
        api: 'https://custom.example/v1',
        npm: 'custom-npm',
        models: { custom: {} },
      },
    },
  }
  await _internal.makeConfig({ baseURL: 'https://ignored.example/v1' })(cfg)
  assert.equal(cfg.provider['bailian-billing'].name, 'My Bailian')
  assert.equal(cfg.provider['bailian-billing'].api, 'https://custom.example/v1')
  assert.equal(cfg.provider['bailian-billing'].npm, 'custom-npm')
  assert.deepEqual(cfg.provider['bailian-billing'].models, { custom: {} })
})

test('full authorize validates Bailian models and both BSS endpoints', async () => {
  const { calls, fetchImpl } = makeFetch()
  const result = await _internal.authorize(
    { apiKey: API_KEY, accessKeyId: AK, accessKeySecret: SECRET },
    {},
    deps(fetchImpl),
    { billing: true },
  )
  assert.equal(result.type, 'success')
  assert.equal(result.key, API_KEY)
  assert.equal(result.apiKey, API_KEY)
  assert.equal(result.accountId, AK)
  assert.deepEqual(result.metadata, {
    mode: 'full',
    accessKeyId: AK,
    accessKeySecret: SECRET,
    baseURL: _internal.DEFAULT_BASE_URL,
    endpoint: 'https://business.aliyuncs.com/',
  })
  assert.deepEqual(calls.map((call) => call.action).sort(), ['QueryAccountBalance', 'QueryCashCoupons', 'models'])
})

test('model-only authorize skips BSS and saves the API Key', async () => {
  const { calls, fetchImpl } = makeFetch()
  const result = await _internal.authorize(
    { apiKey: API_KEY },
    {},
    deps(fetchImpl),
    { billing: false },
  )
  assert.equal(result.type, 'success')
  assert.equal(result.key, API_KEY)
  assert.deepEqual(result.metadata, { mode: 'model', baseURL: _internal.DEFAULT_BASE_URL })
  assert.deepEqual(calls.map((call) => call.action), ['models'])
})

test('full authorize requires RAM credentials before making requests', async () => {
  const { calls, fetchImpl } = makeFetch()
  const result = await _internal.authorize(
    { apiKey: API_KEY },
    {},
    deps(fetchImpl),
    { billing: true },
  )
  assert.equal(result.type, 'failed')
  assert.match(result.error, /AccessKey ID/)
  assert.equal(calls.length, 0)
  assert.equal(result.error.includes(API_KEY), false)
})

test('authorize reports API Key, BSS permission, and BSS auth failures safely', async () => {
  const rejected = makeFetch({ modelsStatus: 401 })
  const keyFailure = await _internal.authorize(
    { apiKey: API_KEY, accessKeyId: AK, accessKeySecret: SECRET },
    {},
    deps(rejected.fetchImpl),
    { billing: true },
  )
  assert.equal(keyFailure.type, 'failed')
  assert.match(keyFailure.error, /API Key/)
  assert.equal(keyFailure.error.includes(API_KEY), false)
  assert.equal(keyFailure.error.includes(SECRET), false)
  assert.equal(keyFailure.error.includes(AK), false)

  const denied = makeFetch({ couponsStatus: 403 })
  const couponFailure = await _internal.authorize(
    { apiKey: API_KEY, accessKeyId: AK, accessKeySecret: SECRET },
    {},
    deps(denied.fetchImpl),
    { billing: true },
  )
  assert.equal(couponFailure.type, 'failed')
  assert.match(couponFailure.error, /bss:DescribeCoupons/)
  assert.equal(couponFailure.error.includes(API_KEY), false)
  assert.equal(couponFailure.error.includes(SECRET), false)

  const badSignature = await _internal.authorize(
    { apiKey: API_KEY, accessKeyId: AK, accessKeySecret: SECRET },
    {},
    deps(async (url) => {
      if (new URL(String(url)).pathname.endsWith('/models')) return jsonResponse(modelsBody)
      return jsonResponse({ Code: 'SignatureDoesNotMatch', Message: 'bad signature', Success: false }, 400)
    }),
    { billing: true },
  )
  assert.equal(badSignature.type, 'failed')
  assert.match(badSignature.error, /AccessKey/)
  assert.equal(badSignature.error.includes(SECRET), false)
})

test('loader returns the selected baseURL and API Key only for migrated logins', async () => {
  const full = async () => ({
    key: API_KEY,
    metadata: { mode: 'full', baseURL: 'https://meta.example/compatible-mode/v1' },
  })
  assert.deepEqual(await _internal.makeLoader({})(full), {
    baseURL: 'https://meta.example/compatible-mode/v1',
    apiKey: API_KEY,
  })
  assert.deepEqual(
    await _internal.makeLoader({ baseURL: 'https://option.example/v1/' })(full),
    { baseURL: 'https://option.example/v1', apiKey: API_KEY },
  )
  assert.deepEqual(await _internal.makeLoader({})(async () => ({ key: API_KEY })), {})
  assert.deepEqual(await _internal.makeLoader({})(async () => ({ key: SECRET, metadata: { accessKeyId: AK } })), {})
  assert.deepEqual(
    await _internal.makeLoader({})(async () => {
      throw new Error('not signed in')
    }),
    {},
  )
})

test('provider models loads live chat models and classifies auth and network failures', async () => {
  const auth = { key: API_KEY, metadata: { mode: 'full', baseURL: _internal.DEFAULT_BASE_URL } }
  const ok = makeFetch()
  const models = _internal.makeModels({}, deps(ok.fetchImpl))
  const live = await models({ models: { old: { id: 'old' } } }, { auth })
  assert.deepEqual(Object.keys(live), ['qwen-plus', 'qwen3-vl-plus'])
  assert.equal(live['qwen3-vl-plus'].capabilities.attachment, true)

  const expired = _internal.makeModels({}, deps(makeFetch({ modelsStatus: 403 }).fetchImpl))
  await assert.rejects(
    () => expired({ models: { old: {} } }, { auth }),
    (error) => {
      assert.equal(error.signIn, 'expired')
      assert.equal(error.message.includes(API_KEY), false)
      return true
    },
  )

  const offline = _internal.makeModels(
    {},
    deps(async () => {
      throw new Error('offline')
    }),
  )
  const previous = { old: { id: 'old' } }
  assert.deepEqual(await offline({ models: previous }, { auth }), previous)
  assert.deepEqual(await models({ models: previous }, {}), previous)
})

test('usage uses full RAM credentials and masks the AccessKey ID', async () => {
  const { calls, fetchImpl } = makeFetch()
  const usage = _internal.makeUsage({}, deps(fetchImpl), new Map())
  const result = await usage(async () => ({
    key: API_KEY,
    metadata: { mode: 'full', accessKeyId: AK, accessKeySecret: SECRET },
  }))
  assert.equal(result.windows.length, 3)
  assert.equal(result.user, 'LTAI****1234')
  assert.equal(result.signIn, 'kept')
  assert.deepEqual(calls.map((call) => call.action).sort(), ['QueryAccountBalance', 'QueryCashCoupons'])
  assert.equal(JSON.stringify(result).includes(SECRET), false)
  assert.equal(JSON.stringify(result).includes(API_KEY), false)
})

test('model-only and legacy usage records choose the right credential mode', async () => {
  const modelOnly = makeFetch()
  const usage = _internal.makeUsage({}, deps(modelOnly.fetchImpl), new Map())
  const noBilling = await usage(async () => ({
    key: API_KEY,
    metadata: { mode: 'model' },
  }))
  assert.equal(noBilling.windows.length, 0)
  assert.match(noBilling.error, /RAM AccessKey/)
  assert.equal(modelOnly.calls.length, 0)
  assert.equal(noBilling.error.includes(API_KEY), false)

  const legacy = makeFetch()
  const legacyUsage = _internal.makeUsage({}, deps(legacy.fetchImpl), new Map())
  const result = await legacyUsage(async () => ({
    type: 'api',
    key: SECRET,
    metadata: { accessKeyId: AK, endpoint: 'https://business.aliyuncs.com/' },
  }))
  assert.equal(result.windows.length, 3)
  assert.equal(legacy.calls.length, 2)
})

test('usage caches successful reads for 60 seconds and separates credentials', async () => {
  let now = FIXED_NOW
  const { calls, fetchImpl } = makeFetch()
  const usage = _internal.makeUsage({}, deps(fetchImpl, { now: () => now }), new Map())
  const getAuth = async () => ({
    key: API_KEY,
    metadata: { mode: 'full', accessKeyId: AK, accessKeySecret: SECRET },
  })
  const first = await usage(getAuth)
  assert.equal(first.windows.length, 3)
  assert.equal(calls.length, 2)
  now += 30_000
  const cached = await usage(getAuth)
  assert.deepEqual(cached, first)
  assert.equal(calls.length, 2)
  now += 30_001
  await usage(getAuth)
  assert.equal(calls.length, 4)
})

test('usage marks rejected RAM credentials as expired and never leaks secrets', async () => {
  const usage = _internal.makeUsage(
    {},
    deps(async () =>
      jsonResponse({ Code: 'SignatureDoesNotMatch', Message: 'bad signature', Success: false }, 400),
    ),
    new Map(),
  )
  const result = await usage(async () => ({
    key: API_KEY,
    metadata: { mode: 'full', accessKeyId: AK, accessKeySecret: SECRET },
  }))
  assert.equal(result.windows.length, 0)
  assert.equal(result.signIn, 'expired')
  assert.match(result.error, /AccessKey/)
  assert.equal(result.error.includes(API_KEY), false)
  assert.equal(result.error.includes(SECRET), false)
  assert.equal(result.error.includes(AK), false)
})
