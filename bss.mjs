// Alibaba Cloud BSS OpenAPI client for the two read-only balance endpoints.
// Zero third-party dependencies: only node:crypto and global fetch are used.

import { createHmac, randomUUID } from 'node:crypto'
import { COUPON_RULES } from './coupon-rules.mjs'

export const BSS_ENDPOINT = 'https://business.aliyuncs.com/'
export const BSS_VERSION = '2017-12-14'

const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_RETRY_DELAY_MS = 250
const MAX_BODY = 1 << 20

const AUTH_CODES = new Set([
  'InvalidAccessKeyId',
  'InvalidAccessKeyId.NotFound',
  'InvalidAccessKeyId.Inactive',
  'InvalidSecurityToken',
  'InvalidSecurityToken.Expired',
  'InvalidSecurityToken.Malformed',
  'SignatureDoesNotMatch',
])

const PERMISSION_CODES = new Set([
  'Forbidden',
  'Forbidden.RAM',
  'NoPermission',
  'NotAuthorized',
])

export class BssError extends Error {
  constructor(message, options = {}) {
    super(message)
    this.name = 'BssError'
    this.kind = options.kind || 'invalid'
    this.code = options.code || ''
    this.bssCode = options.bssCode || ''
    this.httpStatus = Number.isFinite(options.httpStatus) ? options.httpStatus : 0
    this.retryable = Boolean(options.retryable)
  }
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const text = (value) => (typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '')

export const toNumber = (value) => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null
  const raw = value.trim().replace(/,/g, '')
  if (!raw || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw)) return null
  const number = Number(raw)
  return Number.isFinite(number) ? number : null
}

const round2 = (value) => Math.round((value + Number.EPSILON) * 100) / 100

const ACTIVE_COUPON_STATUSES = new Set(['available', 'active', 'using', 'usable', 'normal'])
const COUPON_CATEGORIES = new Set(['bailian', 'not_bailian', 'unknown'])
const RULE_CONDITION_KEYS = [
  'productsAny',
  'productsExactAny',
  'productsNone',
  'productsExactNone',
  'scenariosAny',
  'descriptionAny',
  'nominalAny',
  'grantedFrom',
  'grantedUntil',
]

const parseTime = (value) => {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null
    return value < 1e11 ? value * 1000 : value
  }
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (!raw) return null
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? parsed : null
}

const required = (value, name) => {
  const out = typeof value === 'string' ? value.trim() : ''
  if (!out) throw new TypeError(`${name} is required`)
  return out
}

// RFC 3986 encoding used by Alibaba Cloud's POP signature (same rules as the
// Python bridge's percent-encode helper, including !'()*).
export const percentEncode = (value) =>
  encodeURIComponent(String(value ?? '')).replace(/[!'()*]/g, (char) => {
    return '%' + char.charCodeAt(0).toString(16).toUpperCase()
  })

export const canonicalize = (params) =>
  Object.keys(params)
    .filter((key) => params[key] !== undefined && params[key] !== null)
    .sort()
    .map((key) => `${percentEncode(key)}=${percentEncode(params[key])}`)
    .join('&')

export const signBss = ({ params, accessKeySecret, method = 'GET' }) => {
  const secret = required(accessKeySecret, 'accessKeySecret')
  const canonical = canonicalize(params)
  const stringToSign = `${method.toUpperCase()}&%2F&${percentEncode(canonical)}`
  return createHmac('sha1', `${secret}&`).update(stringToSign).digest('base64')
}

export const formatTimestamp = (value = Date.now()) => {
  const date = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(date.getTime())) throw new TypeError('Invalid timestamp')
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

export const buildSignedUrl = ({
  action,
  params = {},
  accessKeyId,
  accessKeySecret,
  securityToken,
  endpoint = BSS_ENDPOINT,
  now = Date.now(),
  nonce = randomUUID().replace(/-/g, ''),
}) => {
  const query = {
    Action: required(action, 'action'),
    Version: BSS_VERSION,
    Format: 'JSON',
    AccessKeyId: required(accessKeyId, 'accessKeyId'),
    SignatureMethod: 'HMAC-SHA1',
    SignatureVersion: '1.0',
    SignatureNonce: required(nonce, 'nonce'),
    Timestamp: formatTimestamp(now),
  }
  const token = typeof securityToken === 'string' ? securityToken.trim() : ''
  if (token) query.SecurityToken = token
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && !(key in query)) query[key] = String(value)
  }
  query.Signature = signBss({ params: query, accessKeySecret })
  const base = String(endpoint || BSS_ENDPOINT).replace(/[?&]+$/, '')
  return `${base}?${canonicalize(query)}`
}

const classifyError = (httpStatus, body) => {
  const code = text(body && body.Code)
  const message = text(body && body.Message)
  if (AUTH_CODES.has(code) || httpStatus === 401) {
    return { kind: 'auth', code, message, retryable: false }
  }
  if (PERMISSION_CODES.has(code) || httpStatus === 403) {
    return { kind: 'permission', code, message, retryable: false }
  }
  if (httpStatus === 429 || httpStatus >= 500) {
    return { kind: 'server', code, message, retryable: true }
  }
  return { kind: 'bss', code, message, retryable: false }
}

const isSuccessBody = (status, body) => {
  if (status < 200 || status >= 300 || !isPlainObject(body)) return false
  if (body.Success === false) return false
  const code = text(body.Code)
  if (code) return code === '200' || /^success(?:ful)?!?$/i.test(code)
  return body.Success === true || isPlainObject(body.Data)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const timeoutSignal = (ms) => {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return { signal: AbortSignal.timeout(ms), dispose: () => {} }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  return { signal: controller.signal, dispose: () => clearTimeout(timer) }
}

export const callBss = async ({
  action,
  params = {},
  accessKeyId,
  accessKeySecret,
  securityToken,
  endpoint = BSS_ENDPOINT,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  retry = true,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  now = Date.now(),
  nonce,
}) => {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch is not available')

  let lastError = null
  const attempts = retry ? 2 : 1
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0 && retryDelayMs > 0) await sleep(retryDelayMs)
    let response = null
    let raw = ''
    let timeout = null
    try {
      const url = buildSignedUrl({
        action,
        params,
        accessKeyId,
        accessKeySecret,
        securityToken,
        endpoint,
        now,
        nonce,
      })
      timeout = timeoutSignal(timeoutMs)
      const init = { method: 'GET', headers: { accept: 'application/json' }, signal: timeout.signal }
      response = await fetchImpl(url, init)
      raw = await response.text()
    } catch (error) {
      lastError = new BssError('Alibaba Cloud BSS request failed', {
        kind: 'network',
        code: error && error.name ? error.name : 'NetworkError',
        retryable: true,
      })
      continue
    } finally {
      if (timeout && typeof timeout.dispose === 'function') timeout.dispose()
    }

    if (!Number.isFinite(response.status) || raw.length > MAX_BODY) {
      lastError = new BssError('Alibaba Cloud BSS returned an invalid response', {
        kind: 'invalid',
        code: 'InvalidResponse',
      })
      break
    }

    let body = null
    if (raw) {
      try {
        body = JSON.parse(raw)
      } catch {
        body = null
      }
    }

    if (isSuccessBody(response.status, body)) return body

    const info = classifyError(response.status, isPlainObject(body) ? body : {})
    lastError = new BssError(info.message || `Alibaba Cloud BSS HTTP ${response.status}`, {
      kind: info.kind,
      code: info.code || (body === null ? 'UnreadableResponse' : `HTTP_${response.status}`),
      bssCode: info.code,
      httpStatus: response.status,
      retryable: info.retryable,
    })
    if (!info.retryable) break
  }
  throw lastError || new BssError('Alibaba Cloud BSS request failed', { kind: 'network', retryable: true })
}

export const queryAccountBalance = async (credentials, options = {}) => {
  const body = await callBss({ ...credentials, ...options, action: 'QueryAccountBalance', params: {} })
  const data = isPlainObject(body) && isPlainObject(body.Data) ? body.Data : null
  if (!data) {
    throw new BssError('QueryAccountBalance returned no Data object', { kind: 'invalid', code: 'MissingData' })
  }
  const available = toNumber(data.AvailableAmount)
  const cash = toNumber(data.AvailableCashAmount)
  if (available === null && cash === null) {
    throw new BssError('QueryAccountBalance returned no usable amounts', {
      kind: 'invalid',
      code: 'InvalidAmounts',
    })
  }
  return {
    available,
    cash,
    credit: toNumber(data.CreditAmount),
    currency: text(data.Currency).toUpperCase() || 'CNY',
  }
}

const couponRows = (body) => {
  const data = isPlainObject(body) && isPlainObject(body.Data) ? body.Data : null
  if (!data) return []
  for (const key of ['CashCoupon', 'CouponList', 'Coupon']) {
    const value = data[key]
    if (Array.isArray(value)) return value
    if (isPlainObject(value)) {
      for (const nested of ['CouponInfo', 'CashCoupon', 'Coupon']) {
        if (Array.isArray(value[nested])) return value[nested]
      }
      if (typeof value.Balance !== 'undefined') return [value]
    }
  }
  return Array.isArray(data) ? data : []
}

export const normalizeCoupons = (body) =>
  couponRows(body)
    .filter(isPlainObject)
    .map((row) => ({
      id: text(row.CashCouponId ?? row.CouponId ?? row.Id),
      no: text(row.CashCouponNo ?? row.CouponNo),
      description: text(row.Description ?? row.Remark),
      granted: parseTime(row.GrantedTime ?? row.GrantTime),
      amount: toNumber(row.Balance ?? row.SurplusAmount) ?? 0,
      nominal: toNumber(row.NominalValue ?? row.TotalAmount) ?? 0,
      status: text(row.Status),
      effective: parseTime(row.EffectiveTime ?? row.StartTime),
      expiry: parseTime(row.ExpiryTime ?? row.EndTime),
      applicableProducts: text(row.ApplicableProducts),
      applicableScenarios: text(row.ApplicableScenarios),
    }))

const normalizeRules = (rules) => {
  if (Array.isArray(rules)) return { version: COUPON_RULES.version, rules }
  if (isPlainObject(rules) && Array.isArray(rules.rules)) {
    const version = Number(rules.version)
    return { version: Number.isFinite(version) ? version : COUPON_RULES.version, rules: rules.rules }
  }
  return COUPON_RULES
}

const includesAny = (value, needles) => {
  const haystack = text(value).toLowerCase()
  if (!haystack) return false
  return needles
    .map((needle) => text(needle).toLowerCase())
    .filter(Boolean)
    .some((needle) => haystack.includes(needle))
}

const includesExactAny = (value, needles) => {
  const tokens = text(value)
    .toLowerCase()
    .split(/[,，;；、|/]+/)
    .map((token) => token.trim())
    .filter(Boolean)
  return needles
    .map((needle) => text(needle).toLowerCase())
    .filter(Boolean)
    .some((needle) => tokens.includes(needle))
}

const hasRuleConditions = (match) =>
  RULE_CONDITION_KEYS.some((key) =>
    Array.isArray(match[key]) ? match[key].length > 0 : text(match[key]) !== '',
  )

const matchesRule = (coupon, rule, now) => {
  if (!isPlainObject(rule) || rule.enabled === false) return false
  if (rule.confidence !== 'verified' || !COUPON_CATEGORIES.has(rule.category)) return false
  const validFrom = rule.validFrom ? Date.parse(rule.validFrom) : null
  const validUntil = rule.validUntil ? Date.parse(rule.validUntil) : null
  if (rule.validFrom && !Number.isFinite(validFrom)) return false
  if (rule.validUntil && !Number.isFinite(validUntil)) return false
  if (Number.isFinite(validFrom) && now < validFrom) return false
  if (Number.isFinite(validUntil) && now > validUntil) return false
  const match = isPlainObject(rule.match) ? rule.match : {}
  if (!hasRuleConditions(match)) return false
  const productsAny = Array.isArray(match.productsAny) && match.productsAny.length > 0
  const productsExactAny = Array.isArray(match.productsExactAny) && match.productsExactAny.length > 0
  if (productsAny || productsExactAny) {
    const matched =
      (productsAny && includesAny(coupon.applicableProducts, match.productsAny)) ||
      (productsExactAny && includesExactAny(coupon.applicableProducts, match.productsExactAny))
    if (!matched) return false
  }
  const productsNone = Array.isArray(match.productsNone) && match.productsNone.length > 0
  const productsExactNone = Array.isArray(match.productsExactNone) && match.productsExactNone.length > 0
  if (productsNone || productsExactNone) {
    const excluded =
      (productsNone && includesAny(coupon.applicableProducts, match.productsNone)) ||
      (productsExactNone && includesExactAny(coupon.applicableProducts, match.productsExactNone))
    if (!text(coupon.applicableProducts) || excluded) return false
  }
  if (Array.isArray(match.scenariosAny) && match.scenariosAny.length) {
    if (!includesAny(coupon.applicableScenarios, match.scenariosAny)) return false
  }
  if (Array.isArray(match.descriptionAny) && match.descriptionAny.length) {
    if (!includesAny(coupon.description, match.descriptionAny)) return false
  }
  if (Array.isArray(match.nominalAny) && match.nominalAny.length) {
    const nominal = toNumber(coupon.nominal)
    if (nominal === null || !match.nominalAny.map(Number).includes(nominal)) return false
  }
  if (match.grantedFrom || match.grantedUntil) {
    const granted = parseTime(coupon.granted)
    if (granted === null) return false
    if (match.grantedFrom) {
      const from = Date.parse(match.grantedFrom)
      if (!Number.isFinite(from) || granted < from) return false
    }
    if (match.grantedUntil) {
      const until = Date.parse(match.grantedUntil)
      if (!Number.isFinite(until) || granted > until) return false
    }
  }
  return true
}

export const classifyCoupon = (coupon, rules = COUPON_RULES, now = Date.now()) => {
  const ruleSet = normalizeRules(rules)
  const inactive = (reason) => ({
    category: 'unknown',
    confidence: 'unverified',
    reason,
    active: false,
    ruleId: null,
    ruleVersion: ruleSet.version,
    student: false,
  })
  if (!isPlainObject(coupon)) return inactive('代金券数据无效')
  const amount = toNumber(coupon.amount)
  if (!(amount > 0)) return inactive('余额为 0 或无效')
  const status = text(coupon.status).toLowerCase()
  if (!status) return inactive('缺少 Status 字段')
  if (!ACTIVE_COUPON_STATUSES.has(status)) return inactive(`状态不可用：${text(coupon.status)}`)
  const effective = parseTime(coupon.effective)
  const expiry = parseTime(coupon.expiry)
  if (effective === null) return inactive('缺少有效生效时间')
  if (effective > now) return inactive('尚未生效')
  if (expiry === null) return inactive('缺少有效到期时间')
  if (expiry <= now) return inactive('已过期')
  if (!text(coupon.applicableProducts)) {
    return { ...inactive('缺少 ApplicableProducts，无法确认百炼适用范围'), active: true }
  }
  if (!text(coupon.applicableScenarios)) {
    return { ...inactive('缺少 ApplicableScenarios，无法确认百炼适用范围'), active: true }
  }
  for (const rule of ruleSet.rules) {
    if (!matchesRule(coupon, rule, now)) continue
    return {
      category: rule.category,
      confidence: 'verified',
      reason: text(rule.reason) || '匹配已验证的百炼券规则',
      active: true,
      ruleId: text(rule.id),
      ruleVersion: ruleSet.version,
      student: rule.category === 'bailian' && Boolean(rule.student),
    }
  }
  return { ...inactive('未匹配到已验证的百炼券规则'), active: true }
}

const sumCouponAmounts = (coupons) =>
  round2(
    coupons.reduce((cents, coupon) => {
      const amount = toNumber(coupon.amount)
      return cents + Math.round((amount === null ? 0 : amount) * 100)
    }, 0) / 100,
  )

const nearestCouponExpiry = (coupons) => {
  let nearestAt = null
  let nearestCents = 0
  for (const coupon of coupons) {
    const expiry = parseTime(coupon.expiry)
    if (!Number.isFinite(expiry)) continue
    const amount = toNumber(coupon.amount)
    const amountCents = Math.round((amount === null ? 0 : amount) * 100)
    if (nearestAt === null || expiry < nearestAt) {
      nearestAt = expiry
      nearestCents = amountCents
    } else if (expiry === nearestAt) {
      nearestCents += amountCents
    }
  }
  return nearestAt === null ? null : { at: new Date(nearestAt).toISOString(), amount: round2(nearestCents / 100) }
}

export const summarizeCoupons = (coupons, now = Date.now(), rules = COUPON_RULES) => {
  const ruleSet = normalizeRules(rules)
  const active = []
  const bailianCoupons = []
  const unknownCoupons = []
  const notBailianCoupons = []
  for (const coupon of Array.isArray(coupons) ? coupons : []) {
    const classification = classifyCoupon(coupon, ruleSet, now)
    if (!classification.active) continue
    const entry = { ...coupon, classification }
    active.push(entry)
    if (classification.category === 'bailian') bailianCoupons.push(entry)
    else if (classification.category === 'not_bailian') notBailianCoupons.push(entry)
    else unknownCoupons.push(entry)
  }
  const studentCoupons = bailianCoupons.filter((coupon) => coupon.classification.student)
  const otherBailianCoupons = bailianCoupons.filter((coupon) => !coupon.classification.student)
  const bailianCouponBalance = sumCouponAmounts(bailianCoupons)
  return {
    total: bailianCouponBalance,
    count: bailianCoupons.length,
    active,
    activeTotal: sumCouponAmounts(active),
    activeCount: active.length,
    bailianCouponBalance,
    bailianCount: bailianCoupons.length,
    bailianCoupons,
    studentCouponBalance: studentCoupons.length ? sumCouponAmounts(studentCoupons) : null,
    studentCount: studentCoupons.length,
    studentCoupons,
    otherBailianCouponBalance: sumCouponAmounts(otherBailianCoupons),
    otherBailianCount: otherBailianCoupons.length,
    otherBailianCoupons,
    unknownCouponBalance: sumCouponAmounts(unknownCoupons),
    unknownCount: unknownCoupons.length,
    unknownCoupons,
    notBailianCouponBalance: sumCouponAmounts(notBailianCoupons),
    notBailianCount: notBailianCoupons.length,
    notBailianCoupons,
    nearest: nearestCouponExpiry(bailianCoupons),
    rulesVersion: ruleSet.version,
  }
}

export const queryCashCoupons = async (credentials, options = {}) => {
  const body = await callBss({ ...credentials, ...options, action: 'QueryCashCoupons', params: {} })
  return normalizeCoupons(body)
}

