import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BssError,
  buildSignedUrl,
  callBss,
  canonicalize,
  classifyCoupon,
  normalizeCoupons,
  percentEncode,
  queryAccountBalance,
  queryCashCoupons,
  signBss,
  summarizeCoupons,
} from '../bss.mjs'
import { COUPON_RULES, COUPON_RULES_VERSION } from '../coupon-rules.mjs'

const FIXED_NOW = Date.parse('2026-12-20T09:00:00Z')
const FIXED_NONCE = 'fixednonce123'
const TEST_AK = 'LTAI_TEST_AK'
const TEST_SECRET = 'TEST_SECRET'

const makeCoupon = (overrides = {}) => ({
  amount: 100,
  nominal: 100,
  status: 'Available',
  effective: FIXED_NOW - 86_400_000,
  expiry: FIXED_NOW + 30 * 86_400_000,
  applicableProducts: '通用',
  applicableScenarios: '阿里云按量付费账单',
  ...overrides,
})

const observedStudentCoupon = makeCoupon({
  amount: 263.68,
  nominal: 300,
  status: 'Available',
  effective: Date.parse('2026-11-27T05:00:00Z'),
  expiry: Date.parse('2027-11-27T05:00:00Z'),
  granted: Date.parse('2026-11-27T05:22:10Z'),
  applicableProducts: '通用（不适用商品名单除外）',
  applicableScenarios:
    '其他,阿里云新购,阿里云续费,阿里云升级,阿里云试用转正,万网购买,万网增加空间,万网续费,万网试用转正,万网升级,阿里云按量付费账单,万网域名转入,阿里云降级,阿里云扩容',
  description: '阿里云云工开物学生专属代金券',
})

const studentRules = {
  version: 99,
  rules: [
    {
      id: 'student-test',
      enabled: true,
      category: 'bailian',
      confidence: 'verified',
      student: true,
      match: {
        productsAny: ['通用', '百炼'],
        scenariosAny: ['按量付费'],
        descriptionAny: ['云工开物'],
      },
      reason: '测试用已验证学生券规则',
    },
    ...COUPON_RULES.rules,
  ],
}

test('signature matches the existing Python balance-bridge implementation', () => {
  const params = {
    Action: 'QueryAccountBalance',
    Version: '2017-12-14',
    Format: 'JSON',
    AccessKeyId: TEST_AK,
    SignatureMethod: 'HMAC-SHA1',
    SignatureVersion: '1.0',
    SignatureNonce: FIXED_NONCE,
    Timestamp: '2026-12-20T09:00:00Z',
  }
  assert.equal(signBss({ params, accessKeySecret: TEST_SECRET }), 'U0W3Sv2uYzlrV/uckGMoc+HmgCY=')
})

test('RFC 3986 encoding and canonicalization follow Alibaba Cloud POP rules', () => {
  assert.equal(percentEncode("a b+c/!*'()~"), 'a%20b%2Bc%2F%21%2A%27%28%29~')
  assert.equal(canonicalize({ b: '2', a: '1 2' }), 'a=1%202&b=2')
})

test('buildSignedUrl includes the expected signature and omits empty params', () => {
  const url = new URL(
    buildSignedUrl({
      action: 'QueryAccountBalance',
      params: { Empty: '', Skip: null, Extra: 'x y' },
      accessKeyId: TEST_AK,
      accessKeySecret: TEST_SECRET,
      now: FIXED_NOW,
      nonce: FIXED_NONCE,
    }),
  )
  assert.equal(url.origin, 'https://business.aliyuncs.com')
  assert.equal(url.searchParams.get('Action'), 'QueryAccountBalance')
  assert.equal(url.searchParams.get('Version'), '2017-12-14')
  assert.equal(url.searchParams.get('Timestamp'), '2026-12-20T09:00:00Z')
  assert.equal(url.searchParams.get('Extra'), 'x y')
  assert.equal(url.searchParams.get('Skip'), null)
  assert.equal(url.searchParams.has('Signature'), true)
})

test('buildSignedUrl includes a temporary SecurityToken when STS credentials are used', () => {
  const url = new URL(
    buildSignedUrl({
      action: 'QueryAccountBalance',
      accessKeyId: 'STS.KEY',
      accessKeySecret: TEST_SECRET,
      securityToken: 'sts-token-value',
      now: FIXED_NOW,
      nonce: FIXED_NONCE,
    }),
  )
  assert.equal(url.searchParams.get('SecurityToken'), 'sts-token-value')
  assert.equal(new URL(url).searchParams.get('SignatureNonce'), FIXED_NONCE)
})

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const balanceBody = {
  Code: '200',
  Message: 'success',
  Success: true,
  Data: {
    AvailableAmount: '123.45',
    AvailableCashAmount: '23.45',
    CreditAmount: '0.00',
    Currency: 'CNY',
  },
}

const couponsBody = {
  Code: 'Success',
  Message: 'Successful!',
  Success: true,
  Data: {
    CashCoupon: [
      {
        Balance: '50.00',
        NominalValue: '100.00',
        Status: 'Available',
        EffectiveTime: '2026-12-01T00:00:00Z',
        ExpiryTime: '2026-12-31T23:59:59Z',
        ApplicableProducts: '通用',
        ApplicableScenarios: '阿里云按量付费账单',
      },
      {
        Balance: '10.00',
        NominalValue: '10.00',
        Status: 'Expired',
        EffectiveTime: '2026-11-01T00:00:00Z',
        ExpiryTime: '2026-11-30T23:59:59Z',
      },
    ],
  },
}

test('queryAccountBalance parses the official BSS response shape', async () => {
  let seenUrl = ''
  const result = await queryAccountBalance(
    { accessKeyId: TEST_AK, accessKeySecret: TEST_SECRET },
    {
      fetchImpl: async (url) => {
        seenUrl = String(url)
        return jsonResponse(balanceBody)
      },
      now: FIXED_NOW,
      nonce: FIXED_NONCE,
      retryDelayMs: 0,
    },
  )
  assert.equal(new URL(seenUrl).searchParams.get('Action'), 'QueryAccountBalance')
  assert.deepEqual(result, { available: 123.45, cash: 23.45, credit: 0, currency: 'CNY' })
})

test('queryCashCoupons normalizes all official coupon fields', async () => {
  const coupons = await queryCashCoupons(
    { accessKeyId: TEST_AK, accessKeySecret: TEST_SECRET },
    {
      fetchImpl: async () => jsonResponse(couponsBody),
      now: FIXED_NOW,
      nonce: FIXED_NONCE,
      retryDelayMs: 0,
    },
  )
  assert.equal(coupons.length, 2)
  assert.equal(coupons[0].amount, 50)
  assert.equal(coupons[0].nominal, 100)
  assert.equal(coupons[0].applicableProducts, '通用')
  assert.equal(coupons[1].status, 'Expired')
})

test('classifyCoupon verifies generic or Bailian pay-as-you-go coupons', () => {
  for (const [applicableProducts, applicableScenarios] of [
    ['通用', '阿里云按量付费账单'],
    ['通用（不适用商品名单除外）', '阿里云按量付费账单'],
    ['百炼大模型推理', '阿里云按量付费账单'],
    ['General', 'Pay-as-you-go bills'],
  ]) {
    const result = classifyCoupon(
      makeCoupon({ applicableProducts, applicableScenarios }),
      COUPON_RULES,
      FIXED_NOW,
    )
    assert.equal(result.category, 'bailian')
    assert.equal(result.confidence, 'verified')
    assert.equal(result.active, true)
    assert.equal(result.student, false)
    assert.equal(result.ruleId, 'aliyun-generic-or-bailian-payg')
    assert.equal(result.ruleVersion, COUPON_RULES_VERSION)
  }
})

test('classifyCoupon marks other-product coupons as not_bailian', () => {
  const result = classifyCoupon(
    makeCoupon({ applicableProducts: '云服务器 ECS', applicableScenarios: '阿里云按量付费账单' }),
    COUPON_RULES,
    FIXED_NOW,
  )
  assert.equal(result.category, 'not_bailian')
  assert.equal(result.confidence, 'verified')
  assert.equal(result.active, true)
  assert.equal(result.ruleId, 'aliyun-other-products')

  const generalPurposeNas = classifyCoupon(
    makeCoupon({ applicableProducts: '通用型NAS', applicableScenarios: '阿里云按量付费账单' }),
    COUPON_RULES,
    FIXED_NOW,
  )
  assert.equal(generalPurposeNas.category, 'not_bailian')
})

test('classifyCoupon keeps missing or insufficient applicability as unknown', () => {
  const missingProducts = classifyCoupon(
    makeCoupon({ applicableProducts: '' }),
    COUPON_RULES,
    FIXED_NOW,
  )
  assert.equal(missingProducts.category, 'unknown')
  assert.equal(missingProducts.confidence, 'unverified')
  assert.equal(missingProducts.active, true)
  assert.match(missingProducts.reason, /ApplicableProducts/)

  const missingScenarios = classifyCoupon(
    makeCoupon({ applicableScenarios: '' }),
    COUPON_RULES,
    FIXED_NOW,
  )
  assert.equal(missingScenarios.category, 'unknown')
  assert.equal(missingScenarios.active, true)
  assert.match(missingScenarios.reason, /ApplicableScenarios/)

  const newPurchaseOnly = classifyCoupon(
    makeCoupon({ applicableProducts: '通用', applicableScenarios: '阿里云新购' }),
    COUPON_RULES,
    FIXED_NOW,
  )
  assert.equal(newPurchaseOnly.category, 'unknown')
  assert.equal(newPurchaseOnly.active, true)

  const restrictedGenericNewPurchase = classifyCoupon(
    makeCoupon({
      applicableProducts: '通用（不适用商品名单除外）',
      applicableScenarios: '阿里云新购',
    }),
    COUPON_RULES,
    FIXED_NOW,
  )
  assert.equal(restrictedGenericNewPurchase.category, 'unknown')
  assert.equal(restrictedGenericNewPurchase.active, true)
})

test('classifyCoupon verifies the observed student 300 coupon from BSS fields', () => {
  const result = classifyCoupon(observedStudentCoupon, COUPON_RULES, FIXED_NOW)
  assert.equal(result.category, 'bailian')
  assert.equal(result.confidence, 'verified')
  assert.equal(result.active, true)
  assert.equal(result.student, true)
  assert.equal(result.ruleId, 'student-300-bailian')
  assert.equal(result.ruleVersion, COUPON_RULES_VERSION)
})

test('student rule applies campaign boundaries in Beijing time', () => {
  const cases = [
    { granted: null, student: false },
    { granted: Date.parse('2025-11-10T23:59:59+08:00'), student: false },
    { granted: Date.parse('2025-11-11T00:00:00+08:00'), student: true },
    { granted: Date.parse('2027-03-31T23:59:59+08:00'), student: true },
    { granted: Date.parse('2027-04-01T00:00:00+08:00'), student: false },
  ]
  for (const { granted, student } of cases) {
    const result = classifyCoupon({ ...observedStudentCoupon, granted }, COUPON_RULES, FIXED_NOW)
    assert.equal(result.category, 'bailian')
    assert.equal(result.student, student)
    assert.equal(
      result.ruleId,
      student ? 'student-300-bailian' : 'aliyun-generic-or-bailian-payg',
    )
  }
})

test('classifyCoupon never verifies student identity from a name or description alone', () => {
  const coupon = makeCoupon({
    amount: 300,
    nominal: 300,
    description: '云工开物 学生 300 元抵扣金',
  })
  const defaultResult = classifyCoupon(coupon, COUPON_RULES, FIXED_NOW)
  assert.equal(defaultResult.category, 'bailian')
  assert.equal(defaultResult.student, false)

  const verifiedResult = classifyCoupon(coupon, studentRules, FIXED_NOW)
  assert.equal(verifiedResult.category, 'bailian')
  assert.equal(verifiedResult.student, true)
  assert.equal(verifiedResult.ruleId, 'student-test')
  assert.equal(verifiedResult.ruleVersion, 99)

  const unverifiedRules = {
    version: 2,
    rules: [{ ...studentRules.rules[0], confidence: 'unverified' }],
  }
  const unverifiedResult = classifyCoupon(coupon, unverifiedRules, FIXED_NOW)
  assert.equal(unverifiedResult.category, 'unknown')
  assert.equal(unverifiedResult.confidence, 'unverified')

  const expiredRules = {
    version: 3,
    rules: [{ ...studentRules.rules[0], validUntil: '2026-12-01T00:00:00Z' }],
  }
  const expiredResult = classifyCoupon(coupon, expiredRules, FIXED_NOW)
  assert.equal(expiredResult.category, 'unknown')
})

test('classifyCoupon requires an active status and valid effective and expiry times', () => {
  for (const status of ['available', 'AVAILABLE', 'Using', 'Normal']) {
    assert.equal(classifyCoupon(makeCoupon({ status }), COUPON_RULES, FIXED_NOW).active, true)
  }
  for (const overrides of [
    { status: 'Expired' },
    { status: 'Cancelled' },
    { status: '' },
    { effective: FIXED_NOW + 1_000 },
    { expiry: FIXED_NOW - 1 },
    { effective: null },
    { expiry: null },
    { amount: 0 },
  ]) {
    const result = classifyCoupon(makeCoupon(overrides), COUPON_RULES, FIXED_NOW)
    assert.equal(result.active, false)
    assert.equal(result.category, 'unknown')
  }
})

test('summarizeCoupons splits Bailian, student, unknown, and not-Bailian balances', () => {
  const summary = summarizeCoupons(
    [
      makeCoupon({
        amount: 300,
        nominal: 300,
        description: '云工开物学生300元抵扣金',
        expiry: Date.parse('2027-06-30T00:00:00Z'),
      }),
      makeCoupon({
        amount: 63.68,
        nominal: 80,
        applicableProducts: '百炼大模型推理',
        expiry: Date.parse('2026-12-25T00:00:00Z'),
      }),
      makeCoupon({ amount: 50, nominal: 50, applicableProducts: '' }),
      makeCoupon({ amount: 100, nominal: 100, applicableProducts: '云服务器 ECS' }),
      makeCoupon({ amount: 300, nominal: 300, status: 'Expired', expiry: FIXED_NOW - 1_000 }),
      makeCoupon({ amount: 300, nominal: 300, effective: FIXED_NOW + 1_000 }),
      makeCoupon({ amount: 0, nominal: 300 }),
    ],
    FIXED_NOW,
    studentRules,
  )
  assert.equal(summary.bailianCouponBalance, 363.68)
  assert.equal(summary.total, 363.68)
  assert.equal(summary.studentCouponBalance, 300)
  assert.equal(summary.otherBailianCouponBalance, 63.68)
  assert.equal(summary.unknownCouponBalance, 50)
  assert.equal(summary.notBailianCouponBalance, 100)
  assert.equal(summary.activeCount, 4)
  assert.equal(summary.bailianCount, 2)
  assert.equal(summary.studentCount, 1)
  assert.equal(summary.otherBailianCount, 1)
  assert.equal(summary.unknownCount, 1)
  assert.equal(summary.notBailianCount, 1)
  assert.deepEqual(summary.nearest, { at: '2026-12-25T00:00:00.000Z', amount: 63.68 })
  assert.equal(summary.rulesVersion, 99)
})

test('summarizeCoupons counts the observed student coupon in both Bailian and student balances', () => {
  const summary = summarizeCoupons([observedStudentCoupon], FIXED_NOW)
  assert.equal(summary.bailianCouponBalance, 263.68)
  assert.equal(summary.studentCouponBalance, 263.68)
  assert.equal(summary.otherBailianCouponBalance, 0)
  assert.equal(summary.studentCount, 1)
  assert.equal(summary.unknownCouponBalance, 0)
  assert.equal(summary.notBailianCouponBalance, 0)
  assert.equal(summary.rulesVersion, COUPON_RULES_VERSION)
})

test('summarizeCoupons leaves studentCouponBalance null when no coupon matches the verified student rule', () => {
  const summary = summarizeCoupons(
    [
      makeCoupon({
        amount: 300,
        nominal: 300,
        description: '云工开物 学生 300 元抵扣金',
      }),
    ],
    FIXED_NOW,
  )
  assert.equal(summary.bailianCouponBalance, 300)
  assert.equal(summary.studentCouponBalance, null)
  assert.equal(summary.studentCount, 0)
  assert.equal(summary.otherBailianCouponBalance, 300)
})

test('summarizeCoupons preserves amount precision', () => {
  const summary = summarizeCoupons(
    [
      makeCoupon({ amount: 0.1 }),
      makeCoupon({ amount: 0.2 }),
      makeCoupon({ amount: 100.1 }),
      makeCoupon({ amount: 200.2 }),
    ],
    FIXED_NOW,
  )
  assert.equal(summary.bailianCouponBalance, 300.6)
})

test('BSS permission and auth errors are classified without leaking the request', async () => {
  const credentials = { accessKeyId: TEST_AK, accessKeySecret: TEST_SECRET }
  await assert.rejects(
    () =>
      queryAccountBalance(credentials, {
        fetchImpl: async () =>
          jsonResponse({ Code: 'InvalidAccessKeyId.NotFound', Message: 'bad key', Success: false }, 400),
        now: FIXED_NOW,
        nonce: FIXED_NONCE,
        retry: false,
      }),
    (error) => {
      assert.ok(error instanceof BssError)
      assert.equal(error.kind, 'auth')
      assert.equal(error.bssCode, 'InvalidAccessKeyId.NotFound')
      return true
    },
  )
  await assert.rejects(
    () =>
      queryCashCoupons(credentials, {
        fetchImpl: async () => jsonResponse({ Code: 'NotAuthorized', Message: 'no permission', Success: false }, 400),
        now: FIXED_NOW,
        nonce: FIXED_NONCE,
        retry: false,
      }),
    (error) => {
      assert.equal(error.kind, 'permission')
      return true
    },
  )
})

test('callBss retries one transient network failure and succeeds', async () => {
  let calls = 0
  const body = await callBss({
    action: 'QueryAccountBalance',
    accessKeyId: TEST_AK,
    accessKeySecret: TEST_SECRET,
    now: FIXED_NOW,
    nonce: FIXED_NONCE,
    retryDelayMs: 0,
    fetchImpl: async () => {
      calls += 1
      if (calls === 1) throw new Error('ECONNRESET')
      return jsonResponse(balanceBody)
    },
  })
  assert.equal(calls, 2)
  assert.equal(body.Success, true)
})

test('callBss signs each retry with a fresh signature nonce', async () => {
  const nonces = []
  const body = await callBss({
    action: 'QueryAccountBalance',
    accessKeyId: TEST_AK,
    accessKeySecret: TEST_SECRET,
    now: FIXED_NOW,
    retryDelayMs: 0,
    fetchImpl: async (url) => {
      nonces.push(new URL(String(url)).searchParams.get('SignatureNonce'))
      if (nonces.length === 1) {
        return jsonResponse({ Code: 'InternalError', Message: 'temporary', Success: false }, 500)
      }
      return jsonResponse(balanceBody)
    },
  })
  assert.equal(body.Success, true)
  assert.equal(nonces.length, 2)
  assert.ok(nonces[0])
  assert.ok(nonces[1])
  assert.notEqual(nonces[0], nonces[1])
})

test('callBss refreshes nonce and timestamp on retry even when initial nonce is supplied', async () => {
  const seen = []
  const nowValues = [FIXED_NOW, FIXED_NOW + 3_000]
  const body = await callBss({
    action: 'QueryAccountBalance',
    accessKeyId: TEST_AK,
    accessKeySecret: TEST_SECRET,
    now: () => nowValues.shift(),
    nonce: FIXED_NONCE,
    retryDelayMs: 0,
    fetchImpl: async (url) => {
      const u = new URL(String(url))
      seen.push({ nonce: u.searchParams.get('SignatureNonce'), ts: u.searchParams.get('Timestamp') })
      if (seen.length === 1) return jsonResponse({ Code: 'InternalError', Success: false }, 500)
      return jsonResponse(balanceBody)
    },
  })
  assert.equal(body.Success, true)
  assert.equal(seen.length, 2)
  assert.equal(seen[0].nonce, FIXED_NONCE)
  assert.notEqual(seen[1].nonce, FIXED_NONCE)
  assert.notEqual(seen[0].ts, seen[1].ts)
})

test('callBss honors Retry-After seconds on HTTP 429 with an upper bound', async () => {
  const originalSetTimeout = globalThis.setTimeout
  const delays = []
  globalThis.setTimeout = (fn, ms) => {
    delays.push(ms)
    return originalSetTimeout(fn, 0)
  }
  try {
    let calls = 0
    const body = await callBss({
      action: 'QueryAccountBalance',
      accessKeyId: TEST_AK,
      accessKeySecret: TEST_SECRET,
      retryDelayMs: 250,
      fetchImpl: async () => {
        calls += 1
        if (calls === 1) {
          return new Response(JSON.stringify({ Code: 'Throttling', Message: 'slow down' }), {
            status: 429,
            headers: { 'retry-after': '2', 'content-type': 'application/json' },
          })
        }
        return jsonResponse(balanceBody)
      },
    })
    assert.equal(body.Success, true)
    assert.equal(calls, 2)
    assert.ok(delays.includes(2000), `expected a 2000ms backoff, got ${JSON.stringify(delays)}`)
  } finally {
    globalThis.setTimeout = originalSetTimeout
  }
})

test('non-retryable auth errors only make one request', async () => {
  let calls = 0
  await assert.rejects(
    () =>
      callBss({
        action: 'QueryAccountBalance',
        accessKeyId: TEST_AK,
        accessKeySecret: TEST_SECRET,
        now: FIXED_NOW,
        nonce: FIXED_NONCE,
        retryDelayMs: 0,
        fetchImpl: async () => {
          calls += 1
          return jsonResponse({ Code: 'SignatureDoesNotMatch', Message: 'bad signature', Success: false }, 400)
        },
      }),
    (error) => error.kind === 'auth',
  )
  assert.equal(calls, 1)
})

test('callBss computes HTTP-date Retry-After against injected now', async () => {
  const originalSetTimeout = globalThis.setTimeout
  const delays = []
  globalThis.setTimeout = (fn, ms) => {
    delays.push(ms)
    return originalSetTimeout(fn, 0)
  }
  try {
    let calls = 0
    await callBss({
      action: 'QueryAccountBalance',
      accessKeyId: TEST_AK,
      accessKeySecret: TEST_SECRET,
      now: FIXED_NOW,
      retryDelayMs: 250,
      fetchImpl: async () => {
        calls += 1
        if (calls === 1) {
          return new Response(JSON.stringify({ Code: 'Throttling', Message: 'slow down' }), {
            status: 429,
            headers: { 'retry-after': new Date(FIXED_NOW + 1500).toUTCString(), 'content-type': 'application/json' },
          })
        }
        return jsonResponse(balanceBody)
      },
    })
    // toUTCString rounds down to whole seconds: 1500ms ahead -> 1000ms or 2000ms boundary
    assert.ok(delays.some((ms) => ms >= 1000 && ms <= 2000), `unexpected delays ${JSON.stringify(delays)}`)
  } finally {
    globalThis.setTimeout = originalSetTimeout
  }
})

test('callBss aborts oversized BSS responses from Content-Length or stream bytes', async () => {
  await assert.rejects(
    () =>
      callBss({
        action: 'QueryAccountBalance',
        accessKeyId: TEST_AK,
        accessKeySecret: TEST_SECRET,
        retry: false,
        fetchImpl: async () =>
          new Response('{}', { status: 200, headers: { 'content-length': String(2 * 1024 * 1024) } }),
      }),
    (error) => error instanceof BssError && error.code === 'BodyTooLarge' && error.retryable === false,
  )
})

test('callBss aborts Retry-After backoff immediately when signal is aborted', async () => {
  const controller = new AbortController()
  let calls = 0
  const started = performance.now()
  const timer = setTimeout(() => controller.abort(), 50)
  try {
    await assert.rejects(
      () =>
        callBss({
          action: 'QueryAccountBalance',
          accessKeyId: TEST_AK,
          accessKeySecret: TEST_SECRET,
          signal: controller.signal,
          retryDelayMs: 250,
          fetchImpl: async () => {
            calls += 1
            return new Response(JSON.stringify({ Code: 'Throttling', Message: 'slow down' }), {
              status: 429,
              headers: { 'retry-after': '2', 'content-type': 'application/json' },
            })
          },
        }),
      (error) => error instanceof BssError && error.code === 'Aborted' && error.retryable === false,
    )
  } finally {
    clearTimeout(timer)
  }
  assert.equal(calls, 1)
  assert.ok(performance.now() - started < 500)
})

test('normalizeCoupons accepts a single-coupon object wrapper', () => {
  const coupons = normalizeCoupons({
    Data: { CashCoupon: { CouponInfo: [{ Balance: '7.5', Status: 'Available' }] } },
  })
  assert.equal(coupons.length, 1)
  assert.equal(coupons[0].amount, 7.5)
})

test('normalizeCoupons keeps official coupon metadata for rule verification', () => {
  const coupons = normalizeCoupons({
    Data: {
      CashCoupon: [
        {
          CashCouponId: 34534253254325,
          CashCouponNo: 'Q-b1485def8f04a',
          Description: '云工开物 300 元抵扣金',
          GrantedTime: '2026-12-01T00:00:00Z',
          Balance: '300.00',
          NominalValue: '300.00',
          Status: 'available',
          EffectiveTime: '2026-12-01T00:00:00Z',
          ExpiryTime: '2027-12-01T00:00:00Z',
          ApplicableProducts: '通用',
          ApplicableScenarios: '阿里云按量付费账单',
        },
      ],
    },
  })
  assert.equal(coupons[0].id, '34534253254325')
  assert.equal(coupons[0].no, 'Q-b1485def8f04a')
  assert.equal(coupons[0].description, '云工开物 300 元抵扣金')
  assert.equal(coupons[0].granted, Date.parse('2026-12-01T00:00:00Z'))
  assert.equal(coupons[0].amount, 300)
  assert.equal(coupons[0].status, 'available')
})

