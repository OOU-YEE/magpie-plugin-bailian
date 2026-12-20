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
  queryAccountBalance,
  queryCashCoupons,
  summarizeCoupons,
} from './bss.mjs'

const ID = 'bailian-billing'
const DISPLAY_NAME = 'Bailian Complete'
const SOURCE = `magpie-plugin-bailian-billing/${pkg.version}`
const TIMEOUT_MS = 20_000
const CACHE_TTL_MS = 60_000
const RETRY_DELAY_MS = 250
const MAX_ERROR = 300

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const text = (value) => (typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '')

const round2 = (value) => Math.round((value + Number.EPSILON) * 100) / 100

const normalizeAccessKeyId = (value) => text(value)
const normalizeSecret = (value) => text(value)
const normalizeApiKey = (value) => text(value).replace(/^bearer\s+/i, '')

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
  return url.origin + '/'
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
  return out.replace(
    /((?:access[_-]?key[_-]?(?:id|secret)|api[_-]?key|signature|authorization)\s*[=:]\s*)[^\s&,;"']+/gi,
    '$1[redacted]',
  )
}

const boundedError = (message, secrets) => scrub(message, secrets).slice(0, MAX_ERROR)

const MSG_NO_AUTH =
  'Alibaba Cloud billing: no AccessKey sign-in was saved. Sign in again with a RAM read-only AccessKey. · 阿里云余额：没有保存 AccessKey 登录信息，请重新登录只读 RAM 账号。'

const MSG_AUTH =
  'Alibaba Cloud rejected this AccessKey or Secret. Sign in again. · 阿里云 AccessKey 或 Secret 无效，请重新登录。'

const MSG_PERMISSION =
  'The RAM user needs BSS read permissions bss:DescribeAcccount and bss:DescribeCoupons. · 当前 RAM 用户缺少 BSS 只读权限：需要 bss:DescribeAcccount 与 bss:DescribeCoupons。'

const MSG_NETWORK =
  'Could not reach Alibaba Cloud BSS. Check network or proxy and try again. · 无法连接阿里云 BSS，请检查网络或代理后重试。'

const MSG_INVALID =
  'Alibaba Cloud BSS returned an unreadable response. Try again later. · 阿里云 BSS 返回了无法解析的响应，请稍后重试。'

const MSG_NO_BILLING_AUTH =
  'Bailian: this sign-in has an API Key only, so billing is not available. Sign in again with a RAM AccessKey to enable the balance card. · 当前登录仅包含 API Key，未绑定 RAM AccessKey，无法显示余额卡片；重新登录并填写只读 AccessKey 即可启用。'

const MSG_API_AUTH =
  'Bailian rejected this API Key. Sign in again with a valid Bailian API Key. · 百炼 API Key 无效或被拒绝，请重新登录并填写有效 API Key。'

const MSG_API_PERMISSION =
  'Bailian refused this API Key. Check the API Key, workspace, and baseURL. · 百炼 API Key 被拒绝，请检查 Key、业务空间与 baseURL。'

const MSG_API_NETWORK =
  'Could not reach Bailian to verify the API Key. Check network or proxy and try again. · 无法连接百炼校验 API Key，请检查网络或代理后重试。'

const MSG_API_INVALID =
  'Bailian /models returned an unreadable response. Check baseURL and try again. · 百炼 /models 返回了无法解析的响应，请检查 baseURL 后重试。'

const msgServer = (status) =>
  `Alibaba Cloud BSS returned HTTP ${status || '5xx'}. Try again later. · 阿里云 BSS 返回 HTTP ${status || '5xx'}，请稍后重试。`

const describeBssError = (error, secrets = []) => {
  if (error instanceof BssError) {
    if (error.kind === 'auth') return boundedError(MSG_AUTH, secrets)
    if (error.kind === 'permission') return boundedError(MSG_PERMISSION, secrets)
    if (error.kind === 'network') return boundedError(MSG_NETWORK, secrets)
    if (error.kind === 'server') return boundedError(msgServer(error.httpStatus), secrets)
    if (error.kind === 'invalid') return boundedError(MSG_INVALID, secrets)
    const code = error.bssCode || error.code
    const detail = code ? ` (${code}) ${error.message || ''}` : error.message || ''
    return boundedError(`Alibaba Cloud BSS error:${detail}`, secrets)
  }
  return boundedError(error && error.message ? error.message : MSG_INVALID, secrets)
}

const describeModelsError = (error, secrets = []) => {
  if (error instanceof BailianModelsError) {
    if (error.kind === 'auth') return boundedError(MSG_API_AUTH, secrets)
    if (error.kind === 'permission') return boundedError(MSG_API_PERMISSION, secrets)
    if (error.kind === 'network') return boundedError(MSG_API_NETWORK, secrets)
    if (error.kind === 'invalid') return boundedError(MSG_API_INVALID, secrets)
    if (error.kind === 'server' || error.kind === 'http') {
      const status = error.status || 'HTTP'
      return boundedError(
        `Bailian /models returned HTTP ${status}. Try again later. · 百炼 /models 返回 HTTP ${status}，请稍后重试。`,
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
    if (error.kind === 'auth') return '读取失败：AccessKey 无效 · unavailable'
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

export const buildUsage = ({
  balance,
  coupons = null,
  couponError = null,
  user = '',
  now = Date.now(),
} = {}) => {
  const windows = []
  const currency = balance && balance.currency ? balance.currency : 'CNY'
  const available = balance ? formatMoney(balance.available, currency) : null
  const cash = balance ? formatMoney(balance.cash, currency) : null

  if (available) {
    windows.push({
      name: '可用额度',
      balance: available.balance,
      balanceText: available.text,
      unit: available.unit,
      aside: true,
    })
  }
  if (cash) {
    windows.push({
      name: '现金余额',
      balance: cash.balance,
      balanceText: cash.text,
      unit: cash.unit,
      aside: true,
    })
  }
  if (coupons) {
    const summary = summarizeCoupons(coupons, now)
    const money = formatMoney(summary.total, currency)
    if (money) {
      const window = {
        name: '有效代金券',
        balance: money.balance,
        balanceText: money.text,
        unit: money.unit,
        aside: true,
      }
      if (summary.nearest) {
        window.runsOutAt = summary.nearest.at
        window.runsOut = summary.nearest.amount
      }
      windows.push(window)
    }
  } else if (couponError) {
    windows.push({
      name: '有效代金券',
      display: couponErrorDisplay(couponError),
      aside: true,
    })
  }

  const out = { plan: 'Alibaba Cloud · Pay-As-You-Go', windows, signIn: 'kept' }
  const label = text(user)
  if (label) out.user = label
  return out
}

const usageError = (message, secrets, error = null) => ({
  windows: [],
  error: boundedError(message, secrets),
  signIn: error instanceof BssError && error.kind === 'auth' ? 'expired' : 'kept',
})

const bssCredentials = ({ accessKeyId, accessKeySecret, endpoint, deps }) => ({
  accessKeyId,
  accessKeySecret,
  endpoint,
  fetchImpl: deps.fetchImpl,
  timeoutMs: deps.timeoutMs,
  retry: true,
  retryDelayMs: deps.retryDelayMs,
  now: deps.now(),
})

const authorize = async (inputs, options, deps, { billing = true } = {}) => {
  const apiKey = normalizeApiKey(inputs && inputs.apiKey)
  const accessKeyId = normalizeAccessKeyId(inputs && inputs.accessKeyId)
  const accessKeySecret = normalizeSecret(inputs && inputs.accessKeySecret)
  const secrets = [apiKey, accessKeySecret, accessKeyId]
  const failed = (message) => ({ type: 'failed', error: boundedError(message, secrets) })

  if (!apiKey) return failed('Bailian API Key is required. · 缺少百炼 API Key。')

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

  const modelCheck = validateBailianKey(apiKey, {
    baseURL,
    fetchImpl: deps.fetchImpl,
    timeoutMs: deps.timeoutMs,
    source: SOURCE,
  })
  const credentials = { accessKeyId, accessKeySecret, endpoint, deps }
  const checks = await Promise.allSettled([
    modelCheck,
    queryAccountBalance(credentials, bssCredentials(credentials)),
    queryCashCoupons(credentials, bssCredentials(credentials)),
  ])
  if (checks[0].status === 'rejected') {
    return failed(describeModelsError(checks[0].reason, secrets))
  }
  const failures = checks
    .slice(1)
    .filter((item) => item.status === 'rejected')
    .map((item) => item.reason)
  if (failures.length) {
    const authFailure = failures.find((error) => error instanceof BssError && error.kind === 'auth')
    const permissionFailure = failures.find((error) => error instanceof BssError && error.kind === 'permission')
    const chosen = authFailure || permissionFailure || failures[0]
    return failed(describeBssError(chosen, secrets))
  }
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
      type: 'api',
      label: 'Bailian API Key + RAM AccessKey (models + billing, recommended) · 百炼模型 + 余额（推荐）',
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
  const preserveName = existing.name && existing.name !== 'Bailian Billing' ? existing.name : DISPLAY_NAME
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
  if (mode !== 'full' && mode !== 'model') return null
  const apiKey = normalizeApiKey(auth.key || meta.apiKey)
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
    })
    return Object.keys(live).length ? live : previous
  } catch (error) {
    if (error instanceof BailianModelsError && (error.kind === 'auth' || error.kind === 'permission')) {
      throw Object.assign(new Error(describeModelsError(error, [model.apiKey])), { signIn: 'expired' })
    }
    return previous
  }
}

const cacheKeyFor = (endpoint, accessKeyId, accessKeySecret) =>
  createHash('sha256').update(`${endpoint}\n${accessKeyId}\n${accessKeySecret}`).digest('hex')

const makeUsage = (options, deps, cache) => async (getAuth) => {
  let auth = null
  try {
    auth = typeof getAuth === 'function' ? await getAuth() : null
  } catch {
    auth = null
  }
  const meta = auth && isPlainObject(auth.metadata) ? auth.metadata : {}
  const mode = text(meta.mode)
  const accessKeyId = normalizeAccessKeyId(meta.accessKeyId)
  let accessKeySecret = normalizeSecret(meta.accessKeySecret)
  if (!accessKeySecret && (!mode || mode === 'billing')) accessKeySecret = normalizeSecret(auth && auth.key)
  const apiKey = normalizeApiKey(auth && auth.key)
  const secrets = [apiKey, accessKeySecret, accessKeyId]
  if (mode === 'model') return usageError(MSG_NO_BILLING_AUTH, secrets)
  if (!accessKeyId || !accessKeySecret) return usageError(MSG_NO_AUTH, secrets)

  let endpoint = BSS_ENDPOINT
  try {
    endpoint = normalizeEndpoint((options && options.endpoint) || meta.endpoint)
  } catch (error) {
    return usageError(error.message, secrets)
  }

  const now = deps.now()
  const cacheKey = cacheKeyFor(endpoint, accessKeyId, accessKeySecret)
  if (deps.cacheTtlMs > 0) {
    const hit = cache.get(cacheKey)
    if (hit && now - hit.at < deps.cacheTtlMs) return hit.value
  }

  const credentials = { accessKeyId, accessKeySecret, endpoint, deps }
  const [balanceResult, couponResult] = await Promise.allSettled([
    queryAccountBalance(credentials, bssCredentials(credentials)),
    queryCashCoupons(credentials, bssCredentials(credentials)),
  ])
  if (balanceResult.status === 'rejected') {
    const error = balanceResult.reason
    return usageError(describeBssError(error, secrets), secrets, error)
  }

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
    user: maskAccessKeyId(accessKeyId),
    now,
  })
  if (!couponError && deps.cacheTtlMs > 0) cache.set(cacheKey, { at: now, value })
  return value
}

const createHooks = ({ options = {}, deps = {} } = {}) => {
  const resolvedDeps = {
    fetchImpl: deps.fetchImpl || globalThis.fetch,
    now: deps.now || Date.now,
    timeoutMs: deps.timeoutMs ?? TIMEOUT_MS,
    retryDelayMs: deps.retryDelayMs ?? RETRY_DELAY_MS,
    cacheTtlMs: deps.cacheTtlMs ?? CACHE_TTL_MS,
  }
  const cache = new Map()
  return {
    config: makeConfig(options),
    auth: {
      provider: ID,
      icon: ICON,
      methods: makeLoginMethods(options, resolvedDeps),
      loader: makeLoader(options),
      usage: makeUsage(options, resolvedDeps, cache),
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
  CACHE_TTL_MS,
  normalizeEndpoint,
  normalizeBaseURL,
  normalizeAccessKeyId,
  normalizeSecret,
  normalizeApiKey,
  maskAccessKeyId,
  scrub,
  boundedError,
  describeBssError,
  describeModelsError,
  formatMoney,
  buildUsage,
  authorize,
  makeLoginMethods,
  makeUsage,
  modelAuthFrom,
  makeConfig,
  makeLoader,
  makeModels,
  createHooks,
  config,
}

