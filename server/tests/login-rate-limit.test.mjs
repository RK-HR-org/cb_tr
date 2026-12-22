import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { createApp } from '../app.mjs'
import { loadRuntimeConfig } from '../config.mjs'
import { LoginRateLimiter } from '../middleware/login-rate-limit.mjs'

const TOKEN = '0123456789abcdef'.repeat(4)
const EXPIRES_AT = new Date(Date.now() + 60_000)

let servers = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(resolve)
  })))
})

async function startServer(options) {
  const server = createApp(options).listen(0, '127.0.0.1')
  servers.push(server)
  await new Promise((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
  return `http://127.0.0.1:${server.address().port}`
}

function runtimeConfig() {
  return { nodeEnv: 'development', host: '127.0.0.1' }
}

function session() {
  return {
    sessionToken: TOKEN,
    userId: '123e4567-e89b-12d3-a456-426614174000',
    email: 'admin@cb-tr.local',
    role: 'admin',
    trainerId: null,
    expiresAt: EXPIRES_AT,
  }
}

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

describe('Login rate limiter', () => {
  it('validates and exposes centralized rate limit configuration', () => {
    const values = withEnvironment({
      NODE_ENV: 'development',
      HOST: '127.0.0.1',
      AUTH_LOGIN_RATE_LIMIT_IP_MAX: '7',
      AUTH_LOGIN_RATE_LIMIT_FAILURE_MAX: '3',
      AUTH_LOGIN_RATE_LIMIT_WINDOW_MS: '60000',
      AUTH_LOGIN_RATE_LIMIT_MAX_ENTRIES: '123',
    }, () => loadRuntimeConfig({ loadEnv: false }).authLoginRateLimit)
    assert.deepEqual(values, {
      ipMaxRequests: 7,
      loginMaxFailures: 3,
      windowMs: 60_000,
      maxEntries: 123,
    })
    assert.throws(
      () => withEnvironment(
        { AUTH_LOGIN_RATE_LIMIT_IP_MAX: '0' },
        () => loadRuntimeConfig({ loadEnv: false }),
      ),
      /AUTH_LOGIN_RATE_LIMIT_IP_MAX/,
    )
  })

  it('enforces the IP limit before the PostgreSQL mock and returns 429 details', async () => {
    let calls = 0
    const limiter = new LoginRateLimiter({ ipMaxRequests: 2, loginMaxFailures: 10, windowMs: 60_000 })
    const url = await startServer({
      isEnabled: () => true,
      rateLimiter: limiter,
      create: async () => {
        calls += 1
        return null
      },
    })

    for (let index = 0; index < 2; index += 1) {
      const response = await fetch(`${url}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ login: 'unknown', password: 'password1' }),
      })
      assert.equal(response.status, 401)
    }
    const limited = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'unknown', password: 'password1' }),
    })
    const body = await limited.json()

    assert.equal(limited.status, 429)
    assert.deepEqual(body, {
      status: 'error',
      message: 'Слишком много попыток входа. Попробуйте позже.',
    })
    assert.equal(calls, 2)
    assert.equal(limited.headers.get('retry-after'), '60')
    assert.match(limited.headers.get('cache-control'), /no-store/)
    assert.equal(limited.headers.get('set-cookie'), null)
  })

  it('normalizes login keys and blocks known and unknown logins identically', async () => {
    let calls = 0
    const limiter = new LoginRateLimiter({ ipMaxRequests: 20, loginMaxFailures: 2, windowMs: 1_000 })
    const url = await startServer({
      isEnabled: () => true,
      rateLimiter: limiter,
      create: async () => {
        calls += 1
        return null
      },
    })
    for (const login of [' Admin ', 'admin']) {
      const response = await fetch(`${url}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ login, password: 'password1' }),
      })
      assert.equal(response.status, 401)
    }
    const blocked = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'ADMIN', password: 'password1' }),
    })
    assert.equal(blocked.status, 429)
    assert.equal(calls, 2)
  })

  it('passes a rate-limit error through without logging it as an internal error', async () => {
    const limiter = new LoginRateLimiter({ ipMaxRequests: 20, loginMaxFailures: 1, windowMs: 60_000 })
    const messages = []
    const originalError = console.error
    console.error = (...args) => messages.push(args.join(' '))
    try {
      const url = await startServer({
        isEnabled: () => true,
        rateLimiter: limiter,
        create: async () => null,
      })
      const request = () => fetch(`${url}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ login: 'admin', password: 'password1' }),
      })
      assert.equal((await request()).status, 401)
      const limited = await request()
      assert.equal(limited.status, 429)
      assert.doesNotMatch(messages.join('\n'), /LOGIN_INTERNAL_ERROR/)
    } finally {
      console.error = originalError
    }
  })

  it('counts malformed JSON against the IP limit without calling the credential service', async () => {
    let calls = 0
    const limiter = new LoginRateLimiter({ ipMaxRequests: 1, loginMaxFailures: 5, windowMs: 60_000 })
    const url = await startServer({
      isEnabled: () => true,
      rateLimiter: limiter,
      create: async () => {
        calls += 1
        return null
      },
    })
    const malformed = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"login":',
    })
    const limited = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: 'password1' }),
    })

    assert.equal(malformed.status, 400)
    assert.equal(limited.status, 429)
    assert.equal(calls, 0)
  })

  it('counts an oversized JSON body against the IP limit before PostgreSQL', async () => {
    let calls = 0
    const limiter = new LoginRateLimiter({ ipMaxRequests: 1, loginMaxFailures: 5, windowMs: 60_000 })
    const url = await startServer({
      isEnabled: () => true,
      rateLimiter: limiter,
      create: async () => {
        calls += 1
        return null
      },
    })
    const oversized = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: 'x'.repeat(110_000) }),
    })
    const limited = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: 'password1' }),
    })

    assert.equal(oversized.status, 413)
    assert.equal(limited.status, 429)
    assert.equal(calls, 0)
  })

  it('restores login access after the window expires and clears failures on success', async () => {
    let now = 0
    let calls = 0
    let shouldSucceed = false
    const limiter = new LoginRateLimiter({ ipMaxRequests: 20, loginMaxFailures: 2, windowMs: 1_000, now: () => now })
    const url = await startServer({
      isEnabled: () => true,
      rateLimiter: limiter,
      create: async () => {
        calls += 1
        return shouldSucceed ? session() : null
      },
      getRuntimeConfig: runtimeConfig,
    })
    for (let index = 0; index < 2; index += 1) {
      const response = await fetch(`${url}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ login: 'admin', password: 'password1' }),
      })
      assert.equal(response.status, 401)
    }
    now = 1_000
    shouldSucceed = true
    const success = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: ' ADMIN ', password: 'password1' }),
    })
    assert.equal(success.status, 200)

    shouldSucceed = false
    const afterReset = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: 'password1' }),
    })
    assert.equal(afterReset.status, 401)
    assert.equal(calls, 4)
  })

  it('does not count PostgreSQL errors as invalid credentials', async () => {
    let calls = 0
    const limiter = new LoginRateLimiter({ ipMaxRequests: 20, loginMaxFailures: 1, windowMs: 60_000 })
    const url = await startServer({
      isEnabled: () => true,
      rateLimiter: limiter,
      create: async () => {
        calls += 1
        const error = new Error('database unavailable')
        error.code = '08006'
        throw error
      },
    })
    for (let index = 0; index < 2; index += 1) {
      const response = await fetch(`${url}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ login: 'admin', password: 'password1' }),
      })
      assert.equal(response.status, 500)
    }
    assert.equal(calls, 2)
  })

  it('reserves concurrent login attempts and releases them after completion', async () => {
    const limiter = new LoginRateLimiter({ ipMaxRequests: 20, loginMaxFailures: 2, windowMs: 60_000 })
    const deferred = []
    const url = await startServer({
      isEnabled: () => true,
      rateLimiter: limiter,
      create: () => new Promise((resolve) => deferred.push(resolve)),
    })
    const request = () => fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: 'password1' }),
    })
    const first = request()
    const second = request()
    await new Promise((resolve) => setImmediate(resolve))
    const third = await request()
    assert.equal(third.status, 429)
    assert.equal(deferred.length, 2)
    deferred[0](null)
    deferred[1](null)
    assert.equal((await first).status, 401)
    assert.equal((await second).status, 401)
  })

  it('uses maxEntries as a total bound across IP and login records', () => {
    const limiter = new LoginRateLimiter({ maxEntries: 2, windowMs: 60_000 })
    limiter.reserve('ip-1', 'login-1')
    assert.deepEqual(limiter.getEntryCounts(), { ip: 1, login: 1 })
    assert.throws(() => limiter.reserve('ip-2', null), /rate limit/i)
  })

  it('does not let an expired in-flight check block the next window', () => {
    let now = 0
    const limiter = new LoginRateLimiter({ loginMaxFailures: 1, windowMs: 1_000, now: () => now })
    const first = limiter.reserve('ip-1', 'admin')
    now = 1_000
    const second = limiter.reserve('ip-2', 'admin')
    assert.equal(limiter.getEntryCounts().login, 2)
    limiter.complete(first, 'failure')
    assert.equal(first.loginEntry.inFlight, 0)
    assert.equal(first.loginEntry.failures, 0)
    limiter.complete(second, 'failure')
    assert.deepEqual(limiter.getEntryCounts(), { ip: 1, login: 1 })
  })

  it('keeps active reservations when a successful attempt resets failures', () => {
    const limiter = new LoginRateLimiter({ loginMaxFailures: 2, windowMs: 60_000 })
    const first = limiter.reserve('ip-1', 'admin')
    const second = limiter.reserve('ip-2', 'admin')
    limiter.complete(first, 'success')
    const third = limiter.reserve('ip-3', 'admin')
    limiter.complete(second, 'failure')
    limiter.complete(third, 'failure')
    assert.throws(() => limiter.reserve('ip-4', 'admin'), /rate limit/i)
  })

  it('does not trust X-Forwarded-For to bypass the IP limit', async () => {
    let calls = 0
    const limiter = new LoginRateLimiter({ ipMaxRequests: 1, loginMaxFailures: 10, windowMs: 60_000 })
    const url = await startServer({
      isEnabled: () => true,
      rateLimiter: limiter,
      create: async () => {
        calls += 1
        return null
      },
    })
    const makeRequest = (forwardedFor) => fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': forwardedFor,
      },
      body: JSON.stringify({ login: forwardedFor, password: 'password1' }),
    })
    assert.equal((await makeRequest('198.51.100.1')).status, 401)
    assert.equal((await makeRequest('198.51.100.2')).status, 429)
    assert.equal(calls, 1)
  })

  it('bounds storage and removes expired records', () => {
    let now = 0
    const limiter = new LoginRateLimiter({ maxEntries: 2, windowMs: 1_000, now })
    limiter.now = () => now
    limiter.reserve('ip-1', null)
    limiter.reserve('ip-2', null)
    assert.throws(() => limiter.reserve('ip-3', null), /rate limit/i)
    now = 1_000
    assert.deepEqual(limiter.getEntryCounts(), { ip: 0, login: 0 })
    limiter.reserve('ip-3', null)
    assert.deepEqual(limiter.getEntryCounts(), { ip: 1, login: 0 })
  })

  it('does not apply login limiting to session or logout routes', async () => {
    let calls = 0
    const limiter = new LoginRateLimiter({ ipMaxRequests: 1, loginMaxFailures: 1, windowMs: 60_000 })
    const url = await startServer({
      isEnabled: () => true,
      rateLimiter: limiter,
      create: async () => {
        calls += 1
        return null
      },
    })
    assert.equal((await fetch(`${url}/api/auth/session`)).status, 401)
    assert.equal((await fetch(`${url}/api/auth/logout`, { method: 'POST' })).status, 200)
    const login = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: 'password1' }),
    })
    assert.equal(login.status, 401)
    assert.equal(calls, 1)
  })

  it('does not reserve attempts when authorization is disabled', async () => {
    let calls = 0
    const limiter = new LoginRateLimiter({ ipMaxRequests: 1, loginMaxFailures: 1, windowMs: 60_000 })
    const url = await startServer({
      isEnabled: () => false,
      rateLimiter: limiter,
      create: async () => {
        calls += 1
        return null
      },
    })
    const response = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: 'password1' }),
    })
    assert.equal(response.status, 404)
    assert.equal(calls, 0)
    assert.deepEqual(limiter.getEntryCounts(), { ip: 0, login: 0 })
  })
})
