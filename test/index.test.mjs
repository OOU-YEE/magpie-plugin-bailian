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
        NominalValue: '300.00',
        Status: 'Available',
        EffectiveTime: '2026-12-01T00:00:00Z',
        ExpiryTime: '2026-12-31T23:59:59Z',
      },
      {
        Balance: '63.68',
        NominalValue: '80.00',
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

test('buildUsage returns a combined balance and one window per valid coupon', () => {
  const usage = _internal.buildUsage({
    balance: { available: 1234.5, cash: 234.5, currency: 'CNY' },
    coupons: [
      {
        amount: 200,
        nominal: 300,
        status: 'Available',
        effective: FIXED_NOW - 1,
        expiry: Date.parse('2026-12-31T23:59:59Z'),
      },
      {
        amount: 63.68,
        nominal: 80,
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
  assert.equal(usage.kind, 'balance')
  assert.deepEqual(usage.windows, [
    {
      name: '代金券',
      used: 33.33,
      amount: 100,
      limit: 300,
      unit: '元',
      aside: true,
      runsOutAt: '2026-12-31T23:59:59.000Z',
      runsOut: 200,
    },
    {
      name: '代金券',
      used: 20.4,
      amount: 16.32,
      limit: 80,
      unit: '元',
      aside: true,
      runsOutAt: '2026-12-25T00:00:00.000Z',
      runsOut: 63.68,
    },
  ])
  assert.equal(usage.balance, '¥1,498.18')
})

test('buildUsage uses available amount when there are no valid coupons', () => {
  const usage = _internal.buildUsage({
    balance: { available: 1234.5, cash: 234.5, currency: 'CNY' },
    coupons: [],
    now: FIXED_NOW,
  })
  assert.equal(usage.balance, '¥1,234.50')
  assert.deepEqual(usage.windows, [])
})

test('buildUsage falls back to the coupon balance when its nominal value is missing', () => {
  const usage = _internal.buildUsage({
    balance: { available: 10, cash: 10, currency: 'CNY' },
    coupons: [
      {
        amount: 5,
        status: 'Available',
        effective: FIXED_NOW - 1,
        expiry: FIXED_NOW + 86_400_000,
      },
    ],
    now: FIXED_NOW,
  })
  assert.equal(usage.windows.length, 1)
  assert.equal(usage.windows[0].limit, 5)
  assert.equal(usage.windows[0].amount, 0)
  assert.equal(usage.windows[0].used, 0)
})

test('buildUsage falls back to aside rows when coupon lookup fails', () => {
  const error = new BssError('no permission', { kind: 'permission', bssCode: 'NotAuthorized' })
  const usage = _internal.buildUsage({
    balance: { available: 10, cash: 10, currency: 'CNY' },
    coupons: null,
    couponError: error,
    now: FIXED_NOW,
  })
  assert.equal(usage.kind, 'balance')
  assert.equal(usage.balance, undefined)
  assert.equal(usage.windows.length, 3)
  assert.equal(usage.windows[0].name, '可用额度')
  assert.equal(usage.windows[1].name, '现金余额')
  assert.equal(usage.windows[2].name, '有效代金券')
  assert.match(usage.windows[2].display, /读取失败/)
  assert.ok(usage.windows.every((window) => window.aside === true))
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

test('plugin exposes browser OAuth, manual AccessKey, and model-only login methods', async () => {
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
  assert.equal(hooks.auth.methods.length, 3)
  assert.equal(hooks.auth.methods[0].type, 'oauth')
  assert.equal(hooks.auth.methods[0].id, 'browser')
  assert.deepEqual(
    hooks.auth.methods[0].prompts.map((prompt) => prompt.key),
    ['apiKey'],
  )
  assert.equal(hooks.auth.methods[0].prompts[0].type, 'password')
  assert.deepEqual(
    hooks.auth.methods[1].prompts.map((prompt) => prompt.key),
    ['apiKey', 'accessKeyId', 'accessKeySecret'],
  )
  assert.equal(hooks.auth.methods[1].prompts[2].type, 'password')
  assert.deepEqual(
    hooks.auth.methods[2].prompts.map((prompt) => prompt.key),
    ['apiKey'],
  )
  assert.equal(hooks.auth.refreshLead, _internal.OAUTH_REFRESH_LEAD_MS)
  assert.equal(hooks.auth.rotating, true)
  assert.equal(typeof hooks.auth.refresh, 'function')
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
  assert.match(badSignature.error, /credentials|凭据/)
  assert.equal(badSignature.error.includes(SECRET), false)
})

test('invalid API Key characters fail clearly without any network request', async () => {
  let called = false
  const fetchImpl = async () => {
    called = true
    throw new Error('unexpected network request')
  }
  const authorizer = _internal.makeOAuthAuthorize({}, deps(fetchImpl, { oauthPorts: [0] }))
  const result = await authorizer({ apiKey: 'sk-测试key' })
  assert.equal(result.type, 'failed')
  assert.match(result.error, /invalid or invisible characters|无效或不可见字符/)
  assert.equal(called, false)

  assert.equal(_internal.normalizeApiKey('  Bearer sk-abc\u200B def \n'), 'sk-abcdef')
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
  assert.equal(result.kind, 'balance')
  assert.equal(result.windows.length, 2)
  assert.equal(result.windows[0].name, '代金券')
  assert.equal(result.windows[0].limit, 300)
  assert.equal(result.windows[0].amount, 100)
  assert.equal(result.windows[0].unit, '元')
  assert.equal(result.windows[1].limit, 80)
  assert.equal(result.windows[1].amount, 16.32)
  assert.equal(result.balance, '¥1,498.18')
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
  assert.equal(result.kind, 'balance')
  assert.equal(result.windows.length, 2)
  assert.equal(result.windows[0].name, '代金券')
  assert.equal(result.balance, '¥1,498.18')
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
  assert.equal(first.kind, 'balance')
  assert.equal(first.windows.length, 2)
  assert.equal(first.windows[0].name, '代金券')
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
  assert.match(result.error, /credentials|凭据/)
  assert.equal(result.error.includes(API_KEY), false)
  assert.equal(result.error.includes(SECRET), false)
  assert.equal(result.error.includes(AK), false)
})

const OAUTH_ACCESS = 'oauth-access-test'
const OAUTH_REFRESH = 'oauth-refresh-test'
const STS_ID = 'STS.TESTKEY1234'
const STS_SECRET = 'STS_TEST_SECRET_123456'
const STS_TOKEN = 'STS_TEST_TOKEN_123456'

const makeOAuthFetch = (overrides = {}) => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(String(url))
    calls.push({ url: String(url), parsed, init })
    if (parsed.hostname === 'oauth.aliyun.com') {
      if (parsed.pathname === '/v1/token') {
        if (overrides.tokenStatus) {
          return jsonResponse({ error: 'invalid_grant', error_description: 'expired' }, overrides.tokenStatus)
        }
        return jsonResponse({
          access_token: overrides.accessToken || OAUTH_ACCESS,
          refresh_token: overrides.refreshToken === undefined ? OAUTH_REFRESH : overrides.refreshToken,
          expires_in: 3600,
          token_type: 'Bearer',
        })
      }
      if (parsed.pathname === '/v1/exchange') {
        if (overrides.exchangeStatus) {
          return jsonResponse({ error: 'invalid_token', error_description: 'expired' }, overrides.exchangeStatus)
        }
        return jsonResponse({
          accessKeyId: STS_ID,
          accessKeySecret: STS_SECRET,
          securityToken: STS_TOKEN,
          expiration: new Date(FIXED_NOW + 3_600_000).toISOString(),
        })
      }
    }
    if (parsed.pathname.endsWith('/models')) return jsonResponse(modelsBody)
    const action = parsed.searchParams.get('Action')
    if (action === 'QueryAccountBalance') return jsonResponse(balanceBody)
    if (action === 'QueryCashCoupons') return jsonResponse(couponsBody)
    throw new Error('unexpected URL ' + url)
  }
  return { calls, fetchImpl }
}

test('browser OAuth sign-in exchanges PKCE, STS, model access, and billing before succeeding', async () => {
  const oauth = makeOAuthFetch()
  const authorizer = _internal.makeOAuthAuthorize(
    {},
    deps(oauth.fetchImpl, { oauthPorts: [0], loginTimeoutMs: 5_000 }),
  )
  const flow = await authorizer({ apiKey: API_KEY })
  assert.equal(flow.method, 'auto')
  const authorizeUrl = new URL(flow.url)
  assert.equal(authorizeUrl.searchParams.get('client_id'), '4038181954557748008')
  assert.equal(authorizeUrl.searchParams.get('code_challenge_method'), 'S256')
  const redirectUri = authorizeUrl.searchParams.get('redirect_uri')
  const state = authorizeUrl.searchParams.get('state')

  const callbackResponse = await fetch(
    redirectUri + '?code=test-authorization-code&state=' + encodeURIComponent(state),
  )
  assert.equal(callbackResponse.status, 200)
  const result = await flow.callback()
  assert.equal(result.type, 'success')
  assert.equal(result.access, OAUTH_ACCESS)
  assert.equal(result.refresh, OAUTH_REFRESH)
  assert.equal(result.expires, FIXED_NOW + 3_600_000)
  assert.deepEqual(result.metadata, {
    mode: 'oauth',
    apiKey: API_KEY,
    baseURL: _internal.DEFAULT_BASE_URL,
    endpoint: _internal.BSS_ENDPOINT,
    oauthSiteType: 'CN',
  })

  const tokenCall = oauth.calls.find((call) => call.parsed.pathname === '/v1/token')
  assert.ok(tokenCall)
  const tokenBody = new URLSearchParams(tokenCall.init.body)
  assert.equal(tokenBody.get('redirect_uri'), redirectUri)
  const exchangeCall = oauth.calls.find((call) => call.parsed.pathname === '/v1/exchange')
  assert.equal(exchangeCall.init.headers.authorization, 'Bearer ' + OAUTH_ACCESS)
  const billingCalls = oauth.calls.filter((call) => call.parsed.searchParams.has('Action'))
  assert.equal(billingCalls.length, 2)
  assert.ok(billingCalls.every((call) => call.parsed.searchParams.get('SecurityToken') === STS_TOKEN))
})

test('browser OAuth sign-in succeeds when Alibaba omits the refresh token', async () => {
  const oauth = makeOAuthFetch({ refreshToken: '' })
  const authorizer = _internal.makeOAuthAuthorize(
    {},
    deps(oauth.fetchImpl, { oauthPorts: [0], loginTimeoutMs: 5_000 }),
  )
  const flow = await authorizer({ apiKey: API_KEY })
  const authorizeUrl = new URL(flow.url)
  const redirectUri = authorizeUrl.searchParams.get('redirect_uri')
  const state = authorizeUrl.searchParams.get('state')

  const callbackResponse = await fetch(
    redirectUri + '?code=test-authorization-code&state=' + encodeURIComponent(state),
  )
  assert.equal(callbackResponse.status, 200)
  const result = await flow.callback()
  assert.equal(result.type, 'success')
  assert.equal(result.access, OAUTH_ACCESS)
  assert.equal('refresh' in result, false)
  assert.equal(result.metadata.mode, 'oauth')
})

test('OAuth refresh hook returns the rotated token pair for Magpie to persist', async () => {
  const oauth = makeOAuthFetch({
    accessToken: 'oauth-access-rotated',
    refreshToken: 'oauth-refresh-rotated',
  })
  const refresh = _internal.refreshOAuthCredential({}, deps(oauth.fetchImpl))
  const result = await refresh({
    type: 'oauth',
    access: OAUTH_ACCESS,
    refresh: OAUTH_REFRESH,
    metadata: { mode: 'oauth', apiKey: API_KEY, oauthSiteType: 'CN' },
  })
  assert.deepEqual(result, {
    access: 'oauth-access-rotated',
    refresh: 'oauth-refresh-rotated',
    expires: FIXED_NOW + 3_600_000,
  })
  const body = new URLSearchParams(oauth.calls[0].init.body)
  assert.equal(body.get('grant_type'), 'refresh_token')
  assert.equal(body.get('refresh_token'), OAUTH_REFRESH)
})

test('OAuth refresh rejects a spent refresh token as an expired sign-in without leaking it', async () => {
  const oauth = makeOAuthFetch({ tokenStatus: 400 })
  const refresh = _internal.refreshOAuthCredential({}, deps(oauth.fetchImpl))
  await assert.rejects(
    () =>
      refresh({
        type: 'oauth',
        access: OAUTH_ACCESS,
        refresh: OAUTH_REFRESH,
        metadata: { mode: 'oauth', apiKey: API_KEY, oauthSiteType: 'CN' },
      }),
    (error) => {
      assert.equal(error.signIn, 'expired')
      assert.equal(error.message.includes(OAUTH_ACCESS), false)
      assert.equal(error.message.includes(OAUTH_REFRESH), false)
      assert.equal(error.message.includes(API_KEY), false)
      return true
    },
  )
})

test('browser OAuth sign-in follows Magpie cancellation and closes its callback server', async () => {
  const controller = new AbortController()
  const authorizeFlow = _internal.makeOAuthAuthorize(
    {},
    {
      fetchImpl: async () => {
        throw new Error('unexpected network request')
      },
      now: Date.now,
      timeoutMs: 1_000,
      loginTimeoutMs: 5_000,
      oauthPorts: [0],
    },
  )
  const flow = await authorizeFlow({ apiKey: API_KEY }, { signal: controller.signal })
  assert.match(flow.url, /^https:\/\/signin\.aliyun\.com\/oauth2\/v1\/auth\?/)
  controller.abort()
  const result = await flow.callback(undefined, { signal: controller.signal })
  assert.equal(result.type, 'failed')
  assert.match(result.error, /cancelled/i)
})

test('OAuth token exchange failures expose the HTTP status and OAuth error code safely', async () => {
  const oauth = makeOAuthFetch({ tokenStatus: 400 })
  const authorizer = _internal.makeOAuthAuthorize(
    {},
    deps(oauth.fetchImpl, { oauthPorts: [0], loginTimeoutMs: 5_000 }),
  )
  const flow = await authorizer({ apiKey: API_KEY })
  const authorizeUrl = new URL(flow.url)
  const redirectUri = authorizeUrl.searchParams.get('redirect_uri')
  const state = authorizeUrl.searchParams.get('state')

  const callbackResponse = await fetch(
    redirectUri + '?code=test-authorization-code&state=' + encodeURIComponent(state),
  )
  assert.equal(callbackResponse.status, 400)
  const html = await callbackResponse.text()
  assert.match(html, /HTTP 400/)
  assert.match(html, /invalid_grant/)
  assert.match(html, /expired/)

  const result = await flow.callback()
  assert.equal(result.type, 'failed')
  assert.match(result.error, /HTTP 400/)
  assert.match(result.error, /invalid_grant/)
  assert.equal(result.error.includes(API_KEY), false)
  assert.equal(result.error.includes(OAUTH_ACCESS), false)
  assert.equal(result.error.includes(OAUTH_REFRESH), false)
})

test('BSS failures expose the Alibaba Cloud error code without leaking credentials', async () => {
  const denied = await _internal.authorize(
    { apiKey: API_KEY, accessKeyId: AK, accessKeySecret: SECRET },
    {},
    deps(async (url) => {
      const parsed = new URL(String(url))
      if (parsed.pathname.endsWith('/models')) return jsonResponse(modelsBody)
      if (parsed.searchParams.get('Action') === 'QueryAccountBalance') return jsonResponse(balanceBody)
      return jsonResponse({ Code: 'Forbidden.RAM', Message: 'denied ' + SECRET, Success: false }, 403)
    }),
    { billing: true },
  )
  assert.equal(denied.type, 'failed')
  assert.match(denied.error, /Forbidden\.RAM/)
  assert.match(denied.error, /HTTP 403/)
  assert.equal(denied.error.includes(SECRET), false)
  assert.equal(denied.error.includes(API_KEY), false)

  const expired = await _internal.authorize(
    { apiKey: API_KEY, accessKeyId: AK, accessKeySecret: SECRET },
    {},
    deps(async (url) => {
      const parsed = new URL(String(url))
      if (parsed.pathname.endsWith('/models')) return jsonResponse(modelsBody)
      return jsonResponse({ Code: 'InvalidSecurityToken.Expired', Message: 'expired', Success: false }, 401)
    }),
    { billing: true },
  )
  assert.equal(expired.type, 'failed')
  assert.match(expired.error, /InvalidSecurityToken\.Expired/)
  assert.match(expired.error, /HTTP 401/)
  assert.equal(expired.error.includes(SECRET), false)
})

test('OAuth usage exchanges a temporary STS token, reuses it, and builds the balance card', async () => {
  const oauth = makeOAuthFetch()
  let now = FIXED_NOW
  const usage = _internal.makeUsage({}, deps(oauth.fetchImpl, { now: () => now }), new Map())
  const getAuth = async () => ({
    type: 'oauth',
    access: OAUTH_ACCESS,
    refresh: OAUTH_REFRESH,
    expires: FIXED_NOW + 3_600_000,
    metadata: { mode: 'oauth', apiKey: API_KEY, oauthSiteType: 'CN' },
  })

  const first = await usage(getAuth)
  assert.equal(first.kind, 'balance')
  assert.equal(first.balance, '¥1,498.18')
  assert.equal(first.user, 'Alibaba Cloud OAuth')
  assert.equal(oauth.calls.filter((call) => call.parsed.pathname === '/v1/exchange').length, 1)
  const billing = oauth.calls.filter((call) => call.parsed.searchParams.has('Action'))
  assert.equal(billing.length, 2)
  assert.ok(billing.every((call) => call.parsed.searchParams.get('SecurityToken') === STS_TOKEN))

  now += 60_001
  const second = await usage(getAuth)
  assert.equal(second.kind, 'balance')
  assert.equal(oauth.calls.filter((call) => call.parsed.pathname === '/v1/exchange').length, 1)
  assert.equal(oauth.calls.filter((call) => call.parsed.searchParams.has('Action')).length, 4)
  assert.equal(JSON.stringify(first).includes(STS_SECRET), false)
  assert.equal(JSON.stringify(first).includes(STS_TOKEN), false)
  assert.equal(JSON.stringify(first).includes(OAUTH_ACCESS), false)
  assert.equal(JSON.stringify(first).includes(OAUTH_REFRESH), false)
})

test('OAuth usage marks a rejected access token as expired and never leaks OAuth tokens', async () => {
  const oauth = makeOAuthFetch({ exchangeStatus: 401 })
  const usage = _internal.makeUsage({}, deps(oauth.fetchImpl), new Map())
  const result = await usage(async () => ({
    type: 'oauth',
    access: OAUTH_ACCESS,
    refresh: OAUTH_REFRESH,
    metadata: { mode: 'oauth', apiKey: API_KEY, oauthSiteType: 'CN' },
  }))
  assert.equal(result.signIn, 'expired')
  assert.equal(result.windows.length, 0)
  assert.equal(result.error.includes(OAUTH_ACCESS), false)
  assert.equal(result.error.includes(OAUTH_REFRESH), false)
  assert.equal(result.error.includes(API_KEY), false)
})

test('loader and model sync accept OAuth credentials while keeping the Bailian API Key separate', async () => {
  const auth = async () => ({
    type: 'oauth',
    access: OAUTH_ACCESS,
    refresh: OAUTH_REFRESH,
    metadata: { mode: 'oauth', apiKey: API_KEY, baseURL: _internal.DEFAULT_BASE_URL },
  })
  assert.deepEqual(await _internal.makeLoader({})(auth), {
    baseURL: _internal.DEFAULT_BASE_URL,
    apiKey: API_KEY,
  })
  const oauth = makeOAuthFetch()
  const models = _internal.makeModels({}, deps(oauth.fetchImpl))
  const live = await models({ models: { old: {} } }, { auth: await auth() })
  assert.deepEqual(Object.keys(live), ['qwen-plus', 'qwen3-vl-plus'])
  assert.match(oauth.calls[0].url, /\/models\?limit=100$/)
})
