import { createServer } from 'node:http'
import express from 'express'
import { createSession, revokeSession } from '../auth/sessions.mjs'
import { requireAuth } from '../middleware/require-auth.mjs'
import { requireAdmin } from '../middleware/require-admin.mjs'
import { withUserTransaction } from '../db/transaction.mjs'
import { getAuthPool, closeAuthPool } from '../db/auth-pool.mjs'
import { getPool, closePool } from '../db/pool.mjs'
import { loadRuntimeConfig } from '../config.mjs'
import { errorHandler } from '../middleware/error-handler.mjs'

const EXPECTED_DATABASE = 'planner_test'
const AUTH_ROLE = 'planner_auth'
const API_ROLE = 'planner_api'
const TOKEN_PATTERN = /^[0-9a-f]{64}$/
const results = []

let server = null
let authPool = null
let apiPool = null
let createdToken = null

class MiddlewareCheckError extends Error {
  constructor(code, details = {}) {
    super(code)
    this.code = code
    this.details = details
  }
}

function fail(code) {
  throw new MiddlewareCheckError(code)
}

function safeErrorCode(error) {
  if (typeof error?.diagnosticCode === 'string' && /^[A-Z0-9_]+$/.test(error.diagnosticCode)) {
    return error.diagnosticCode
  }
  if (typeof error?.code === 'string' && /^[0-9A-Z_]+$/.test(error.code)) return error.code
  return 'CHECK_FAILED'
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

async function readHiddenInput(prompt) {
  if (!process.stdin.isTTY || !process.stdin.setRawMode) fail('INTERACTIVE_INPUT_REQUIRED')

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
          reject(new MiddlewareCheckError('INPUT_CANCELLED'))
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

async function verifyIdentity(pool, expectedRole) {
  const client = await pool.connect()
  try {
    const identity = await client.query(`
      SELECT current_database() AS database_name,
             current_user AS current_user_name,
             session_user AS session_user_name,
             EXISTS (
               SELECT 1 FROM pg_stat_ssl
               WHERE pid = pg_backend_pid() AND ssl = true
             ) AS ssl_enabled
    `)
    const row = identity.rows[0]
    if (
      row?.database_name !== EXPECTED_DATABASE ||
      row?.current_user_name !== expectedRole ||
      row?.session_user_name !== expectedRole ||
      row?.ssl_enabled !== true
    ) {
      fail(`DATABASE_IDENTITY_MISMATCH_${expectedRole.toUpperCase()}`)
    }
  } finally {
    client.release()
  }
}

function toUserContext(auth) {
  const context = {
    sub: auth.userId,
    app_metadata: { role: auth.role },
  }
  if (auth.role === 'trainer') context.app_metadata.trainer_id = auth.trainerId
  return context
}

function profileMatchesAuth(auth, row) {
  const trainerIdMatches = auth.role === 'admin'
    ? row.auth_trainer_id === null
    : String(row.auth_trainer_id) === String(auth.trainerId)
  return (
    row.user_id === auth.userId &&
    row.auth_role === auth.role &&
    trainerIdMatches &&
    row.is_admin === (auth.role === 'admin')
  )
}

async function countRows(client, text, values = []) {
  try {
    const result = await client.query(text, values)
    return { count: result.rows[0]?.count, denied: false }
  } catch (error) {
    if (error?.code === '42501') return { count: 0, denied: true }
    throw error
  }
}

function createTestApp() {
  const app = express()
  app.use(express.json({ limit: '100kb' }))

  const protectedHandler = (request, response) => {
    response.json({
      auth: {
        userId: request.auth.userId,
        email: request.auth.email,
        role: request.auth.role,
        trainerId: request.auth.trainerId,
        sessionId: request.auth.sessionId,
        expiresAt: request.auth.expiresAt,
      },
      hasToken: Object.hasOwn(request.auth, 'token') || Object.hasOwn(request.auth, 'sessionToken'),
    })
  }
  app.get('/protected', requireAuth, protectedHandler)
  app.post('/protected', requireAuth, protectedHandler)

  app.get('/admin', requireAuth, requireAdmin, (_request, response) => {
    response.json({ status: 'ok' })
  })

  app.all('/rls', requireAuth, async (request, response, next) => {
    try {
      const auth = request.auth
      const transactionResult = await withUserTransaction(
        toUserContext(auth),
        async (client) => {
          const context = (await client.query(`
            SELECT auth.uid()::text AS user_id,
                   COALESCE(public.auth_role(), '') AS auth_role,
                   public.auth_trainer_id() AS auth_trainer_id,
                   public.is_admin() AS is_admin
          `)).rows[0]

          const schedules = await countRows(
            client,
            'SELECT count(*)::integer AS count FROM public.program_schedules',
          )
          let foreignDraftActivities = { count: 0, denied: false }
          if (auth.role === 'trainer') {
            foreignDraftActivities = await countRows(
              client,
              `SELECT count(*)::integer AS count
                 FROM public.trainer_projects
                WHERE trainer_id <> $1::bigint
                  AND approval_status IN ('pending', 'rejected')`,
              [auth.trainerId],
            )
          }

          return {
            profileMatches: profileMatchesAuth(auth, context),
            schedulesReadable: !schedules.denied,
            schedulesVisible: schedules.count,
            foreignDraftActivitiesVisible: foreignDraftActivities.count,
          }
        },
        { pool: apiPool },
      )

      const afterClient = await apiPool.connect()
      let afterContext
      try {
        afterContext = (await afterClient.query(`
          SELECT COALESCE(public.auth_role(), '') AS auth_role,
                 public.auth_trainer_id() AS auth_trainer_id
        `)).rows[0]
      } finally {
        afterClient.release()
      }

      response.json({
        ...transactionResult,
        contextCleared: afterContext?.auth_role === '' && afterContext?.auth_trainer_id === null,
      })
    } catch (error) {
      next(error)
    }
  })

  app.use(errorHandler)
  return app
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

async function check(name, operation) {
  try {
    await operation()
    results.push({ name, status: 'PASS' })
  } catch (error) {
    results.push({
      name,
      status: 'FAIL',
      code: safeErrorCode(error),
      details: error instanceof MiddlewareCheckError ? error.details : undefined,
    })
  }
}

function assertHttpStatus(response, method, expectedStatus, code) {
  if (response.status !== expectedStatus) {
    throw new MiddlewareCheckError(code, {
      method,
      expectedStatus,
      actualStatus: response.status,
    })
  }
}

function assertVerifiedProfile(response, body, session, method, code) {
  if (
    body?.hasToken ||
    body?.auth?.userId !== session.userId ||
    body?.auth?.role !== session.role ||
    body?.auth?.trainerId !== session.trainerId
  ) {
    throw new MiddlewareCheckError(code, {
      method,
      expectedStatus: 200,
      actualStatus: response.status,
    })
  }
}

async function request(url, path, token, options = {}) {
  const headers = { ...(options.headers || {}) }
  if (token !== undefined) headers.cookie = `planner_session=${token}`
  return fetch(`${url}${path}`, { ...options, headers })
}

async function jsonResponse(response) {
  try {
    return await response.json()
  } catch {
    fail('INVALID_JSON_RESPONSE')
  }
}

async function run() {
  const runtimeConfig = loadRuntimeConfig()
  if (runtimeConfig.nodeEnv === 'production') fail('AUTH_MIDDLEWARE_PRODUCTION_FORBIDDEN')
  if (runtimeConfig.host !== '127.0.0.1' && runtimeConfig.host !== '::1') {
    fail('AUTH_MIDDLEWARE_HOST_NOT_LOOPBACK')
  }

  const login = await readHiddenInput('Test user login: ')
  const password = await readHiddenInput('Test user password: ')

  authPool = getAuthPool()
  apiPool = getPool()
  await check('1. planner_auth and planner_api use planner_test over SSL', async () => {
    await verifyIdentity(authPool, AUTH_ROLE)
    await verifyIdentity(apiPool, API_ROLE)
  })
  if (results.at(-1).status === 'FAIL') return

  const session = await createSession(login, password, { pool: authPool })
  if (!session) fail('TEST_USER_AUTHENTICATION_DENIED')
  createdToken = session.sessionToken
  if (typeof createdToken !== 'string' || !TOKEN_PATTERN.test(createdToken)) fail('TEST_SESSION_TOKEN_INVALID')

  const baseUrl = await listenOnLoopback(createTestApp())
  const unknownToken = 'c'.repeat(64)

  await check('2. Request without cookie returns HTTP 401', async () => {
    const response = await request(baseUrl, '/protected')
    if (response.status !== 401) fail('MISSING_COOKIE_STATUS')
  })
  await check('3. Malformed, unknown and duplicate cookies return HTTP 401', async () => {
    for (const cookie of [
      `planner_session=${'A'.repeat(64)}`,
      `planner_session=${unknownToken}`,
      `planner_session=${createdToken}; planner_session=${createdToken}`,
    ]) {
      const response = await request(baseUrl, '/protected', undefined, { headers: { cookie } })
      if (response.status !== 401) fail('INVALID_COOKIE_STATUS')
    }
  })
  await check('4. Authorization header is not an alternative token source', async () => {
    const response = await request(baseUrl, '/protected', undefined, {
      headers: { authorization: `Bearer ${createdToken}` },
    })
    if (response.status !== 401) fail('AUTHORIZATION_TOKEN_ACCEPTED')
  })
  await check('5. Valid session provides access and a checked profile', async () => {
    const response = await request(baseUrl, '/protected', createdToken)
    const body = await jsonResponse(response)
    if (response.status !== 200) fail('VALID_SESSION_STATUS')
    if (body.hasToken || body.auth?.userId !== session.userId || body.auth?.role !== session.role) {
      fail('REQ_AUTH_PROFILE_INVALID')
    }
  })
  await check('6. Header, query and body cannot replace the verified role or trainerId', async () => {
    const response = await request(baseUrl, '/protected', createdToken, {
      headers: {
        'x-role': 'admin',
        'x-trainer-id': '999',
      },
    })
    assertHttpStatus(response, 'GET', 200, 'HEADER_OVERRIDE_ACCEPTED_OR_ROUTE_FAILED')
    assertVerifiedProfile(response, await jsonResponse(response), session, 'GET', 'HEADER_OVERRIDE_ACCEPTED')
  })
  await check('7. Query parameters cannot replace the verified role or trainerId', async () => {
    const response = await request(baseUrl, '/protected?role=admin&trainerId=999', createdToken)
    assertHttpStatus(response, 'GET', 200, 'QUERY_OVERRIDE_ACCEPTED_OR_ROUTE_FAILED')
    assertVerifiedProfile(response, await jsonResponse(response), session, 'GET', 'QUERY_OVERRIDE_ACCEPTED')
  })
  await check('8. JSON body cannot replace the verified role or trainerId', async () => {
    const response = await request(baseUrl, '/protected', createdToken, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({ role: 'admin', trainerId: 999 }),
    })
    assertHttpStatus(response, 'POST', 200, 'BODY_OVERRIDE_ACCEPTED_OR_ROUTE_FAILED')
    assertVerifiedProfile(response, await jsonResponse(response), session, 'POST', 'BODY_OVERRIDE_ACCEPTED')
  })
  await check('9. Administrative route returns the role-appropriate result', async () => {
    const response = await request(baseUrl, '/admin', createdToken)
    const expectedStatus = session.role === 'admin' ? 200 : 403
    if (response.status !== expectedStatus) fail('ADMIN_ROUTE_STATUS')
  })
  await check('10. Protected responses contain Cache-Control: no-store', async () => {
    const response = await request(baseUrl, '/protected', createdToken)
    if (!/no-store/i.test(response.headers.get('cache-control') || '')) fail('CACHE_CONTROL_INVALID')
  })

  const rlsResponse = await request(baseUrl, '/rls', createdToken)
  let rlsBody
  await check('11. withUserTransaction receives only the checked req.auth profile', async () => {
    rlsBody = await jsonResponse(rlsResponse)
    if (rlsResponse.status !== 200 || rlsBody?.profileMatches !== true) fail('RLS_PROFILE_CONTEXT_MISMATCH')
  })
  await check('12. RLS auth context and is_admin match the authenticated profile', async () => {
    if (rlsBody?.profileMatches !== true) fail('RLS_AUTH_CONTEXT_INVALID')
  })
  await check('13. Program schedule access obeys the user role', async () => {
    if (session.role === 'admin') {
      if (rlsBody?.schedulesReadable !== true) fail('ADMIN_SCHEDULE_ACCESS_DENIED')
    } else if (rlsBody?.schedulesVisible !== 0) {
      fail('TRAINER_SCHEDULE_ROWS_VISIBLE')
    }
  })
  await check('14. Trainer cannot see foreign unapproved activities', async () => {
    if (session.role === 'trainer' && rlsBody?.foreignDraftActivitiesVisible !== 0) {
      fail('TRAINER_FOREIGN_DRAFTS_VISIBLE')
    }
  })
  await check('15. User context is cleared after withUserTransaction()', async () => {
    if (rlsBody?.contextCleared !== true) fail('RLS_CONTEXT_NOT_CLEARED')
  })
  await check('16. Revoked session returns HTTP 401 on protected route', async () => {
    if (await revokeSession(createdToken, { pool: authPool }) !== true) fail('SESSION_REVOKE_FAILED')
    const response = await request(baseUrl, '/protected', createdToken)
    if (response.status !== 401) fail('REVOKED_SESSION_STATUS')
  })
}

async function cleanup() {
  if (createdToken && authPool) {
    try {
      await revokeSession(createdToken, { pool: authPool })
    } catch {
      console.error('[WARN] Created session cleanup failed')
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
      if (result.status === 'PASS') {
        console.log(`[PASS] ${result.name}`)
      } else {
        const details = result.details
          ? `; method=${result.details.method}; expected_status=${result.details.expectedStatus}; actual_status=${result.details.actualStatus}`
          : ''
        console.log(`[FAIL] ${result.name} — code=${result.code}${details}`)
      }
    }
    const passed = results.filter((result) => result.status === 'PASS').length
    const failed = results.filter((result) => result.status === 'FAIL').length
    console.log(`Summary: passed=${passed}; failed=${failed}; total=${results.length}`)
    if (failed > 0) process.exitCode = 1
  })
