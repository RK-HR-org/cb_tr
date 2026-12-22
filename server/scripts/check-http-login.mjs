import { createServer } from 'node:http'
import { createApp } from '../app.mjs'
import { loadRuntimeConfig } from '../config.mjs'
import { getAuthPool, closeAuthPool } from '../db/auth-pool.mjs'
import { closePool } from '../db/pool.mjs'
import { revokeSession, validateSession } from '../auth/sessions.mjs'
import { isCanonicalUuid } from '../utils/uuid.mjs'

const EXPECTED_DATABASE = 'planner_test'
const EXPECTED_ROLE = 'planner_auth'
const TOKEN_PATTERN = /^[0-9a-f]{64}$/

const results = []
let server = null
let authPool = null
let createdToken = null

class HttpLoginCheckError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

function fail(code) {
  throw new HttpLoginCheckError(code)
}

function safeErrorCode(error) {
  if (typeof error?.diagnosticCode === 'string') return error.diagnosticCode
  return typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code)
    ? error.code
    : 'CHECK_FAILED'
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
        if (character === '\u0003') {
          cleanup()
          process.stdout.write('\n')
          reject(new HttpLoginCheckError('HTTP_LOGIN_CHECK_CANCELLED'))
          return
        }
        if (character === '\r' || character === '\n') {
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

function parseSessionCookie(header) {
  if (typeof header !== 'string') fail('SESSION_COOKIE_MISSING')
  const match = header.match(/^planner_session=([^;]+)/)
  if (!match) fail('SESSION_COOKIE_MISSING')
  const token = decodeURIComponent(match[1])
  if (!TOKEN_PATTERN.test(token)) fail('SESSION_COOKIE_TOKEN_INVALID')
  return {
    token,
    httpOnly: /(?:^|; )HttpOnly(?:;|$)/.test(header),
    sameSiteStrict: /(?:^|; )SameSite=Strict(?:;|$)/.test(header),
    pathRoot: /(?:^|; )Path=\/(?:;|$)/.test(header),
    hasDomain: /(?:^|; )Domain=/i.test(header),
    expiresAt: new Date(header.match(/(?:^|; )Expires=([^;]+)/)?.[1] || ''),
    maxAge: Number(header.match(/(?:^|; )Max-Age=(\d+)/)?.[1]),
  }
}

async function check(name, operation) {
  try {
    await operation()
    results.push({ name, status: 'PASS' })
  } catch (error) {
    results.push({ name, status: 'FAIL', code: safeErrorCode(error) })
  }
}

function assertProfile(user) {
  if (!user || !isCanonicalUuid(user.id)) fail('PROFILE_ID_INVALID')
  if (typeof user.email !== 'string' || !user.email.includes('@')) fail('PROFILE_EMAIL_INVALID')
  if (user.role !== 'admin' && user.role !== 'trainer') fail('PROFILE_ROLE_INVALID')
  if (user.role === 'admin' && user.trainerId !== null) fail('PROFILE_ADMIN_TRAINER_ID_INVALID')
  if (user.role === 'trainer' && (!Number.isSafeInteger(user.trainerId) || user.trainerId <= 0)) {
    fail('PROFILE_TRAINER_ID_INVALID')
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

async function run() {
  const runtimeConfig = loadRuntimeConfig()
  if (runtimeConfig.nodeEnv === 'production') fail('AUTH_LOGIN_PRODUCTION_FORBIDDEN')
  if (!runtimeConfig.authLoginEnabled) fail('AUTH_LOGIN_DISABLED')
  if (runtimeConfig.host !== '127.0.0.1' && runtimeConfig.host !== '::1') {
    fail('AUTH_LOGIN_HOST_NOT_LOOPBACK')
  }

  const login = await readHiddenInput('Test user login: ')
  const password = await readHiddenInput('Test user password: ')
  authPool = getAuthPool()

  await check('1. planner_auth connection uses planner_test and SSL', verifyDatabaseConnection)
  if (results.at(-1).status === 'FAIL') return

  const baseUrl = await listenOnLoopback(createApp())
  const loginUrl = `${baseUrl}/api/auth/login`

  const unknownResponse = await fetch(loginUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ login: '__http_login_unknown__', password }),
  })
  await check('2. Unknown user returns HTTP 401', async () => {
    if (unknownResponse.status !== 401) fail('UNKNOWN_USER_STATUS')
  })
  await check('3. HTTP 401 has no Set-Cookie', async () => {
    if (unknownResponse.headers.get('set-cookie') !== null) fail('UNEXPECTED_COOKIE_ON_401')
  })

  const invalidResponse = await fetch(loginUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ login: '', password: '' }),
  })
  await check('4. Invalid input returns HTTP 400', async () => {
    if (invalidResponse.status !== 400) fail('INVALID_INPUT_STATUS')
  })

  const successResponse = await fetch(loginUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ login, password }),
  })
  let successBody
  let sessionCookie
  try {
    successBody = await successResponse.json()
    sessionCookie = parseSessionCookie(successResponse.headers.get('set-cookie'))
  } catch (error) {
    results.push({ name: '5. Existing user returns HTTP 200', status: 'FAIL', code: safeErrorCode(error) })
  }

  await check('5. Existing user returns HTTP 200', async () => {
    if (successResponse.status !== 200) fail('LOGIN_STATUS')
  })
  await check('6. JSON contains a valid safe profile', async () => {
    assertProfile(successBody?.user)
  })
  await check('7. JSON does not contain a session token', async () => {
    const bodyText = JSON.stringify(successBody).toLowerCase()
    if (bodyText.includes('sessiontoken') || (sessionCookie?.token && bodyText.includes(sessionCookie.token))) {
      fail('TOKEN_IN_JSON')
    }
  })
  await check('8. planner_session cookie is present', async () => {
    if (!sessionCookie) fail('SESSION_COOKIE_MISSING')
    createdToken = sessionCookie.token
  })
  await check('9. Cookie contains HttpOnly', async () => {
    if (!sessionCookie?.httpOnly) fail('COOKIE_HTTP_ONLY_MISSING')
  })
  await check('10. Cookie contains SameSite=Strict', async () => {
    if (!sessionCookie?.sameSiteStrict) fail('COOKIE_SAMESITE_INVALID')
  })
  await check('11. Cookie contains Path=/', async () => {
    if (!sessionCookie?.pathRoot) fail('COOKIE_PATH_INVALID')
  })
  await check('12. Cookie has no Domain', async () => {
    if (sessionCookie?.hasDomain) fail('COOKIE_DOMAIN_PRESENT')
  })

  let validatedSession = null
  await check('13. Cookie lifetime is positive and bounded by the session', async () => {
    if (!sessionCookie || !(sessionCookie.expiresAt instanceof Date) || Number.isNaN(sessionCookie.expiresAt.getTime())) {
      fail('COOKIE_EXPIRY_INVALID')
    }
    if (!Number.isInteger(sessionCookie.maxAge) || sessionCookie.maxAge <= 0) fail('COOKIE_MAX_AGE_INVALID')
    if (!createdToken) fail('SESSION_TOKEN_UNAVAILABLE')
    validatedSession = await validateSession(createdToken, { pool: authPool })
    if (!validatedSession || sessionCookie.expiresAt.getTime() > validatedSession.expiresAt.getTime()) {
      fail('COOKIE_EXPIRES_AFTER_SESSION')
    }
  })
  await check('14. Login response has Cache-Control: no-store', async () => {
    if (!/no-store/i.test(successResponse.headers.get('cache-control') || '')) fail('CACHE_CONTROL_INVALID')
  })
  await check('15. Cookie token validates through validateSession()', async () => {
    if (!validatedSession) fail('SESSION_VALIDATION_FAILED')
  })

  const sessionUrl = `${baseUrl}/api/auth/session`
  const sessionCookieHeader = createdToken ? `planner_session=${createdToken}` : undefined
  let sessionBody
  await check('17. GET /api/auth/session without cookie returns HTTP 401', async () => {
    const response = await fetch(sessionUrl)
    if (response.status !== 401) fail('SESSION_MISSING_COOKIE_STATUS')
  })
  await check('18. GET /api/auth/session rejects an invalid cookie', async () => {
    const response = await fetch(sessionUrl, {
      headers: { cookie: `planner_session=${'A'.repeat(64)}` },
    })
    if (response.status !== 401) fail('SESSION_INVALID_COOKIE_STATUS')
  })
  await check('19. GET /api/auth/session rejects an unknown token', async () => {
    const response = await fetch(sessionUrl, {
      headers: { cookie: `planner_session=${'c'.repeat(64)}` },
    })
    if (response.status !== 401) fail('SESSION_UNKNOWN_TOKEN_STATUS')
  })
  await check('20. GET /api/auth/session accepts the login cookie', async () => {
    const response = await fetch(sessionUrl, {
      headers: { cookie: sessionCookieHeader || '' },
    })
    if (response.status !== 200) fail('SESSION_STATUS')
    sessionBody = await response.json()
  })
  await check('21. Session profile has the same JSON contract as login', async () => {
    if (!sessionBody || JSON.stringify(sessionBody) !== JSON.stringify(successBody)) {
      fail('SESSION_PROFILE_MISMATCH')
    }
  })
  await check('22. Repeated session request returns the same profile', async () => {
    const response = await fetch(sessionUrl, {
      headers: { cookie: sessionCookieHeader || '' },
    })
    if (response.status !== 200) fail('SESSION_REPEAT_STATUS')
    const repeatedBody = await response.json()
    if (JSON.stringify(repeatedBody) !== JSON.stringify(sessionBody)) fail('SESSION_REPEAT_PROFILE_MISMATCH')
  })
  await check('23. Session response has no token or internal session identifiers', async () => {
    const bodyText = JSON.stringify(sessionBody || {}).toLowerCase()
    if (
      bodyText.includes('token') ||
      bodyText.includes('sessionid') ||
      bodyText.includes('password') ||
      bodyText.includes('hash') ||
      (createdToken && bodyText.includes(createdToken))
    ) {
      fail('SESSION_INTERNAL_DATA_EXPOSED')
    }
  })
  await check('24. Session response has no Set-Cookie', async () => {
    const response = await fetch(sessionUrl, {
      headers: { cookie: sessionCookieHeader || '' },
    })
    if (response.headers.get('set-cookie') !== null) fail('SESSION_UNEXPECTED_SET_COOKIE')
  })
  await check('25. Session response has Cache-Control: no-store', async () => {
    const response = await fetch(sessionUrl, {
      headers: { cookie: sessionCookieHeader || '' },
    })
    if (!/no-store/i.test(response.headers.get('cache-control') || '')) fail('SESSION_CACHE_CONTROL_INVALID')
  })
  await check('16. Revoked cookie token no longer validates', async () => {
    if (!createdToken || await revokeSession(createdToken, { pool: authPool }) !== true) {
      fail('SESSION_REVOKE_FAILED')
    }
    if (await validateSession(createdToken, { pool: authPool }) !== null) fail('REVOKED_SESSION_VALID')
  })
  await check('26. GET /api/auth/session returns HTTP 401 after revocation', async () => {
    const response = await fetch(sessionUrl, {
      headers: { cookie: sessionCookieHeader || '' },
    })
    if (response.status !== 401) fail('SESSION_REVOKED_HTTP_STATUS')
  })
}

async function cleanup() {
  if (createdToken && authPool) {
    try {
      await revokeSession(createdToken, { pool: authPool })
    } catch (error) {
      console.error(`[WARN] Session cleanup failed: ${safeErrorCode(error)}`)
      results.push({ name: 'Cleanup created session', status: 'FAIL', code: 'SESSION_CLEANUP_FAILED' })
    }
  }
  if (server) {
    try {
      await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    } catch {
      console.error('[WARN] HTTP server cleanup failed')
      results.push({ name: 'Cleanup HTTP server', status: 'FAIL', code: 'HTTP_SERVER_CLEANUP_FAILED' })
    }
  }
  try {
    await Promise.all([closeAuthPool(), closePool()])
  } catch {
    console.error('[WARN] PostgreSQL pool cleanup failed')
    results.push({ name: 'Cleanup PostgreSQL pools', status: 'FAIL', code: 'POOL_CLEANUP_FAILED' })
  }
}

run()
  .catch((error) => {
    results.push({ name: 'Initialization', status: 'FAIL', code: safeErrorCode(error) })
  })
  .finally(async () => {
    await cleanup()
    for (const result of results) {
      console.log(result.status === 'PASS'
        ? `[PASS] ${result.name}`
        : `[FAIL] ${result.name} — code=${result.code}`)
    }
    const passed = results.filter((result) => result.status === 'PASS').length
    const failed = results.filter((result) => result.status === 'FAIL').length
    console.log(`Summary: passed=${passed}; failed=${failed}; total=${results.length}`)
    if (failed > 0) process.exitCode = 1
  })
