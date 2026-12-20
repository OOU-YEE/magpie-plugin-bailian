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
  validateBailianKey,
} from '../bailian.mjs'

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
  assert.equal(isVisionModel('qwen3-vl-plus'), true)
  assert.equal(isReasoningModel('deepseek-v3.2'), true)

  const long = modelFromRow({ id: 'qwen-long', created_at: '2026-01-02T03:04:05Z' })
  assert.equal(long.capabilities.attachment, false)
  assert.equal(long.capabilities.toolcall, false)
  assert.deepEqual(long.limit, { context: 10_000_000, output: 8_192 })
  assert.equal(long.release_date, '2026-01-02')

  assert.equal(modelFromRow({ id: 'qwen-plus', baseURL: 'https://example.com/v1' }).api.url, DEFAULT_BASE_URL)
  assert.equal(modelFromRow({ id: 'text-embedding-v4' }), null)
  assert.equal(modelFromRow({ id: '' }), null)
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
    timeoutMs: 1000,
    source: 'test/1.0',
  })
  assert.equal(calls.length, 2)
  assert.match(calls[0].url, /\/compatible-mode\/v1\/models\?limit=100$/)
  assert.match(calls[1].url, /\/compatible-mode\/v1\/models\?limit=100&after=text-embedding-v4$/)
  assert.equal(calls[0].auth, 'Bearer ' + API_KEY)
  assert.deepEqual(Object.keys(models), ['qwen-plus', 'deepseek-v3.2'])
})

test('pagination stops when a server repeats the same cursor', async () => {
  let calls = 0
  const models = await fetchBailianModels(API_KEY, {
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
        fetchImpl: async () => new Response('<html>bad gateway</html>', { status: 200 }),
        timeoutMs: 1000,
      }),
    (error) => error.kind === 'invalid' && error.code === 'MissingData',
  )
  await assert.rejects(
    () =>
      fetchBailianModels('', {
        fetchImpl: async () => jsonResponse({ data: [] }),
        timeoutMs: 1000,
      }),
    (error) => error.kind === 'auth' && error.code === 'MissingApiKey',
  )
})
