import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { createApp } from '../app.mjs'
import { loadRuntimeConfig } from '../config.mjs'
import { getAuthPool, closeAuthPool } from '../db/auth-pool.mjs'
import { closePool } from '../db/pool.mjs'
import { createLoginRateLimiter } from '../middleware/login-rate-limit.mjs'
import { prepareCredentials } from '../auth/credentials.mjs'
import { createSession, revokeSession } from '../auth/sessions.mjs'

const EXPECTED_DATABASE = 'planner_test'
const EXPECTED_ROLE = 'planner_auth'
const TEST_WINDOW_MS = 30000
const TEST_LIMITS = Object.freeze({
  ipMaxRequests: 10,
  loginMaxFailures: 3,
  windowMs: TEST_WINDOW_MS,
  maxEntries: 10000,
})
const HTTP_TIMEOUT_MS = 5000
const results = []
const createdTokens = new Set()
let server = null
let authPool = null
let interrupted = false
let ignoreNextLineFeed = false

class RateLimitCheckError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

function fail(code) {
  throw new RateLimitCheckError(code)
}

function safeErrorCode(error) {
  return typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code)
    ? error.code
    : 'CHECK_FAILED'
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function readHiddenInput(prompt) {
  if (!process.stdin.isTTY || !process.stdin.setRawMode) {
    fail('INTERACTIVE_INPUT_REQUIRED')
  }

  process.stdout.write(prompt)
  process.stdin.setRawMode(true)
  process.stdin.setEncoding('utf8')
  process.stdin.resume()

  return new Promise((resolve, reject) => {
    let value = ''
    let finished = false

    const cleanup = () => {
      if (finished) return
      finished = true
      process.stdin.setRawMode(false)
      process.stdin.pause()
      process.stdin.removeListener('data', onData)
    }

    const onData = (chunk) => {
      if (finished) return
      for (const character of chunk.toString('utf8')) {
        if (ignoreNextLineFeed) {
          if (character === '\n') {
            ignoreNextLineFeed = false
            continue
          }
          ignoreNextLineFeed = false
        }
        if (character === '\u0003') {
          cleanup()
          process.stdout.write('\n')
          reject(new RateLimitCheckError('CHECK_CANCELLED'))
          return
        }
        if (character === '\r' || character === '\n') {
          if (character === '\r') ignoreNextLineFeed = true
          cleanup()
          process.stdout.write('\n')
          resolve(value)
          return
        }
        if (character === '\u007f') value = value.slice(0, -1)
        else value += character
      }
    }

    process.stdin.on('data', onData)
  })
}

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } catch (error) {
    if (error?.name === 'AbortError') fail('HTTP_REQUEST_TIMEOUT')
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function listenOnLoopback(app) {
  server = createServer(app)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') fail('HTTP_SERVER_ADDRESS_INVALID')
  return `http://127.0.0.1:${address.port}`
}

async function verifyDatabaseConnection() {
  const client = await authPool.connect()
  try {
    const identity = await client.query(`
      SELECT current_database() AS database_name,
             current_user AS current_user_name,
             session_user AS session_user_name
    `)
    const row = identity.rows[0]
    if (
      row?.database_name !== EXPECTED_DATABASE ||
      row?.current_user_name !== EXPECTED_ROLE ||
      row?.session_user_name !== EXPECTED_ROLE
    ) {
      fail('DATABASE_IDENTITY_MISMATCH')
    }

    const ssl = await client.query(`
      SELECT ssl
      FROM pg_stat_ssl
      WHERE pid = pg_backend_pid()
    `)
    if (ssl.rows[0]?.ssl !== true) fail('SSL_REQUIRED')
  } finally {
    client.release()
  }
}

function assertNoSetCookie(response) {
  if (response.headers.get('set-cookie') !== null) fail('UNEXPECTED_SET_COOKIE')
}

function assertNoStore(response) {
  if (!/no-store/i.test(response.headers.get('cache-control') || '')) {
    fail('CACHE_CONTROL_INVALID')
  }
}

function assertRateLimited(response) {
  if (response.status !== 429) fail('RATE_LIMIT_STATUS')
  const retryAfter = Number(response.headers.get('retry-after'))
  if (!Number.isInteger(retryAfter) || retryAfter < 1 || retryAfter > Math.ceil(TEST_WINDOW_MS / 1000)) {
    fail('RETRY_AFTER_INVALID')
  }
  assertNoStore(response)
  assertNoSetCookie(response)
}

async function check(name, operation) {
  try {
    const outcome = await operation()
    results.push(outcome?.status === 'SKIP'
      ? { name, status: 'SKIP', code: outcome.code || 'DEPENDENCY_NOT_AVAILABLE' }
      : { name, status: 'PASS' })
  } catch (error) {
    results.push({ name, status: 'FAIL', code: safeErrorCode(error) })
  }
}

function skip(code = 'DEPENDENCY_NOT_AVAILABLE') {
  return { status: 'SKIP', code }
}

function unknownLogin(suffix = '') {
  return `rl_${randomUUID().replaceAll('-', '').slice(0, 28)}${suffix}`
}

async function loginRequest(baseUrl, login, password, headers = {}) {
  return fetchWithTimeout(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ login, password }),
  })
}

async function timedLoginRequest(baseUrl, login, password, {
  label,
  expectedStatus,
  counters,
  expectedCalls,
  headers = {},
}) {
  const startedAt = Date.now()
  const response = await loginRequest(baseUrl, login, password, headers)
  const durationMs = Date.now() - startedAt
  const actualCalls = counters?.credentialServiceCalls ?? null
  console.log(
    `[diagnostic] ${label}: duration_ms=${durationMs}; ` +
    `expected_status=${expectedStatus}; actual_status=${response.status}; ` +
    `expected_credential_calls=${expectedCalls ?? 'n/a'}; ` +
    `actual_credential_calls=${actualCalls ?? 'n/a'}`,
  )
  return response
}

function extractCookie(response) {
  const header = response.headers.get('set-cookie')
  const match = typeof header === 'string'
    ? header.match(/^planner_session=([0-9a-f]{64});/)
    : null
  if (!match) fail('SESSION_COOKIE_INVALID')
  return {
    token: match[1],
    header: `planner_session=${match[1]}`,
  }
}

async function run() {
  const runtimeConfig = loadRuntimeConfig()
  if (runtimeConfig.nodeEnv === 'production') fail('AUTH_LOGIN_PRODUCTION_FORBIDDEN')
  if (!runtimeConfig.authLoginEnabled) fail('AUTH_LOGIN_DISABLED')
  if (runtimeConfig.host !== '127.0.0.1' && runtimeConfig.host !== '::1') {
    fail('AUTH_LOGIN_HOST_NOT_LOOPBACK')
  }

  authPool = getAuthPool()
  await check('1. planner_auth uses planner_test with SSL', verifyDatabaseConnection)
  if (results.at(-1).status === 'FAIL') return

  const testPassword = `synthetic_${randomUUID()}`

  const loginLimiter = createLoginRateLimiter(TEST_LIMITS)
  const loginCounters = { credentialServiceCalls: 0 }
  const loginBaseUrl = await listenOnLoopback(createApp({
    rateLimiter: loginLimiter,
    create: async (...args) => {
      loginCounters.credentialServiceCalls += 1
      return createSession(...args)
    },
    isEnabled: () => runtimeConfig.authLoginEnabled,
  }))
  const loginName = unknownLogin()
  const loginSeriesStartedAt = Date.now()

  for (let attempt = 1; attempt <= TEST_LIMITS.loginMaxFailures; attempt += 1) {
    await check(`2.${attempt}. Login limit attempt ${attempt} returns HTTP 401`, async () => {
      const response = await timedLoginRequest(loginBaseUrl, loginName, testPassword, {
        label: `login-limit-attempt-${attempt}`,
        expectedStatus: 401,
        counters: loginCounters,
        expectedCalls: attempt,
      })
      if (response.status !== 401) fail('LOGIN_FAILURE_STATUS')
      assertNoSetCookie(response)
    })
  }

  await check('3. Next normalized login attempt returns HTTP 429', async () => {
    const callsBefore = loginCounters.credentialServiceCalls
    const response = await timedLoginRequest(loginBaseUrl, `  ${loginName.toUpperCase()}  `, testPassword, {
      label: 'login-limit-blocked-normalized-attempt',
      expectedStatus: 429,
      counters: loginCounters,
      expectedCalls: callsBefore,
    })
    assertRateLimited(response)
    if (loginCounters.credentialServiceCalls !== callsBefore) fail('LOGIN_RATE_LIMIT_CALLED_SERVICE')
  })

  await check('4. Login limiter resets after the configured window', async () => {
    await sleep(TEST_WINDOW_MS + 150)
    const response = await timedLoginRequest(loginBaseUrl, loginName, testPassword, {
      label: 'login-limit-after-window',
      expectedStatus: 401,
      counters: loginCounters,
      expectedCalls: TEST_LIMITS.loginMaxFailures + 1,
    })
    if (response.status !== 401) fail('LOGIN_WINDOW_NOT_RESET')
    if (loginCounters.credentialServiceCalls !== TEST_LIMITS.loginMaxFailures + 1) {
      fail('LOGIN_SERVICE_CALL_COUNT_INVALID')
    }
    console.log(`[diagnostic] login-limit-series: duration_ms=${Date.now() - loginSeriesStartedAt}; expected_status=401; actual_status=${response.status}; expected_credential_calls=${TEST_LIMITS.loginMaxFailures + 1}; actual_credential_calls=${loginCounters.credentialServiceCalls}`)
  })

  if (server) {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    server = null
  }

  const ipLimiter = createLoginRateLimiter(TEST_LIMITS)
  const ipCounters = { credentialServiceCalls: 0 }
  const ipBaseUrl = await listenOnLoopback(createApp({
    rateLimiter: ipLimiter,
    create: async (...args) => {
      ipCounters.credentialServiceCalls += 1
      return createSession(...args)
    },
    isEnabled: () => runtimeConfig.authLoginEnabled,
  }))

  const ipSeriesStartedAt = Date.now()
  for (let attempt = 1; attempt <= TEST_LIMITS.ipMaxRequests; attempt += 1) {
    await check(`5.${attempt}. IP request ${attempt} is admitted`, async () => {
      const response = await timedLoginRequest(ipBaseUrl, unknownLogin(), testPassword, {
        label: `ip-limit-attempt-${attempt}`,
        expectedStatus: 401,
        counters: ipCounters,
        expectedCalls: attempt,
        headers: { 'x-forwarded-for': `198.51.100.${attempt}` },
      })
      if (response.status !== 401) fail('IP_LIMIT_EARLY_STATUS')
    })
  }
  await check('6. IP limit cannot be bypassed with X-Forwarded-For', async () => {
    const callsBefore = ipCounters.credentialServiceCalls
    const response = await timedLoginRequest(ipBaseUrl, unknownLogin(), testPassword, {
      label: 'ip-limit-blocked-forwarded-for-attempt',
      expectedStatus: 429,
      counters: ipCounters,
      expectedCalls: callsBefore,
      headers: { 'x-forwarded-for': '203.0.113.99' },
    })
    assertRateLimited(response)
    if (ipCounters.credentialServiceCalls !== callsBefore) fail('IP_RATE_LIMIT_CALLED_SERVICE')
  })
  await check('7. IP limiter resets after the configured window', async () => {
    await sleep(TEST_WINDOW_MS + 150)
    const response = await timedLoginRequest(ipBaseUrl, unknownLogin(), testPassword, {
      label: 'ip-limit-after-window',
      expectedStatus: 401,
      counters: ipCounters,
      expectedCalls: TEST_LIMITS.ipMaxRequests + 1,
    })
    if (response.status !== 401) fail('IP_WINDOW_NOT_RESET')
    if (ipCounters.credentialServiceCalls !== TEST_LIMITS.ipMaxRequests + 1) {
      fail('IP_SERVICE_CALL_COUNT_INVALID')
    }
    console.log(`[diagnostic] ip-limit-series: duration_ms=${Date.now() - ipSeriesStartedAt}; expected_status=401; actual_status=${response.status}; expected_credential_calls=${TEST_LIMITS.ipMaxRequests + 1}; actual_credential_calls=${ipCounters.credentialServiceCalls}`)
  })

  if (server) {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    server = null
  }

  const sessionLimiter = createLoginRateLimiter(TEST_LIMITS)
  const sessionCounters = { credentialServiceCalls: 0 }
  const sessionBaseUrl = await listenOnLoopback(createApp({
    rateLimiter: sessionLimiter,
    create: async (...args) => {
      sessionCounters.credentialServiceCalls += 1
      return createSession(...args)
    },
    isEnabled: () => runtimeConfig.authLoginEnabled,
  }))
  const login = await readHiddenInput('Test user login: ')
  const password = await readHiddenInput('Test user password: ')
  let session = null

  await check('8. Existing user creates a session successfully', async () => {
    if (!prepareCredentials(login, password)) fail('INTERACTIVE_CREDENTIALS_INVALID')
    const response = await timedLoginRequest(sessionBaseUrl, login, password, {
      label: 'real-user-login',
      expectedStatus: 200,
      counters: sessionCounters,
      expectedCalls: 1,
    })
    if (response.status !== 200) fail('REAL_LOGIN_STATUS')
    session = extractCookie(response)
    createdTokens.add(session.token)
  })

  const sessionSeriesStartedAt = Date.now()
  for (let attempt = 1; attempt < TEST_LIMITS.ipMaxRequests; attempt += 1) {
    await check(`9.${attempt}. Synthetic login remains admitted before IP limit`, async () => {
      const response = await timedLoginRequest(sessionBaseUrl, unknownLogin(), testPassword, {
        label: `session-ip-limit-attempt-${attempt}`,
        expectedStatus: 401,
        counters: sessionCounters,
        expectedCalls: attempt + 1,
      })
      if (response.status !== 401) fail('SESSION_IP_LIMIT_EARLY_STATUS')
    })
  }
  await check('10. IP limit activates without invalidating the existing session', async () => {
    if (!session) {
      return skip('SESSION_NOT_CREATED')
    }
    const callsBefore = sessionCounters.credentialServiceCalls
    const response = await timedLoginRequest(sessionBaseUrl, unknownLogin(), testPassword, {
      label: 'session-ip-limit-blocked-attempt',
      expectedStatus: 429,
      counters: sessionCounters,
      expectedCalls: callsBefore,
    })
    assertRateLimited(response)
    if (sessionCounters.credentialServiceCalls !== callsBefore) fail('SESSION_RATE_LIMIT_CALLED_SERVICE')
    console.log(`[diagnostic] session-ip-limit-series: duration_ms=${Date.now() - sessionSeriesStartedAt}; expected_status=429; actual_status=${response.status}; expected_credential_calls=${callsBefore}; actual_credential_calls=${sessionCounters.credentialServiceCalls}`)
  })
  await check('11. Existing session remains available while login is rate limited', async () => {
    if (!session) {
      return skip('SESSION_NOT_CREATED')
    }
    const response = await fetchWithTimeout(`${sessionBaseUrl}/api/auth/session`, {
      headers: { cookie: session.header },
    })
    if (response.status !== 200) fail('SESSION_UNEXPECTEDLY_BLOCKED')
  })
  await check('12. Logout remains available while login is rate limited', async () => {
    if (!session) {
      return skip('SESSION_NOT_CREATED')
    }
    const response = await fetchWithTimeout(`${sessionBaseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: session.header },
    })
    if (response.status !== 200) fail('LOGOUT_UNEXPECTEDLY_BLOCKED')
  })
  await check('13. Revoked session no longer provides access', async () => {
    if (!session) {
      return skip('SESSION_NOT_CREATED')
    }
    const response = await fetchWithTimeout(`${sessionBaseUrl}/api/auth/session`, {
      headers: { cookie: session?.header || '' },
    })
    if (response.status !== 401) fail('REVOKED_SESSION_STILL_AVAILABLE')
  })
}

async function cleanup() {
  let cleanupFailed = false
  if (authPool) {
    for (const token of createdTokens) {
      try {
        await revokeSession(token, { pool: authPool })
      } catch {
        cleanupFailed = true
      }
    }
  }
  if (cleanupFailed) console.error('[WARN] Session cleanup failed')

  if (server) {
    try {
      server.closeAllConnections?.()
      await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    } catch {
      cleanupFailed = true
      console.error('[WARN] HTTP server cleanup failed')
    }
  }
  try {
    await Promise.all([closeAuthPool(), closePool()])
  } catch {
    cleanupFailed = true
    console.error('[WARN] PostgreSQL pool cleanup failed')
  }
  if (cleanupFailed) results.push({ name: 'Cleanup resources', status: 'FAIL', code: 'CLEANUP_FAILED' })
}

process.once('SIGINT', () => {
  interrupted = true
  process.exitCode = 130
  console.error('[WARN] Test interrupted')
})

run()
  .catch((error) => {
    results.push({ name: 'Initialization', status: 'FAIL', code: safeErrorCode(error) })
  })
  .finally(async () => {
    await cleanup()
    for (const result of results) {
      console.log(result.status === 'PASS'
        ? `[PASS] ${result.name}`
        : `[FAIL] ${result.name} - code=${result.code}`)
    }
    const passed = results.filter((result) => result.status === 'PASS').length
    const failed = results.filter((result) => result.status === 'FAIL').length
    const skipped = results.filter((result) => result.status === 'SKIP').length
    console.log(`Summary: passed=${passed}; failed=${failed}; skipped=${skipped}; total=${results.length}`)
    if (failed > 0 || skipped > 0 || interrupted) process.exitCode = 1
  })
