import test from 'node:test'
import assert from 'node:assert/strict'

import { BssError } from '../bss.mjs'
import { BailianBillingPlugin, _internal } from '../index.mjs'
import { COUPON_RULES } from '../coupon-rules.mjs'
import pkg from '../package.json' with { type: 'json' }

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
        CashCouponId: 1001,
        Description: '云工开物高校学生通用权益 300 元抵扣金',
        Balance: '200.00',
        NominalValue: '300.00',
        Status: 'Available',
        EffectiveTime: '2026-12-01T00:00:00Z',
        ExpiryTime: '2026-12-31T23:59:59Z',
        ApplicableProducts: '通用',
        ApplicableScenarios: '阿里云按量付费账单,阿里云新购',
      },
      {
        CashCouponId: 1002,
        Balance: '63.68',
        NominalValue: '80.00',
        Status: 'Available',
        EffectiveTime: '2026-12-01T00:00:00Z',
        ExpiryTime: '2026-12-25T00:00:00Z',
        ApplicableProducts: '百炼大模型推理',
        ApplicableScenarios: '阿里云按量付费账单',
      },
      {
        CashCouponId: 1003,
        Balance: '100.00',
        NominalValue: '100.00',
        Status: 'Available',
        EffectiveTime: '2026-12-01T00:00:00Z',
        ExpiryTime: '2026-12-28T00:00:00Z',
        ApplicableProducts: '云服务器 ECS',
        ApplicableScenarios: '阿里云按量付费账单',
      },
      {
        CashCouponId: 1004,
        Balance: '50.00',
        NominalValue: '50.00',
        Status: 'Available',
        EffectiveTime: '2026-12-01T00:00:00Z',
        ExpiryTime: '2026-12-27T00:00:00Z',
        ApplicableProducts: '',
        ApplicableScenarios: '阿里云按量付费账单',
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

test('package.json magpie summary fits the 300-byte card limit in every language', () => {
  for (const [lang, summary] of Object.entries(pkg.magpie.summary)) {
    assert.ok(Buffer.byteLength(summary, 'utf8') <= 300, `${lang} summary exceeds 300 bytes`)
    assert.ok(!/[\r\n]/.test(summary), `${lang} summary must be a single line`)
  }
  assert.ok(Buffer.byteLength(pkg.magpie.name) <= 80)
})

test('dateOnly renders expiry dates in Asia/Shanghai regardless of UTC offset', () => {
  assert.equal(_internal.dateOnly(Date.parse('2027-06-01T00:00:00+08:00')), '2027-06-01')
  assert.equal(_internal.dateOnly(Date.parse('2027-05-31T16:00:00Z')), '2027-06-01')
  assert.equal(_internal.dateOnly(Date.parse('2027-05-31T15:59:59Z')), '2027-05-31')
  const usage = _internal.buildUsage({
    balance: { available: 0, cash: 0, currency: 'CNY' },
    now: Date.parse('2026-12-20T00:00:00Z'),
    coupons: [
      {
        amount: 100,
        nominal: 300,
        status: 'Available',
        effective: '2026-01-01T00:00:00Z',
        expiry: '2027-06-01T00:00:00+08:00',
        granted: '2026-06-01T00:00:00Z',
        description: '阿里云云工开物学生专属代金券',
        applicableProducts: '通用（不适用商品名单除外）',
        applicableScenarios: '阿里云按量付费账单',
      },
    ],
  })
  assert.equal(usage.windows.find((w) => w.display)?.display, '2027-06-01 到期')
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
  assert.match(scrubbed, new RegExp('\\[' + 'redacted' + '\\]'))
})

test('scrub redacts Bearer tokens and access/refresh/security token fields not in secrets list', () => {
  const tag = 'red' + 'acted'
  const raw =
    'Authorization: Bearer tok123456\n' +
    'access_token=at_unlisted_123 refresh_token=rt_unlisted_456 security_token=st_unlisted_789 ' +
    'body={"access_token":"at_json_111","refresh_token":"rt_json_222"} ' +
    'SecurityToken=st_query_333&AccessKeyId=LTAI_UNLISTED'
  const out = _internal.scrub(raw)
  for (const leaked of [
    'unlisted-bearer-xyz',
    'at_unlisted_123',
    'rt_unlisted_456',
    'st_unlisted_789',
    'at_json_111',
    'rt_json_222',
    'st_query_333',
    'LTAI_UNLISTED',
  ]) {
    assert.equal(out.includes(leaked), false, `scrub leaked ${leaked}: ${out}`)
  }
  assert.equal(out.includes('[' + tag + ']'), true)
  assert.ok(out.startsWith('Authorization: [' + tag + ']'))
  assert.match(out, /access_token=/)
})

test('scrub also redacts Basic auth, token, id_token, and client_secret fields', () => {
  const tag = 'red' + 'acted'
  const out = _internal.scrub(
    'Authorization: {{SECRET_4xfx6rqw}}\ntoken=tok_plain_99 id_token=id.jwt.value client_secret={{SECRET_utj256yz}}',
  )
  for (const leaked of ['dXNlcjpwYXNzd29yZA==', 'tok_plain_99', 'id.jwt.value', '{{SECRET_utj256yz}}']) {
    assert.equal(out.includes(leaked), false, `scrub leaked ${leaked}`)
  }
  assert.ok(out.includes('[' + tag + ']'))
})

test('buildUsage counts only verified Bailian coupons in the main balance and separates other buckets', () => {
  const usage = _internal.buildUsage({
    balance: { available: 1234.5, cash: 234.5, currency: 'CNY' },
    coupons: [
      {
        amount: 200,
        nominal: 300,
        status: 'Available',
        effective: FIXED_NOW - 1,
        expiry: Date.parse('2026-12-31T23:59:59Z'),
        applicableProducts: '通用',
        applicableScenarios: '阿里云按量付费账单',
      },
      {
        amount: 63.68,
        nominal: 80,
        status: 'Available',
        effective: FIXED_NOW - 1,
        expiry: Date.parse('2026-12-25T00:00:00Z'),
        applicableProducts: '百炼大模型推理',
        applicableScenarios: '阿里云按量付费账单',
      },
      {
        amount: 100,
        nominal: 100,
        status: 'Available',
        effective: FIXED_NOW - 1,
        expiry: FIXED_NOW + 86_400_000,
        applicableProducts: '云服务器 ECS',
        applicableScenarios: '阿里云按量付费账单',
      },
      {
        amount: 50,
        nominal: 50,
        status: 'Available',
        effective: FIXED_NOW - 1,
        expiry: FIXED_NOW + 86_400_000,
        applicableProducts: '',
        applicableScenarios: '阿里云按量付费账单',
      },
    ],
    user: 'LTAI****1234',
    now: FIXED_NOW,
  })
  assert.equal(usage.plan, '百炼专用抵扣额度')
  assert.equal(usage.user, 'LTAI****1234')
  assert.equal(usage.signIn, 'kept')
  assert.equal(usage.kind, 'balance')
  assert.equal(usage.balance, '¥263.68')
  assert.equal(usage.bailianCouponBalance, 263.68)
  assert.equal(usage.studentCouponBalance, null)
  assert.equal(usage.otherBailianCouponBalance, 263.68)
  assert.equal(usage.unknownCouponBalance, 50)
  assert.equal(usage.notBailianCouponBalance, 100)
  assert.equal(usage.accountAvailableAmount, 1234.5)
  assert.equal(usage.couponRulesVersion, COUPON_RULES.version)
  assert.equal(usage.dataStatus, 'live')
  assert.equal(usage.queriedAt, '2026-12-20T12:00:00.000Z')
  assert.deepEqual(usage.windows.slice(0, 2), [
    {
      name: '百炼可用代金券',
      used: 33.33,
      amount: 100,
      limit: 300,
      unit: '元',
      aside: true,
      runsOutAt: '2026-12-31T23:59:59.000Z',
      runsOut: 200,
    },
    {
      name: '百炼可用代金券',
      used: 20.4,
      amount: 16.32,
      limit: 80,
      unit: '元',
      aside: true,
      runsOutAt: '2026-12-25T00:00:00.000Z',
      runsOut: 63.68,
    },
  ])
  assert.deepEqual(usage.windows[2], {
    name: '待确认代金券',
    balance: 50,
    balanceText: '¥50.00 · 不计入百炼额度',
    unit: 'CNY',
    aside: true,
  })
  assert.deepEqual(usage.windows[3], {
    name: '不适用百炼的代金券',
    balance: 100,
    balanceText: '¥100.00 · 不计入百炼额度',
    unit: 'CNY',
    aside: true,
  })
  assert.equal(usage.windows[4].name, '阿里云账户可用额度')
  assert.equal(usage.windows[4].balance, 1234.5)
  assert.match(usage.windows[4].balanceText, /独立口径/)
  assert.equal(usage.windows.length, 5)
  assert.equal(usage.windows.some((window) => window.name === '数据状态'), false)
})

test('buildUsage separates verified student coupons from other Bailian coupons', () => {
  const rules = {
    version: 7,
    rules: [
      {
        id: 'student-test',
        enabled: true,
        category: 'bailian',
        confidence: 'verified',
        student: true,
        match: {
          productsAny: ['通用'],
          scenariosAny: ['按量付费'],
          descriptionAny: ['云工开物'],
        },
        reason: '测试用已验证学生券规则',
      },
      ...COUPON_RULES.rules,
    ],
  }
  const usage = _internal.buildUsage({
    balance: { available: 0, cash: 0, currency: 'CNY' },
    coupons: [
      {
        amount: 268.5,
        nominal: 300,
        status: 'Available',
        effective: FIXED_NOW - 1,
        expiry: Date.parse('2027-06-30T00:00:00Z'),
        description: '云工开物学生 300 元抵扣金',
        applicableProducts: '通用',
        applicableScenarios: '阿里云按量付费账单',
      },
      {
        amount: 50,
        nominal: 100,
        status: 'Available',
        effective: FIXED_NOW - 1,
        expiry: FIXED_NOW + 86_400_000,
        applicableProducts: '百炼大模型推理',
        applicableScenarios: '阿里云按量付费账单',
      },
    ],
    rules,
    now: FIXED_NOW,
  })
  assert.equal(usage.plan, '阿里云百炼 · 云工开物学生券')
  assert.equal(usage.balance, '¥318.50')
  assert.deepEqual(usage.windows, [
    {
      name: '学生券',
      used: 10.5,
      amount: 31.5,
      limit: 300,
      unit: '元',
      aside: true,
      runsOutAt: '2027-06-30T00:00:00.000Z',
      runsOut: 268.5,
    },
    { name: '学生券', display: '2027-06-30 到期', aside: true },
    {
      name: '百炼可用代金券',
      used: 50,
      amount: 50,
      limit: 100,
      unit: '元',
      aside: true,
      runsOutAt: '2026-12-21T12:00:00.000Z',
      runsOut: 50,
    },
    { name: '其他百炼券', balance: 50, balanceText: '¥50.00', unit: 'CNY', aside: true },
  ])
})

test('buildUsage omits the student progress bar when the verified face value is unavailable', () => {
  const rules = {
    version: 8,
    rules: [
      {
        id: 'student-no-nominal-test',
        enabled: true,
        category: 'bailian',
        confidence: 'verified',
        student: true,
        match: {
          productsAny: ['通用'],
          scenariosAny: ['按量付费'],
          descriptionAny: ['云工开物'],
        },
      },
    ],
  }
  const usage = _internal.buildUsage({
    balance: { available: 0, cash: 0, currency: 'CNY' },
    coupons: [
      {
        amount: 50,
        status: 'Available',
        effective: FIXED_NOW - 1,
        expiry: FIXED_NOW + 86_400_000,
        description: '云工开物学生券',
        applicableProducts: '通用',
        applicableScenarios: '阿里云按量付费账单',
      },
    ],
    rules,
    now: FIXED_NOW,
  })
  assert.equal(usage.plan, '阿里云百炼 · 云工开物学生券')
  assert.equal(usage.balance, '¥50.00')
  assert.deepEqual(usage.windows, [
    { name: '学生券', display: '面额未确认 · 2026-12-21 到期', aside: true },
  ])
  assert.equal(usage.windows.some((window) => Object.hasOwn(window, 'limit')), false)
})

test('buildUsage aggregates multiple confirmed student coupons and uses the nearest expiry', () => {
  const studentCoupon = (overrides) => ({
    status: 'Available',
    effective: FIXED_NOW - 86_400_000,
    expiry: Date.parse('2027-06-30T00:00:00Z'),
    granted: Date.parse('2026-11-27T05:22:10Z'),
    applicableProducts: '通用（不适用商品名单除外）',
    applicableScenarios: '阿里云按量付费账单',
    description: '阿里云云工开物学生专属代金券',
    nominal: 300,
    ...overrides,
  })
  const usage = _internal.buildUsage({
    balance: { available: 0, cash: 0, currency: 'CNY' },
    coupons: [
      studentCoupon({ amount: 200, effective: FIXED_NOW - 2 * 86_400_000 }),
      studentCoupon({ amount: 100, expiry: Date.parse('2027-05-01T00:00:00Z') }),
    ],
    now: FIXED_NOW,
  })
  assert.equal(usage.balance, '¥300.00')
  assert.deepEqual(usage.windows, [
    {
      name: '学生券',
      used: 50,
      amount: 300,
      limit: 600,
      unit: '元',
      aside: true,
      runsOutAt: '2027-05-01T00:00:00.000Z',
      runsOut: 300,
    },
    { name: '学生券', display: '2027-05-01 到期', aside: true },
  ])
})

test('buildUsage leaves the main balance empty when no coupon is verified for Bailian', () => {
  const usage = _internal.buildUsage({
    balance: { available: 1234.5, cash: 234.5, currency: 'CNY' },
    coupons: [
      {
        amount: 50,
        nominal: 50,
        status: 'Available',
        effective: FIXED_NOW - 1,
        expiry: FIXED_NOW + 86_400_000,
        applicableProducts: '',
        applicableScenarios: '阿里云按量付费账单',
      },
    ],
    now: FIXED_NOW,
  })
  assert.equal(usage.balance, undefined)
  assert.equal(usage.plan, '阿里云账户额度与代金券')
  assert.equal(usage.windows[0].name, '百炼可用代金券')
  assert.match(usage.windows[0].display, /¥0\.00/)
  assert.equal(usage.windows[1].name, '待确认代金券')
  assert.equal(usage.windows[2].name, '阿里云账户可用额度')
  assert.equal(usage.windows[2].balance, 1234.5)
})

test('buildUsage shows balance and expiry text without a progress bar when a non-student coupon face value is missing', () => {
  const usage = _internal.buildUsage({
    balance: { available: 10, cash: 10, currency: 'CNY' },
    coupons: [
      {
        amount: 5,
        status: 'Available',
        effective: FIXED_NOW - 1,
        expiry: FIXED_NOW + 86_400_000,
        applicableProducts: '通用',
        applicableScenarios: '阿里云按量付费账单',
      },
    ],
    now: FIXED_NOW,
  })
  assert.equal(usage.balance, '¥5.00')
  assert.equal(usage.windows.length, 2)
  assert.equal(usage.windows[0].limit, undefined)
  assert.match(usage.windows[0].display, /^面额未确认 · 余额 ¥5\.00 · 2026-12-21 到期$/)
})

test('loginTimeoutMs controls OAuth timeout message', async () => {
  const hooks = await BailianBillingPlugin({})
  assert.equal(hooks.auth.keysUrl, undefined)

  let markStarted
  let seenSignal = null
  const started = new Promise((resolve) => {
    markStarted = resolve
  })
  const controller = new AbortController()
  const oauth = makeOAuthFetch()
  const slowFetch = (url, init = {}) => {
    const parsed = new URL(String(url))
    if (parsed.pathname === '/v1/token') {
      markStarted()
      return new Promise((_resolve, reject) => {
        seenSignal = init.signal
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
      })
    }
    return oauth.fetchImpl(url, init)
  }
  const authorizer = _internal.makeOAuthAuthorize(
    {},
    deps(slowFetch, { oauthPorts: [0], loginTimeoutMs: 5_000 }),
  )
  const flow = await authorizer({ apiKey: API_KEY }, { signal: controller.signal })
  const authorizeUrl = new URL(flow.url)
  const redirectUri = authorizeUrl.searchParams.get('redirect_uri')
  const state = authorizeUrl.searchParams.get('state')
  const browserHit = fetch(redirectUri + '?code=cancel-code&state=' + encodeURIComponent(state)).catch(() => null)
  await started
  controller.abort()
  const result = await flow.callback()
  assert.equal(result.type, 'failed')
  assert.match(result.error, /已取消|cancelled/i)
  assert.equal(seenSignal.aborted, true)
  await browserHit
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
  assert.equal(usage.windows[0].name, '阿里云账户可用额度')
  assert.equal(usage.windows[1].name, '阿里云现金余额')
  assert.equal(usage.windows[2].name, '百炼可用代金券')
  assert.match(usage.windows[2].display, /读取失败/)
  assert.ok(usage.windows.every((window) => window.aside === true))
})

test('buildUsage marks cached reads without pretending they are live', () => {
  const usage = _internal.buildUsage({
    balance: { available: 10, cash: 10, currency: 'CNY' },
    coupons: [
      {
        amount: 200,
        nominal: 300,
        status: 'Available',
        effective: FIXED_NOW - 1,
        expiry: FIXED_NOW + 86_400_000,
        applicableProducts: '通用',
        applicableScenarios: '阿里云按量付费账单',
      },
    ],
    now: FIXED_NOW,
    dataStatus: 'cached',
    queriedAt: FIXED_NOW - 30_000,
  })
  assert.equal(usage.balance, '¥200.00')
  assert.equal(usage.dataStatus, 'cached')
  assert.equal(usage.queriedAt, '2026-12-20T11:59:30.000Z')
  const status = usage.windows.find((window) => window.name === '数据状态')
  assert.match(status.display, /缓存 · 查询于 2026-12-20T11:59:30\.000Z/)
})

test('normalizeEndpoints accept https and reject unsafe or malformed URLs', () => {
  assert.equal(_internal.normalizeEndpoint('https://business.aliyuncs.com'), 'https://business.aliyuncs.com/')
  assert.equal(_internal.normalizeEndpoint('https://gateway.example.com/custom/bss'), 'https://gateway.example.com/custom/bss')
  const signed = new URL(
    _internal.normalizeEndpoint('https://gateway.example.com/custom/bss/') + '?Action=Test',
  )
  assert.equal(signed.pathname, '/custom/bss/')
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
    name: 'Bailian Student Edition',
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

test('config migrates legacy default names to the Student Edition display name', async () => {
  for (const name of ['Bailian Billing', 'Bailian Complete']) {
    const cfg = { provider: { 'bailian-billing': { name } } }
    await _internal.makeConfig({})(cfg)
    assert.equal(cfg.provider['bailian-billing'].name, 'Bailian Student Edition')
  }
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

test('full authorize fails fast on immediate /models 401 and aborts slow BSS retries', async () => {
  const controllerSignals = []
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(String(url))
    if (parsed.pathname.endsWith('/models')) {
      return jsonResponse({ error: 'invalid_api_key' }, 401)
    }
    controllerSignals.push(init.signal)
    // Simulate slow 500 with a 30s retry backoff: must be aborted rather than awaited
    return new Response(JSON.stringify({ Code: 'InternalError', Message: 'server error' }), {
      status: 500,
      headers: { 'content-type': 'application/json', 'retry-after': '30' },
    })
  }
  const started = performance.now()
  const result = await _internal.authorize(
    { apiKey: API_KEY, accessKeyId: AK, accessKeySecret: SECRET },
    {},
    deps(fetchImpl, { retryDelayMs: 30_000 }),
    { billing: true },
  )
  const elapsed = performance.now() - started
  assert.equal(result.type, 'failed')
  assert.match(result.error, /API Key/)
  assert.ok(elapsed < 1000, `expected fail-fast under 1s, took ${elapsed}ms`)
  assert.ok(controllerSignals.length >= 1 && controllerSignals.every((s) => s?.aborted))
})

test('full authorize aborts remaining checks on BSS auth failure and on external cancel', async () => {
  const slowSignals = []
  const fetchImpl = async (url, init = {}) => {
    const action = new URL(String(url)).searchParams.get('Action')
    if (action === 'QueryAccountBalance') {
      return jsonResponse({ Code: 'InvalidAccessKeyId', Message: 'bad ak', Success: false }, 401)
    }
    return new Promise((resolve, reject) => {
      const signal = init.signal
      if (signal) slowSignals.push(signal)
      signal?.addEventListener(
        'abort',
        () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
        { once: true },
      )
    })
  }
  const started = performance.now()
  const result = await _internal.authorize(
    { apiKey: API_KEY, accessKeyId: AK, accessKeySecret: SECRET },
    {},
    deps(fetchImpl, { retryDelayMs: 30_000 }),
    { billing: true },
  )
  assert.equal(result.type, 'failed')
  assert.equal(result.error.includes('400') || result.error.includes('401'), true)
  assert.ok(performance.now() - started < 1000)
  assert.ok(slowSignals.length >= 1 && slowSignals.every((s) => s.aborted))

  // usage card: balance failure aborts in-flight coupon request
  const couponSignals = []
  const usageFetch = async (url, init = {}) => {
    const action = new URL(String(url)).searchParams.get('Action')
    if (action === 'QueryAccountBalance') {
      return jsonResponse({ Code: 'InvalidAccessKeyId', Message: 'bad ak', Success: false }, 401)
    }
    return new Promise((_resolve, reject) => {
      const signal = init.signal
      if (signal) couponSignals.push(signal)
      signal?.addEventListener(
        'abort',
        () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
        { once: true },
      )
    })
  }
  const usage = _internal.makeUsage({}, deps(usageFetch, { retryDelayMs: 30_000 }), new Map())
  const card = await usage(async () => ({
    key: API_KEY,
    metadata: { mode: 'full', accessKeyId: AK, accessKeySecret: SECRET },
  }))
  assert.equal(card.dataStatus, 'error')
  assert.equal(card.signIn, 'expired')
  assert.ok(couponSignals.length === 1 && couponSignals[0].aborted)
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
  const offlineResult = await offline({ models: previous }, { auth })
  assert.deepEqual(offlineResult, previous)
  assert.equal(offlineResult[Symbol.for('magpie.fellBack')], true)
  assert.match(offlineResult[Symbol.for('magpie.fellBackWhy')], /网络|network|Bailian/i)
  assert.equal(offlineResult[Symbol.for('magpie.fellBackWhy')].includes(API_KEY), false)
  assert.deepEqual(await models({ models: previous }, {}), previous)
})

test('provider models returns an empty live list without falling back to previous models', async () => {
  const auth = { key: API_KEY, metadata: { mode: 'full', baseURL: _internal.DEFAULT_BASE_URL } }
  const fetchImpl = async () => jsonResponse({ object: 'list', data: [{ id: 'text-embedding-v4' }], has_more: false })
  const models = _internal.makeModels({}, deps(fetchImpl))
  const live = await models({ models: { old: { id: 'old' } } }, { auth })
  assert.deepEqual(live, {})
  assert.equal(live[Symbol.for('magpie.fellBack')], undefined)
})

test('usage uses full RAM credentials and masks the AccessKey ID', async () => {
  const { calls, fetchImpl } = makeFetch()
  const usage = _internal.makeUsage({}, deps(fetchImpl), new Map())
  const result = await usage(async () => ({
    key: API_KEY,
    metadata: { mode: 'full', accessKeyId: AK, accessKeySecret: SECRET },
  }))
  assert.equal(result.kind, 'balance')
  assert.equal(result.windows.length, 5)
  assert.equal(result.windows[0].name, '百炼可用代金券')
  assert.equal(result.windows[0].limit, 300)
  assert.equal(result.windows[0].amount, 100)
  assert.equal(result.windows[0].unit, '元')
  assert.equal(result.windows[1].limit, 80)
  assert.equal(result.windows[1].amount, 16.32)
  assert.equal(result.windows[2].name, '待确认代金券')
  assert.equal(result.windows[2].balance, 50)
  assert.equal(result.windows[3].name, '不适用百炼的代金券')
  assert.equal(result.windows[3].balance, 100)
  assert.equal(result.windows[4].name, '阿里云账户可用额度')
  assert.equal(result.windows[4].balance, 1234.5)
  assert.equal(result.windows.some((window) => window.name === '数据状态'), false)
  assert.equal(result.balance, '¥263.68')
  assert.equal(result.dataStatus, 'live')
  assert.equal(result.windows.some((window) => window.name === '学生专属抵扣金'), false)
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
  assert.equal(result.windows.length, 5)
  assert.equal(result.windows[0].name, '百炼可用代金券')
  assert.equal(result.balance, '¥263.68')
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
  assert.equal(first.windows.length, 5)
  assert.equal(first.windows[0].name, '百炼可用代金券')
  assert.equal(first.dataStatus, 'live')
  assert.equal(calls.length, 2)
  now += 30_000
  const cached = await usage(getAuth)
  assert.equal(cached.balance, first.balance)
  assert.equal(cached.dataStatus, 'cached')
  assert.equal(cached.queriedAt, first.queriedAt)
  assert.match(cached.windows.find((window) => window.name === '数据状态').display, /缓存 · 查询于/)
  assert.equal(calls.length, 2)
  now += 30_001
  await usage(getAuth)
  assert.equal(calls.length, 4)
})

test('usage does not serve a stale cache as live when the refresh fails', async () => {
  let now = FIXED_NOW
  let fail = false
  const fetchImpl = async (url) => {
    const action = new URL(String(url)).searchParams.get('Action')
    if (fail) return jsonResponse({ Code: 'InternalError', Message: 'temporary', Success: false }, 500)
    if (action === 'QueryAccountBalance') return jsonResponse(balanceBody)
    if (action === 'QueryCashCoupons') return jsonResponse(couponsBody)
    throw new Error('unexpected URL ' + url)
  }
  const usage = _internal.makeUsage({}, deps(fetchImpl, { now: () => now, retryDelayMs: 0 }), new Map())
  const getAuth = async () => ({
    key: API_KEY,
    metadata: { mode: 'full', accessKeyId: AK, accessKeySecret: SECRET },
  })
  const live = await usage(getAuth)
  assert.equal(live.dataStatus, 'live')
  assert.equal(live.balance, '¥263.68')

  fail = true
  now += 60_001
  const failed = await usage(getAuth)
  assert.equal(failed.dataStatus, 'error')
  assert.equal(failed.balance, undefined)
  assert.ok(failed.error)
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
    if (parsed.hostname.startsWith('sts.') && parsed.searchParams.get('Action') === 'GetCallerIdentity') {
      if (overrides.identityStatus) {
        return jsonResponse({ Code: 'InvalidSecurityToken', Message: 'denied', Success: false }, overrides.identityStatus)
      }
      return jsonResponse({
        IdentityType: 'RAMUser',
        AccountId: '1968132000123456',
        PrincipalId: '216959339000123456',
        UserId: '216959339000123456',
        Arn: 'acs:ram::1968132000123456:user/student-li',
        RequestId: 'sts-request-id',
      })
    }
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
  assert.equal(result.accountId, '216959339000123456')
  assert.deepEqual(result.metadata, {
    mode: 'oauth',
    apiKey: API_KEY,
    baseURL: _internal.DEFAULT_BASE_URL,
    endpoint: _internal.BSS_ENDPOINT,
    oauthSiteType: 'CN',
    userLabel: 'RAM · student-li',
  })

  const tokenCall = oauth.calls.find((call) => call.parsed.pathname === '/v1/token')
  assert.ok(tokenCall)
  const tokenBody = new URLSearchParams(tokenCall.init.body)
  assert.equal(tokenBody.get('redirect_uri'), redirectUri)
  const exchangeCall = oauth.calls.find((call) => call.parsed.pathname === '/v1/exchange')
  assert.equal(exchangeCall.init.headers.authorization, 'Bearer ' + OAUTH_ACCESS)
  const billingCalls = oauth.calls.filter((call) => call.parsed.hostname === 'business.aliyuncs.com')
  assert.equal(billingCalls.length, 2)
  assert.ok(billingCalls.every((call) => call.parsed.searchParams.get('SecurityToken') === STS_TOKEN))

  const identityCall = oauth.calls.find((call) => call.parsed.searchParams.get('Action') === 'GetCallerIdentity')
  assert.ok(identityCall)
  assert.equal(identityCall.parsed.searchParams.get('Version'), '2015-04-01')
  assert.equal(identityCall.parsed.searchParams.get('SecurityToken'), STS_TOKEN)
})

test('browser OAuth sign-in still succeeds with a readable label fallback when STS identity lookup fails', async () => {
  const oauth = makeOAuthFetch({ identityStatus: 403 })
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
  assert.equal('accountId' in result, false)
  assert.equal('userLabel' in result.metadata, false)
})

test('browser OAuth sign-in runs GetCallerIdentity in parallel with BSS checks and aborts it on billing failure', async () => {
  const oauth = makeOAuthFetch()
  let sawBillingStart = false
  let identitySignal = null
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(String(url))
    const action = parsed.searchParams.get('Action')
    if (action === 'GetCallerIdentity') {
      identitySignal = init.signal
      // Identity must NOT block BSS requests from starting immediately
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          { once: true },
        )
      })
    }
    if (action === 'QueryAccountBalance') {
      sawBillingStart = true
      return jsonResponse({ Code: 'AccessDenied', Message: 'no bss permission', Success: false }, 403)
    }
    return oauth.fetchImpl(url, init)
  }
  const authorizer = _internal.makeOAuthAuthorize(
    {},
    deps(fetchImpl, { oauthPorts: [0], loginTimeoutMs: 5_000, retryDelayMs: 0 }),
  )
  const flow = await authorizer({ apiKey: API_KEY })
  const authorizeUrl = new URL(flow.url)
  const redirectUri = authorizeUrl.searchParams.get('redirect_uri')
  const state = authorizeUrl.searchParams.get('state')
  await fetch(redirectUri + '?code=test-authorization-code&state=' + encodeURIComponent(state))

  const started = performance.now()
  const result = await flow.callback()
  assert.equal(result.type, 'failed')
  assert.equal(sawBillingStart, true)
  assert.equal(identitySignal?.aborted, true)
  assert.ok(performance.now() - started < 1000, 'billing failure should not wait for slow GetCallerIdentity')
})

test('browser OAuth sign-in caps GetCallerIdentity timeout at 1s even when general timeoutMs is 20s', async () => {
  const oauth = makeOAuthFetch()
  let identitySignal = null
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(String(url))
    if (parsed.searchParams.get('Action') === 'GetCallerIdentity') {
      identitySignal = init.signal
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })),
          { once: true },
        )
      })
    }
    return oauth.fetchImpl(url, init)
  }
  const authorizer = _internal.makeOAuthAuthorize(
    {},
    deps(fetchImpl, { oauthPorts: [0], timeoutMs: 20_000, identityTimeoutMs: 80 }),
  )
  const flow = await authorizer({ apiKey: API_KEY })
  const authorizeUrl = new URL(flow.url)
  const redirectUri = authorizeUrl.searchParams.get('redirect_uri')
  const state = authorizeUrl.searchParams.get('state')
  await fetch(redirectUri + '?code=test-authorization-code&state=' + encodeURIComponent(state))
  const result = await flow.callback()
  // With identityTimeoutMs overridden to 80ms, identity aborts quickly while login still succeeds via fallback label
  assert.equal(result.type, 'success')
  assert.equal(identitySignal?.aborted, true)
  assert.equal(_internal.IDENTITY_TIMEOUT_MS, 1_000)
})

test('browser OAuth sign-in produces the same accountId across repeated sign-ins of one identity', async () => {
  const signInOnce = async () => {
    const oauth = makeOAuthFetch({ accessToken: 'oauth-access-' + Math.random() })
    const authorizer = _internal.makeOAuthAuthorize(
      {},
      deps(oauth.fetchImpl, { oauthPorts: [0], loginTimeoutMs: 5_000 }),
    )
    const flow = await authorizer({ apiKey: API_KEY })
    const authorizeUrl = new URL(flow.url)
    const redirectUri = authorizeUrl.searchParams.get('redirect_uri')
    const state = authorizeUrl.searchParams.get('state')
    await fetch(redirectUri + '?code=test-authorization-code&state=' + encodeURIComponent(state))
    return flow.callback()
  }
  const first = await signInOnce()
  const second = await signInOnce()
  assert.equal(first.accountId, second.accountId)
  assert.equal(first.accountId, '216959339000123456')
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
  assert.equal(first.balance, '¥263.68')
  assert.equal(first.dataStatus, 'live')
  assert.equal(first.user, 'Alibaba Cloud OAuth')
  const labeledOauth = makeOAuthFetch()
  const labeledUsage = _internal.makeUsage({}, deps(labeledOauth.fetchImpl, { now: () => now }), new Map())
  const labeled = await labeledUsage(async () => ({
    type: 'oauth',
    access: 'oauth-access-labeled',
    refresh: OAUTH_REFRESH,
    metadata: { mode: 'oauth', apiKey: API_KEY, userLabel: 'RAM · student-li' },
  }))
  assert.equal(labeled.user, 'RAM · student-li')
  const billing = oauth.calls.filter((call) => call.parsed.searchParams.has('Action'))
  assert.equal(billing.length, 2)
  assert.ok(billing.every((call) => call.parsed.searchParams.get('SecurityToken') === STS_TOKEN))

  now += 30_000
  const cached = await usage(getAuth)
  assert.equal(cached.kind, 'balance')
  assert.equal(cached.balance, '¥263.68')
  assert.equal(cached.dataStatus, 'cached')
  assert.equal(oauth.calls.filter((call) => call.parsed.pathname === '/v1/exchange').length, 1)
  assert.equal(oauth.calls.filter((call) => call.parsed.searchParams.has('Action')).length, 2)

  now += 30_001
  const second = await usage(getAuth)
  assert.equal(second.kind, 'balance')
  assert.equal(second.balance, '¥263.68')
  assert.equal(second.dataStatus, 'live')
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
  assert.match(result.error, /提前作废|revoked/i)
  assert.equal(result.windows.length, 0)
  assert.equal(result.error.includes(OAUTH_ACCESS), false)
  assert.equal(result.error.includes(OAUTH_REFRESH), false)
  assert.equal(result.error.includes(API_KEY), false)
})

test('OAuth usage evicts expired STS cache entries and bounds the STS cache size', async () => {
  let now = FIXED_NOW
  const oauth = makeOAuthFetch()
  const stsCache = new Map()
  const baseDeps = deps(oauth.fetchImpl, { now: () => now, cacheTtlMs: 0 })
  const getAuth = (token) => async () => ({
    type: 'oauth',
    access: token,
    refresh: OAUTH_REFRESH,
    metadata: { mode: 'oauth', apiKey: API_KEY, oauthSiteType: 'CN' },
  })
  const first = await _internal.makeUsage({}, baseDeps, new Map(), stsCache)(getAuth('token-1'))
  assert.equal(first.signIn, 'kept')
  assert.equal(stsCache.size, 1)

  now += 3_580_000
  const other = await _internal.readOAuthSts({
    siteType: 'CN',
    accessToken: 'token-other',
    deps: baseDeps,
    stsCache,
  })
  assert.ok(other)
  assert.equal(stsCache.size, 1)

  for (let i = 0; i < 100; i += 1) {
    await _internal.readOAuthSts({
      siteType: 'CN',
      accessToken: `token-bulk-${i}`,
      deps: baseDeps,
      stsCache,
    })
  }
  assert.ok(stsCache.size <= 64, `STS cache grew unbounded: ${stsCache.size}`)
})

test('OAuth usage retries BSS once with a freshly exchanged STS when the cached STS is rejected early', async () => {
  const oauth = makeOAuthFetch()
  let exchangeCount = 0
  const wrappedFetch = async (url, init) => {
    const parsed = new URL(String(url))
    if (parsed.pathname === '/v1/exchange') {
      exchangeCount += 1
      return jsonResponse({
        accessKeyId: `STS.Fresh${exchangeCount}`,
        accessKeySecret: STS_SECRET,
        securityToken: `token-fresh-${exchangeCount}`,
        expiration: new Date(FIXED_NOW + 3_600_000).toISOString(),
      })
    }
    if (parsed.searchParams.get('Action') === 'QueryAccountBalance' && parsed.searchParams.get('SecurityToken') === 'token-fresh-1') {
      return jsonResponse({ Code: 'InvalidSecurityToken.Expired', Message: 'STS revoked', Success: false }, 400)
    }
    return oauth.fetchImpl(url, init)
  }
  const usage = _internal.makeUsage({}, deps(wrappedFetch, { cacheTtlMs: 60_000 }), new Map(), new Map())
  const result = await usage(async () => ({
    type: 'oauth',
    access: OAUTH_ACCESS,
    refresh: OAUTH_REFRESH,
    metadata: { mode: 'oauth', apiKey: API_KEY, oauthSiteType: 'CN' },
  }))
  assert.equal(exchangeCount, 2)
  assert.equal(result.signIn, 'kept')
  assert.equal(result.balance, '¥263.68')
  assert.equal(result.dataStatus, 'live')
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
