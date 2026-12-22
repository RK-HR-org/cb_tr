import assert from 'node:assert/strict'
import express from 'express'
import { afterEach, describe, it } from 'node:test'
import { errorHandler } from '../middleware/error-handler.mjs'
import { createRequireAuth } from '../middleware/require-auth.mjs'
import { requireAdmin } from '../middleware/require-admin.mjs'

const ADMIN_TOKEN = 'a'.repeat(64)
const TRAINER_TOKEN = 'b'.repeat(64)
const UNKNOWN_TOKEN = 'c'.repeat(64)
const ADMIN_SESSION = {
  sessionId: '123e4567-e89b-12d3-a456-426614174010',
  userId: '123e4567-e89b-12d3-a456-426614174000',
  email: 'admin@example.test',
  role: 'admin',
  trainerId: null,
  expiresAt: new Date(Date.now() + 60_000),
}
const TRAINER_SESSION = {
  sessionId: '123e4567-e89b-12d3-a456-426614174011',
  userId: '123e4567-e89b-12d3-a456-426614174001',
  email: 'trainer@example.test',
  role: 'trainer',
  trainerId: 10,
  expiresAt: new Date(Date.now() + 60_000),
}

let servers = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))))
})

function startApp({ validate = async () => null, admin = false, onProtected } = {}) {
  const app = express()
  app.use(express.json())
  const auth = createRequireAuth({ validate })
  const protectedHandler = (request, response) => {
    onProtected?.(request)
    response.json({ auth: request.auth, hasToken: Object.hasOwn(request.auth, 'token') })
  }
  app.get('/protected', auth, protectedHandler)
  app.post('/protected', auth, protectedHandler)
  if (admin) app.get('/admin', auth, requireAdmin, (_request, response) => response.json({ status: 'ok' }))
  app.use(errorHandler)
  const server = app.listen(0, '127.0.0.1')
  servers.push(server)
  return new Promise((resolve) => server.once('listening', () => resolve({
    url: `http://127.0.0.1:${server.address().port}`,
  })))
}

async function get(url, path, headers = {}) {
  return fetch(`${url}${path}`, { headers })
}

describe('requireAuth middleware', () => {
  it('accepts an administrator session and exposes only the verified auth profile', async () => {
    let receivedToken
    const { url } = await startApp({
      validate: async (token) => {
        receivedToken = token
        return ADMIN_SESSION
      },
      onProtected: (request) => {
        assert.deepEqual(request.auth, ADMIN_SESSION)
      },
    })
    const response = await get(url, '/protected', { cookie: `planner_session=${ADMIN_TOKEN}` })
    const body = await response.json()

    assert.equal(response.status, 200)
    assert.equal(receivedToken, ADMIN_TOKEN)
    assert.equal(body.auth.userId, ADMIN_SESSION.userId)
    assert.equal(body.auth.role, ADMIN_SESSION.role)
    assert.equal(body.auth.expiresAt, ADMIN_SESSION.expiresAt.toISOString())
    assert.equal(body.hasToken, false)
    assert.match(response.headers.get('cache-control'), /no-store/)
  })

  it('accepts a trainer session with the checked trainerId', async () => {
    const { url } = await startApp({ validate: async () => TRAINER_SESSION })
    const response = await get(url, '/protected', { cookie: `other=value; planner_session=${TRAINER_TOKEN}` })
    const body = await response.json()

    assert.equal(response.status, 200)
    assert.equal(body.auth.role, 'trainer')
    assert.equal(body.auth.trainerId, 10)
  })

  it('rejects absent, malformed, duplicate and alternative token sources', async () => {
    let calls = 0
    const { url } = await startApp({ validate: async () => { calls += 1; return ADMIN_SESSION } })
    const requests = [
      {},
      { cookie: `planner_session=${'A'.repeat(64)}` },
      { cookie: `planner_session=${ADMIN_TOKEN}; planner_session=${ADMIN_TOKEN}` },
      { authorization: `Bearer ${ADMIN_TOKEN}` },
    ]

    for (const headers of requests) {
      const response = await get(url, '/protected?token=' + ADMIN_TOKEN, headers)
      assert.equal(response.status, 401)
      assert.match(response.headers.get('cache-control'), /no-store/)
    }
    assert.equal(calls, 0)
  })

  it('treats an invalid, revoked or expired session as HTTP 401', async () => {
    const { url } = await startApp({ validate: async () => null })
    for (const token of [ADMIN_TOKEN, UNKNOWN_TOKEN]) {
      const response = await get(url, '/protected', { cookie: `planner_session=${token}` })
      assert.equal(response.status, 401)
      assert.match(response.headers.get('cache-control'), /no-store/)
    }
  })

  it('passes database errors to safe centralized error handling instead of returning 401', async () => {
    const { url } = await startApp({ validate: async () => {
      const error = new Error('sensitive PostgreSQL details')
      error.code = '08006'
      throw error
    } })
    const response = await get(url, '/protected', { cookie: `planner_session=${ADMIN_TOKEN}` })
    const body = await response.text()

    assert.equal(response.status, 500)
    assert.doesNotMatch(body, /sensitive PostgreSQL details|08006|stack/i)
    assert.match(response.headers.get('cache-control'), /no-store/)
  })

  it('does not allow role or trainerId substitution from headers, body or query', async () => {
    const { url } = await startApp({ validate: async () => TRAINER_SESSION })
    const response = await fetch(`${url}/protected?role=admin&trainerId=999`, {
      method: 'POST',
      headers: {
        cookie: `planner_session=${TRAINER_TOKEN}`,
        'content-type': 'application/json',
        'x-role': 'admin',
        'x-trainer-id': '999',
      },
      body: JSON.stringify({ role: 'admin', trainerId: 999 }),
    })

    const body = await response.json()
    assert.equal(response.status, 200)
    assert.equal(body.auth.role, 'trainer')
    assert.equal(body.auth.trainerId, 10)
  })
})

describe('requireAdmin middleware', () => {
  it('allows admin and does not revalidate the session', async () => {
    let calls = 0
    const { url } = await startApp({
      admin: true,
      validate: async () => { calls += 1; return ADMIN_SESSION },
    })
    const response = await get(url, '/admin', { cookie: `planner_session=${ADMIN_TOKEN}` })

    assert.equal(response.status, 200)
    assert.equal(calls, 1)
  })

  it('returns 403 for an authenticated trainer', async () => {
    const { url } = await startApp({ admin: true, validate: async () => TRAINER_SESSION })
    const response = await get(url, '/admin', { cookie: `planner_session=${TRAINER_TOKEN}` })
    const body = await response.json()

    assert.equal(response.status, 403)
    assert.equal(body.error.code, 'FORBIDDEN')
    assert.match(response.headers.get('cache-control'), /no-store/)
  })

  it('returns 401 when used without requireAuth', async () => {
    const app = express()
    app.get('/admin', requireAdmin, (_request, response) => response.json({ status: 'ok' }))
    app.use(errorHandler)
    const server = app.listen(0, '127.0.0.1')
    servers.push(server)
    await new Promise((resolve) => server.once('listening', resolve))
    const response = await fetch(`http://127.0.0.1:${server.address().port}/admin`)

    assert.equal(response.status, 401)
    assert.match(response.headers.get('cache-control'), /no-store/)
  })
})
