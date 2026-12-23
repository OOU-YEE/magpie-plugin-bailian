import test from 'node:test'
import assert from 'node:assert/strict'

import {
  OAuthError,
  buildAuthorizeUrl,
  createPkce,
  exchangeAuthorizationCode,
  exchangeOAuthForSts,
  normalizeOAuthSite,
  refreshOAuthToken,
  startOAuthCallback,
} from '../oauth.mjs'

const NOW = Date.parse('2026-12-20T12:00:00Z')

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

test('OAuth authorize URL uses the public official-cli client and PKCE', () => {
  const pkce = createPkce()
  assert.match(pkce.codeVerifier, /^[A-Za-z0-9_-]{43,128}$/)
  assert.match(pkce.codeChallenge, /^[A-Za-z0-9_-]{43}$/)
  assert.ok(pkce.state.length >= 32)

  const url = new URL(
    buildAuthorizeUrl({
      siteType: 'CN',
      redirectUri: 'http://127.0.0.1:12345/cli/callback',
      state: pkce.state,
      codeChallenge: pkce.codeChallenge,
    }),
  )
  assert.equal(url.origin, 'https://signin.aliyun.com')
  assert.equal(url.pathname, '/oauth2/v1/auth')
  assert.equal(url.searchParams.get('client_id'), '4038181954557748008')
  assert.equal(url.searchParams.get('response_type'), 'code')
  assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:12345/cli/callback')
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('code_challenge'), pkce.codeChallenge)

  const intl = new URL(
    buildAuthorizeUrl({
      siteType: 'INTL',
      redirectUri: 'http://127.0.0.1:12349/cli/callback',
      state: pkce.state,
      codeChallenge: pkce.codeChallenge,
    }),
  )
  assert.equal(intl.origin, 'https://signin.alibabacloud.com')
  assert.equal(intl.searchParams.get('client_id'), '4103531455503354461')
  assert.equal(normalizeOAuthSite('intl'), 'INTL')
  assert.throws(() => normalizeOAuthSite('global'), OAuthError)
})

test('OAuth authorize URL rejects non-loopback redirects and missing PKCE fields', () => {
  assert.throws(
    () =>
      buildAuthorizeUrl({
        redirectUri: 'https://example.com/cli/callback',
        state: 'state',
        codeChallenge: 'challenge',
      }),
    /loopback/,
  )
  assert.throws(
    () =>
      buildAuthorizeUrl({
        redirectUri: 'http://127.0.0.1:12345/cli/callback',
        state: '',
        codeChallenge: 'challenge',
      }),
    /required/,
  )
})

test('authorization code exchange sends PKCE and returns a rotating token pair', async () => {
  let seen = null
  const tokens = await exchangeAuthorizationCode({
    siteType: 'CN',
    code: 'auth-code',
    codeVerifier: 'verifier-value',
    redirectUri: 'http://127.0.0.1:12345/cli/callback',
    fetchImpl: async (url, init) => {
      seen = { url: String(url), init, body: new URLSearchParams(init.body) }
      return jsonResponse({
        access_token: 'access-1',
        refresh_token: 'refresh-1',
        expires_in: 3600,
        token_type: 'Bearer',
      })
    },
    now: NOW,
  })
  assert.equal(seen.url, 'https://oauth.aliyun.com/v1/token')
  assert.equal(seen.body.get('grant_type'), 'authorization_code')
  assert.equal(seen.body.get('client_id'), '4038181954557748008')
  assert.equal(seen.body.get('redirect_uri'), 'http://127.0.0.1:12345/cli/callback')
  assert.equal(seen.body.get('code_verifier'), 'verifier-value')
  assert.equal(tokens.accessToken, 'access-1')
  assert.equal(tokens.refreshToken, 'refresh-1')
  assert.equal(tokens.expiresAt, NOW + 3_600_000)
})

test('authorization code exchange accepts a token response without refresh_token', async () => {
  const tokens = await exchangeAuthorizationCode({
    code: 'auth-code',
    codeVerifier: 'verifier-value',
    redirectUri: 'http://127.0.0.1:12345/cli/callback',
    fetchImpl: async () =>
      jsonResponse({
        access_token: 'access-only',
        expires_in: '3600',
        token_type: 'Bearer',
      }),
    now: NOW,
  })
  assert.equal(tokens.accessToken, 'access-only')
  assert.equal(tokens.refreshToken, '')
  assert.equal(tokens.expiresAt, NOW + 3_600_000)
})

test('refresh rotates the token pair and classifies invalid_grant as expired', async () => {
  const refreshed = await refreshOAuthToken({
    refreshToken: 'refresh-old',
    now: NOW,
    fetchImpl: async (url, init) => {
      const body = new URLSearchParams(init.body)
      assert.equal(String(url), 'https://oauth.aliyun.com/v1/token')
      assert.equal(body.get('grant_type'), 'refresh_token')
      assert.equal(body.get('refresh_token'), 'refresh-old')
      return jsonResponse({ access_token: 'access-new', refresh_token: 'refresh-new', expires_in: 7200 })
    },
  })
  assert.equal(refreshed.accessToken, 'access-new')
  assert.equal(refreshed.refreshToken, 'refresh-new')
  assert.equal(refreshed.expiresAt, NOW + 7_200_000)

  await assert.rejects(
    () =>
      refreshOAuthToken({
        refreshToken: 'refresh-spent',
        fetchImpl: async () =>
          jsonResponse({ error: 'invalid_grant', error_description: 'refresh token is invalid' }, 400),
      }),
    (error) => {
      assert.ok(error instanceof OAuthError)
      assert.equal(error.kind, 'auth')
      assert.equal(error.stage, 'refresh')
      assert.equal(error.oauthCode, 'invalid_grant')
      return true
    },
  )
})

test('OAuth access token exchanges for temporary STS credentials', async () => {
  let seen = null
  const sts = await exchangeOAuthForSts({
    accessToken: 'oauth-access',
    fetchImpl: async (url, init) => {
      seen = { url: String(url), init }
      return jsonResponse({
        accessKeyId: 'STS.KEY',
        accessKeySecret: 'sts-secret',
        securityToken: 'sts-token',
        expiration: '2026-12-20T13:00:00Z',
      })
    },
  })
  assert.equal(seen.url, 'https://oauth.aliyun.com/v1/exchange')
  assert.equal(seen.init.method, 'POST')
  assert.equal(seen.init.headers.authorization, 'Bearer oauth-access')
  assert.deepEqual(sts, {
    accessKeyId: 'STS.KEY',
    accessKeySecret: 'sts-secret',
    securityToken: 'sts-token',
    expiration: Date.parse('2026-12-20T13:00:00Z'),
  })
})

test('OAuth STS exchange accepts numeric expiration and names missing credential fields', async () => {
  const expirationSeconds = Math.floor(NOW / 1000) + 3600
  const sts = await exchangeOAuthForSts({
    accessToken: 'oauth-access',
    fetchImpl: async () =>
      jsonResponse({
        accessKeyId: 'STS.KEY',
        accessKeySecret: 'sts-secret',
        securityToken: 'sts-token',
        expiration: expirationSeconds,
      }),
  })
  assert.equal(sts.expiration, expirationSeconds * 1000)

  await assert.rejects(
    () =>
      exchangeOAuthForSts({
        accessToken: 'oauth-access',
        fetchImpl: async () =>
          jsonResponse({
            accessKeyId: 'STS.KEY',
            securityToken: 'sts-token',
          }),
      }),
    (error) => {
      assert.ok(error instanceof OAuthError)
      assert.equal(error.kind, 'invalid')
      assert.equal(error.stage, 'exchange')
      assert.match(error.message, /accessKeySecret/)
      assert.match(error.message, /expiration/)
      assert.match(error.message, /keys: accessKeyId, securityToken/)
      return true
    },
  )
})

test('OAuth STS exchange accepts PascalCase and snake_case response fields', async () => {
  const pascal = await exchangeOAuthForSts({
    accessToken: 'oauth-access',
    fetchImpl: async () =>
      jsonResponse({
        RequestId: 'request-1',
        AccessKeyId: 'STS.KEY',
        AccessKeySecret: 'sts-secret',
        SecurityToken: 'sts-token',
        Expiration: '2026-12-20T13:00:00Z',
      }),
  })
  assert.deepEqual(pascal, {
    accessKeyId: 'STS.KEY',
    accessKeySecret: 'sts-secret',
    securityToken: 'sts-token',
    expiration: Date.parse('2026-12-20T13:00:00Z'),
  })

  const snake = await exchangeOAuthForSts({
    accessToken: 'oauth-access',
    fetchImpl: async () =>
      jsonResponse({
        access_key_id: 'STS.KEY',
        access_key_secret: 'sts-secret',
        security_token: 'sts-token',
        expiration: '2026-12-20T13:00:00Z',
      }),
  })
  assert.equal(snake.accessKeyId, 'STS.KEY')
  assert.equal(snake.securityToken, 'sts-token')
})

test('OAuth token exchange accepts camelCase token fields', async () => {
  const tokens = await exchangeAuthorizationCode({
    code: 'auth-code',
    codeVerifier: 'verifier-value',
    redirectUri: 'http://127.0.0.1:12345/cli/callback',
    fetchImpl: async () =>
      jsonResponse({
        AccessToken: 'access-camel',
        RefreshToken: 'refresh-camel',
        ExpiresIn: 1800,
        TokenType: 'Bearer',
      }),
    now: NOW,
  })
  assert.equal(tokens.accessToken, 'access-camel')
  assert.equal(tokens.refreshToken, 'refresh-camel')
  assert.equal(tokens.expiresAt, NOW + 1_800_000)
})

test('local OAuth callback rejects a wrong state and completes only the matching request', async () => {
  const callback = await startOAuthCallback({
    state: 'expected-state',
    ports: [0],
    timeoutMs: 5_000,
    complete: async (code, redirectUri) => ({ type: 'success', code, redirectUri }),
  })
  const wrong = await fetch(callback.redirectUri + '?code=bad&state=wrong')
  assert.equal(wrong.status, 400)
  assert.match(await wrong.text(), /OAuth state did not match/)

  const good = await fetch(callback.redirectUri + '?code=right-code&state=expected-state')
  assert.equal(good.status, 200)
  assert.deepEqual(await callback.result, {
    type: 'success',
    code: 'right-code',
    redirectUri: callback.redirectUri,
  })
})

test('local OAuth callback closes when the sign-in is cancelled', async () => {
  const controller = new AbortController()
  const callback = await startOAuthCallback({
    state: 'expected-state',
    ports: [0],
    timeoutMs: 5_000,
    signal: controller.signal,
    complete: async () => ({ type: 'success' }),
  })
  controller.abort()
  const result = await callback.result
  assert.equal(result.type, 'failed')
  assert.match(result.error, /cancelled/i)
})

test('local OAuth callback reports an Alibaba Cloud error without rendering untrusted HTML', async () => {
  let completed = false
  const callback = await startOAuthCallback({
    state: 'expected-state',
    ports: [0],
    timeoutMs: 5_000,
    complete: async () => {
      completed = true
      return { type: 'success' }
    },
  })
  const response = await fetch(
    callback.redirectUri +
      '?error=unauthorized_client&error_description=%3Cscript%3Ealert(1)%3C%2Fscript%3E&state=expected-state',
  )
  assert.equal(response.status, 400)
  const html = await response.text()
  assert.match(html, /unauthorized_client/)
  assert.equal(html.includes('<script>'), false)
  assert.equal(completed, false)
  const result = await callback.result
  assert.equal(result.type, 'failed')
  assert.match(result.error, /unauthorized_client/)
})

test('local OAuth callback displays a sanitized completion failure', async () => {
  const callback = await startOAuthCallback({
    state: 'expected-state',
    ports: [0],
    timeoutMs: 5_000,
    complete: async () => ({
      type: 'failed',
      error: 'BSS permission denied <b>detail</b>',
    }),
  })
  const response = await fetch(callback.redirectUri + '?code=code&state=expected-state')
  assert.equal(response.status, 400)
  const html = await response.text()
  assert.match(html, /BSS permission denied/)
  assert.equal(html.includes('<b>detail</b>'), false)
  assert.match((await callback.result).error, /BSS permission denied/)
})

test('local OAuth callback rejects concurrent completion requests', async () => {
  let release
  let markStarted
  const started = new Promise((resolve) => {
    markStarted = resolve
  })
  const callback = await startOAuthCallback({
    state: 'expected-state',
    ports: [0],
    timeoutMs: 5_000,
    complete: async (code) => {
      markStarted()
      await new Promise((resolve) => {
        release = resolve
      })
      return { type: 'success', code }
    },
  })
  const firstRequest = fetch(callback.redirectUri + '?code=first&state=expected-state')
  await started
  const second = await fetch(callback.redirectUri + '?code=second&state=expected-state')
  assert.equal(second.status, 409)
  release()
  const first = await firstRequest
  assert.equal(first.status, 200)
  assert.equal((await callback.result).code, 'first')
})

test('local OAuth callback reports a non-default timeout duration accurately', async () => {
  let fireTimer = null
  const handles = new Set()
  const callback = await startOAuthCallback({
    state: 'timeout-state',
    ports: [0],
    timeoutMs: 90_000,
    setTimer: (fn, ms) => {
      if (ms === 90_000) {
        fireTimer = fn
        const fake = { fake: true }
        handles.add(fake)
        return fake
      }
      const real = setTimeout(fn, ms)
      handles.add(real)
      return real
    },
    clearTimer: (timer) => {
      handles.delete(timer)
      clearTimeout(timer)
    },
    complete: async () => ({ type: 'success' }),
  })
  fireTimer()
  const result = await callback.result
  assert.equal(result.type, 'failed')
  assert.match(result.error, /90 seconds/)
  assert.match(result.error, /90 秒/)
})

test('local OAuth callback aborts in-flight complete work on timeout or cancel', async () => {
  let startedResolve
  let sawAborted = false
  const started = new Promise((resolve) => {
    startedResolve = resolve
  })
  const callback = await startOAuthCallback({
    state: 'abort-state',
    ports: [0],
    timeoutMs: 60_000,
    complete: async (_code, _uri, signal) => {
      signal.addEventListener('abort', () => {
        sawAborted = true
      })
      startedResolve()
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve({ type: 'failed', error: 'aborted' }), { once: true })
      })
    },
  })
  const requestPromise = fetch(callback.redirectUri + '?code=abc&state=abort-state').catch(() => null)
  await started
  callback.cancel()
  const result = await callback.result
  assert.equal(result.type, 'failed')
  assert.match(result.error, /cancelled/i)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(sawAborted, true)
  await requestPromise
})

test('OAuth requestJson rejects oversized token responses via Content-Length and stream bytes', async () => {
  await assert.rejects(
    () =>
      exchangeAuthorizationCode({
        siteType: 'CN',
        code: 'abc',
        codeVerifier: 'verifier',
        redirectUri: 'http://127.0.0.1:12345/cli/callback',
        fetchImpl: async () =>
          new Response('{}', { status: 200, headers: { 'content-length': String(2 * 1024 * 1024) } }),
      }),
    (error) => error instanceof OAuthError && error.oauthCode === 'BodyTooLarge' && error.retryable === false,
  )
})

test('local OAuth callback delivers full callback page without force-closing its connection early', async () => {
  const callback = await startOAuthCallback({
    state: 'graceful-state',
    ports: [0],
    timeoutMs: 5_000,
    complete: async () => ({ type: 'success' }),
  })
  const started = performance.now()
  const response = await fetch(callback.redirectUri + '?code=graceful-code&state=graceful-state')
  const html = await response.text()
  assert.equal(response.status, 200)
  assert.match(html, /Authorization successful/)
  assert.match(html, /授权成功/)
  assert.ok(html.trim().endsWith('</html>'))
  assert.ok(performance.now() - started < 1000, 'callback page should complete immediately without 20ms teardown race')
  const result = await callback.result
  assert.equal(result.type, 'success')
})
