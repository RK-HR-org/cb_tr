import { createPool } from '../db/pool.mjs'
import { loadDatabaseConfig } from '../config.mjs'
import { withUserTransaction } from '../db/transaction.mjs'
import { integerEquals, safeDiagnosticValue } from '../db/diagnostic-values.mjs'

const ADMIN_CONTEXT = {
  sub: '123e4567-e89b-12d3-a456-426614174000',
  app_metadata: { role: 'admin' },
}
const TRAINER_CONTEXT = {
  sub: '123e4567-e89b-12d3-a456-426614174001',
  app_metadata: { role: 'trainer', trainer_id: 10 },
}

const deniedErrorCodes = new Set(['42501'])
const scenarios = []

class DiagnosticFailure extends Error {
  constructor(condition, expected, actual, errorCode) {
    super('diagnostic condition failed')
    this.condition = condition
    this.expected = safeDiagnosticValue(expected)
    this.actual = safeDiagnosticValue(actual)
    this.expectedType = typeof expected
    this.actualType = typeof actual
    this.errorCode = errorCode
  }
}

function assertValue(condition, actual, expected) {
  if (!Object.is(actual, expected)) {
    throw new DiagnosticFailure(condition, expected, actual)
  }
}

function assertInteger(condition, actual, expected) {
  if (!integerEquals(actual, expected)) {
    throw new DiagnosticFailure(condition, expected, actual)
  }
}

function recordPass(name, details = '') {
  scenarios.push({ name, status: 'PASS', details })
}

function recordFail(name, error) {
  const failure = error instanceof DiagnosticFailure
    ? error
    : new DiagnosticFailure(
      'SQL operation succeeds',
      'no error',
      'error',
      error?.code,
    )
  scenarios.push({
    name,
    status: 'FAIL',
    details: [
      `condition=${failure.condition}`,
      `expected=${JSON.stringify(failure.expected)} (type ${failure.expectedType})`,
      `actual=${JSON.stringify(failure.actual)} (type ${failure.actualType})`,
      failure.errorCode ? `pg_code=${failure.errorCode}` : '',
    ].filter(Boolean).join('; '),
  })
}

function isPermissionDenied(error) {
  return deniedErrorCodes.has(error?.code)
}

async function withClient(pool, operation) {
  const client = await pool.connect()
  try {
    return await operation(client)
  } finally {
    client.release()
  }
}

async function scalar(client, sql) {
  const result = await client.query(sql)
  return result.rows[0]
}

async function countRows(client, table, where = '') {
  try {
    const row = await scalar(
      client,
      `SELECT count(*)::integer AS count FROM public.${table}${where}`,
    )
    return { count: row.count, denied: false }
  } catch (error) {
    if (isPermissionDenied(error)) return { count: 0, denied: true }
    throw error
  }
}

async function readContext(client) {
  return scalar(client, `
    SELECT
      COALESCE(public.auth_role(), '') AS auth_role,
      public.auth_trainer_id() AS auth_trainer_id,
      public.is_admin() AS is_admin,
      pg_backend_pid() AS backend_pid
  `)
}

async function checkNoContext(pool) {
  return withClient(pool, async (client) => {
    const context = await readContext(client)
    const trainers = await countRows(client, 'trainers')
    const activities = await countRows(client, 'trainer_projects')
    const requests = await countRows(client, 'activity_change_requests')

    assertValue('auth_role without context', context.auth_role, '')
    assertValue('auth_trainer_id without context', context.auth_trainer_id, null)
    assertValue('is_admin without context', context.is_admin, false)
    assertInteger('trainers rows without context', trainers.count, 0)
    assertInteger('trainer_projects rows without context', activities.count, 0)
    assertInteger('activity_change_requests rows without context', requests.count, 0)
    return context.backend_pid
  })
}

function assertAdminContext(context) {
  assertValue('admin auth_role', context.auth_role, 'admin')
  assertValue('admin is_admin', context.is_admin, true)
  assertValue('admin auth_trainer_id', context.auth_trainer_id, null)
}

function assertTrainerContext(context) {
  assertValue('trainer auth_role', context.auth_role, 'trainer')
  assertInteger('trainer auth_trainer_id', context.auth_trainer_id, 10)
  assertValue('trainer is_admin', context.is_admin, false)
}

async function checkAdmin(pool) {
  return withUserTransaction(ADMIN_CONTEXT, async (client) => {
    const context = await readContext(client)
    const trainers = await countRows(client, 'trainers')
    const activities = await countRows(client, 'trainer_projects')
    const requests = await countRows(client, 'activity_change_requests')
    const schedules = await countRows(client, 'program_schedules')

    assertAdminContext(context)
    assertValue('admin SELECT trainers denied', trainers.denied, false)
    assertValue('admin SELECT trainer_projects denied', activities.denied, false)
    assertValue('admin SELECT activity_change_requests denied', requests.denied, false)
    assertValue('admin SELECT program_schedules denied', schedules.denied, false)
    return { backendPid: context.backend_pid, counts: [trainers.count, activities.count, requests.count, schedules.count] }
  }, { pool })
}

async function checkTrainerContext(pool) {
  return withUserTransaction(TRAINER_CONTEXT, async (client) => {
    const context = await readContext(client)
    assertTrainerContext(context)
    return context.backend_pid
  }, { pool })
}

async function checkTrainerForeignRequests(pool) {
  return withUserTransaction(TRAINER_CONTEXT, async (client) => {
    const context = await readContext(client)
    assertTrainerContext(context)
    const foreignRequests = await countRows(
      client,
      'activity_change_requests',
      ' WHERE trainer_id <> 10',
    )
    assertInteger('foreign activity_change_requests rows for trainer', foreignRequests.count, 0)
    return foreignRequests.count
  }, { pool })
}

async function checkTrainerForeignActivities(pool) {
  return withUserTransaction(TRAINER_CONTEXT, async (client) => {
    const context = await readContext(client)
    assertTrainerContext(context)
    const foreignDraftActivities = await countRows(
      client,
      'trainer_projects',
      " WHERE trainer_id <> 10 AND approval_status IN ('pending', 'rejected')",
    )
    assertInteger('foreign unapproved trainer_projects rows for trainer', foreignDraftActivities.count, 0)
    return foreignDraftActivities.count
  }, { pool })
}

async function checkTrainerSchedules(pool) {
  return withUserTransaction(TRAINER_CONTEXT, async (client) => {
    const context = await readContext(client)
    assertTrainerContext(context)
    const schedules = await countRows(client, 'program_schedules')
    assertInteger('program_schedules rows for trainer', schedules.count, 0)
    return schedules.count
  }, { pool })
}

async function runScenario(name, operation) {
  try {
    const details = await operation()
    recordPass(name, typeof details === 'string' ? details : '')
    return details
  } catch (error) {
    recordFail(name, error)
    return null
  }
}

async function run() {
  let sequentialPool
  let parallelPool
  let fatalError

  try {
    const databaseConfig = loadDatabaseConfig()
    sequentialPool = createPool({ ...databaseConfig, max: 1 })
    parallelPool = createPool({
      ...databaseConfig,
      max: Math.max(databaseConfig.max, 4),
    })
    await runScenario('1. No context returns empty auth values', async () => {
      await checkNoContext(sequentialPool)
      return 'auth_role empty and auth_trainer_id null'
    })

    await runScenario('2. No context exposes no protected rows', async () => {
      await checkNoContext(sequentialPool)
      return 'trainers, trainer_projects and activity_change_requests returned zero rows'
    })

    await runScenario('3. Admin context is_admin=true', async () => {
      await checkAdmin(sequentialPool)
      return 'admin context accepted'
    })

    await runScenario('4. Admin can read protected tables', async () => {
      const result = await checkAdmin(sequentialPool)
      return `aggregated counts ${result.counts.join(',')}`
    })

    await runScenario('5. Trainer context is isolated and is_admin=false', async () => {
      await checkTrainerContext(sequentialPool)
      return 'role trainer and trainer_id 10 confirmed'
    })

    await runScenario('6. Trainer cannot read foreign change requests', async () => {
      const count = await checkTrainerForeignRequests(sequentialPool)
      return `foreign request count is ${count}`
    })

    await runScenario('7. Trainer cannot read foreign unapproved activities', async () => {
      const count = await checkTrainerForeignActivities(sequentialPool)
      return `foreign pending/rejected activity count is ${count}`
    })

    await runScenario('8. Trainer cannot read program schedules', async () => {
      const count = await checkTrainerSchedules(sequentialPool)
      return `program schedule count is ${count} or access is denied`
    })

    await runScenario('9. Context is empty after COMMIT', async () => {
      await withUserTransaction(ADMIN_CONTEXT, async (client) => readContext(client), {
        pool: sequentialPool,
      })
      await checkNoContext(sequentialPool)
      return 'context cleared after commit'
    })

    await runScenario('10. Context is empty after ROLLBACK', async () => {
      await withUserTransaction(TRAINER_CONTEXT, async () => {
        throw new Error('intentional rollback')
      }, { pool: sequentialPool }).catch(() => {})
      await checkNoContext(sequentialPool)
      return 'context cleared after rollback'
    })

    await runScenario('11. Sequential contexts do not mix', async () => {
      const contexts = [ADMIN_CONTEXT, TRAINER_CONTEXT, ADMIN_CONTEXT, TRAINER_CONTEXT]
      const pids = []
      for (const userContext of contexts) {
        const result = await withUserTransaction(userContext, async (client) => readContext(client), {
          pool: sequentialPool,
        })
        const expectedRole = userContext.app_metadata.role
        if (expectedRole === 'trainer') assertTrainerContext(result)
        else assertAdminContext(result)
        pids.push(result.backend_pid)
      }
      if (new Set(pids).size !== 1) throw new Error('max=1 pool reused different backend connections')
      return `same backend pid ${pids[0]} reused safely`
    })

    await runScenario('12. Parallel contexts do not mix', async () => {
      const contexts = [ADMIN_CONTEXT, TRAINER_CONTEXT, ADMIN_CONTEXT, TRAINER_CONTEXT]
      const results = await Promise.all(contexts.map((userContext) => (
        withUserTransaction(userContext, async (client) => readContext(client), {
          pool: parallelPool,
        })
      )))
      results.forEach((result, index) => {
        const expectedRole = contexts[index].app_metadata.role
        if (expectedRole === 'trainer') assertTrainerContext(result)
        else assertAdminContext(result)
      })
      return `${new Set(results.map((result) => result.backend_pid)).size} backend connections isolated`
    })
  } catch (error) {
    fatalError = error
  } finally {
    await Promise.allSettled([
      sequentialPool?.end(),
      parallelPool?.end(),
    ])

    for (const scenario of scenarios) {
      console.log(`[${scenario.status}] ${scenario.name}${scenario.details ? ` — ${scenario.details}` : ''}`)
    }

    if (fatalError) {
      console.error(`[FAIL] RLS diagnostic initialization${fatalError?.code ? ` — database error ${fatalError.code}` : ''}`)
      process.exitCode = 1
    }

    const failed = scenarios.filter((scenario) => scenario.status === 'FAIL')
    if (failed.length > 0) process.exitCode = 1
  }
}

run().catch(() => {
  console.error('[FAIL] RLS diagnostic initialization — INITIALIZATION_FAILED')
  process.exitCode = 1
})
