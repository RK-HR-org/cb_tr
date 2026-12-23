import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createApp } from '../app.mjs'
import { createAuthPool } from '../db/auth-pool.mjs'
import { loadAuthDatabaseConfig, loadRuntimeConfig } from '../config.mjs'
import {
  CredentialsInputError,
  logAuthDiagnostic,
  verifyCredentials,
} from '../auth/credentials.mjs'
import { createRequireAuth } from '../middleware/require-auth.mjs'

const ADMIN_UUID = '123e4567-e89b-12d3-a456-426614174000'
const TRAINER_UUID = '123e4567-e89b-12d3-a456-426614174001'

function withEnvironment(values, callback) {
  const previous = new Map()
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }

  try {
    return callback()
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

const databaseEnvironment = {
  DB_HOST: 'db.example.test',
  DB_PORT: '5432',
  DB_NAME: 'planner_test',
  DB_USER: 'planner_api',
  DB_PASSWORD: 'business-password',
  DB_SSL: 'true',
  DB_SSL_CA: 'test-ca',
  DB_SSL_CA_PATH: '',
  AUTH_DB_PASSWORD: 'auth-password',
  AUTH_DB_USER: 'planner_auth',
  AUTH_DB_POOL_MAX: '2',
}

function fakeAuthPool(rows, { error } = {}) {
  const calls = []
  return {
    calls,
    query: async (text, values) => {
      calls.push({ text, values })
      if (error) throw error
      return { rows }
    },
  }
}

async function startTestServer(options) {
  const server = createApp(options).listen(0, '127.0.0.1')
  await new Promise((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
  const address = server.address()
  return {
    server,
    url: `http://127.0.0.1:${address.port}`,
  }
}

async function stopTestServer(server) {
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
  })
}

describe('Auth configuration and pool', () => {
  it('uses planner_auth and a separate pool size', () => {
    const authConfig = withEnvironment(databaseEnvironment, () => (
      loadAuthDatabaseConfig({ loadEnv: false })
    ))
    assert.equal(authConfig.user, 'planner_auth')
    assert.equal(authConfig.password, 'auth-password')
    assert.equal(authConfig.max, 2)
    assert.equal(authConfig.host, 'db.example.test')
    assert.throws(
      () => withEnvironment(
        { ...databaseEnvironment, AUTH_DB_USER: 'planner_api' },
        () => loadAuthDatabaseConfig({ loadEnv: false }),
      ),
      /AUTH_DB_USER must be planner_auth/,
    )
  })

  it('configures the auth pool with SSL verification', () => {
    let receivedConfig
    class FakePool {
      constructor(poolConfig) {
        receivedConfig = poolConfig
      }

      on() {}
    }

    createAuthPool({
      host: 'db.example.test',
      port: 5432,
      database: 'planner_test',
      user: 'planner_auth',
      password: 'auth-password',
      ssl: true,
      sslCa: 'test-ca',
      sslCaPath: '',
      max: 2,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
      statementTimeoutMillis: 30000,
    }, { PoolClass: FakePool })

    assert.equal(receivedConfig.user, 'planner_auth')
    assert.deepEqual(receivedConfig.ssl, {
      ca: 'test-ca',
      rejectUnauthorized: true,
    })
  })

  it('requires an HTTPS application origin when auth is enabled in production', () => {
    assert.throws(
      () => withEnvironment(
        { NODE_ENV: 'production', AUTH_LOGIN_ENABLED: 'true' },
        () => loadRuntimeConfig({ loadEnv: false }),
      ),
      /APP_ORIGIN must be an HTTPS origin/,
    )

    const runtime = withEnvironment(
      { NODE_ENV: 'production', AUTH_LOGIN_ENABLED: 'true', HOST: '0.0.0.0', APP_ORIGIN: 'https://planner.example.test' },
      () => loadRuntimeConfig({ loadEnv: false }),
    )
    assert.equal(runtime.authLoginEnabled, true)
    assert.equal(runtime.appOrigin, 'https://planner.example.test')
  })

  it('allows the transitional route only on loopback hosts', () => {
    for (const host of ['127.0.0.1', '::1']) {
      const runtime = withEnvironment(
        { NODE_ENV: 'development', AUTH_LOGIN_ENABLED: 'true', HOST: host },
        () => loadRuntimeConfig({ loadEnv: false }),
      )
      assert.equal(runtime.host, host)
    }

    for (const host of ['0.0.0.0', '::', '192.0.2.10', 'localhost']) {
      assert.throws(
        () => withEnvironment(
          { NODE_ENV: 'development', AUTH_LOGIN_ENABLED: 'true', HOST: host },
          () => loadRuntimeConfig({ loadEnv: false }),
        ),
        /loopback address/,
      )
    }
  })

  it('requires SSL for the auth pool', () => {
    assert.throws(
      () => withEnvironment(
        { ...databaseEnvironment, DB_SSL: 'false' },
        () => loadAuthDatabaseConfig({ loadEnv: false }),
      ),
      /DB_SSL must be true for the auth pool/,
    )
  })
})

describe('Credentials verification service', () => {
  it('returns an administrator profile', async () => {
    const pool = fakeAuthPool([{
      user_id: ADMIN_UUID,
      email: 'admin@cb-tr.local',
      app_role: 'admin',
      trainer_id: null,
    }])
    const result = await verifyCredentials(' Admin ', 'password1', { pool })

    assert.deepEqual(result, {
      userId: ADMIN_UUID,
      email: 'admin@cb-tr.local',
      role: 'admin',
      trainerId: null,
    })
    assert.match(pool.calls[0].text, /FROM auth\.verify_credentials\(\$1::text, \$2::text\)/)
    assert.deepEqual(pool.calls[0].values, ['admin@cb-tr.local', 'password1'])
  })

  it('returns a trainer profile and converts bigint string locally', async () => {
    const pool = fakeAuthPool([{
      user_id: TRAINER_UUID,
      email: 'trainer@cb-tr.local',
      app_role: 'trainer',
      trainer_id: '10',
    }])
    const result = await verifyCredentials('trainer', 'password1', { pool })

    assert.equal(result.role, 'trainer')
    assert.equal(result.trainerId, 10)
    assert.equal(typeof result.trainerId, 'number')
  })

  it('accepts a PostgreSQL UUID v7 string returned by pg', async () => {
    const pool = fakeAuthPool([{
      user_id: '018f22c4-7b3a-7abc-8def-0123456789ab',
      email: 'trainer@cb-tr.local',
      app_role: 'trainer',
      trainer_id: '10',
    }])
    const result = await verifyCredentials('trainer', 'password1', { pool })

    assert.equal(result.role, 'trainer')
    assert.equal(result.trainerId, 10)
  })

  it('accepts canonical UUIDs without interpreting version or variant bits', async () => {
    for (const userId of [
      '123e4567-e89b-12d3-a456-426614174000',
      '018f22c4-7b3a-7abc-8def-0123456789ab',
      'ffffffff-ffff-fabc-0123-ffffffffffff',
    ]) {
      const pool = fakeAuthPool([{
        user_id: userId,
        email: 'trainer@cb-tr.local',
        app_role: 'trainer',
        trainer_id: '10',
      }])
      const result = await verifyCredentials('trainer', 'password1', { pool })
      assert.equal(result.userId, userId)
    }
  })

  it('returns null for an unknown account or invalid credential values', async () => {
    const pool = fakeAuthPool([])
    assert.equal(await verifyCredentials('unknown', 'password1', { pool }), null)
    assert.equal(await verifyCredentials('bad-login!', 'password1', { pool }), null)
    assert.equal(await verifyCredentials('user', 'short', { pool }), null)
    assert.equal(await verifyCredentials('user', '😀'.repeat(19), { pool }), null)
    assert.equal(pool.calls.length, 1)
  })

  it('preserves password spaces, case and UTF-8 content', async () => {
    const pool = fakeAuthPool([])
    const password = '  Пароль  '
    await verifyCredentials('user', password, { pool })
    assert.equal(pool.calls[0].values[1], password)
  })

  it('rejects non-string input before SQL', async () => {
    const pool = fakeAuthPool([])
    await assert.rejects(
      verifyCredentials(null, 'password1', { pool }),
      CredentialsInputError,
    )
    assert.equal(pool.calls.length, 0)
  })

  it('does not mask database errors or malformed result structures', async () => {
    const databaseError = Object.assign(new Error('database failure'), { code: '42501' })
    await assert.rejects(
      verifyCredentials('user', 'password1', { pool: fakeAuthPool([], { error: databaseError }) }),
      (error) => error === databaseError,
    )
    await assert.rejects(
      verifyCredentials('user', 'password1', { pool: fakeAuthPool([
        { user_id: ADMIN_UUID, email: 'a@cb-tr.local', app_role: 'admin', trainer_id: null },
        { user_id: ADMIN_UUID, email: 'a@cb-tr.local', app_role: 'admin', trainer_id: null },
      ]) }),
      /Invalid authentication result/,
    )
    await assert.rejects(
      verifyCredentials('user', 'password1', { pool: fakeAuthPool([
        { user_id: TRAINER_UUID, email: 't@cb-tr.local', app_role: 'trainer', trainer_id: 'not-an-integer' },
      ]) }),
      /Invalid authentication result/,
    )
  })

  it('assigns a distinct diagnostic code to each invalid result contract', async () => {
    const cases = [
      ['missing rows array', {}, 'INVALID_RESULT_STRUCTURE'],
      ['multiple rows', { rows: [{}, {}] }, 'INVALID_RESULT_ROW_COUNT'],
      ['non-object row', { rows: [null] }, 'INVALID_RESULT_STRUCTURE'],
      ['invalid user id', { rows: [{ email: 'x', app_role: 'admin', trainer_id: null }] }, 'INVALID_USER_ID'],
      ['invalid email', { rows: [{ user_id: ADMIN_UUID, email: null, app_role: 'admin', trainer_id: null }] }, 'INVALID_EMAIL'],
      ['invalid role', { rows: [{ user_id: ADMIN_UUID, email: 'x@cb-tr.local', app_role: null, trainer_id: null }] }, 'INVALID_APP_ROLE'],
      ['admin trainer id must be null', { rows: [{ user_id: ADMIN_UUID, email: 'x@cb-tr.local', app_role: 'admin', trainer_id: '10' }] }, 'INVALID_ADMIN_TRAINER_ID'],
      ['invalid trainer id', { rows: [{ user_id: TRAINER_UUID, email: 'x@cb-tr.local', app_role: 'trainer', trainer_id: null }] }, 'INVALID_TRAINER_ID'],
    ]

    for (const [name, result, expectedCode] of cases) {
      await assert.rejects(
        verifyCredentials('user', 'password1', { pool: { query: async () => result } }),
        (error) => {
          assert.equal(error.diagnosticCode, expectedCode, name)
          return true
        },
      )
    }
  })

  it('logs only safe diagnostic metadata in development', () => {
    const previousEnv = process.env.NODE_ENV
    const previousError = console.error
    const messages = []
    process.env.NODE_ENV = 'development'
    console.error = (message) => messages.push(message)

    try {
      logAuthDiagnostic('sql-execution', 'VERIFY_CREDENTIALS_FAILED', {
        code: '42501',
        message: 'secret database detail',
        detail: 'private detail',
      })
      assert.equal(messages.length, 1)
      assert.match(messages[0], /sql-execution/)
      assert.match(messages[0], /VERIFY_CREDENTIALS_FAILED/)
      assert.match(messages[0], /42501/)
      assert.doesNotMatch(messages[0], /secret|private|message|detail|stack|password/i)
    } finally {
      console.error = previousError
      if (previousEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = previousEnv
    }
  })

  it('logs a safe PostgreSQL reason in production without exposing error text', () => {
    const previousError = console.error
    const messages = []
    console.error = (message) => messages.push(message)

    try {
      logAuthDiagnostic('sql-execution', 'VERIFY_CREDENTIALS_FAILED', {
        code: '08006',
        message: 'connection string and password must remain private',
        detail: 'private database detail',
      })
      assert.equal(messages.length, 1)
      assert.match(messages[0], /postgresql_connection_failure/)
      assert.match(messages[0], /08006/)
      assert.doesNotMatch(messages[0], /connection string|password|private|message|detail/i)
    } finally {
      console.error = previousError
    }
  })

  it('logs result shape metadata without exposing row values', async () => {
    const previousEnv = process.env.NODE_ENV
    const previousError = console.error
    const messages = []
    process.env.NODE_ENV = 'development'
    console.error = (message) => messages.push(message)

    try {
      await assert.rejects(
        verifyCredentials('user', 'password1', {
          pool: fakeAuthPool([{ user_id: 'not-a-uuid', email: 'secret@example.test', app_role: 'admin', trainer_id: null }]),
        }),
      )
      assert.equal(messages.length, 1)
      assert.match(messages[0], /INVALID_USER_ID/)
      assert.match(messages[0], /"rowCount":1/)
      assert.match(messages[0], /"present":true/)
      assert.match(messages[0], /"type":"string"/)
      assert.match(messages[0], /"isNull":true/)
      assert.doesNotMatch(messages[0], /secret@example|123e4567|admin@|password/i)
    } finally {
      console.error = previousError
      if (previousEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = previousEnv
    }
  })
})

describe('Auth login route', () => {
  let server
  let url

  const SESSION_TOKEN = '0123456789abcdef'.repeat(4)
  const EXPIRES_AT = new Date(Date.now() + 60 * 60 * 1000)

  function adminSession() {
    return {
      sessionToken: SESSION_TOKEN,
      userId: ADMIN_UUID,
      email: 'admin@cb-tr.local',
      role: 'admin',
      trainerId: null,
      expiresAt: EXPIRES_AT,
    }
  }

  function trainerSession() {
    return {
      sessionToken: SESSION_TOKEN,
      userId: TRAINER_UUID,
      email: 'trainer@cb-tr.local',
      role: 'trainer',
      trainerId: 10,
      expiresAt: EXPIRES_AT,
    }
  }

  const localRuntime = () => ({ nodeEnv: 'development', host: '127.0.0.1' })

  after(async () => {
    if (server) await stopTestServer(server)
  })

  it('logs in an administrator, sets a secure HttpOnly contract and omits the token from JSON', async () => {
    ;({ server, url } = await startTestServer({
      isEnabled: () => true,
      create: async () => adminSession(),
      getRuntimeConfig: localRuntime,
    }))
    const response = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: 'password1' }),
    })
    const body = await response.json()
    const cookie = response.headers.get('set-cookie')

    assert.equal(response.status, 200)
    assert.deepEqual(body, {
      status: 'authenticated',
      user: {
        id: ADMIN_UUID,
        email: 'admin@cb-tr.local',
        role: 'admin',
        trainerId: null,
      },
    })
    assert.doesNotMatch(JSON.stringify(body), /sessionToken|0123456789abcdef/i)
    assert.match(cookie, /^planner_session=0123456789abcdef/)
    assert.match(cookie, /HttpOnly/)
    assert.match(cookie, /SameSite=Strict/)
    assert.match(cookie, /Path=\//)
    assert.doesNotMatch(cookie, /Domain=/i)
    assert.doesNotMatch(cookie, /Secure/)
    const cookieExpiry = new Date(cookie.match(/Expires=([^;]+)/)[1])
    assert.equal(cookieExpiry.getTime(), Math.floor(EXPIRES_AT.getTime() / 1000) * 1000)
    const maxAge = Number(cookie.match(/Max-Age=(\d+)/)[1])
    assert.ok(maxAge > 0)
    assert.ok(maxAge <= Math.ceil((EXPIRES_AT.getTime() - Date.now()) / 1000))
    assert.match(response.headers.get('cache-control'), /no-store/)
    await stopTestServer(server)
    server = null
  })

  it('logs in a trainer and returns trainer_id in the safe profile', async () => {
    ;({ server, url } = await startTestServer({
      isEnabled: () => true,
      create: async () => trainerSession(),
      getRuntimeConfig: localRuntime,
    }))
    const response = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'trainer', password: 'password1' }),
    })
    const body = await response.json()

    assert.equal(response.status, 200)
    assert.equal(body.user.role, 'trainer')
    assert.equal(body.user.trainerId, 10)
    assert.match(response.headers.get('set-cookie'), /HttpOnly/)
    await stopTestServer(server)
    server = null
  })

  it('marks the session cookie Secure in production', async () => {
    ;({ server, url } = await startTestServer({
      isEnabled: () => true,
      create: async () => adminSession(),
      getRuntimeConfig: () => ({ nodeEnv: 'production', host: '127.0.0.1' }),
    }))
    const response = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: 'password1' }),
    })

    assert.equal(response.status, 200)
    assert.match(response.headers.get('set-cookie'), /Secure/)
    await stopTestServer(server)
    server = null
  })

  it('returns one generic 401 for invalid credentials without a cookie', async () => {
    ;({ server, url } = await startTestServer({
      isEnabled: () => true,
      create: async () => null,
    }))
    const response = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'unknown', password: 'password1' }),
    })
    const body = await response.json()

    assert.equal(response.status, 401)
    assert.deepEqual(body.error, {
      code: 'INVALID_CREDENTIALS',
      message: 'Invalid login or password',
    })
    assert.equal(response.headers.get('set-cookie'), null)
    assert.match(response.headers.get('cache-control'), /no-store/)
    await stopTestServer(server)
    server = null
  })

  it('returns 400 for malformed requests', async () => {
    ({ server, url } = await startTestServer({
      isEnabled: () => true,
      create: async () => adminSession(),
    }))
    const response = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: '', password: '' }),
    })

    assert.equal(response.status, 400)
    assert.equal(response.headers.get('set-cookie'), null)
    assert.match(response.headers.get('cache-control'), /no-store/)
    await stopTestServer(server)
    server = null
  })

  it('returns 400 for invalid JSON without exposing parser details', async () => {
    ({ server, url } = await startTestServer({
      isEnabled: () => true,
      create: async () => adminSession(),
    }))
    const response = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"login":',
    })
    const body = await response.json()

    assert.equal(response.status, 400)
    assert.equal(body.error.message, 'Request error')
    assert.equal(response.headers.get('set-cookie'), null)
    assert.match(response.headers.get('cache-control'), /no-store/)
    await stopTestServer(server)
    server = null
  })

  it('does not call the verifier while the route is disabled', async () => {
    let called = false
    const started = await startTestServer({
      isEnabled: () => false,
      create: async () => {
        called = true
        return null
      },
    })
    server = started.server
    url = started.url
    const response = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: 'password1' }),
    })

    assert.equal(response.status, 404)
    assert.equal(called, false)
    assert.equal(response.headers.get('set-cookie'), null)
    assert.match(response.headers.get('cache-control'), /no-store/)
    await stopTestServer(server)
    server = null
  })

  it('uses the supplied production runtime config for auth routes', async () => {
    const started = await startTestServer({
      runtimeConfig: {
        nodeEnv: 'production',
        host: '0.0.0.0',
        appOrigin: 'https://planner.example.test',
        authLoginEnabled: true,
        authLoginRateLimit: {
          ipMaxRequests: 50,
          loginMaxFailures: 5,
          windowMs: 900000,
          maxEntries: 10000,
        },
      },
    })
    try {
      const response = await fetch(`${started.url}/api/auth/session`)
      assert.equal(response.status, 401)
      assert.notEqual((await response.json()).error.code, 'AUTH_SESSION_DISABLED')
    } finally {
      await stopTestServer(started.server)
    }
  })

  it('returns a safe 500 for an internal session error', async () => {
    ({ server, url } = await startTestServer({
      isEnabled: () => true,
      create: async () => {
        throw new Error('sensitive database details')
      },
    }))
    const response = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: 'password1' }),
    })
    const body = await response.json()

    assert.equal(response.status, 500)
    assert.equal(body.error.message, 'Internal server error')
    assert.doesNotMatch(JSON.stringify(body), /sensitive database details|stack|password/i)
    assert.equal(response.headers.get('set-cookie'), null)
    await stopTestServer(server)
    server = null
  })

  it('revokes the created session if the success response cannot be formed', async () => {
    let revokedToken
    ({ server, url } = await startTestServer({
      isEnabled: () => true,
      create: async () => ({ ...adminSession(), expiresAt: 'invalid' }),
      revoke: async (token) => {
        revokedToken = token
        return true
      },
      getRuntimeConfig: localRuntime,
    }))
    const response = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: 'password1' }),
    })

    assert.equal(response.status, 500)
    assert.equal(revokedToken, SESSION_TOKEN)
    await stopTestServer(server)
    server = null
  })

  it('returns the verified administrator profile from GET /api/auth/session without a new cookie', async () => {
    let validationCalls = 0
    const validatedSession = {
      sessionId: '123e4567-e89b-12d3-a456-426614174010',
      userId: ADMIN_UUID,
      email: 'admin@cb-tr.local',
      role: 'admin',
      trainerId: null,
      expiresAt: EXPIRES_AT,
    }
    ;({ server, url } = await startTestServer({
      isEnabled: () => true,
      requireAuth: createRequireAuth({
        validate: async () => {
          validationCalls += 1
          return validatedSession
        },
      }),
    }))
    const response = await fetch(`${url}/api/auth/session`, {
      headers: { cookie: `planner_session=${SESSION_TOKEN}` },
    })
    const body = await response.json()

    assert.equal(response.status, 200)
    assert.deepEqual(body, {
      status: 'authenticated',
      user: {
        id: ADMIN_UUID,
        email: 'admin@cb-tr.local',
        role: 'admin',
        trainerId: null,
      },
    })
    assert.equal(validationCalls, 1)
    assert.equal(response.headers.get('set-cookie'), null)
    assert.match(response.headers.get('cache-control'), /no-store/)
    assert.doesNotMatch(JSON.stringify(body), /sessionId|sessionToken|0123456789abcdef/i)
    await stopTestServer(server)
    server = null
  })

  it('returns the verified trainer profile in the same format as login', async () => {
    const validatedSession = {
      sessionId: '123e4567-e89b-12d3-a456-426614174011',
      userId: TRAINER_UUID,
      email: 'trainer@cb-tr.local',
      role: 'trainer',
      trainerId: 10,
      expiresAt: EXPIRES_AT,
    }
    ;({ server, url } = await startTestServer({
      isEnabled: () => true,
      requireAuth: createRequireAuth({ validate: async () => validatedSession }),
    }))
    const response = await fetch(`${url}/api/auth/session`, {
      headers: { cookie: `planner_session=${SESSION_TOKEN}` },
    })
    const body = await response.json()

    assert.equal(response.status, 200)
    assert.deepEqual(body.user, {
      id: TRAINER_UUID,
      email: 'trainer@cb-tr.local',
      role: 'trainer',
      trainerId: 10,
    })
    assert.equal(response.headers.get('set-cookie'), null)
    await stopTestServer(server)
    server = null
  })

  it('returns HTTP 401 for absent, malformed, expired and revoked sessions', async () => {
    const validate = async () => null
    ;({ server, url } = await startTestServer({
      isEnabled: () => true,
      requireAuth: createRequireAuth({ validate }),
    }))
    const requests = [
      {},
      { cookie: `planner_session=${'A'.repeat(64)}` },
      { cookie: `planner_session=${SESSION_TOKEN}` },
      { cookie: `planner_session=${SESSION_TOKEN}` },
    ]

    for (const headers of requests) {
      const response = await fetch(`${url}/api/auth/session`, { headers })
      assert.equal(response.status, 401)
      assert.equal(response.headers.get('set-cookie'), null)
      assert.match(response.headers.get('cache-control'), /no-store/)
    }
    await stopTestServer(server)
    server = null
  })

  it('returns a safe HTTP 500 for a PostgreSQL validation error', async () => {
    ;({ server, url } = await startTestServer({
      isEnabled: () => true,
      requireAuth: createRequireAuth({
        validate: async () => {
          const error = new Error('sensitive PostgreSQL details')
          error.code = '08006'
          throw error
        },
      }),
    }))
    const response = await fetch(`${url}/api/auth/session`, {
      headers: { cookie: `planner_session=${SESSION_TOKEN}` },
    })
    const body = await response.json()

    assert.equal(response.status, 500)
    assert.equal(body.error.message, 'Internal server error')
    assert.doesNotMatch(JSON.stringify(body), /sensitive PostgreSQL details|08006|stack/i)
    assert.equal(response.headers.get('set-cookie'), null)
    assert.match(response.headers.get('cache-control'), /no-store/)
    await stopTestServer(server)
    server = null
  })

  it('does not expose the session route when authorization is disabled', async () => {
    let validationCalls = 0
    ;({ server, url } = await startTestServer({
      isEnabled: () => false,
      requireAuth: createRequireAuth({
        validate: async () => {
          validationCalls += 1
          return adminSession()
        },
      }),
    }))
    const response = await fetch(`${url}/api/auth/session`, {
      headers: { cookie: `planner_session=${SESSION_TOKEN}` },
    })

    assert.equal(response.status, 404)
    assert.equal(validationCalls, 0)
    assert.equal(response.headers.get('set-cookie'), null)
    assert.match(response.headers.get('cache-control'), /no-store/)
    await stopTestServer(server)
    server = null
  })

  it('logs out the current session and deletes the cookie', async () => {
    let revokedToken
    ({ server, url } = await startTestServer({
      isEnabled: () => true,
      revoke: async (token) => {
        revokedToken = token
        return true
      },
      getRuntimeConfig: localRuntime,
    }))
    const response = await fetch(`${url}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: `planner_session=${SESSION_TOKEN}` },
    })
    const body = await response.json()
    const deletedCookie = response.headers.get('set-cookie')

    assert.equal(response.status, 200)
    assert.deepEqual(body, { status: 'logged_out' })
    assert.equal(revokedToken, SESSION_TOKEN)
    assert.match(deletedCookie, /^planner_session=/)
    assert.match(deletedCookie, /Max-Age=0/)
    assert.match(deletedCookie, /Expires=Thu, 01 Jan 1970 00:00:00 GMT/)
    assert.match(deletedCookie, /HttpOnly/)
    assert.match(deletedCookie, /SameSite=Strict/)
    assert.match(deletedCookie, /Path=\//)
    assert.doesNotMatch(deletedCookie, /Domain=/i)
    assert.match(response.headers.get('cache-control'), /no-store/)
    await stopTestServer(server)
    server = null
  })

  it('is idempotent and deletes the cookie for absent, invalid, duplicate, unknown and revoked sessions', async () => {
    let revokeCalls = 0
    ;({ server, url } = await startTestServer({
      isEnabled: () => true,
      revoke: async () => {
        revokeCalls += 1
        return false
      },
      getRuntimeConfig: localRuntime,
    }))
    const cookies = [
      undefined,
      `planner_session=${'A'.repeat(64)}`,
      `planner_session=${SESSION_TOKEN}; planner_session=${SESSION_TOKEN}`,
      `planner_session=${'c'.repeat(64)}`,
      `planner_session=${SESSION_TOKEN}`,
    ]

    for (const cookie of cookies) {
      const response = await fetch(`${url}/api/auth/logout`, {
        method: 'POST',
        headers: cookie ? { cookie } : undefined,
      })
      const body = await response.json()
      const deletedCookie = response.headers.get('set-cookie')
      assert.equal(response.status, 200)
      assert.deepEqual(body, { status: 'logged_out' })
      assert.match(deletedCookie, /Max-Age=0/)
      assert.match(response.headers.get('cache-control'), /no-store/)
    }
    assert.equal(revokeCalls, 2)
    await stopTestServer(server)
    server = null
  })

  it('ignores Authorization, query parameters and JSON body on logout', async () => {
    let revokeCalls = 0
    ;({ server, url } = await startTestServer({
      isEnabled: () => true,
      revoke: async () => {
        revokeCalls += 1
        return true
      },
      getRuntimeConfig: localRuntime,
    }))
    const response = await fetch(`${url}/api/auth/logout?token=${SESSION_TOKEN}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${SESSION_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ token: SESSION_TOKEN }),
    })

    assert.equal(response.status, 200)
    assert.equal(revokeCalls, 0)
    assert.match(response.headers.get('set-cookie'), /Max-Age=0/)
    await stopTestServer(server)
    server = null
  })

  it('does not delete the cookie when PostgreSQL revoke fails', async () => {
    ({ server, url } = await startTestServer({
      isEnabled: () => true,
      revoke: async () => {
        const error = new Error('sensitive PostgreSQL details')
        error.code = '08006'
        throw error
      },
    }))
    const response = await fetch(`${url}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: `planner_session=${SESSION_TOKEN}` },
    })
    const body = await response.json()

    assert.equal(response.status, 500)
    assert.equal(response.headers.get('set-cookie'), null)
    assert.equal(body.error.message, 'Internal server error')
    assert.doesNotMatch(JSON.stringify(body), /sensitive PostgreSQL details|08006|stack/i)
    assert.match(response.headers.get('cache-control'), /no-store/)
    await stopTestServer(server)
    server = null
  })

  it('does not expose logout when authorization is disabled', async () => {
    let revokeCalls = 0
    ;({ server, url } = await startTestServer({
      isEnabled: () => false,
      revoke: async () => {
        revokeCalls += 1
        return true
      },
    }))
    const response = await fetch(`${url}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: `planner_session=${SESSION_TOKEN}` },
    })

    assert.equal(response.status, 404)
    assert.equal(revokeCalls, 0)
    assert.equal(response.headers.get('set-cookie'), null)
    assert.match(response.headers.get('cache-control'), /no-store/)
    await stopTestServer(server)
    server = null
  })
})
