import { getPool } from './pool.mjs'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function validateUserContext(userContext) {
  if (!userContext || typeof userContext !== 'object') {
    throw new Error('A valid user context is required')
  }

  const topLevelKeys = Object.keys(userContext).sort()
  if (topLevelKeys.join(',') !== 'app_metadata,sub') {
    throw new Error('User context contains unsupported claims')
  }

  if (typeof userContext.sub !== 'string' || !UUID_PATTERN.test(userContext.sub)) {
    throw new Error('User context sub must be a valid UUID')
  }

  const metadata = userContext.app_metadata
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new Error('User context app_metadata is required')
  }

  const metadataKeys = Object.keys(metadata).sort()
  if (metadataKeys.some((key) => !['role', 'trainer_id'].includes(key))) {
    throw new Error('User context contains unsupported app_metadata claims')
  }

  if (metadata.role !== 'admin' && metadata.role !== 'trainer') {
    throw new Error('User context role must be admin or trainer')
  }

  if (metadata.role === 'admin') {
    if (metadata.trainer_id !== undefined) {
      throw new Error('Admin user context must not contain trainer_id')
    }
  } else if (
    !Number.isInteger(metadata.trainer_id) ||
    metadata.trainer_id <= 0
  ) {
    throw new Error('Trainer user context requires a positive integer trainer_id')
  }

  const claims = {
    sub: userContext.sub,
    app_metadata: { role: metadata.role },
  }
  if (metadata.role === 'trainer') {
    claims.app_metadata.trainer_id = metadata.trainer_id
  }
  return claims
}

export async function withUserTransaction(userContext, operation, { pool } = {}) {
  if (typeof operation !== 'function') {
    throw new Error('A transaction operation function is required')
  }

  const claims = validateUserContext(userContext)
  const client = await (pool || getPool()).connect()
  let transactionStarted = false

  try {
    await client.query('BEGIN')
    transactionStarted = true
    await client.query(
      "SELECT set_config('request.jwt.claims', $1, true)",
      [JSON.stringify(claims)],
    )
    const result = await operation(client)
    await client.query('COMMIT')
    client.release()
    return result
  } catch (error) {
    let rollbackFailed = false
    if (transactionStarted) {
      try {
        await client.query('ROLLBACK')
      } catch {
        rollbackFailed = true
      }
    }

    if (rollbackFailed) {
      client.release(error)
    } else {
      client.release()
    }
    throw error
  }
}

export { validateUserContext }
