import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_BASE_URL,
  NPM,
  BailianModelsError,
  fetchBailianModels,
  isNonChatModel,
  isReasoningModel,
  isVisionModel,
  modelFromRow,
  modelsFromRows,
  normalizeBaseURL,
  loadModelsDevCatalog,
  validateBailianKey,
} from '../bailian.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const API_KEY = 'sk-unit-test-bailian-key'

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

test('normalizeBaseURL keeps the compatible-mode path and rejects unsafe URLs', () => {
  assert.equal(normalizeBaseURL(), DEFAULT_BASE_URL)
  assert.equal(
    normalizeBaseURL('https://dashscope.aliyuncs.com/compatible-mode/v1/'),
    'https://dashscope.aliyuncs.com/compatible-mode/v1',
  )
  assert.equal(
    normalizeBaseURL('https://cn-beijing.maas.qianwenaiapi.com/compatible-mode/v1'),
    'https://cn-beijing.maas.qianwenaiapi.com/compatible-mode/v1',
  )
  assert.throws(() => normalizeBaseURL('http://dashscope.aliyuncs.com/compatible-mode/v1'), /https/)
  assert.throws(() => normalizeBaseURL('not a url'), /valid https URL/)
  assert.throws(() => normalizeBaseURL('https://user@example.com/v1'), /credentials/)
  assert.throws(() => normalizeBaseURL('https://example.com/v1?x=1'), /query/)
  assert.throws(() => normalizeBaseURL('https://example.com/v1#x'), /fragment/)
})

test('non-chat models are excluded while chat and vision models remain', () => {
  for (const id of [
    'text-embedding-v4',
    'gte-rerank-v2',
    'qwen-tts',
    'qwen3-asr-flash',
    'qwen-audio-turbo',
    'qwen-realtime',
    'qwen-image-plus',
    'wan2.5-t2v-preview',
    'wanx-v1',
    'flux-schnell',
    'z-image-turbo',
  ]) {
    assert.equal(isNonChatModel(id), true, id)
  }
  for (const id of ['qwen-plus', 'qwen3-vl-plus', 'deepseek-v3.2', 'kimi-k2.5', 'glm-5']) {
    assert.equal(isNonChatModel(id), false, id)
  }
})

test('modelFromRow maps vision, reasoning, tool calling, limits, and release date', () => {
  const qwen = modelFromRow({
    id: 'qwen3-vl-plus',
    display_name: 'Qwen3 VL Plus',
    created: 1_765_000_000,
  })
  assert.equal(qwen.id, 'qwen3-vl-plus')
  assert.equal(qwen.name, 'Qwen3 VL Plus')
  assert.equal(qwen.api.id, 'qwen3-vl-plus')
  assert.equal(qwen.api.url, DEFAULT_BASE_URL)
  assert.equal(qwen.api.npm, NPM)
  assert.equal(qwen.status, 'active')
  assert.equal(qwen.capabilities.attachment, true)
  assert.equal(qwen.capabilities.input.image, true)
  assert.equal(qwen.capabilities.reasoning, true)
  assert.equal(qwen.capabilities.toolcall, true)
  assert.deepEqual(qwen.limit, { context: 262_144, output: 32_768 })
  assert.equal(qwen.release_date, '2025-12-06')
  assert.equal('cost' in qwen, false)
  assert.equal('free' in qwen, false)
  assert.equal(isVisionModel('qwen3-vl-plus'), true)
  assert.equal(isReasoningModel('deepseek-v3.2'), true)

  const long = modelFromRow({ id: 'qwen-long', created_at: '2026-01-02T03:04:05Z' })
  assert.equal(long.capabilities.attachment, false)
  assert.equal(long.capabilities.toolcall, true)
  assert.deepEqual(long.limit, { context: 10_000_000, output: 8_192 })
  assert.equal(long.release_date, '2026-01-02')
  assert.equal(long.tag, '1M ctx')
  assert.equal(modelFromRow({ id: 'qwen4-max' }).tag, '1M ctx')
  assert.equal(modelFromRow({ id: 'qwen3-vl-plus' }).tag, 'vision')

  assert.equal(modelFromRow({ id: 'qwen-plus', baseURL: 'https://example.com/v1' }).api.url, DEFAULT_BASE_URL)
  assert.equal(modelFromRow({ id: 'text-embedding-v4' }), null)
  assert.equal(modelFromRow({ id: '' }), null)
})

test('modelFromRow exposes documented reasoning_effort variants and leaves unsupported ones empty', () => {
  assert.deepEqual(Object.keys(modelFromRow({ id: 'qwen4-max' }).variants), ['none', 'low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(modelFromRow({ id: 'qwen4-max' }).variants.high, { reasoningEffort: 'high' })
  assert.deepEqual(Object.keys(modelFromRow({ id: 'qwen3.8-max-0902' }).variants), ['none', 'low', 'medium', 'xhigh'])
  assert.deepEqual(Object.keys(modelFromRow({ id: 'deepseek-v4-pro' }).variants), ['high', 'max'])
  assert.deepEqual(Object.keys(modelFromRow({ id: 'glm-5.2' }).variants), ['low', 'high', 'max'])
  assert.deepEqual(Object.keys(modelFromRow({ id: 'kimi-k3.1-pro' }).variants), ['low', 'medium', 'high', 'max'])
  assert.deepEqual(modelFromRow({ id: 'qwen-plus' }).variants, {})
  assert.deepEqual(modelFromRow({ id: 'kimi/kimi-k3.1-pro' }).variants, {})
})

test('modelsFromRows applies a custom baseURL and removes duplicate IDs', () => {
  const models = modelsFromRows(
    [
      { id: 'qwen-plus', display_name: 'First' },
      { id: 'qwen-plus', display_name: 'Second' },
      { id: 'qwen-tts' },
      { id: 'deepseek-v3.2' },
    ],
    { baseURL: 'https://cn-beijing.maas.qianwenaiapi.com/compatible-mode/v1/' },
  )
  assert.deepEqual(Object.keys(models), ['qwen-plus', 'deepseek-v3.2'])
  assert.equal(models['qwen-plus'].name, 'First')
  assert.equal(models['qwen-plus'].api.url, 'https://cn-beijing.maas.qianwenaiapi.com/compatible-mode/v1')
})

test('fetchBailianModels paginates with after/last_id and de-duplicates rows', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), auth: init.headers.authorization })
    const parsed = new URL(String(url))
    const after = parsed.searchParams.get('after')
    if (!after) {
      return jsonResponse({
        object: 'list',
        data: [
          { id: 'qwen-plus' },
          { id: 'text-embedding-v4' },
        ],
        first_id: 'qwen-plus',
        last_id: 'text-embedding-v4',
        has_more: true,
      })
    }
    assert.equal(after, 'text-embedding-v4')
    return jsonResponse({
      object: 'list',
      data: [
        { id: 'qwen-plus' },
        { id: 'deepseek-v3.2' },
      ],
      first_id: 'qwen-plus',
      last_id: 'deepseek-v3.2',
      has_more: false,
    })
  }

  const models = await fetchBailianModels(API_KEY, {
    baseURL: 'https://example.com/compatible-mode/v1/',
    fetchImpl,
    modelsDev: null,
    timeoutMs: 1000,
    source: 'test/1.0',
  })
  assert.equal(calls.length, 2)
  assert.match(calls[0].url, /\/compatible-mode\/v1\/models\?limit=100$/)
  assert.match(calls[1].url, /\/compatible-mode\/v1\/models\?limit=100&after=text-embedding-v4$/)
  assert.equal(calls[0].auth, 'Bearer ' + API_KEY)
  assert.deepEqual(Object.keys(models), ['qwen-plus', 'deepseek-v3.2'])
  assert.equal(models['qwen-plus'].limit.context, 1_000_000)
})

test('fetchBailianModels merges models.dev metadata while keeping live ids authoritative', async () => {
  const catalog = {
    'alibaba-cn': {
      host: 'dashscope.aliyuncs.com',
      models: {
        'qwen-plus': {
          id: 'qwen-plus',
          name: 'Qwen Plus',
          reasoning: false,
          tool_call: true,
          temperature: false,
          attachment: true,
          limit: { context: 1_000_000, output: 65_536 },
          modalities: { input: ['text', 'image', 'video'], output: ['text'] },
        },
        'qwen-offline-not-in-live': { id: 'qwen-offline-not-in-live', name: 'Should not appear' },
      },
    },
  }
  const models = await fetchBailianModels(API_KEY, {
    modelsDev: catalog,
    fetchImpl: async () =>
      jsonResponse({
        data: [{ id: 'qwen-plus' }, { id: 'qwen-max-latest' }],
        has_more: false,
      }),
  })
  assert.deepEqual(Object.keys(models), ['qwen-plus', 'qwen-max-latest'])
  assert.equal(models['qwen-plus'].limit.context, 1_000_000)
  assert.equal(models['qwen-plus'].limit.output, 65_536)
  assert.equal(models['qwen-plus'].capabilities.reasoning, false)
  assert.equal(models['qwen-plus'].capabilities.temperature, false)
  assert.equal(models['qwen-plus'].capabilities.attachment, true)
  assert.equal(models['qwen-plus'].capabilities.input.video, true)
  assert.equal(models['qwen-plus'].tag, '1M ctx')
  // Model absent from the catalog still falls back to regex inference.
  assert.equal(models['qwen-max-latest'].capabilities.toolcall, true)
  assert.equal(models['qwen-max-latest'].limit.context, 32_768)
})

test('fetchBailianModels falls back cleanly when no models.dev catalog exists', async () => {
  const models = await fetchBailianModels(API_KEY, {
    modelsDev: null,
    fetchImpl: async () => jsonResponse({ data: [{ id: 'qwen-max' }], has_more: false }),
  })
  assert.deepEqual(Object.keys(models), ['qwen-max'])
  assert.equal(models['qwen-max'].capabilities.reasoning, false)
})

test('pagination stops when a server repeats the same cursor', async () => {
  let calls = 0
  const models = await fetchBailianModels(API_KEY, {
    modelsDev: null,
    fetchImpl: async () => {
      calls += 1
      return jsonResponse({
        data: [{ id: 'qwen-plus' }],
        last_id: 'same-cursor',
        has_more: true,
      })
    },
    timeoutMs: 1000,
  })
  assert.equal(calls, 2)
  assert.deepEqual(Object.keys(models), ['qwen-plus'])
})

test('validateBailianKey requests one model and classifies HTTP errors', async () => {
  let seen = ''
  await validateBailianKey(API_KEY, {
    fetchImpl: async (url) => {
      seen = String(url)
      return jsonResponse({ data: [] })
    },
    timeoutMs: 1000,
  })
  assert.match(seen, /\?limit=1$/)

  for (const [status, kind] of [
    [401, 'auth'],
    [403, 'permission'],
    [429, 'server'],
    [500, 'server'],
    [400, 'http'],
  ]) {
    await assert.rejects(
      () =>
        validateBailianKey(API_KEY, {
          fetchImpl: async () => jsonResponse({ error: 'bad' }, status),
          timeoutMs: 1000,
        }),
      (error) => {
        assert.ok(error instanceof BailianModelsError)
        assert.equal(error.kind, kind)
        assert.equal(error.status, status)
        return true
      },
    )
  }
})

test('models requests classify network errors and unreadable responses', async () => {
  await assert.rejects(
    () =>
      fetchBailianModels(API_KEY, {
        modelsDev: null,
        fetchImpl: async () => {
          throw new TypeError("Header 'Authorization' has invalid value undefined")
        },
        timeoutMs: 1000,
      }),
    (error) => {
      assert.equal(error.kind, 'network')
      assert.equal(error.code, 'TypeError')
      assert.match(error.detail, /Authorization/)
      return true
    },
  )
  await assert.rejects(
    () =>
      fetchBailianModels('sk-测试key', {
        modelsDev: null,
        fetchImpl: async () => {
          throw new Error('should not fetch')
        },
        timeoutMs: 1000,
      }),
    (error) => error.kind === 'auth' && error.code === 'InvalidApiKeyCharacters',
  )
  await assert.rejects(
    () =>
      fetchBailianModels(API_KEY, {
        modelsDev: null,
        fetchImpl: async () => new Response('<html>bad gateway</html>', { status: 200 }),
        timeoutMs: 1000,
      }),
    (error) => error.kind === 'invalid' && error.code === 'MissingData',
  )
  await assert.rejects(
    () =>
      fetchBailianModels('', {
        modelsDev: null,
        fetchImpl: async () => jsonResponse({ data: [] }),
        timeoutMs: 1000,
      }),
    (error) => error.kind === 'auth' && error.code === 'MissingApiKey',
  )
})

test('fetchBailianModels rejects oversized responses via Content-Length precheck and streaming abort', async () => {
  // 1. Content-Length exceeds MAX_BODY (1 MiB): aborts before reading body chunks
  let precheckRead = false
  let precheckSignal = null
  await assert.rejects(
    () =>
      fetchBailianModels(API_KEY, {
        modelsDev: null,
        fetchImpl: async (_url, init) => {
          precheckSignal = init.signal
          return new Response(
            new ReadableStream({
              pull() {
                precheckRead = true
              },
            }),
            { status: 200, headers: { 'content-length': String(2 * 1024 * 1024) } },
          )
        },
      }),
    (error) => error instanceof BailianModelsError && error.code === 'BodyTooLarge',
  )
  assert.equal(precheckSignal?.aborted, true)

  // 2. No Content-Length: streaming reader aborts once accumulated bytes exceed 1 MiB
  let pushed = 0
  await assert.rejects(
    () =>
      fetchBailianModels(API_KEY, {
        modelsDev: null,
        fetchImpl: async () =>
          new Response(
            new ReadableStream({
              pull(controller) {
                pushed += 1
                if (pushed <= 5) controller.enqueue(new Uint8Array(512 * 1024))
                else controller.close()
              },
            }),
            { status: 200 },
          ),
      }),
    (error) => error instanceof BailianModelsError && error.code === 'BodyTooLarge',
  )
  assert.ok(pushed < 5, `expected stream to stop early, pulled ${pushed} times`)
})

test('modelFromRow ignores out-of-range created timestamps without throwing', () => {
  for (const created of [1e20, '1e20', 8.7e15, '999999999999999999999']) {
    const model = modelFromRow({ id: 'qwen-plus', created })
    assert.ok(model)
    assert.equal(model.release_date, '')
  }
  const valid = modelFromRow({ id: 'qwen-plus', created: 1_765_000_000 })
  assert.match(valid.release_date, /^\d{4}-\d{2}-\d{2}$/)
})

test('loadModelsDevCatalog does not cache missing files and isolates inflight per path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bailian-modelsdev-'))
  try {
    const missingFile = join(dir, 'missing', 'models.json')
    const first = await loadModelsDevCatalog({ modelsDevPath: missingFile })
    assert.equal(first, null)

    // Now create the file at the same path: next read must see it despite the earlier null
    mkdirSync(join(dir, 'missing'), { recursive: true })
    writeFileSync(
      missingFile,
      JSON.stringify({ 'alibaba-cn': { models: { 'qwen-plus': { id: 'qwen-plus', limit: { context: 999 } } } } }),
    )
    const second = await loadModelsDevCatalog({ modelsDevPath: missingFile })
    assert.ok(second && second['alibaba-cn'])

    // Concurrent requests to two different paths must return their own catalogs, not share inflight
    const otherFile = join(dir, 'other.json')
    writeFileSync(
      otherFile,
      JSON.stringify({ 'alibaba': { models: { 'qwen-max': { id: 'qwen-max' } } } }),
    )
    const [a, b] = await Promise.all([
      loadModelsDevCatalog({ modelsDevPath: missingFile, modelsDevTtlMs: 0 }),
      loadModelsDevCatalog({ modelsDevPath: otherFile, modelsDevTtlMs: 0 }),
    ])
    assert.ok(a && a['alibaba-cn'])
    assert.ok(b && b['alibaba'] && !b['alibaba-cn'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
