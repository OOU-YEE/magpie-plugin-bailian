import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'

export const OAUTH_SITES = Object.freeze({
  CN: Object.freeze({
    clientId: '4038181954557748008',
    signInBase: 'https://signin.aliyun.com',
    oauthBase: 'https://oauth.aliyun.com',
    defaultEndpoint: 'https://business.aliyuncs.com/',
  }),
  INTL: Object.freeze({
    clientId: '4103531455503354461',
    signInBase: 'https://signin.alibabacloud.com',
    oauthBase: 'https://oauth.alibabacloud.com',
    defaultEndpoint: 'https://business.ap-southeast-1.aliyuncs.com/',
  }),
})

export const OAUTH_CALLBACK_PORTS = Object.freeze([12345, 12346, 12347, 12348, 12349])

const DEFAULT_TIMEOUT_MS = 20_000
const MAX_BODY = 1 << 20
const DEFAULT_LOGIN_TIMEOUT_MS = 300_000
const MAX_ERROR_TEXT = 400

const text = (value) => (typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '')

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const bounded = (value) => text(value).replace(/\s+/g, ' ').slice(0, MAX_ERROR_TEXT)

const normalizeKey = (key) => String(key).replace(/[_-]/g, '').toLowerCase()

const readField = (body, name) => {
  const target = normalizeKey(name)
  for (const [key, value] of Object.entries(body)) {
    if (normalizeKey(key) === target) return value
  }
  return undefined
}

export class OAuthError extends Error {
  constructor(message, options = {}) {
    super(message)
    this.name = 'OAuthError'
    this.kind = options.kind || 'invalid'
    this.stage = options.stage || ''
    this.httpStatus = Number.isFinite(options.httpStatus) ? options.httpStatus : 0
    this.oauthCode = options.oauthCode || ''
    this.description = bounded(options.description || '')
    this.retryable = Boolean(options.retryable)
  }
}

export const normalizeOAuthSite = (value) => {
  const siteType = text(value).toUpperCase() || 'CN'
  if (siteType !== 'CN' && siteType !== 'INTL') {
    throw new OAuthError('oauthSite must be CN or INTL', { kind: 'invalid', stage: 'config' })
  }
  return siteType
}

export const createPkce = () => {
  const codeVerifier = randomBytes(64).toString('base64url')
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
  const state = randomBytes(32).toString('base64url')
  return { codeVerifier, codeChallenge, state }
}

const validateRedirectUri = (value) => {
  let url = null
  try {
    url = new URL(text(value))
  } catch {
    throw new OAuthError('OAuth redirect URI is invalid', { kind: 'invalid', stage: 'authorize' })
  }
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    url.pathname !== '/cli/callback' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new OAuthError('OAuth redirect URI must be a loopback /cli/callback URL', {
      kind: 'invalid',
      stage: 'authorize',
    })
  }
  return url
}

export const buildAuthorizeUrl = ({
  siteType = 'CN',
  redirectUri,
  state,
  codeChallenge,
} = {}) => {
  const site = OAUTH_SITES[normalizeOAuthSite(siteType)]
  validateRedirectUri(redirectUri)
  const cleanState = text(state)
  const cleanChallenge = text(codeChallenge)
  if (!cleanState || !cleanChallenge) {
    throw new OAuthError('OAuth state and code challenge are required', {
      kind: 'invalid',
      stage: 'authorize',
    })
  }
  const url = new URL(site.signInBase + '/oauth2/v1/auth')
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', site.clientId)
  url.searchParams.set('redirect_uri', text(redirectUri))
  url.searchParams.set('state', cleanState)
  url.searchParams.set('code_challenge', cleanChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  return url.toString()
}

const timeoutSignal = (ms) => {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return { signal: AbortSignal.timeout(ms), dispose: () => {} }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  return { signal: controller.signal, dispose: () => clearTimeout(timer) }
}

const combineSignals = (a, b) => {
  if (!b) return a
  if (a.aborted) return a
  if (b.aborted) return b
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') return AbortSignal.any([a, b])
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  a.addEventListener('abort', onAbort, { once: true })
  b.addEventListener('abort', onAbort, { once: true })
  return controller.signal
}

const errorBody = (body) => {
  if (!isPlainObject(body)) return {}
  return {
    code: text(body.error || body.Code),
    description: text(body.error_description || body.Message || body.message),
  }
}

const classifyStatus = (status, body) => {
  const info = errorBody(body)
  if (status === 401 || /invalid_grant|invalid_token|unauthorized/i.test(info.code)) return 'auth'
  if (status === 403) return 'permission'
  if (status === 429 || status >= 500) return 'server'
  return 'invalid'
}

const readBodyText = async (response, maxBytes, abort, stage) => {
  const tooLarge = () =>
    new OAuthError(`Alibaba Cloud OAuth ${stage} response exceeded size limit`, {
      kind: 'invalid',
      stage,
      oauthCode: 'BodyTooLarge',
      retryable: false,
    })
  const headers = response && response.headers
  const lengthHeader = headers && typeof headers.get === 'function' ? headers.get('content-length') : null
  if (lengthHeader !== null && lengthHeader !== '') {
    const declared = Number(lengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      abort()
      try { await response.body?.cancel?.() } catch {}
      throw tooLarge()
    }
  }
  const body = response && response.body
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader()
    const chunks = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value && value.byteLength) {
          total += value.byteLength
          if (total > maxBytes) {
            abort()
            try { await reader.cancel() } catch {}
            throw tooLarge()
          }
          chunks.push(Buffer.from(value.buffer || value, value.byteOffset || 0, value.byteLength))
        }
      }
    } finally {
      try { reader.releaseLock() } catch {}
    }
    return Buffer.concat(chunks, total).toString('utf8')
  }
  const raw = await response.text()
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
    abort()
    throw tooLarge()
  }
  return raw
}

const requestJson = async ({
  url,
  init = {},
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  stage,
}) => {
  if (typeof fetchImpl !== 'function') {
    throw new OAuthError('fetch is not available', { kind: 'network', stage })
  }
  const timeout = timeoutSignal(timeoutMs)
  let response
  let raw = ''
  const signalCombined = combineSignals(timeout.signal, signal)
  const localAbort = new AbortController()
  try {
    response = await fetchImpl(url, {
      ...init,
      signal: combineSignals(signalCombined, localAbort.signal),
    })
    raw = await readBodyText(response, MAX_BODY, () => localAbort.abort(), stage)
  } catch (error) {
    if (error instanceof OAuthError) throw error
    if (signal && signal.aborted) {
      throw new OAuthError('Alibaba Cloud OAuth request was cancelled', {
        kind: 'local',
        stage,
        oauthCode: 'Aborted',
        retryable: false,
      })
    }
    throw new OAuthError('Alibaba Cloud OAuth request failed', {
      kind: 'network',
      stage,
      oauthCode: error && error.name ? error.name : 'NetworkError',
      retryable: true,
    })
  } finally {
    if (typeof timeout.dispose === 'function') timeout.dispose()
  }

  let body = null
  if (raw) {
    try {
      body = JSON.parse(raw)
    } catch {
      body = null
    }
  }
  if (!response.ok) {
    const info = errorBody(body)
    const kind = classifyStatus(response.status, body)
    throw new OAuthError(`Alibaba Cloud OAuth ${stage} failed`, {
      kind,
      stage,
      httpStatus: response.status,
      oauthCode: info.code,
      description: info.description,
      retryable: kind === 'server',
    })
  }
  if (!isPlainObject(body)) {
    throw new OAuthError('Alibaba Cloud OAuth returned an unreadable response', {
      kind: 'invalid',
      stage,
      httpStatus: response.status,
    })
  }
  return body
}

const parseTokens = (body, now, stage) => {
  const accessToken = text(readField(body, 'access_token'))
  const refreshToken = text(readField(body, 'refresh_token'))
  const expiresInValue = Number(readField(body, 'expires_in'))
  const expiresIn = Number.isFinite(expiresInValue) && expiresInValue > 0 ? expiresInValue : 3600
  if (!accessToken) {
    throw new OAuthError('Alibaba Cloud OAuth token response has no access_token', {
      kind: 'invalid',
      stage,
    })
  }
  return {
    accessToken,
    refreshToken,
    expiresIn,
    expiresAt: now + expiresIn * 1000,
    tokenType: text(readField(body, 'token_type')),
  }
}

const formRequest = (userAgent, form) =>
  ({
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': userAgent,
    },
    body: new URLSearchParams(form).toString(),
  })

export const exchangeAuthorizationCode = async ({
  siteType = 'CN',
  code,
  codeVerifier,
  redirectUri,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  now = Date.now(),
  userAgent = 'magpie-plugin-bailian',
} = {}) => {
  const site = OAUTH_SITES[normalizeOAuthSite(siteType)]
  validateRedirectUri(redirectUri)
  const cleanCode = text(code)
  const verifier = text(codeVerifier)
  if (!cleanCode || !verifier) {
    throw new OAuthError('OAuth authorization code and verifier are required', {
      kind: 'invalid',
      stage: 'token',
    })
  }
  const body = await requestJson({
    url: site.oauthBase + '/v1/token',
    init: formRequest(userAgent, {
      grant_type: 'authorization_code',
      code: cleanCode,
      client_id: site.clientId,
      redirect_uri: text(redirectUri),
      code_verifier: verifier,
    }),
    fetchImpl,
    timeoutMs,
    signal,
    stage: 'token',
  })
  return parseTokens(body, now, 'token')
}

export const refreshOAuthToken = async ({
  siteType = 'CN',
  refreshToken,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = Date.now(),
  userAgent = 'magpie-plugin-bailian',
} = {}) => {
  const site = OAUTH_SITES[normalizeOAuthSite(siteType)]
  const refresh = text(refreshToken)
  if (!refresh) {
    throw new OAuthError('OAuth refresh token is missing', {
      kind: 'auth',
      stage: 'refresh',
      oauthCode: 'missing_refresh_token',
    })
  }
  const body = await requestJson({
    url: site.oauthBase + '/v1/token',
    init: formRequest(userAgent, {
      grant_type: 'refresh_token',
      refresh_token: refresh,
      client_id: site.clientId,
    }),
    fetchImpl,
    timeoutMs,
    stage: 'refresh',
  })
  return parseTokens(body, now, 'refresh')
}

export const exchangeOAuthForSts = async ({
  siteType = 'CN',
  accessToken,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  userAgent = 'magpie-plugin-bailian',
} = {}) => {
  const site = OAUTH_SITES[normalizeOAuthSite(siteType)]
  const token = text(accessToken)
  if (!token) {
    throw new OAuthError('OAuth access token is missing', {
      kind: 'auth',
      stage: 'exchange',
      oauthCode: 'missing_access_token',
    })
  }
  const body = await requestJson({
    url: site.oauthBase + '/v1/exchange',
    init: {
      method: 'POST',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'user-agent': userAgent,
      },
    },
    fetchImpl,
    timeoutMs,
    signal,
    stage: 'exchange',
  })
  const accessKeyId = text(readField(body, 'accessKeyId'))
  const accessKeySecret = text(readField(body, 'accessKeySecret'))
  const securityToken = text(readField(body, 'securityToken'))
  const expiration = parseExpiration(readField(body, 'expiration'))
  const missing = []
  if (!accessKeyId) missing.push('accessKeyId')
  if (!accessKeySecret) missing.push('accessKeySecret')
  if (!securityToken) missing.push('securityToken')
  if (!Number.isFinite(expiration)) missing.push('expiration')
  if (missing.length) {
    const serverError = [
      text(readField(body, 'error') || readField(body, 'code')),
      text(readField(body, 'error_description') || readField(body, 'message')),
    ]
      .filter(Boolean)
      .join(': ')
    const keys = Object.keys(body).slice(0, 12).join(', ')
    const context = [
      `missing: ${missing.join(', ')}`,
      serverError ? `server: ${serverError}` : '',
      keys ? `keys: ${keys}` : '',
    ]
      .filter(Boolean)
      .join('; ')
    throw new OAuthError(
      `Alibaba Cloud OAuth returned incomplete temporary credentials (${context})`,
      {
        kind: 'invalid',
        stage: 'exchange',
      },
    )
  }
  return { accessKeyId, accessKeySecret, securityToken, expiration }
}

const parseExpiration = (value) => {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return NaN
    return value < 1e11 ? value * 1000 : value
  }
  const raw = text(value)
  if (!raw) return NaN
  if (/^\d+(?:\.\d+)?$/.test(raw)) return parseExpiration(Number(raw))
  return Date.parse(raw)
}

const escapeHtml = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

const htmlPage = (ok, detail = '') => {
  const title = ok ? 'Authorization successful' : 'Authorization failed'
  const message = ok
    ? 'You can close this window and return to Magpie.'
    : 'Return to Magpie and start the sign-in again.'
  const detailHtml = detail ? `<p style="padding:0.75rem 1rem;border-left:3px solid #b42318;background:#fef3f2">${escapeHtml(detail)}</p>` : ''
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font-family:system-ui,sans-serif;max-width:38rem;margin:12vh auto;padding:0 1.5rem;line-height:1.6"><h1>${title}</h1><p>${message}</p>${detailHtml}<p>${ok ? '授权成功，可以关闭此窗口并返回 Magpie。' : '授权未完成，请返回 Magpie 重新登录。'}</p></body></html>`
}

const sendPage = (response, status, ok, detail = '') => {
  if (!response || response.writableEnded) return
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'text/html; charset=utf-8',
    connection: 'close',
  })
  response.end(htmlPage(ok, detail))
}

const listen = (server, port) =>
  new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })

export const startOAuthCallback = async ({
  state,
  complete,
  ports = OAUTH_CALLBACK_PORTS,
  timeoutMs = DEFAULT_LOGIN_TIMEOUT_MS,
  signal,
  createServerImpl = createServer,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) => {
  if (typeof complete !== 'function') throw new TypeError('complete is required')
  const expectedState = text(state)
  if (!expectedState) throw new TypeError('state is required')

  const abortController = new AbortController()
  let server = null
  let redirectUri = ''
  let settled = false
  let handling = false
  let timer = null
  let abortListener = null
  let settleResult
  const result = new Promise((resolve) => {
    settleResult = resolve
  })

  const finish = (value, { graceful = false } = {}) => {
    if (settled) return
    settled = true
    abortController.abort()
    if (timer) clearTimer(timer)
    if (signal && abortListener) signal.removeEventListener('abort', abortListener)
    if (server) {
      const closing = server
      try { closing.close() } catch {}
      try { closing.closeIdleConnections?.() } catch {}
      if (!graceful && typeof closing.closeAllConnections === 'function') closing.closeAllConnections()
    }
    settleResult(value)
  }

  const handle = async (request, response) => {
    let url
    try {
      url = new URL(request.url || '/', 'http://127.0.0.1')
    } catch {
      sendPage(response, 400, false)
      return
    }
    if (url.pathname !== '/cli/callback') {
      sendPage(response, 404, false)
      return
    }
    if (request.method !== 'GET') {
      sendPage(response, 405, false)
      return
    }
    if (settled || handling) {
      sendPage(response, 409, false)
      return
    }
    if (url.searchParams.get('state') !== expectedState) {
      const detail =
        'The OAuth state did not match this sign-in session. Start sign-in again from Magpie. · OAuth state 与本次登录不匹配，请从 Magpie 重新发起登录。'
      sendPage(response, 400, false, detail)
      return
    }
    if (url.searchParams.has('error')) {
      const oauthCode = bounded(url.searchParams.get('error'))
      const oauthDescription = bounded(url.searchParams.get('error_description'))
      const detail = [`Alibaba Cloud OAuth error: ${oauthCode || 'unknown'}`, oauthDescription].filter(Boolean).join(' · ')
      sendPage(response, 400, false, detail)
      finish({
        type: 'failed',
        error: `${detail}. Start sign-in again. · 阿里云 OAuth 授权未完成，请重新登录。`,
      }, { graceful: true })
      return
    }
    const code = text(url.searchParams.get('code'))
    if (!code || !redirectUri) {
      const detail =
        'Alibaba Cloud did not return an authorization code. Start sign-in again from Magpie. · 阿里云未返回授权码，请从 Magpie 重新发起登录。'
      sendPage(response, 400, false, detail)
      finish({
        type: 'failed',
        error: detail,
      }, { graceful: true })
      return
    }

    handling = true
    let outcome
    try {
      outcome = await complete(code, redirectUri, abortController.signal)
    } catch (error) {
      outcome = {
        type: 'failed',
        error: bounded(error && error.message ? error.message : 'OAuth sign-in failed. · OAuth 登录失败。'),
      }
    } finally {
      handling = false
    }
    if (settled) return
    const ok = Boolean(outcome && outcome.type === 'success')
    sendPage(response, ok ? 200 : 400, ok, ok ? '' : bounded(outcome && outcome.error))
    finish(outcome, { graceful: true })
  }

  for (const port of Array.from(ports || [])) {
    const candidate = createServerImpl((request, response) => {
      handle(request, response).catch(() => {
        sendPage(response, 500, false)
        finish({
          type: 'failed',
          error: 'OAuth sign-in failed while finishing in Magpie. Start sign-in again. · Magpie 完成 OAuth 登录时失败，请重新登录。',
        }, { graceful: true })
      })
    })
    try {
      await listen(candidate, port)
      server = candidate
      break
    } catch (error) {
      try {
        candidate.close()
      } catch {}
      if (error && error.code !== 'EADDRINUSE' && error.code !== 'EACCES') throw error
    }
  }

  if (!server) {
    throw new OAuthError('Could not open an OAuth callback port on 127.0.0.1. Close the conflicting app and retry.', {
      kind: 'local',
      stage: 'authorize',
    })
  }

  const address = server.address()
  const actualPort = address && typeof address === 'object' ? address.port : 0
  redirectUri = `http://127.0.0.1:${actualPort}/cli/callback`
  const timeoutSeconds = Math.max(1, Math.round((Number(timeoutMs) || DEFAULT_LOGIN_TIMEOUT_MS) / 1000))
  const timeoutLabel = timeoutSeconds % 60 === 0 ? `${timeoutSeconds / 60} 分钟` : `${timeoutSeconds} 秒`
  const timeoutLabelEn = timeoutSeconds % 60 === 0 ? `${timeoutSeconds / 60} minute${timeoutSeconds === 60 ? '' : 's'}` : `${timeoutSeconds} seconds`
  server.on('error', () => {
    finish({
      type: 'failed',
      error: 'The local OAuth callback server stopped before sign-in finished. Try again. · 本地 OAuth 回调服务提前停止，请重试。',
    })
  })
  timer = setTimer(() => {
    finish({
      type: 'failed',
      error: `Alibaba Cloud OAuth sign-in timed out after ${timeoutLabelEn}. Try again. · 阿里云 OAuth 登录等待超过 ${timeoutLabel}，请重试。`,
    })
  }, timeoutMs)
  if (timer && typeof timer.unref === 'function') timer.unref()

  const cancel = () =>
    finish({
      type: 'failed',
      error: 'Alibaba Cloud OAuth sign-in was cancelled. · 阿里云 OAuth 登录已取消。',
    })
  if (signal) {
    abortListener = cancel
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', abortListener, { once: true })
  }

  return { redirectUri, result, cancel }
}
