export const DEFAULT_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
export const NPM = '@ai-sdk/openai-compatible'

const DEFAULT_TIMEOUT_MS = 20_000
const PAGE_LIMIT = 100
const MAX_PAGES = 20
const MAX_BODY = 1 << 20

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const text = (value) => (typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '')

export class BailianModelsError extends Error {
  constructor(message, options = {}) {
    super(message)
    this.name = 'BailianModelsError'
    this.kind = options.kind || 'invalid'
    this.status = Number.isFinite(options.status) ? options.status : 0
    this.code = options.code || ''
    this.detail = options.detail || ''
  }
}

export const normalizeBaseURL = (value) => {
  const raw = text(value) || DEFAULT_BASE_URL
  let url = null
  try {
    url = new URL(raw)
  } catch {
    throw new Error('Bailian baseURL must be a valid https URL')
  }
  if (url.protocol !== 'https:') throw new Error('Bailian baseURL must use https')
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('Bailian baseURL must not contain credentials, a query, or a fragment')
  }
  const path = url.pathname.replace(/\/+$/, '')
  return url.origin + path
}

const timeoutSignal = (ms) => {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return { signal: AbortSignal.timeout(ms), dispose: () => {} }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  return { signal: controller.signal, dispose: () => clearTimeout(timer) }
}

const requestModelsPage = async ({
  apiKey,
  baseURL,
  limit = PAGE_LIMIT,
  after = '',
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  source = '',
}) => {
  const key = text(apiKey)
    .replace(/^bearer\s+/i, '')
    .replace(/[\s\u200B-\u200D\u2060\uFEFF]/g, '')
  if (!key) throw new BailianModelsError('Bailian API Key is required', { kind: 'auth', code: 'MissingApiKey' })
  if (/[^\x21-\x7E]/.test(key)) {
    throw new BailianModelsError('Bailian API Key contains invalid characters', {
      kind: 'auth',
      code: 'InvalidApiKeyCharacters',
    })
  }
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch is not available')
  const base = normalizeBaseURL(baseURL)
  const query = new URLSearchParams()
  query.set('limit', String(Math.min(PAGE_LIMIT, Math.max(1, Number(limit) || PAGE_LIMIT))))
  if (after) query.set('after', after)
  const url = `${base}/models?${query}`
  const headers = { accept: 'application/json', authorization: 'Bearer ' + key }
  if (source) headers['user-agent'] = source

  let response = null
  let raw = ''
  let timeout = null
  try {
    timeout = timeoutSignal(timeoutMs)
    response = await fetchImpl(url, { method: 'GET', headers, signal: timeout.signal })
    raw = await response.text()
  } catch (error) {
    const cause = error && error.cause
    const detail = [
      error && error.message,
      cause && (cause.code || cause.message) ? [cause.code, cause.message].filter(Boolean).join(' ') : '',
    ]
      .filter(Boolean)
      .join('; ')
      .slice(0, 200)
    throw new BailianModelsError('Could not reach Bailian to read models', {
      kind: 'network',
      code: (error && error.name) || 'NetworkError',
      detail,
    })
  } finally {
    if (timeout && typeof timeout.dispose === 'function') timeout.dispose()
  }

  if (!Number.isFinite(response.status) || raw.length > MAX_BODY) {
    throw new BailianModelsError('Bailian /models returned an invalid response', {
      kind: 'invalid',
      code: 'InvalidResponse',
    })
  }

  let body = null
  if (raw) {
    try {
      body = JSON.parse(raw)
    } catch {
      body = null
    }
  }

  if (response.status === 401) {
    throw new BailianModelsError('Bailian rejected the API Key', { kind: 'auth', status: response.status })
  }
  if (response.status === 403) {
    throw new BailianModelsError('Bailian refused the API Key', {
      kind: 'permission',
      status: response.status,
    })
  }
  if (response.status === 429 || response.status >= 500) {
    throw new BailianModelsError(`Bailian /models returned HTTP ${response.status}`, {
      kind: 'server',
      status: response.status,
    })
  }
  if (!response.ok) {
    throw new BailianModelsError(`Bailian /models returned HTTP ${response.status}`, {
      kind: 'http',
      status: response.status,
    })
  }
  if (!isPlainObject(body) || !Array.isArray(body.data)) {
    throw new BailianModelsError('Bailian /models returned an unreadable response', {
      kind: 'invalid',
      code: 'MissingData',
    })
  }
  return body
}

export const validateBailianKey = async (apiKey, options = {}) => {
  await requestModelsPage({ ...options, apiKey, limit: 1 })
  return true
}

const fetchBailianModelRows = async (apiKey, options = {}) => {
  const rows = []
  const seenIds = new Set()
  const seenCursors = new Set()
  let after = ''

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const body = await requestModelsPage({ ...options, apiKey, limit: PAGE_LIMIT, after })
    for (const row of body.data) {
      if (!isPlainObject(row)) continue
      const id = text(row.id)
      if (!id || seenIds.has(id)) continue
      seenIds.add(id)
      rows.push(row)
    }
    const lastId = text(body.last_id)
    if (body.has_more !== true || !lastId || seenCursors.has(lastId)) break
    seenCursors.add(lastId)
    after = lastId
  }
  return rows
}

const NON_CHAT_PATTERNS = [
  /(?:^|[-_/.])embedding(?:$|[-_/.])/i,
  /(?:^|[-_/.])rerank(?:$|[-_/.])/i,
  /(?:^|[-_/.])(?:tts|asr|speech|audio|s2s|realtime|livetranslate)(?:$|[-_/.])/i,
  /(?:^|[-_/.])(?:qwen-image|wan\d|wanx|z-image|flux|stable-diffusion|text-to-image|image-gen|video-gen|t2i|t2v|i2v|r2v)(?:$|[-_/.])/i,
]

export const isNonChatModel = (id) => {
  if (typeof id !== 'string' || !id) return false
  return NON_CHAT_PATTERNS.some((pattern) => pattern.test(id))
}

export const isVisionModel = (id) => {
  if (typeof id !== 'string' || !id) return false
  return /(?:^|[-_/.])(?:vl|vision|qvq|omni|ocr)(?:$|[-_/.])|(?:^|[/])gui-plus(?:$|[-_.])|deepseek-ocr|kimi-k(?:2\.[5-9]|[3-9])|qwen3\.(?:5|6)-(?:plus|flash|27b|35b|122b|397b)|qwen3\.7-(?:plus|flash)|qwen3\.8-(?:max|flash|omni|27b)|qwen4-(?:max|35b)|xiaomi\/mimo-v2\.6/i.test(
    id,
  )
}

export const isReasoningModel = (id) => {
  if (typeof id !== 'string' || !id) return false
  const leaf = id.toLowerCase().split('/').pop()
  if (/^qwen-(?:plus|flash)(?:$|[-_.])/.test(leaf) && !/character/.test(leaf)) return true
  return /(?:^|[-_/.])(?:qwq|qvq)(?:$|[-_.])|qwen(?:3(?:\.[0-9]+)?|4)(?:$|[-_.])|deepseek-(?:r1|v3\.[1-9]|v4)|kimi-k(?:2\.[5-9]|[3-9])|glm-(?:4\.[5-9]|[5-9])|minimax-m(?:2\.[5-9]|[3-9])|step-(?:3\.[5-9]|[4-9])|mimo-v2\.[6-9]|ling-3\.[1-9]/i.test(
    id,
  )
}

const isToolModel = (id) => {
  if (typeof id !== 'string' || !id) return false
  return !/(?:^|[-_/.])(?:qwen-long|qwen-mt-(?:plus|flash|lite|uni)|qwen-vl-ocr|qwen-plus-character|qwen-flash-character|tongyi-intent-detect-v3)(?:$|[-_/.])|(?:^|[-_/.])ocr(?:$|[-_/.])/i.test(
    id,
  )
}

const LIMIT_RULES = [
  [/^qwen-long(?:$|[-_.])/, 10_000_000, 8_192],
  [/^qwen-deep-research/, 1_000_000, 32_768],
  [/^(?:qwen-plus|qwen-flash)-character$/, 32_768, 4_096],
  [/^(?:tongyi-intent-detect-v3)/, 8_192, 1_024],
  [/^qwen4-max(?:$|[-_.])/, 1_000_000, 131_072],
  [/^qwen4-/, 1_000_000, 65_536],
  [/^qwen3\.8-(?:max|flash|omni)/, 1_000_000, 131_072],
  [/^qwen3\.8-/, 262_144, 65_536],
  [/^qwen3\.7-/, 1_000_000, 131_072],
  [/^qwen3\.6-(?:plus|flash)/, 1_000_000, 65_536],
  [/^qwen3\.6-/, 262_144, 65_536],
  [/^qwen3\.5-(?:plus|flash)/, 1_000_000, 65_536],
  [/^qwen3\.5-omni/, 1_000_000, 131_072],
  [/^qwen3\.5-/, 262_144, 65_536],
  [/^qwen3-vl/, 262_144, 32_768],
  [/^qwen3-coder/, 1_000_000, 65_536],
  [/^qwen3-omni/, 65_536, 16_384],
  [/^qwen-vl-ocr/, 34_096, 4_096],
  [/^qwen-doc-turbo/, 131_072, 8_192],
  [/^qwen-mt-/, 16_384, 8_192],
  [/^qwen-(?:plus|flash|turbo)/, 1_000_000, 32_768],
  [/^qwen-max/, 32_768, 8_192],
  [/^kimi-k3/, 1_048_576, 131_072],
  [/^kimi-k2\.(?:6|7|8)/, 262_144, 32_768],
  [/^kimi-k2\.5/, 262_144, 98_304],
  [/^deepseek-v4/, 1_000_000, 131_072],
  [/^deepseek-(?:r1|v3\.[1-9])/, 163_840, 65_536],
  [/^glm-5\.[2-4]/, 1_000_000, 131_072],
  [/^glm-5\.1/, 202_752, 131_072],
  [/^glm-5(?:$|[-_.])/, 202_752, 16_384],
  [/^minimax-m(?:3|4)/, 1_000_000, 131_072],
  [/^minimax-m2\.(?:1|5|7)/, 204_800, 32_768],
  [/^step-3\.7/, 262_144, 131_072],
  [/^ling-3\.[1-9]/, 1_048_576, 131_072],
  [/^mimo-v2\.[6-9]/, 1_048_576, 131_072],
]

const modelLimit = (id) => {
  const leaf = id.toLowerCase().split('/').pop()
  for (const [pattern, context, output] of LIMIT_RULES) {
    if (pattern.test(leaf)) return { context, output }
  }
  return { context: 131_072, output: 32_768 }
}

const createdDate = (value) => {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e11 ? value * 1000 : value
    return new Date(ms).toISOString().slice(0, 10)
  }
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value)
    if (Number.isFinite(numeric) && numeric > 0) {
      const ms = numeric < 1e11 ? numeric * 1000 : numeric
      return new Date(ms).toISOString().slice(0, 10)
    }
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString().slice(0, 10)
  }
  return ''
}

export const modelFromRow = (row, { baseURL = DEFAULT_BASE_URL } = {}) => {
  if (!isPlainObject(row)) return null
  const id = text(row.id)
  if (!id || isNonChatModel(id)) return null
  const url = normalizeBaseURL(baseURL)
  const vision = isVisionModel(id)
  const reasoning = isReasoningModel(id)
  const toolcall = isToolModel(id)
  const limit = modelLimit(id)
  return {
    id,
    name: text(row.display_name) || text(row.name) || id,
    api: { id, url, npm: NPM },
    status: 'active',
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit,
    capabilities: {
      temperature: true,
      reasoning,
      attachment: vision,
      toolcall,
      input: { text: true, image: vision, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: createdDate(row.created ?? row.created_at ?? row.release_date),
    variants: {},
  }
}

export const modelsFromRows = (rows, options = {}) => {
  const out = {}
  for (const row of Array.isArray(rows) ? rows : []) {
    const model = modelFromRow(row, options)
    if (model && !(model.id in out)) out[model.id] = model
  }
  return out
}

export const fetchBailianModels = async (apiKey, options = {}) => {
  const rows = await fetchBailianModelRows(apiKey, options)
  return modelsFromRows(rows, { baseURL: normalizeBaseURL(options.baseURL) })
}
