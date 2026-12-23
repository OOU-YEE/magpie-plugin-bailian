// Magpie / OpenCode provider plugin for Alibaba Cloud Bailian models and BSS billing.

import { createHash } from 'node:crypto'
import pkg from './package.json' with { type: 'json' }
import { ICON } from './icon.mjs'
import {
  DEFAULT_BASE_URL,
  NPM,
  BailianModelsError,
  fetchBailianModels,
  normalizeBaseURL,
  validateBailianKey,
} from './bailian.mjs'
import {
  BSS_ENDPOINT,
  BssError,
  STS_ENDPOINTS,
  queryAccountBalance,
  queryCallerIdentity,
  queryCashCoupons,
  summarizeCoupons,
} from './bss.mjs'
import {
  OAUTH_SITES,
  OAuthError,
  buildAuthorizeUrl,
  createPkce,
  exchangeAuthorizationCode,
  exchangeOAuthForSts,
  normalizeOAuthSite,
  refreshOAuthToken,
  startOAuthCallback,
} from './oauth.mjs'

const ID = 'bailian-billing'
const DISPLAY_NAME = 'Bailian Student Edition'
const LEGACY_DISPLAY_NAMES = new Set(['Bailian Billing', 'Bailian Complete'])
const SOURCE = `magpie-plugin-bailian/${pkg.version}`
const TIMEOUT_MS = 20_000
const IDENTITY_TIMEOUT_MS = 1_000
const CACHE_TTL_MS = 60_000
const RETRY_DELAY_MS = 250
const MAX_ERROR = 400
const OAUTH_REFRESH_LEAD_MS = 120_000
const OAUTH_STS_EARLY_MS = 60_000
const MAX_BILLING_CACHE_ENTRIES = 128
const MAX_STS_CACHE_ENTRIES = 64

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const text = (value) => (typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '')

const round2 = (value) => Math.round((value + Number.EPSILON) * 100) / 100

const normalizeAccessKeyId = (value) => text(value)
const normalizeSecret = (value) => text(value)
const normalizeApiKey = (value) =>
  text(value)
    .replace(/^bearer\s+/i, '')
    .replace(/[\s\u200B-\u200D\u2060\uFEFF]/g, '')

export const normalizeEndpoint = (value) => {
  const raw = text(value) || BSS_ENDPOINT
  let url = null
  try {
    url = new URL(raw)
  } catch {
    throw new Error('BSS endpoint must be a valid https URL')
  }
  if (url.protocol !== 'https:') throw new Error('BSS endpoint must use https')
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('BSS endpoint must not contain credentials, a query, or a fragment')
  }
  return url.origin + url.pathname
}

const requiredValidator = (what) => (value) => {
  const out = text(value)
  if (out) return undefined
  return `${what} is required. · 缺少${what}，请填写后再继续。`
}

export const maskAccessKeyId = (value) => {
  const raw = normalizeAccessKeyId(value)
  if (!raw) return ''
  if (raw.length <= 4) return raw[0] + '***'
  if (raw.length <= 10) return raw.slice(0, 2) + '****' + raw.slice(-2)
  return raw.slice(0, 4) + '****' + raw.slice(-4)
}

export const scrub = (value, secrets = []) => {
  let out = value === null || value === undefined ? '' : String(value)
  const list = Array.isArray(secrets)
    ? secrets.filter((secret) => typeof secret === 'string' && secret.length >= 4).sort((a, b) => b.length - a.length)
    : []
  for (const secret of list) out = out.split(secret).join('[redacted]')
  return out
    .replace(
      /((?:access[_-]?key[_-]?(?:id|secret)|security[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|token|client[_-]?secret|api[_-]?key|signature|authorization)["']?\s*[=:]\s*["']?)(?:(?:Bearer|Basic)\s+)?[^\s&,;"']+/gi,
      '$1[redacted]',
    )
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
}

const boundedError = (message, secrets) => scrub(message, secrets).slice(0, MAX_ERROR)

const MSG_NO_AUTH =
  'Alibaba Cloud billing: no browser OAuth or AccessKey sign-in was saved. Sign in again to enable the balance card. · 阿里云余额：没有保存浏览器 OAuth 或 AccessKey 登录信息，请重新登录以启用余额卡片。'

const MSG_AUTH =
  'Alibaba Cloud rejected these credentials or they expired. Sign in again. · 阿里云凭据无效或已过期，请重新登录。'

const MSG_PERMISSION =
  'The signed-in Alibaba Cloud identity needs BSS read permissions bss:DescribeAcccount and bss:DescribeCoupons. For a RAM user, attach a read-only policy. · 当前阿里云身份缺少 BSS 只读权限：需要 bss:DescribeAcccount 与 bss:DescribeCoupons；RAM 用户请绑定只读策略。'

const MSG_NETWORK =
  'Could not reach Alibaba Cloud BSS. Check network or proxy and try again. · 无法连接阿里云 BSS，请检查网络或代理后重试。'

const MSG_INVALID =
  'Alibaba Cloud BSS returned an unreadable response. Try again later. · 阿里云 BSS 返回了无法解析的响应，请稍后重试。'

const MSG_NO_BILLING_AUTH =
  'Bailian: this sign-in has an API Key only, so billing is not available. Sign in again with Alibaba Cloud browser authorization or a RAM AccessKey to enable the balance card. · 当前登录仅包含 API Key，未绑定阿里云登录，无法显示余额卡片；重新登录并使用浏览器授权或只读 AccessKey 即可启用。'

const MSG_OAUTH_LOGIN =
  'Alibaba Cloud OAuth sign-in failed or expired. Start browser sign-in again. · 阿里云 OAuth 登录失败或已过期，请重新发起浏览器授权。'

const MSG_OAUTH_REFRESH =
  'Alibaba Cloud OAuth sign-in has expired. Start browser sign-in again. · 阿里云 OAuth 登录已失效，请重新发起浏览器授权。'

const MSG_OAUTH_APP =
  'Alibaba Cloud did not allow the official-cli OAuth app for this identity. An administrator must install official-cli under RAM > OAuth apps and add the current RAM user or role to its allowed identities. · 当前身份未获准使用 official-cli OAuth 应用。请由管理员在 RAM 控制台的 OAuth 应用中安装 official-cli，并将当前 RAM 用户或角色加入允许访问身份。'

const MSG_OAUTH_NETWORK =
  'Could not reach Alibaba Cloud OAuth. Check network or proxy and try again. · 无法连接阿里云 OAuth，请检查网络或代理后重试。'

const MSG_OAUTH_INVALID =
  'Alibaba Cloud OAuth returned an unreadable response. Try again later. · 阿里云 OAuth 返回了无法解析的响应，请稍后重试。'

const MSG_OAUTH_TOKEN_REVOKED =
  'Alibaba Cloud OAuth Access Token was revoked or invalidated on the server before its local expiry. Magpie will try refreshing it; if this persists, sign in again. · 阿里云 OAuth Access Token 已被服务端提前作废或失效（尚未到本地过期时间），Magpie 会尝试刷新；若仍失败请重新授权。'

const MSG_API_AUTH =
  'Bailian rejected this API Key. Sign in again with a valid Bailian API Key. · 百炼 API Key 无效或被拒绝，请重新登录并填写有效 API Key。'

const MSG_API_PERMISSION =
  'Bailian refused this API Key. Check the API Key, workspace, and baseURL. · 百炼 API Key 被拒绝，请检查 Key、业务空间与 baseURL。'

const MSG_API_NETWORK =
  'Could not reach Bailian to verify the API Key. Check network or proxy and try again. · 无法连接百炼校验 API Key，请检查网络或代理后重试。'

const MSG_API_INVALID =
  'Bailian /models returned an unreadable response. Check baseURL and try again. · 百炼 /models 返回了无法解析的响应，请检查 baseURL 后重试。'

const MSG_API_KEY_CHARS =
  'The Bailian API Key contains invalid or invisible characters. Copy the key again from the Bailian console. · 百炼 API Key 含无效或不可见字符，请从百炼控制台重新复制。'

const msgServer = (status) =>
  `Alibaba Cloud BSS returned HTTP ${status || '5xx'}. Try again later. · 阿里云 BSS 返回 HTTP ${status || '5xx'}，请稍后重试。`

const errorDetail = (parts) => {
  const clean = parts.map((part) => text(part)).filter(Boolean)
  return clean.length ? ` (${clean.join(' · ')})` : ''
}

const bssErrorDetail = (error) =>
  errorDetail([
    error.httpStatus ? `HTTP ${error.httpStatus}` : '',
    error.bssCode || error.code,
    error.kind === 'bss' || error.kind === 'invalid' ? error.message : '',
  ])

const oauthErrorDetail = (error) =>
  errorDetail([
    error.stage,
    error.httpStatus ? `HTTP ${error.httpStatus}` : '',
    error.oauthCode,
    error.kind === 'network' ? '' : error.description || (error.kind === 'invalid' ? error.message : ''),
  ])

const modelsErrorDetail = (error) =>
  errorDetail([
    error.status ? `HTTP ${error.status}` : '',
    error.code,
    error.kind === 'network' ? error.detail : '',
  ])

const describeBssError = (error, secrets = []) => {
  if (error instanceof BssError) {
    if (error.kind === 'auth') return boundedError(MSG_AUTH + bssErrorDetail(error), secrets)
    if (error.kind === 'permission') return boundedError(MSG_PERMISSION + bssErrorDetail(error), secrets)
    if (error.kind === 'network') return boundedError(MSG_NETWORK + bssErrorDetail(error), secrets)
    if (error.kind === 'server') return boundedError(msgServer(error.httpStatus) + bssErrorDetail(error), secrets)
    if (error.kind === 'invalid') return boundedError(MSG_INVALID + bssErrorDetail(error), secrets)
    const code = error.bssCode || error.code
    const detail = code ? ` (${code}) ${error.message || ''}` : error.message || ''
    return boundedError(`Alibaba Cloud BSS error:${detail}`, secrets)
  }
  return boundedError(error && error.message ? error.message : MSG_INVALID, secrets)
}

const describeOAuthError = (error, secrets = [], stage = 'login') => {
  if (error instanceof OAuthError) {
    if (stage === 'exchange' && isTokenInvalidError(error)) {
      return boundedError(MSG_OAUTH_TOKEN_REVOKED + oauthErrorDetail(error), secrets)
    }
    if (error.kind === 'auth') {
      return boundedError((stage === 'refresh' ? MSG_OAUTH_REFRESH : MSG_OAUTH_LOGIN) + oauthErrorDetail(error), secrets)
    }
    if (error.kind === 'permission') return boundedError(MSG_OAUTH_APP + oauthErrorDetail(error), secrets)
    if (error.kind === 'network') return boundedError(MSG_OAUTH_NETWORK + oauthErrorDetail(error), secrets)
    if (error.kind === 'server') {
      return boundedError(
        `Alibaba Cloud OAuth returned HTTP ${error.httpStatus || '5xx'}. Try again later. · 阿里云 OAuth 返回 HTTP ${error.httpStatus || '5xx'}，请稍后重试。` +
          oauthErrorDetail(error),
        secrets,
      )
    }
    if (error.kind === 'local' && error.message) return boundedError(error.message, secrets)
    if (error.kind === 'invalid') return boundedError(MSG_OAUTH_INVALID + oauthErrorDetail(error), secrets)
  }
  return boundedError(error && error.message ? error.message : MSG_OAUTH_INVALID, secrets)
}

const describeModelsError = (error, secrets = []) => {
  if (error instanceof BailianModelsError) {
    if (error.kind === 'auth' && error.code === 'InvalidApiKeyCharacters') {
      return boundedError(MSG_API_KEY_CHARS, secrets)
    }
    if (error.kind === 'auth') return boundedError(MSG_API_AUTH + modelsErrorDetail(error), secrets)
    if (error.kind === 'permission') return boundedError(MSG_API_PERMISSION + modelsErrorDetail(error), secrets)
    if (error.kind === 'network') return boundedError(MSG_API_NETWORK + modelsErrorDetail(error), secrets)
    if (error.kind === 'invalid') return boundedError(MSG_API_INVALID + modelsErrorDetail(error), secrets)
    if (error.kind === 'server' || error.kind === 'http') {
      const status = error.status || 'HTTP'
      return boundedError(
        `Bailian /models returned HTTP ${status}. Try again later. · 百炼 /models 返回 HTTP ${status}，请稍后重试。` +
          modelsErrorDetail(error),
        secrets,
      )
    }
  }
  return boundedError(error && error.message ? error.message : MSG_API_INVALID, secrets)
}

const couponErrorDisplay = (error) => {
  if (error instanceof BssError) {
    if (error.kind === 'permission') return '读取失败：缺少 bss:DescribeCoupons · unavailable'
    if (error.kind === 'network') return '读取失败：网络不可用 · unavailable'
    if (error.kind === 'server') return '读取失败：BSS 暂时不可用 · unavailable'
    if (error.kind === 'auth') return '读取失败：登录已失效 · unavailable'
  }
  return '读取失败 · unavailable'
}

export const formatMoney = (amount, currency) => {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return null
  const code = text(currency).toUpperCase() || 'CNY'
  const two = new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount)
  if (code === 'CNY' || code === 'RMB') return { balance: round2(amount), text: '¥' + two, unit: 'CNY' }
  if (code === 'USD') return { balance: round2(amount), text: '$' + two, unit: 'USD' }
  if (code === 'JPY') {
    const zero = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(amount)
    return { balance: round2(amount), text: 'JP¥' + zero, unit: 'JPY' }
  }
  return { balance: round2(amount), text: `${two} ${code}`, unit: code }
}

const DATA_STATUS_NAME = '数据状态'

const isoTime = (value) => {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : ''
}

const dateOnly = (value, timeZone = 'Asia/Shanghai') => {
  const date = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
      .formatToParts(date)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value]),
  )
  return `${parts.year}-${parts.month}-${parts.day}`
}

const applyDataStatus = (value, status, at) => {
  const iso = isoTime(at)
  const windows = (Array.isArray(value.windows) ? value.windows : []).filter(
    (window) => window && window.name !== DATA_STATUS_NAME,
  )
  if (iso && status !== 'live') {
    windows.push({
      name: DATA_STATUS_NAME,
      display: status === 'cached' ? `缓存 · 查询于 ${iso}` : `实时查询 · ${iso}`,
      aside: true,
    })
  }
  const out = { ...value, windows, dataStatus: status }
  if (iso) out.queriedAt = iso
  return out
}

export const buildUsage = ({
  balance,
  coupons = null,
  couponError = null,
  user = '',
  now = Date.now(),
  rules,
  dataStatus = 'live',
  queriedAt = now,
} = {}) => {
  const windows = []
  let main = null
  const currency = balance && balance.currency ? balance.currency : 'CNY'
  const available = balance ? formatMoney(balance.available, currency) : null
  const cash = balance ? formatMoney(balance.cash, currency) : null
  const wallet = (name, money, note = '') => ({
    name,
    balance: money.balance,
    balanceText: note ? `${money.text} · ${note}` : money.text,
    unit: money.unit,
    aside: true,
  })
  const display = (name, message) => ({ name, display: message, aside: true })
  const summary = couponError ? null : coupons ? summarizeCoupons(coupons, now, rules) : null
  const hasBailian = Boolean(summary && summary.bailianCount > 0)
  const studentMode = Boolean(summary && summary.studentCount > 0)
  const studentCoupons = studentMode ? summary.studentCoupons : []
  const confirmedFace = (coupon) => {
    const amount = Number(coupon.amount)
    const face = Number(coupon.nominal)
    return Number.isFinite(face) && face > 0 && face >= amount ? round2(face) : null
  }
  const allStudentFacesConfirmed =
    studentCoupons.length > 0 && studentCoupons.every((coupon) => confirmedFace(coupon) !== null)
  const firstStudentTime = (field) => {
    const times = studentCoupons
      .map((coupon) => (coupon[field] instanceof Date ? coupon[field].getTime() : Number(coupon[field]) || Date.parse(coupon[field])))
      .filter(Number.isFinite)
    return times.length ? Math.min(...times) : null
  }
  const moneyUnit = currency === 'CNY' || currency === 'RMB' ? '元' : formatMoney(0, currency).unit

  if (couponError) {
    if (available && available.balance > 0) windows.push(wallet('阿里云账户可用额度', available, '独立口径'))
    if (cash && cash.balance > 0) windows.push(wallet('阿里云现金余额', cash, '独立口径'))
    windows.push(display('百炼可用代金券', couponErrorDisplay(couponError)))
  } else {
    if (hasBailian) {
      main = formatMoney(summary.bailianCouponBalance, currency)
      if (studentMode) {
        const remainingTotal = round2(summary.studentCouponBalance)
        const expiryAt = firstStudentTime('expiry')
        if (allStudentFacesConfirmed) {
          const faceTotal = round2(
            studentCoupons.reduce((total, coupon) => total + confirmedFace(coupon), 0),
          )
          const usedTotal = round2(Math.max(0, faceTotal - remainingTotal))
          const ring = {
            name: '学生券',
            used: faceTotal > 0 ? round2((usedTotal / faceTotal) * 100) : 0,
            amount: usedTotal,
            limit: faceTotal,
            unit: moneyUnit,
            aside: true,
          }
          if (Number.isFinite(expiryAt)) {
            ring.runsOutAt = new Date(expiryAt).toISOString()
            ring.runsOut = remainingTotal
          }
          windows.push(ring)
          if (Number.isFinite(expiryAt)) windows.push(display('学生券', `${dateOnly(expiryAt)} 到期`))
        } else {
          const parts = ['面额未确认']
          if (Number.isFinite(expiryAt)) parts.push(`${dateOnly(expiryAt)} 到期`)
          windows.push(display('学生券', parts.join(' · ')))
        }
      }
      for (const coupon of summary.bailianCoupons) {
        if (coupon.classification.student) continue
        const amount = Number(coupon.amount) > 0 ? Number(coupon.amount) : 0
        const face = Number(coupon.nominal)
        const couponExpiry = typeof coupon.expiry === 'string' ? Date.parse(coupon.expiry) : Number(coupon.expiry)
        if (!(Number.isFinite(face) && face >= amount && face > 0)) {
          const parts = [`面额未确认 · 余额 ${formatMoney(amount, currency).text}`]
          if (Number.isFinite(couponExpiry)) parts.push(`${dateOnly(couponExpiry)} 到期`)
          windows.push(display('百炼可用代金券', parts.join(' · ')))
          continue
        }
        const limit = round2(face)
        const remaining = Math.min(amount, limit)
        const usedAmount = round2(Math.max(0, limit - remaining))
        const window = {
          name: '百炼可用代金券',
          used: limit > 0 ? round2((usedAmount / limit) * 100) : 0,
          amount: usedAmount,
          limit,
          unit: moneyUnit,
          aside: true,
        }
        if (Number.isFinite(couponExpiry)) {
          window.runsOutAt = new Date(couponExpiry).toISOString()
          window.runsOut = round2(amount)
        }
        windows.push(window)
      }
      if (studentMode && summary.otherBailianCouponBalance > 0) {
        windows.push(wallet('其他百炼券', formatMoney(summary.otherBailianCouponBalance, currency)))
      }
    } else if (summary) {
      windows.push(
        display('百炼可用代金券', `${formatMoney(0, currency).text} · 未发现已确认适用于百炼的代金券`),
      )
    }
    if (summary) {
      if (summary.unknownCount > 0) {
        windows.push(wallet('待确认代金券', formatMoney(summary.unknownCouponBalance, currency), '不计入百炼额度'))
      }
      if (summary.notBailianCount > 0) {
        windows.push(
          wallet('不适用百炼的代金券', formatMoney(summary.notBailianCouponBalance, currency), '不计入百炼额度'),
        )
      }
    }
    if (available && available.balance > 0) windows.push(wallet('阿里云账户可用额度', available, '独立口径'))
    else if (cash && cash.balance > 0) windows.push(wallet('阿里云现金余额', cash, '独立口径'))
  }

  const planBase = hasBailian
    ? studentMode
      ? '阿里云百炼 · 云工开物学生券'
      : '百炼专用抵扣额度'
    : '阿里云账户额度与代金券'
  const out = {
    kind: 'balance',
    plan: planBase,
    windows,
    signIn: 'kept',
  }
  if (summary) {
    out.bailianCouponBalance = summary.bailianCouponBalance
    out.studentCouponBalance = summary.studentCouponBalance
    out.otherBailianCouponBalance = summary.otherBailianCouponBalance
    out.unknownCouponBalance = summary.unknownCouponBalance
    out.notBailianCouponBalance = summary.notBailianCouponBalance
    out.couponRulesVersion = summary.rulesVersion
  }
  if (available) out.accountAvailableAmount = available.balance
  if (!couponError && main) out.balance = main.text
  const label = text(user)
  if (label) out.user = label
  return applyDataStatus(out, dataStatus, queriedAt)
}

const usageError = (message, secrets, error = null) => ({
  windows: [],
  error: boundedError(message, secrets),
  dataStatus: 'error',
  signIn:
    (error instanceof BssError && error.kind === 'auth') ||
    (error instanceof OAuthError && error.kind === 'auth') ||
    isTokenInvalidError(error)
      ? 'expired'
      : 'kept',
})

const isTokenInvalidError = (error) =>
  error instanceof OAuthError &&
  /invalid_?token|invalid_?grant|invalid_?access_?token|token_?expired|access_?token_?expired/i.test(
    `${error.oauthCode || ''} ${error.message || ''}`,
  )

const cacheGet = (map, key) => {
  if (!map.has(key)) return undefined
  const value = map.get(key)
  map.delete(key)
  map.set(key, value)
  return value
}

const cacheSet = (map, key, value, maxEntries) => {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

const bssCredentials = ({ accessKeyId, accessKeySecret, securityToken, endpoint, deps }) => ({
  accessKeyId,
  accessKeySecret,
  securityToken,
  endpoint,
  fetchImpl: deps.fetchImpl,
  timeoutMs: deps.timeoutMs,
  retry: true,
  retryDelayMs: deps.retryDelayMs,
  now: deps.now(),
})

const endpointForSite = (options, siteType) =>
  normalizeEndpoint((options && options.endpoint) || OAUTH_SITES[siteType].defaultEndpoint)

const formatCallerLabel = (identity) => {
  if (!identity || typeof identity !== 'object') return ''
  const arn = text(identity.arn)
  const suffix = arn.startsWith('acs:') ? arn.slice(arn.lastIndexOf(':') + 1) : ''
  if (suffix) {
    const clean = suffix.replace(/^(?:user|role|assumed-role)\//, '')
    if (clean && clean !== suffix) return `RAM · ${clean}`
  }
  if (identity.userId) return `Alibaba Cloud · ${identity.userId}`
  return identity.accountId ? `Alibaba Cloud · ${identity.accountId}` : ''
}

const markModelsFallback = (models, reason) => {
  const fallback = { ...models }
  Object.defineProperty(fallback, Symbol.for('magpie.fellBack'), {
    value: true,
    enumerable: false,
    configurable: true,
  })
  Object.defineProperty(fallback, Symbol.for('magpie.fellBackWhy'), {
    value: reason,
    enumerable: false,
    configurable: true,
  })
  return fallback
}

const checkFullSignIn = async ({
  apiKey,
  baseURL,
  endpoint,
  accessKeyId,
  accessKeySecret,
  securityToken,
  secrets,
  deps,
  signal,
}) => {
  const controller = new AbortController()
  const onOuterAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', onOuterAbort, { once: true })
  }
  const credentials = { accessKeyId, accessKeySecret, securityToken, endpoint, deps, signal: controller.signal }
  const errors = []
  let notifyFailure = null
  const failedEarly = new Promise((resolve) => {
    notifyFailure = resolve
  })
  const track = (label, promise) =>
    promise.then(
      (value) => ({ label, ok: true, value }),
      (reason) => {
        if (!controller.signal.aborted) {
          errors.push({ label, reason })
          controller.abort()
          notifyFailure()
        }
        return { label, ok: false, reason }
      },
    )
  const modelTask = track(
    'models',
    validateBailianKey(apiKey, {
      baseURL,
      fetchImpl: deps.fetchImpl,
      timeoutMs: deps.timeoutMs,
      signal: controller.signal,
      source: SOURCE,
    }),
  )
  const balanceTask = track(
    'balance',
    queryAccountBalance(credentials, { ...bssCredentials(credentials), signal: controller.signal }),
  )
  const couponTask = track(
    'coupons',
    queryCashCoupons(credentials, { ...bssCredentials(credentials), signal: controller.signal }),
  )
  const formatFailure = () => {
    const modelError = errors.find((item) => item.label === 'models')
    if (modelError) return describeModelsError(modelError.reason, secrets)
    const bssErrors = errors.map((item) => item.reason)
    const authFailure = bssErrors.find((error) => error instanceof BssError && error.kind === 'auth')
    const permissionFailure = bssErrors.find((error) => error instanceof BssError && error.kind === 'permission')
    return describeBssError(authFailure || permissionFailure || bssErrors[0], secrets)
  }
  try {
    if (controller.signal.aborted) return signal?.aborted ? MSG_NETWORK : null
    await Promise.race([Promise.all([modelTask, balanceTask, couponTask]), failedEarly])
    if (signal?.aborted) return MSG_NETWORK
    return errors.length ? formatFailure() : null
  } finally {
    if (signal) signal.removeEventListener('abort', onOuterAbort)
  }
}

const authorize = async (inputs, options, deps, { billing = true } = {}) => {
  const apiKey = normalizeApiKey(inputs && inputs.apiKey)
  const accessKeyId = normalizeAccessKeyId(inputs && inputs.accessKeyId)
  const accessKeySecret = normalizeSecret(inputs && inputs.accessKeySecret)
  const secrets = [apiKey, accessKeySecret, accessKeyId]
  const failed = (message) => ({ type: 'failed', error: boundedError(message, secrets) })

  if (!apiKey) return failed('Bailian API Key is required. · 缺少百炼 API Key。')
  if (/[^\x21-\x7E]/.test(apiKey)) return failed(MSG_API_KEY_CHARS)

  let baseURL = DEFAULT_BASE_URL
  try {
    baseURL = normalizeBaseURL(options && options.baseURL)
  } catch (error) {
    return failed(error.message)
  }

  if (!billing) {
    try {
      await validateBailianKey(apiKey, {
        baseURL,
        fetchImpl: deps.fetchImpl,
        timeoutMs: deps.timeoutMs,
        source: SOURCE,
      })
    } catch (error) {
      return failed(describeModelsError(error, secrets))
    }
    return {
      type: 'success',
      key: apiKey,
      access: apiKey,
      apiKey,
      metadata: { mode: 'model', baseURL },
    }
  }

  if (!accessKeyId) return failed('AccessKey ID is required. · 缺少 AccessKey ID。')
  if (!accessKeySecret) return failed('AccessKey Secret is required. · 缺少 AccessKey Secret。')

  let endpoint = BSS_ENDPOINT
  try {
    endpoint = normalizeEndpoint(options && options.endpoint)
  } catch (error) {
    return failed(error.message)
  }

  const billingError = await checkFullSignIn({
    apiKey,
    baseURL,
    endpoint,
    accessKeyId,
    accessKeySecret,
    secrets,
    deps,
  })
  if (billingError) return failed(billingError)
  const metadata = {
    mode: 'full',
    accessKeyId,
    accessKeySecret,
    baseURL,
    endpoint,
  }
  return {
    type: 'success',
    key: apiKey,
    access: apiKey,
    apiKey,
    accountId: accessKeyId,
    metadata,
  }
}

const makeOAuthAuthorize = (options, deps) => async (inputs, context = {}) => {
  const signInSignal = context && context.signal
  if (signInSignal && signInSignal.aborted) {
    return {
      type: 'failed',
      error: 'Alibaba Cloud OAuth sign-in was cancelled. · 阿里云 OAuth 登录已取消。',
    }
  }
  const apiKey = normalizeApiKey(inputs && inputs.apiKey)
  const secrets = [apiKey]
  if (!apiKey) {
    return { type: 'failed', error: boundedError('Bailian API Key is required. · 缺少百炼 API Key。', secrets) }
  }
  if (/[^\x21-\x7E]/.test(apiKey)) {
    return { type: 'failed', error: boundedError(MSG_API_KEY_CHARS, secrets) }
  }

  let baseURL = DEFAULT_BASE_URL
  let siteType = 'CN'
  let endpoint = BSS_ENDPOINT
  try {
    baseURL = normalizeBaseURL(options && options.baseURL)
    siteType = normalizeOAuthSite(options && options.oauthSite)
    endpoint = endpointForSite(options, siteType)
  } catch (error) {
    const message = error instanceof OAuthError ? describeOAuthError(error, secrets) : error.message
    return { type: 'failed', error: boundedError(message, secrets) }
  }

  const pkce = createPkce()
  let oauthCallback
  try {
    oauthCallback = await startOAuthCallback({
      state: pkce.state,
      ports: deps.oauthPorts,
      timeoutMs: deps.loginTimeoutMs,
      signal: signInSignal,
      complete: async (code, redirectUri, callbackSignal) => {
        const cancelled = { type: 'failed', error: 'Alibaba Cloud OAuth sign-in was cancelled. · 阿里云 OAuth 登录已取消。' }
        let tokens
        try {
          tokens = await exchangeAuthorizationCode({
            siteType,
            code,
            codeVerifier: pkce.codeVerifier,
            redirectUri,
            fetchImpl: deps.fetchImpl,
            timeoutMs: deps.timeoutMs,
            signal: callbackSignal,
            now: deps.now(),
            userAgent: SOURCE,
          })
        } catch (error) {
          if (callbackSignal?.aborted) return cancelled
          return { type: 'failed', error: describeOAuthError(error, secrets) }
        }
        if (callbackSignal?.aborted) return cancelled
        secrets.push(tokens.accessToken, tokens.refreshToken)

        let sts
        try {
          sts = await exchangeOAuthForSts({
            siteType,
            accessToken: tokens.accessToken,
            fetchImpl: deps.fetchImpl,
            timeoutMs: deps.timeoutMs,
            signal: callbackSignal,
            userAgent: SOURCE,
          })
        } catch (error) {
          if (callbackSignal?.aborted) return cancelled
          return { type: 'failed', error: describeOAuthError(error, secrets) }
        }
        if (callbackSignal?.aborted) return cancelled
        secrets.push(sts.accessKeyId, sts.accessKeySecret, sts.securityToken)

        const identityController = new AbortController()
        const onCallbackAbort = () => identityController.abort()
        if (callbackSignal) {
          if (callbackSignal.aborted) identityController.abort()
          else callbackSignal.addEventListener('abort', onCallbackAbort, { once: true })
        }
        const identityPromise = queryCallerIdentity(
          {
            accessKeyId: sts.accessKeyId,
            accessKeySecret: sts.accessKeySecret,
            securityToken: sts.securityToken,
          },
          {
            endpoint: STS_ENDPOINTS[siteType],
            fetchImpl: deps.fetchImpl,
            timeoutMs: Math.min(
              Number(deps.identityTimeoutMs) || IDENTITY_TIMEOUT_MS,
              deps.timeoutMs || IDENTITY_TIMEOUT_MS,
            ),
            signal: identityController.signal,
            now: deps.now(),
          },
        ).catch(() => null)

        let callerIdentity = null
        let settled = false
        try {
          const billingError = await checkFullSignIn({
            apiKey,
            baseURL,
            endpoint,
            accessKeyId: sts.accessKeyId,
            accessKeySecret: sts.accessKeySecret,
            securityToken: sts.securityToken,
            secrets,
            deps,
            signal: callbackSignal,
          })
          if (callbackSignal?.aborted) return cancelled
          if (billingError) return { type: 'failed', error: billingError }

          callerIdentity = await identityPromise
          if (callbackSignal?.aborted) return cancelled
          settled = true
        } finally {
          if (callbackSignal) callbackSignal.removeEventListener('abort', onCallbackAbort)
          if (!settled) identityController.abort()
        }

        const userLabel = formatCallerLabel(callerIdentity)
        const credential = {
          type: 'success',
          access: tokens.accessToken,
          expires: tokens.expiresAt,
          ...(callerIdentity && (callerIdentity.userId || callerIdentity.accountId)
            ? { accountId: callerIdentity.userId || callerIdentity.accountId }
            : {}),
          metadata: {
            mode: 'oauth',
            apiKey,
            baseURL,
            endpoint,
            oauthSiteType: siteType,
            ...(userLabel ? { userLabel } : {}),
          },
        }
        if (tokens.refreshToken) credential.refresh = tokens.refreshToken
        return credential
      },
    })
  } catch (error) {
    return { type: 'failed', error: describeOAuthError(error, secrets) }
  }

  const waitForCallback = (callbackContext = {}) => {
    const callbackSignal = callbackContext && callbackContext.signal
    if (callbackSignal) {
      const onAbort = () => oauthCallback.cancel()
      if (callbackSignal.aborted) onAbort()
      else {
        callbackSignal.addEventListener('abort', onAbort, { once: true })
        oauthCallback.result.finally(() => callbackSignal.removeEventListener('abort', onAbort)).catch(() => {})
      }
    }
    return oauthCallback.result
  }

  return {
    url: buildAuthorizeUrl({
      siteType,
      redirectUri: oauthCallback.redirectUri,
      state: pkce.state,
      codeChallenge: pkce.codeChallenge,
    }),
    instructions:
      'Sign in with an Alibaba Cloud identity that is allowed to use the official-cli OAuth app, then approve access. · 请使用已获准访问 official-cli OAuth 应用的身份登录并授权。',
    method: 'auto',
    callback: waitForCallback,
  }
}

const refreshOAuthCredential = (options, deps) => async (auth) => {
  if (!isPlainObject(auth) || auth.type !== 'oauth') return undefined
  const accessToken = text(auth.access)
  const refreshToken = text(auth.refresh)
  if (!accessToken || !refreshToken) return undefined
  const meta = isPlainObject(auth.metadata) ? auth.metadata : {}
  const apiKey = normalizeApiKey(meta.apiKey)
  const secrets = [apiKey, accessToken, refreshToken]

  let siteType = 'CN'
  try {
    siteType = normalizeOAuthSite(meta.oauthSiteType || (options && options.oauthSite))
  } catch (error) {
    throw new Error(describeOAuthError(error, secrets, 'refresh'))
  }

  let tokens
  try {
    tokens = await refreshOAuthToken({
      siteType,
      refreshToken,
      fetchImpl: deps.fetchImpl,
      timeoutMs: deps.timeoutMs,
      now: deps.now(),
      userAgent: SOURCE,
    })
  } catch (error) {
    const message = describeOAuthError(error, secrets, 'refresh')
    if (error instanceof OAuthError && error.kind === 'auth') {
      throw Object.assign(new Error(message), { signIn: 'expired' })
    }
    throw new Error(message)
  }

  return {
    access: tokens.accessToken,
    refresh: tokens.refreshToken || refreshToken,
    expires: tokens.expiresAt,
  }
}

const makeLoginMethods = (options, deps) => {
  const apiKeyPrompt = {
    type: 'password',
    key: 'apiKey',
    message: 'Bailian API Key (starts with sk-). · 百炼 API Key（通常以 sk- 开头）。',
    placeholder: 'sk-...',
    validate: requiredValidator('Bailian API Key'),
  }
  const accessKeyIdPrompt = {
    type: 'text',
    key: 'accessKeyId',
    message: 'Alibaba Cloud AccessKey ID (read-only RAM user). · 阿里云 AccessKey ID（建议使用只读 RAM 子账号）。',
    placeholder: 'LTAI...',
    validate: requiredValidator('AccessKey ID'),
  }
  const accessKeySecretPrompt = {
    type: 'password',
    key: 'accessKeySecret',
    message: 'Alibaba Cloud AccessKey Secret. · 阿里云 AccessKey Secret。',
    placeholder: '<AccessKey Secret>',
    validate: requiredValidator('AccessKey Secret'),
  }

  return [
    {
      type: 'oauth',
      id: 'browser',
      label: 'Bailian API Key + Alibaba Cloud browser sign-in (models + balance, recommended) · 百炼模型 + 余额（浏览器授权，推荐）',
      prompts: [apiKeyPrompt],
      authorize: makeOAuthAuthorize(options, deps),
    },
    {
      type: 'api',
      label: 'Bailian API Key + RAM AccessKey (manual compatibility) · 百炼模型 + 余额（手工 AccessKey 兼容）',
      prompts: [apiKeyPrompt, accessKeyIdPrompt, accessKeySecretPrompt],
      authorize: (inputs) => authorize(inputs, options, deps, { billing: true }),
    },
    {
      type: 'api',
      label: 'Bailian API Key only (models only) · 仅百炼模型（不查询余额）',
      prompts: [apiKeyPrompt],
      authorize: (inputs) => authorize(inputs, options, deps, { billing: false }),
    },
  ]
}

const makeConfig = (options = {}) => async (cfg) => {
  if (!cfg || typeof cfg !== 'object') return
  if (!cfg.provider || typeof cfg.provider !== 'object') cfg.provider = {}
  let baseURL = DEFAULT_BASE_URL
  try {
    baseURL = normalizeBaseURL(options && options.baseURL)
  } catch {
    baseURL = DEFAULT_BASE_URL
  }
  const existing = isPlainObject(cfg.provider[ID]) ? cfg.provider[ID] : {}
  const preserveName = existing.name && !LEGACY_DISPLAY_NAMES.has(existing.name) ? existing.name : DISPLAY_NAME
  cfg.provider[ID] = {
    ...existing,
    name: preserveName,
    npm: existing.npm || NPM,
    api: existing.api || baseURL,
    billing: existing.billing || 'payg',
    models: isPlainObject(existing.models) ? existing.models : {},
  }
}

const config = makeConfig()

const modelAuthFrom = (auth) => {
  if (!isPlainObject(auth)) return null
  const meta = isPlainObject(auth.metadata) ? auth.metadata : {}
  const mode = text(meta.mode)
  if (mode !== 'full' && mode !== 'model' && mode !== 'oauth') return null
  const apiKey = normalizeApiKey(meta.apiKey || auth.key)
  if (!apiKey) return null
  let baseURL = DEFAULT_BASE_URL
  try {
    baseURL = normalizeBaseURL(meta.baseURL)
  } catch {
    baseURL = DEFAULT_BASE_URL
  }
  return { apiKey, baseURL }
}

const makeLoader = (options = {}) => async (getAuth) => {
  let auth = null
  try {
    auth = typeof getAuth === 'function' ? await getAuth() : null
  } catch {
    auth = null
  }
  const model = modelAuthFrom(auth)
  if (!model) return {}
  let baseURL = model.baseURL
  try {
    baseURL = normalizeBaseURL((options && options.baseURL) || model.baseURL)
  } catch {
    baseURL = model.baseURL
  }
  return { baseURL, apiKey: model.apiKey }
}

const makeModels = (options, deps) => async (provider, ctx) => {
  const previous = provider && isPlainObject(provider.models) ? provider.models : {}
  const model = modelAuthFrom(ctx && ctx.auth)
  if (!model) return previous
  let baseURL = model.baseURL
  try {
    baseURL = normalizeBaseURL((options && options.baseURL) || model.baseURL)
  } catch {
    baseURL = model.baseURL
  }
  try {
    const live = await fetchBailianModels(model.apiKey, {
      baseURL,
      fetchImpl: deps.fetchImpl,
      timeoutMs: deps.timeoutMs,
      source: SOURCE,
      now: deps.now,
      ...(options && options.modelsDev !== undefined ? { modelsDev: options.modelsDev } : {}),
      ...(options && options.modelsDevPath ? { modelsDevPath: options.modelsDevPath } : {}),
    })
    return live
  } catch (error) {
    if (error instanceof BailianModelsError && (error.kind === 'auth' || error.kind === 'permission')) {
      throw Object.assign(new Error(describeModelsError(error, [model.apiKey])), { signIn: 'expired' })
    }
    const reason = error && error.message ? describeModelsError(error, [model.apiKey]) : '百炼模型列表刷新失败，已保留上次列表。'
    return markModelsFallback(previous, reason)
  }
}

const cacheKeyFor = (...parts) => createHash('sha256').update(parts.join('\n')).digest('hex')

const readBillingCard = async ({
  credentials,
  secrets,
  user,
  endpoint,
  deps,
  cache,
  cacheKey,
  now,
}) => {
  if (deps.cacheTtlMs > 0) {
    const hit = cacheGet(cache, cacheKey)
    if (hit && now - hit.at < deps.cacheTtlMs) return applyDataStatus(hit.value, 'cached', hit.at)
    if (hit) cache.delete(cacheKey)
  }

  const signed = { ...credentials, endpoint, deps }
  const controller = new AbortController()
  let notifyBalanceFailure = null
  const balanceFailedEarly = new Promise((resolve) => {
    notifyBalanceFailure = resolve
  })
  const balanceResultPromise = queryAccountBalance(signed, {
    ...bssCredentials(signed),
    signal: controller.signal,
  }).then(
    (value) => ({ status: 'fulfilled', value }),
    (reason) => {
      notifyBalanceFailure()
      return { status: 'rejected', reason }
    },
  )
  const couponResultPromise = queryCashCoupons(signed, {
    ...bssCredentials(signed),
    signal: controller.signal,
  }).then(
    (value) => ({ status: 'fulfilled', value }),
    (reason) => ({ status: 'rejected', reason }),
  )
  await Promise.race([Promise.all([balanceResultPromise, couponResultPromise]), balanceFailedEarly])
  const balanceResult = await balanceResultPromise
  if (balanceResult.status === 'rejected') {
    controller.abort()
    const error = balanceResult.reason
    return usageError(describeBssError(error, secrets), secrets, error)
  }
  const couponResult = await couponResultPromise

  let coupons = null
  let couponError = null
  if (couponResult.status === 'fulfilled') {
    coupons = couponResult.value
  } else {
    couponError = couponResult.reason
  }

  const value = buildUsage({
    balance: balanceResult.value,
    coupons,
    couponError,
    user,
    now,
    dataStatus: 'live',
    queriedAt: now,
  })
  if (!couponError && deps.cacheTtlMs > 0) cacheSet(cache, cacheKey, { at: now, value }, MAX_BILLING_CACHE_ENTRIES)
  return value
}

const readOAuthSts = async ({ siteType, accessToken, deps, stsCache, force = false }) => {
  const now = deps.now()
  const key = cacheKeyFor('sts', siteType, accessToken)
  if (!force) {
    const hit = cacheGet(stsCache, key)
    if (hit && hit.expiration - now > OAUTH_STS_EARLY_MS) return hit
    if (hit) stsCache.delete(key)
  }
  const sts = await exchangeOAuthForSts({
    siteType,
    accessToken,
    fetchImpl: deps.fetchImpl,
    timeoutMs: deps.timeoutMs,
    userAgent: SOURCE,
  })
  const time = deps.now()
  for (const [entryKey, entry] of stsCache) {
    if (!entry || entry.expiration - time <= OAUTH_STS_EARLY_MS) stsCache.delete(entryKey)
  }
  cacheSet(stsCache, key, sts, MAX_STS_CACHE_ENTRIES)
  return sts
}

const makeUsage = (options, deps, cache, stsCache = new Map()) => async (getAuth) => {
  let auth = null
  try {
    auth = typeof getAuth === 'function' ? await getAuth() : null
  } catch {
    auth = null
  }
  const meta = auth && isPlainObject(auth.metadata) ? auth.metadata : {}
  const mode = text(meta.mode)
  const apiKey = normalizeApiKey(meta.apiKey || (auth && auth.key))
  if (mode === 'model') return usageError(MSG_NO_BILLING_AUTH, [apiKey])

  if (mode === 'oauth') {
    const accessToken = text(auth && auth.access)
    const refreshToken = text(auth && auth.refresh)
    const secrets = [apiKey, accessToken, refreshToken]
    if (!accessToken) return usageError(MSG_NO_AUTH, secrets)

    let siteType = 'CN'
    let endpoint = BSS_ENDPOINT
    try {
      siteType = normalizeOAuthSite(meta.oauthSiteType || (options && options.oauthSite))
      endpoint = normalizeEndpoint((options && options.endpoint) || meta.endpoint || OAUTH_SITES[siteType].defaultEndpoint)
    } catch (error) {
      const message = error instanceof OAuthError ? describeOAuthError(error, secrets) : error.message
      return usageError(message, secrets)
    }

    const now = deps.now()
    const cacheKey = cacheKeyFor('oauth', siteType, endpoint, accessToken)
    if (deps.cacheTtlMs > 0) {
      const hit = cacheGet(cache, cacheKey)
      if (hit && now - hit.at < deps.cacheTtlMs) return applyDataStatus(hit.value, 'cached', hit.at)
      if (hit) cache.delete(cacheKey)
    }

    let sts
    try {
      sts = await readOAuthSts({ siteType, accessToken, deps, stsCache })
    } catch (error) {
      if (isTokenInvalidError(error)) {
        return usageError(MSG_OAUTH_TOKEN_REVOKED + oauthErrorDetail(error), secrets, error)
      }
      return usageError(describeOAuthError(error, secrets, 'exchange'), secrets, error)
    }
    secrets.push(sts.accessKeyId, sts.accessKeySecret, sts.securityToken)
    const readCard = (stsCredentials) =>
      readBillingCard({
        credentials: stsCredentials,
        secrets,
        user: text(meta.userLabel) || 'Alibaba Cloud OAuth',
        endpoint,
        deps,
        cache,
        cacheKey,
        now,
      })
    const card = await readCard({
      accessKeyId: sts.accessKeyId,
      accessKeySecret: sts.accessKeySecret,
      securityToken: sts.securityToken,
    })
    if (card.dataStatus === 'error' && card.signIn === 'expired') {
      cache.delete(cacheKey)
      stsCache.delete(cacheKeyFor('sts', siteType, accessToken))
      try {
        const refreshed = await readOAuthSts({ siteType, accessToken, deps, stsCache, force: true })
        if (refreshed.accessKeyId !== sts.accessKeyId || refreshed.expiration !== sts.expiration) {
          secrets.push(refreshed.accessKeyId, refreshed.accessKeySecret, refreshed.securityToken)
          return readCard({
            accessKeyId: refreshed.accessKeyId,
            accessKeySecret: refreshed.accessKeySecret,
            securityToken: refreshed.securityToken,
          })
        }
      } catch {
        // Keep the original billing card result when the retry exchange fails.
      }
    }
    return card
  }

  const accessKeyId = normalizeAccessKeyId(meta.accessKeyId)
  let accessKeySecret = normalizeSecret(meta.accessKeySecret)
  if (!accessKeySecret && (!mode || mode === 'billing')) accessKeySecret = normalizeSecret(auth && auth.key)
  const secrets = [apiKey, accessKeySecret, accessKeyId]
  if (!accessKeyId || !accessKeySecret) return usageError(MSG_NO_AUTH, secrets)

  let endpoint = BSS_ENDPOINT
  try {
    endpoint = normalizeEndpoint((options && options.endpoint) || meta.endpoint)
  } catch (error) {
    return usageError(error.message, secrets)
  }

  const now = deps.now()
  const cacheKey = cacheKeyFor('access-key', endpoint, accessKeyId, accessKeySecret)
  return readBillingCard({
    credentials: { accessKeyId, accessKeySecret },
    secrets,
    user: maskAccessKeyId(accessKeyId),
    endpoint,
    deps,
    cache,
    cacheKey,
    now,
  })
}

const createHooks = ({ options = {}, deps = {} } = {}) => {
  const resolvedDeps = {
    fetchImpl: deps.fetchImpl || globalThis.fetch,
    now: deps.now || Date.now,
    timeoutMs: deps.timeoutMs ?? TIMEOUT_MS,
    retryDelayMs: deps.retryDelayMs ?? RETRY_DELAY_MS,
    cacheTtlMs: deps.cacheTtlMs ?? CACHE_TTL_MS,
    loginTimeoutMs: deps.loginTimeoutMs ?? 300_000,
    oauthPorts: deps.oauthPorts,
  }
  const cache = new Map()
  const stsCache = new Map()
  return {
    config: makeConfig(options),
    auth: {
      provider: ID,
      icon: ICON,
      methods: makeLoginMethods(options, resolvedDeps),
      loader: makeLoader(options),
      refreshLead: OAUTH_REFRESH_LEAD_MS,
      rotating: true,
      refresh: refreshOAuthCredential(options, resolvedDeps),
      usage: makeUsage(options, resolvedDeps, cache, stsCache),
    },
    provider: {
      id: ID,
      models: makeModels(options, resolvedDeps),
    },
  }
}

export const BailianBillingPlugin = async (_input, options) => createHooks({ options })

export const _internal = {
  ID,
  DISPLAY_NAME,
  SOURCE,
  BSS_ENDPOINT,
  DEFAULT_BASE_URL,
  NPM,
  TIMEOUT_MS,
  IDENTITY_TIMEOUT_MS,
  CACHE_TTL_MS,
  OAUTH_REFRESH_LEAD_MS,
  normalizeEndpoint,
  normalizeBaseURL,
  normalizeAccessKeyId,
  normalizeSecret,
  normalizeApiKey,
  maskAccessKeyId,
  scrub,
  boundedError,
  dateOnly,
  formatCallerLabel,
  describeBssError,
  describeModelsError,
  formatMoney,
  applyDataStatus,
  buildUsage,
  authorize,
  makeOAuthAuthorize,
  refreshOAuthCredential,
  makeLoginMethods,
  makeUsage,
  readOAuthSts,
  modelAuthFrom,
  makeConfig,
  makeLoader,
  makeModels,
  createHooks,
  config,
}

