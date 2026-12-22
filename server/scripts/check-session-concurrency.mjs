import { randomUUID } from 'node:crypto'
import { loadAuthDatabaseConfig, loadDatabaseConfig } from '../config.mjs'
import { createPool } from '../db/pool.mjs'

const EXPECTED_DATABASE = 'planner_test'
const USER_ROLE = 'planner_user'
const AUTH_ROLE = 'planner_auth'
const BLOCKING_TIMEOUT_MS = 10000
const POLL_INTERVAL_MS = 25
const TEST_EMAIL_PREFIX = 'concurrency_test_'
const TEST_EMAIL_SUFFIX = '@cb-tr.local'

const createdUsers = []
const results = []
let interruptRequested = false

function logStep(message) {
  console.log(`[session-concurrency] ${message}`)
}

class ConcurrencyDiagnosticError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

function fail(code) {
  throw new ConcurrencyDiagnosticError(code)
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

async function readHiddenPassword() {
  if (!process.stdin.isTTY || !process.stdin.setRawMode) {
    fail('INTERACTIVE_PASSWORD_INPUT_REQUIRED')
  }

  process.stdout.write('planner_user password: ')
  process.stdin.setRawMode(true)
  process.stdin.setEncoding('utf8')
  process.stdin.resume()

  return new Promise((resolve, reject) => {
    let password = ''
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
          reject(new ConcurrencyDiagnosticError('PASSWORD_INPUT_CANCELLED'))
          return
        }
        if (character === '\r' || character === '\n') {
          cleanup()
          process.stdout.write('\n')
          console.log('Password received')
          resolve(password)
          return
        }
        if (character === '\u007f') {
          password = password.slice(0, -1)
        } else {
          password += character
        }
      }
    }

    process.stdin.on('data', onData)
  })
}

async function assertIdentity(client, expectedRole) {
  await client.query(
    "SELECT set_config('statement_timeout', $1, false)",
    [`${BLOCKING_TIMEOUT_MS}ms`],
  )
  const result = await client.query(`
    SELECT current_database() AS database_name,
           current_user AS current_user_name,
           session_user AS session_user_name
  `)
  const row = result.rows[0]
  if (
    row?.database_name !== EXPECTED_DATABASE ||
    row?.current_user_name !== expectedRole ||
    row?.session_user_name !== expectedRole
  ) {
    fail(`IDENTITY_MISMATCH_${expectedRole.toUpperCase()}`)
  }
}

async function beginTransaction(client) {
  logStep('BEGIN')
  await client.query('BEGIN')
  await client.query(
    "SELECT set_config('statement_timeout', $1, true)",
    [`${BLOCKING_TIMEOUT_MS}ms`],
  )
}

async function rollbackQuietly(client) {
  if (!client) return
  try {
    await client.query('ROLLBACK')
  } catch {
    // The connection is closed or already out of transaction; cleanup continues.
  }
}

async function createTemporaryUser(client, oldPassword) {
  logStep('Creating temporary user')
  const id = randomUUID()
  const email = `${TEST_EMAIL_PREFIX}${id.replaceAll('-', '')}${TEST_EMAIL_SUFFIX}`
  const result = await client.query(`
    INSERT INTO auth.users (
      id, email, encrypted_password, email_confirmed_at,
      raw_app_meta_data, created_at, updated_at, banned_until, deleted_at
    )
    VALUES (
      $1::uuid,
      $2::text,
      public.crypt($3::text, public.gen_salt('bf', 10)),
      clock_timestamp(),
      '{"role":"admin"}'::jsonb,
      clock_timestamp(),
      clock_timestamp(),
      NULL,
      NULL
    )
  `, [id, email, oldPassword])
  if (result.rowCount !== 1) fail('TEMP_USER_INSERT_COUNT')
  logStep('Temporary user created')
  return { id, email, oldPassword }
}

async function verifyTemporaryUser(client, user) {
  logStep('Verifying temporary user attributes')
  const result = await client.query(`
    SELECT
      email = $2::text AS email_matches,
      public.crypt($1::text, encrypted_password) = encrypted_password AS password_matches,
      email_confirmed_at IS NOT NULL AS email_confirmed,
      COALESCE(raw_app_meta_data ->> 'role', '') = 'admin' AS admin_role,
      banned_until IS NULL AS not_banned,
      deleted_at IS NULL AS not_deleted
    FROM auth.users
    WHERE id = $3::uuid
      AND email = $2::text
  `, [user.oldPassword, user.email, user.id])
  const row = result.rows[0]
  if (!row) fail('TEMP_USER_NOT_FOUND')
  if (
    row.email_matches !== true ||
    row.password_matches !== true ||
    row.email_confirmed !== true ||
    row.admin_role !== true ||
    row.not_banned !== true ||
    row.not_deleted !== true
  ) {
    fail('TEMP_USER_ATTRIBUTES_INVALID')
  }
  logStep('Temporary user attributes verified')
}

async function attemptAuthentication(client, email, password) {
  logStep('Calling auth.create_app_session')
  const result = await client.query(
    `SELECT * FROM auth.create_app_session($1::text, $2::text)`,
    [email, password],
  )
  if (result.rows.length === 0) {
    logStep('auth.create_app_session returned expected authorization denial')
    return { status: 'denied' }
  }
  if (result.rows.length !== 1) fail('INVALID_AUTH_RESULT_ROW_COUNT')
  const row = result.rows[0]
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    fail('INVALID_AUTH_RESULT_STRUCTURE')
  }
  if (!Object.prototype.hasOwnProperty.call(row, 'session_token')) {
    fail('INVALID_AUTH_RESULT_MISSING_SESSION_TOKEN')
  }
  if (row.session_token === null || row.session_token === undefined) {
    logStep('auth.create_app_session returned expected authorization denial')
    return { status: 'denied' }
  }
  if (typeof row.session_token !== 'string' || row.session_token.length === 0) {
    fail('INVALID_AUTH_RESULT_SESSION_TOKEN')
  }
  logStep('auth.create_app_session completed')
  return { status: 'authorized', token: row.session_token }
}

async function createSession(client, user) {
  const result = await attemptAuthentication(client, user.email, user.oldPassword)
  if (result.status !== 'authorized') fail('UNEXPECTED_AUTHORIZATION_DENIAL')
  return result.token
}

async function validateSession(client, token) {
  logStep('Calling auth.validate_app_session')
  const result = await client.query(
    `SELECT auth.validate_app_session($1::text) AS validation_result`,
    [token],
  )
  const value = result.rows[0]?.validation_result
  const valid = value !== null && value !== undefined && value !== false
  logStep(`auth.validate_app_session completed: valid=${valid}`)
  return valid
}

async function revokeSession(client, token) {
  logStep('Calling auth.revoke_app_session')
  await client.query(
    `SELECT auth.revoke_app_session($1::text)`,
    [token],
  )
  logStep('auth.revoke_app_session completed')
}

async function preflightAuthentication(client, user) {
  logStep('Preflight authorization')
  const result = await attemptAuthentication(client, user.email, user.oldPassword)
  if (result.status !== 'authorized') fail('PREFLIGHT_AUTHORIZATION_DENIED')
  await revokeSession(client, result.token)
  logStep('Preflight authorization and revocation completed')
}

async function verifyOldPassword(client, user) {
  const result = await attemptAuthentication(client, user.email, user.oldPassword)
  return result.status === 'authorized'
}

async function changePasswordAndRevoke(client, user, newPassword, { hold = false } = {}) {
  await beginTransaction(client)
  let committed = false
  try {
    logStep('Starting password UPDATE')
    const update = await client.query(`
      UPDATE auth.users
      SET encrypted_password = public.crypt($1::text, public.gen_salt('bf', 10)),
          updated_at = clock_timestamp()
      WHERE id = $2::uuid
        AND email = $3::text
    `, [newPassword, user.id, user.email])
    if (update.rowCount !== 1) fail('PASSWORD_UPDATE_COUNT')
    logStep('Password UPDATE completed')

    logStep('Calling auth.revoke_all_app_sessions')
    await client.query(
      `SELECT auth.revoke_all_app_sessions($1::uuid)`,
      [user.id],
    )
    logStep('auth.revoke_all_app_sessions completed')
    if (hold) return { commit: async () => {
      logStep('COMMIT after held password change')
      await client.query('COMMIT')
      committed = true
      logStep('Held password change COMMIT completed')
    } }

    logStep('COMMIT password change')
    await client.query('COMMIT')
    committed = true
    logStep('Password change COMMIT completed')
    return null
  } finally {
    if (!committed && !hold) await rollbackQuietly(client)
  }
}

async function waitForBlocking(monitorClient, waitingPid, queryStartedAt) {
  logStep('Waiting for pg_blocking_pids() to report a blocker')
  while (Date.now() - queryStartedAt <= BLOCKING_TIMEOUT_MS) {
    if (interruptRequested) fail('INTERRUPTED')
    const result = await monitorClient.query(
      'SELECT pg_blocking_pids($1::integer) AS blockers',
      [waitingPid],
    )
    const blockers = result.rows[0]?.blockers
    if (Array.isArray(blockers) && blockers.length > 0) {
      return { waitMs: Date.now() - queryStartedAt, blockerCount: blockers.length }
    }
    await sleep(POLL_INTERVAL_MS)
  }
  fail('BLOCKING_NOT_OBSERVED')
}

async function runBlockingQuery(client, query) {
  await client.query(
    "SELECT set_config('statement_timeout', $1, false)",
    [`${BLOCKING_TIMEOUT_MS}ms`],
  )
  const pidResult = await client.query('SELECT pg_backend_pid() AS pid')
  logStep('Starting query expected to wait for a lock')
  const queryStartedAt = Date.now()
  const pending = Promise.resolve()
    .then(query)
    .then(
      (value) => ({ status: 'fulfilled', value }),
      (error) => ({ status: 'rejected', error }),
    )
  return { pid: pidResult.rows[0]?.pid, pending, queryStartedAt }
}

async function resolveBlockingQuery(operation) {
  const result = await operation.pending
  if (result.status === 'rejected') {
    throw new ConcurrencyDiagnosticError(result.error?.code || 'WAITING_QUERY_FAILED')
  }
  return result.value
}

async function connectClient(pool, label) {
  logStep(`Acquiring connection: ${label}`)
  const client = await pool.connect()
  try {
    await client.query(
      "SELECT set_config('statement_timeout', $1, false)",
      [`${BLOCKING_TIMEOUT_MS}ms`],
    )
    logStep(`Connection acquired: ${label}`)
    return client
  } catch (error) {
    client.release()
    throw error
  }
}

async function scenarioPasswordStartsFirst(pools, user) {
  logStep('Scenario 1: start')
  let blocker
  let waiter
  let monitor
  try {
    blocker = await connectClient(pools.user, 'scenario1 blocker')
    waiter = await connectClient(pools.auth, 'scenario1 waiter')
    monitor = await connectClient(pools.user, 'scenario1 monitor')
    const transaction = await changePasswordAndRevoke(blocker, user, 'concurrency_new_password_1', { hold: true })
    const operation = await runBlockingQuery(
      waiter,
      () => attemptAuthentication(waiter, user.email, user.oldPassword),
    )
    const blocking = await waitForBlocking(monitor, operation.pid, operation.queryStartedAt)
    logStep('Scenario 1: blocker detected; releasing password-change transaction')
    await transaction.commit()
    const authentication = await resolveBlockingQuery(operation)
    if (authentication.status === 'authorized') fail('OLD_PASSWORD_ACCEPTED_AFTER_CHANGE')
    if (authentication.status !== 'denied') fail('UNEXPECTED_AUTHORIZATION_RESULT')
    logStep('Scenario 1: completed')
    return blocking
  } finally {
    await rollbackQuietly(blocker)
    await rollbackQuietly(waiter)
    monitor?.release()
    waiter?.release()
    blocker?.release()
  }
}

async function scenarioAuthorizationStartsFirst(pools, user) {
  logStep('Scenario 2: start')
  let authHolder
  let changer
  let monitor
  try {
    authHolder = await connectClient(pools.auth, 'scenario2 auth holder')
    changer = await connectClient(pools.user, 'scenario2 password changer')
    monitor = await connectClient(pools.user, 'scenario2 monitor')
    await beginTransaction(authHolder)
    const token = await createSession(authHolder, user)
    const operation = await runBlockingQuery(
      changer,
      () => changePasswordAndRevoke(changer, user, 'concurrency_new_password_2'),
    )
    const blocking = await waitForBlocking(monitor, operation.pid, operation.queryStartedAt)
    logStep('Scenario 2: blocker detected; releasing authorization transaction')
    await authHolder.query('COMMIT')
    await resolveBlockingQuery(operation)
    if (await validateSession(authHolder, token)) fail('SESSION_NOT_REVOKED_AFTER_PASSWORD_CHANGE')
    if (await verifyOldPassword(authHolder, user)) {
      fail('OLD_PASSWORD_ACCEPTED_AFTER_MASS_REVOKE')
    }
    logStep('Scenario 2: completed')
    return blocking
  } finally {
    await rollbackQuietly(authHolder)
    await rollbackQuietly(changer)
    monitor?.release()
    changer?.release()
    authHolder?.release()
  }
}

async function scenarioValidationDuringRevoke(pools, user) {
  logStep('Scenario 3: start')
  let tokenClient
  let revoker
  let validator
  let monitor
  let tokenClientReleased = false
  try {
    tokenClient = await connectClient(pools.auth, 'scenario3 token creator')
    revoker = await connectClient(pools.user, 'scenario3 revoker')
    validator = await connectClient(pools.auth, 'scenario3 validator')
    monitor = await connectClient(pools.user, 'scenario3 monitor')
    const token = await createSession(tokenClient, user)
    tokenClient.release()
    tokenClientReleased = true

    const transaction = await changePasswordAndRevoke(
      revoker,
      user,
      'concurrency_new_password_3',
      { hold: true },
    )
    const operation = await runBlockingQuery(
      validator,
      () => validateSession(validator, token),
    )
    const blocking = await waitForBlocking(monitor, operation.pid, operation.queryStartedAt)
    logStep('Scenario 3: blocker detected; releasing revoke transaction')
    await transaction.commit()
    const valid = await resolveBlockingQuery(operation)
    if (valid) fail('REVOKED_SESSION_VALID_DURING_FINAL_CHECK')
    logStep('Scenario 3: completed')
    return blocking
  } finally {
    await rollbackQuietly(revoker)
    await rollbackQuietly(validator)
    monitor?.release()
    validator?.release()
    revoker?.release()
    if (!tokenClientReleased) tokenClient?.release()
  }
}

async function cleanupUsers(pool) {
  if (createdUsers.length === 0) return
  const client = await connectClient(pool, 'cleanup')
  try {
    await beginTransaction(client)
    for (const user of createdUsers) {
      await client.query(
        `SELECT auth.revoke_all_app_sessions($1::uuid)`,
        [user.id],
      )
    }
    const result = await client.query(`
      DELETE FROM auth.users
      WHERE id = ANY($1::uuid[])
        AND email LIKE $2::text
    `, [createdUsers.map((user) => user.id), `${TEST_EMAIL_PREFIX}%${TEST_EMAIL_SUFFIX}`])
    if (result.rowCount !== createdUsers.length) fail('TEMP_USER_CLEANUP_COUNT')
    await client.query('COMMIT')
    logStep('Temporary users cleaned up')
  } catch (error) {
    await rollbackQuietly(client)
    throw error
  } finally {
    client.release()
  }
}

async function checkLeftovers(pool) {
  const client = await connectClient(pool, 'leftover check')
  try {
    const result = await client.query(`
      SELECT count(*)::integer AS count
      FROM auth.users
      WHERE email LIKE $1::text
    `, [`${TEST_EMAIL_PREFIX}%${TEST_EMAIL_SUFFIX}`])
    console.log(`Leftover temporary users: ${result.rows[0]?.count ?? 0}`)
  } finally {
    client.release()
  }
}

async function runScenario(name, operation) {
  const startedAt = Date.now()
  try {
    if (interruptRequested) fail('INTERRUPTED')
    const blocking = await operation()
    results.push({
      name,
      status: 'PASS',
      waitMs: blocking.waitMs,
      blockerCount: blocking.blockerCount,
    })
  } catch (error) {
    results.push({
      name,
      status: 'FAIL',
      scenarioMs: Date.now() - startedAt,
      code: error?.code || 'SCENARIO_FAILED',
    })
  }
}

async function run() {
  const userPassword = await readHiddenPassword()
  const onInterrupt = () => {
    interruptRequested = true
    console.error('[FAIL] Interrupt requested; rolling back and closing connections')
  }
  process.once('SIGINT', onInterrupt)

  try {
    await runAfterPassword(userPassword)
  } finally {
    process.removeListener('SIGINT', onInterrupt)
  }
}

async function runAfterPassword(userPassword) {
  console.log('Connecting to PostgreSQL')
  const baseConfig = loadDatabaseConfig({ requirePassword: false })
  const authConfig = loadAuthDatabaseConfig()
  const userPool = createPool({
    ...baseConfig,
    user: USER_ROLE,
    password: userPassword,
    max: 4,
  })
  const authPool = createPool({ ...authConfig, max: 3 })
  const pools = { user: userPool, auth: authPool }

  try {
    const userIdentityClient = await connectClient(userPool, 'planner_user identity')
    const authIdentityClient = await connectClient(authPool, 'planner_auth identity')
    console.log('Connections established')
    try {
      await assertIdentity(userIdentityClient, USER_ROLE)
      await assertIdentity(authIdentityClient, AUTH_ROLE)
      console.log('Database identity verified')
    } finally {
      userIdentityClient.release()
      authIdentityClient.release()
    }

    if (process.argv.includes('--check-leftovers')) {
      await checkLeftovers(userPool)
      return
    }

    const createClient = await connectClient(userPool, 'temporary-user setup')
    try {
      await beginTransaction(createClient)
      const users = [
        await createTemporaryUser(createClient, 'concurrency_old_password_1'),
        await createTemporaryUser(createClient, 'concurrency_old_password_2'),
        await createTemporaryUser(createClient, 'concurrency_old_password_3'),
      ]
      for (const user of users) await verifyTemporaryUser(createClient, user)
      await createClient.query('COMMIT')
      createdUsers.push(...users)
      logStep('Temporary-user setup COMMIT completed')
    } catch (error) {
      await rollbackQuietly(createClient)
      throw error
    } finally {
      createClient.release()
    }

    const preflightClient = await connectClient(authPool, 'preflight authorization')
    try {
      for (const user of createdUsers) await preflightAuthentication(preflightClient, user)
    } finally {
      preflightClient.release()
    }

    console.log('Starting concurrency tests')
    await runScenario(
      '1. Password change starts before old-password authorization',
      () => scenarioPasswordStartsFirst(pools, createdUsers[0]),
    )
    await runScenario(
      '2. Authorization starts before password change and mass revoke',
      () => scenarioAuthorizationStartsFirst(pools, createdUsers[1]),
    )
    await runScenario(
      '3. Session validation starts during unfinished mass revoke',
      () => scenarioValidationDuringRevoke(pools, createdUsers[2]),
    )
  } finally {
    try {
      await cleanupUsers(userPool)
    } catch {
      results.push({ name: 'Cleanup temporary users', status: 'FAIL', code: 'TEMP_USER_CLEANUP_FAILED' })
    }
    await Promise.allSettled([userPool.end(), authPool.end()])
  }
}

run().catch((error) => {
  results.push({ name: 'Initialization', status: 'FAIL', code: error?.code || 'INITIALIZATION_FAILED' })
  process.exitCode = 1
}).finally(() => {
  for (const result of results) {
    const suffix = result.status === 'PASS'
      ? `wait_ms=${result.waitMs}; blockers=${result.blockerCount}`
      : `scenario_ms=${result.scenarioMs ?? 0}; code=${result.code}`
    console.log(`[${result.status}] ${result.name} — ${suffix}`)
  }
  const passed = results.filter((result) => result.status === 'PASS').length
  const failed = results.filter((result) => result.status === 'FAIL').length
  console.log(`Summary: passed=${passed}; failed=${failed}; total=${results.length}`)
  if (failed > 0) process.exitCode = 1
})
