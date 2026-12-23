import os from 'node:os'
import path from 'node:path'

export const DEFAULT_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
export const NPM = '@ai-sdk/openai-compatible'

const DEFAULT_TIMEOUT_MS = 20_000
const PAGE_LIMIT = 100
const MAX_PAGES = 20
const MAX_BODY = 1 << 20
const METADATA_CACHE_TTL_MS = 60 * 60_000

const METADATA_PROVIDERS = Object.freeze([
  { id: 'alibaba-cn', host: 'dashscope.aliyuncs.com' },
  { id: 'alibaba', host: 'dashscope-intl.aliyuncs.com' },
])

// models.dev's catalog on disk is already kept in sync by Magpie. Merge it as
// metadata only: model ids always come from the account's live /models list.
const defaultModelsDevPath = () => {
  const cacheHome = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')
  return path.join(cacheHome, 'magpie', 'models.json')
}

export const readModelsDevCatalog = async (catalogFile) => {
  let stat = null
  try {
    const fs = await import('node:fs/promises')
    stat = await fs.stat(catalogFile)
  } catch {
    return null
  }
  if (!stat.isFile() || stat.size > 64 << 20) return null
  try {
    const fs = await import('node:fs/promises')
    const parsed = JSON.parse(await fs.readFile(catalogFile, 'utf8'))
    if (!isPlainObject(parsed)) return null
    const catalog = {}
    for (const { id, host } of METADATA_PROVIDERS) {
      const entry = parsed[id]
      if (isPlainObject(entry) && isPlainObject(entry.models)) catalog[id] = { host, models: entry.models }
    }
    return Object.keys(catalog).length ? catalog : null
  } catch {
    return null
  }
}

const modelsDevCache = new Map()
const modelsDevInflight = new Map()

export const loadModelsDevCatalog = async (options = {}) => {
  const now = typeof options.now === 'function' ? options.now() : Date.now()
  if (options.modelsDev !== undefined) return options.modelsDev
  const ttl = options.modelsDevTtlMs ?? METADATA_CACHE_TTL_MS
  const file = options.modelsDevPath || defaultModelsDevPath()
  const cached = modelsDevCache.get(file)
  if (cached && now - cached.at < ttl) return cached.value
  if (modelsDevCache.size > 16) {
    for (const [key, entry] of modelsDevCache) {
      if (now - entry.at >= ttl || modelsDevCache.size > 32) modelsDevCache.delete(key)
    }
  }
  if (modelsDevInflight.has(file)) return modelsDevInflight.get(file)
  const task = (async () => {
    try {
      const catalog = file ? await readModelsDevCatalog(file) : null
      // Do not cache a missing/unreadable catalog: the file may appear shortly.
      if (catalog) modelsDevCache.set(file, { at: now, value: catalog })
      return catalog
    } finally {
      modelsDevInflight.delete(file)
    }
  })()
  modelsDevInflight.set(file, task)
  return task
}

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

const readBodyText = async (response, maxBytes, abort) => {
  const headers = response && response.headers
  const lengthHeader = headers && typeof headers.get === 'function' ? headers.get('content-length') : null
  if (lengthHeader !== null && lengthHeader !== '') {
    const declared = Number(lengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      abort()
      try { await response.body?.cancel?.() } catch {}
      throw new BailianModelsError('Bailian /models response exceeded size limit', { kind: 'invalid', code: 'BodyTooLarge' })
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
            throw new BailianModelsError('Bailian /models response exceeded size limit', {
              kind: 'invalid',
              code: 'BodyTooLarge',
            })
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
    throw new BailianModelsError('Bailian /models response exceeded size limit', {
      kind: 'invalid',
      code: 'BodyTooLarge',
    })
  }
  return raw
}

const requestModelsPage = async ({
  apiKey,
  baseURL,
  limit = PAGE_LIMIT,
  after = '',
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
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
  const localAbort = new AbortController()
  try {
    timeout = timeoutSignal(timeoutMs)
    const combined = combineSignals(combineSignals(timeout.signal, signal), localAbort.signal)
    response = await fetchImpl(url, { method: 'GET', headers, signal: combined })
    raw = await readBodyText(response, MAX_BODY, () => localAbort.abort())
  } catch (error) {
    if (error instanceof BailianModelsError && error.code === 'BodyTooLarge') throw error
    const cause = error && error.cause
      if (signal && signal.aborted) {
        throw new BailianModelsError('Bailian model listing was cancelled', {
          kind: 'network',
          code: 'Aborted',
        })
      }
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

  if (!Number.isFinite(response.status)) {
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
  return !/(?:^|[-_/.])(?:qwen-mt-(?:plus|flash|lite|uni)|qwen-vl-ocr|qwen-plus-character|qwen-flash-character|tongyi-intent-detect-v3)(?:$|[-_/.])|(?:^|[-_/.])ocr(?:$|[-_/.])/i.test(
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

const metadataFor = (id, catalog, baseURL) => {
  if (!isPlainObject(catalog)) return null
  let host = ''
  try {
    host = new URL(baseURL).hostname
  } catch {
    host = ''
  }
  const preferred = METADATA_PROVIDERS.find((p) => host === p.host || host.endsWith('.' + p.host))
  const sources = preferred
    ? [preferred.id, ...METADATA_PROVIDERS.map((p) => p.id).filter((x) => x !== preferred.id)]
    : METADATA_PROVIDERS.map((p) => p.id)
  for (const providerId of sources) {
    const models = catalog[providerId]?.models
    if (!isPlainObject(models)) continue
    const meta = models[id] || Object.values(models).find((m) => isPlainObject(m) && (m.canonical_model_id || '').split('/').pop() === id)
    if (isPlainObject(meta)) return meta
  }
  return null
}

const positiveInt = (value) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0)
const MODALITY_KEYS = ['text', 'image', 'audio', 'video', 'pdf']

const modalitiesFromMeta = (list, fallback) => {
  const out = { ...fallback }
  if (Array.isArray(list)) {
    for (const key of MODALITY_KEYS) {
      if (list.includes(key)) out[key] = true
    }
  }
  return out
}

const modelTag = (limit, vision, reasoning) => {
  if (limit.context >= 1_000_000) return '1M ctx'
  if (vision) return 'vision'
  if (reasoning) return 'thinking'
  return ''
}

const effortVariants = (levels) => Object.fromEntries(levels.map((level) => [level, { reasoningEffort: level }]))

// Only levels documented by Bailian Chat Completions `reasoning_effort` for the
// given family; other hybrid models rely on enable_thinking and are left empty.
const reasoningVariants = (id) => {
  const leaf = id.toLowerCase().split('/').pop()
  if (/^qwen4-(?:max|35b-a3b)(?:$|[-_.])/.test(leaf)) {
    return effortVariants(['none', 'low', 'medium', 'high', 'xhigh'])
  }
  if (/^qwen3\.(?:8|6)-(?:max|flash|2\.4t-a95b|27b|omni-flash)(?:$|[-_.])/.test(leaf)) {
    return effortVariants(['none', 'low', 'medium', 'xhigh'])
  }
  if (/^glm-(?:5(?:\.[1-4])?|5\.3-(?:prime|flash|flashx))(?:$|[-_.])/.test(leaf)) {
    return effortVariants(['low', 'high', 'max'])
  }
  if (/^deepseek-v4-(?:pro|flash)(?:$|[-_.])/.test(leaf)) {
    return effortVariants(['high', 'max'])
  }
  if (!id.toLowerCase().includes('kimi/') && /^kimi-k3\.1-pro(?:$|[-_.])/.test(leaf)) {
    return effortVariants(['low', 'medium', 'high', 'max'])
  }
  return {}
}

const createdDate = (value) => {
  const toIsoDate = (ms) => {
    const date = new Date(ms)
    return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : ''
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e11 ? value * 1000 : value
    return toIsoDate(ms)
  }
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value)
    if (Number.isFinite(numeric) && numeric > 0) {
      const ms = numeric < 1e11 ? numeric * 1000 : numeric
      return toIsoDate(ms)
    }
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return toIsoDate(parsed)
  }
  return ''
}

export const modelFromRow = (row, options = {}) => {
  if (!isPlainObject(row)) return null
  const id = text(row.id)
  if (!id || isNonChatModel(id)) return null
  const { baseURL = DEFAULT_BASE_URL } = options
  const url = normalizeBaseURL(baseURL)
  const meta = metadataFor(id, options.catalog, url)
  const metaInput = isPlainObject(meta?.modalities) && Array.isArray(meta.modalities.input) ? meta.modalities.input : null
  const vision = meta
    ? typeof meta.attachment === 'boolean'
      ? meta.attachment || Boolean(metaInput?.includes('image'))
      : Boolean(metaInput?.includes('image')) || isVisionModel(id)
    : isVisionModel(id)
  const reasoning = meta && typeof meta.reasoning === 'boolean' ? meta.reasoning : isReasoningModel(id)
  const toolcall = meta && typeof meta.tool_call === 'boolean' ? meta.tool_call : isToolModel(id)
  const inferredLimit = modelLimit(id)
  const limit = {
    context: positiveInt(meta?.limit?.context) || inferredLimit.context,
    output: positiveInt(meta?.limit?.output) || inferredLimit.output,
  }
  const variants = reasoningVariants(id)
  const tag = modelTag(limit, vision, reasoning)
  return {
    id,
    name: text(row.display_name) || text(row.name) || text(meta?.name) || id,
    api: { id, url, npm: NPM },
    status: 'active',
    headers: {},
    options: {},
    limit,
    capabilities: {
      temperature: meta && typeof meta.temperature === 'boolean' ? meta.temperature : true,
      reasoning,
      attachment: vision,
      toolcall,
      input: modalitiesFromMeta(metaInput, {
        text: true,
        image: vision,
        audio: false,
        video: false,
        pdf: false,
      }),
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: createdDate(row.created ?? row.created_at ?? row.release_date),
    variants,
    ...(tag ? { tag } : {}),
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
  const baseURL = normalizeBaseURL(options.baseURL)
  const catalog = await loadModelsDevCatalog(options)
  return modelsFromRows(rows, { baseURL, catalog })
}
