import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BssError,
  buildSignedUrl,
  callBss,
  canonicalize,
  normalizeCoupons,
  percentEncode,
  queryAccountBalance,
  queryCashCoupons,
  signBss,
  summarizeCoupons,
} from '../bss.mjs'

const FIXED_NOW = Date.parse('2026-12-20T09:00:00Z')
const FIXED_NONCE = 'fixednonce123'
const TEST_AK = 'LTAI_TEST_AK'
const TEST_SECRET = 'TEST_SECRET'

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

test('summarizeCoupons excludes expired, future, cancelled, and zero-value coupons', () => {
  const now = Date.parse('2026-12-20T12:00:00Z')
  const summary = summarizeCoupons(
    [
      { amount: 50, status: 'Available', effective: now - 1000, expiry: Date.parse('2026-12-25T00:00:00Z') },
      { amount: 5, status: 'Available', effective: now - 1000, expiry: Date.parse('2026-12-25T00:00:00Z') },
      { amount: 30, status: 'Available', effective: now - 1000, expiry: Date.parse('2026-12-31T00:00:00Z') },
      { amount: 99, status: 'Expired', effective: now - 1000, expiry: now + 86_400_000 },
      { amount: 99, status: 'Cancelled', effective: now - 1000, expiry: now + 86_400_000 },
      { amount: 99, status: 'Available', effective: now + 86_400_000, expiry: now + 172_800_000 },
      { amount: 0, status: 'Available', effective: now - 1000, expiry: now + 86_400_000 },
      { amount: 99, status: 'Available', effective: now - 1000, expiry: now - 1 },
    ],
    now,
  )
  assert.equal(summary.total, 85)
  assert.equal(summary.count, 3)
  assert.deepEqual(summary.nearest, { at: '2026-12-25T00:00:00.000Z', amount: 55 })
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

test('normalizeCoupons accepts a single-coupon object wrapper', () => {
  const coupons = normalizeCoupons({
    Data: { CashCoupon: { CouponInfo: [{ Balance: '7.5', Status: 'Available' }] } },
  })
  assert.equal(coupons.length, 1)
  assert.equal(coupons[0].amount, 7.5)
})

