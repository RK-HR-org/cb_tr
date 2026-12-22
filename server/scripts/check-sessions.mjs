import { getAuthPool, closeAuthPool } from '../db/auth-pool.mjs'
import {
  SessionInputError,
  createSession,
  revokeSession,
  validateSession,
} from '../auth/sessions.mjs'
import { isCanonicalUuid } from '../utils/uuid.mjs'

const EXPECTED_DATABASE = 'planner_test'
const EXPECTED_ROLE = 'planner_auth'
const TOKEN_PATTERN = /^[0-9a-f]{64}$/

const results = []
let createdToken = null
let pool = null

class SessionsCheckError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

function fail(code) {
  throw new SessionsCheckError(code)
}

function safeErrorCode(error) {
  if (error instanceof SessionInputError) return error.diagnosticCode
  if (typeof error?.diagnosticCode === 'string') return error.diagnosticCode
  return typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code)
    ? error.code
    : 'CHECK_FAILED'
}

function readInput(prompt, { hidden = false } = {}) {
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
          reject(new SessionsCheckError('SESSION_CHECK_CANCELLED'))
          return
        }
        if (character === '\r' || character === '\n') {
          cleanup()
          process.stdout.write('\n')
          if (hidden) console.log('Password received')
          resolve(value)
          return
        }
        if (character === '\u007f') {
          value = value.slice(0, -1)
        } else {
          value += character
        }
      }
    }

    process.stdin.on('data', onData)
  })
}

async function verifyConnection() {
  const client = await pool.connect()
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

async function check(name, operation) {
  try {
    await operation()
    results.push({ name, status: 'PASS' })
  } catch (error) {
    results.push({ name, status: 'FAIL', code: safeErrorCode(error) })
  }
}

function assertProfile(profile) {
  if (!profile || !isCanonicalUuid(profile.userId)) fail('PROFILE_USER_ID_INVALID')
  if (typeof profile.email !== 'string' || !profile.email.includes('@')) fail('PROFILE_EMAIL_INVALID')
  if (profile.role !== 'admin' && profile.role !== 'trainer') fail('PROFILE_ROLE_INVALID')
  if (profile.role === 'admin' && profile.trainerId !== null) fail('PROFILE_ADMIN_TRAINER_ID_INVALID')
  if (profile.role === 'trainer' && (!Number.isSafeInteger(profile.trainerId) || profile.trainerId <= 0)) {
    fail('PROFILE_TRAINER_ID_INVALID')
  }
}

async function run() {
  const login = await readInput('Test user login: ')
  const password = await readInput('Test user password: ', { hidden: true })
  pool = getAuthPool()

  await check('Connection is planner_auth on planner_test with SSL', verifyConnection)
  if (results.at(-1).status === 'FAIL') return

  await check('1. Unknown user does not receive a session', async () => {
    const result = await createSession('__session_check_unknown__', password, { pool })
    if (result !== null) fail('UNKNOWN_USER_RECEIVED_SESSION')
  })

  await check('2. Invalid token format is rejected', async () => {
    try {
      await validateSession('A'.repeat(64), { pool })
    } catch (error) {
      if (error instanceof SessionInputError && error.diagnosticCode === 'INVALID_SESSION_TOKEN') return
      throw error
    }
    fail('INVALID_TOKEN_ACCEPTED')
  })

  await check('3. Existing user receives a session', async () => {
    const result = await createSession(login, password, { pool })
    if (!result || typeof result.sessionToken !== 'string' || !TOKEN_PATTERN.test(result.sessionToken)) {
      fail('SESSION_NOT_CREATED')
    }
    createdToken = result.sessionToken
  })

  await check('4. Created session profile is valid', async () => {
    if (!createdToken) fail('SESSION_NOT_CREATED')
    const result = await validateSession(createdToken, { pool })
    if (!result || !(result.expiresAt instanceof Date) || Number.isNaN(result.expiresAt.getTime())) {
      fail('SESSION_PROFILE_NOT_RETURNED')
    }
    assertProfile(result)
  })

  await check('5. Created session validates successfully', async () => {
    if (!createdToken) fail('SESSION_NOT_CREATED')
    if (await validateSession(createdToken, { pool }) === null) fail('SESSION_VALIDATION_FAILED')
  })

  await check('6. Repeated validation succeeds', async () => {
    if (!createdToken) fail('SESSION_NOT_CREATED')
    if (await validateSession(createdToken, { pool }) === null) fail('REPEATED_SESSION_VALIDATION_FAILED')
  })

  await check('7. Unknown token is rejected', async () => {
    const unknownToken = 'f'.repeat(64)
    if (unknownToken === createdToken || await validateSession(unknownToken, { pool }) !== null) {
      fail('UNKNOWN_TOKEN_ACCEPTED')
    }
  })

  await check('8. Created session is revoked', async () => {
    if (!createdToken || await revokeSession(createdToken, { pool }) !== true) {
      fail('SESSION_REVOKE_FAILED')
    }
  })

  await check('9. Revoked session no longer validates', async () => {
    if (!createdToken || await validateSession(createdToken, { pool }) !== null) {
      fail('REVOKED_SESSION_VALID')
    }
  })

  await check('10. Repeated revoke returns false', async () => {
    if (!createdToken || await revokeSession(createdToken, { pool }) !== false) {
      fail('REPEATED_REVOKE_NOT_FALSE')
    }
  })
}

async function cleanup() {
  if (createdToken && pool) {
    try {
      await revokeSession(createdToken, { pool })
    } catch (error) {
      console.error(`[WARN] Session cleanup failed: ${safeErrorCode(error)}`)
      results.push({ name: 'Cleanup created session', status: 'FAIL', code: 'SESSION_CLEANUP_FAILED' })
    }
  }
  if (pool) {
    try {
      await closeAuthPool()
    } catch {
      console.error('[WARN] Auth pool cleanup failed')
      results.push({ name: 'Cleanup auth pool', status: 'FAIL', code: 'AUTH_POOL_CLEANUP_FAILED' })
    }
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
