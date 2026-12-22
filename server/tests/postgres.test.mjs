import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { loadDatabaseConfig } from '../config.mjs'
import { createPool } from '../db/pool.mjs'
import { validateUserContext, withUserTransaction } from '../db/transaction.mjs'
import { integerEquals } from '../db/diagnostic-values.mjs'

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

const validEnvironment = {
  DB_HOST: 'db.example.test',
  DB_PORT: '5432',
  DB_NAME: 'planner_test',
  DB_USER: 'planner_api',
  DB_PASSWORD: 'test-only-password',
  DB_SSL: 'true',
  DB_SSL_CA: 'test-ca-certificate',
  DB_SSL_CA_PATH: '',
}

describe('PostgreSQL configuration and pool', () => {
  it('validates numeric settings and SSL CA configuration', () => {
    const config = withEnvironment(validEnvironment, () => loadDatabaseConfig({ loadEnv: false }))
    assert.equal(config.port, 5432)
    assert.equal(config.max, 5)
    assert.equal(config.ssl, true)
    assert.equal(config.sslCa, 'test-ca-certificate')

    assert.throws(
      () => withEnvironment(
        { ...validEnvironment, DB_POOL_MAX: 'invalid' },
        () => loadDatabaseConfig({ loadEnv: false }),
      ),
      /DB_POOL_MAX must be an integer/,
    )
    assert.throws(
      () => withEnvironment(
        { ...validEnvironment, DB_SSL_CA: '', DB_SSL_CA_PATH: '' },
        () => loadDatabaseConfig({ loadEnv: false }),
      ),
      /DB_SSL_CA or DB_SSL_CA_PATH is required/,
    )
  })

  it('creates an SSL pool with certificate verification enabled', () => {
    let receivedConfig
    class FakePool {
      constructor(poolConfig) {
        receivedConfig = poolConfig
      }

      on() {}
    }

    createPool({
      host: 'db.example.test',
      port: 5432,
      database: 'planner_test',
      user: 'planner_api',
      password: 'test-only-password',
      ssl: true,
      sslCa: 'test-ca-certificate',
      sslCaPath: '',
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
      statementTimeoutMillis: 30000,
    }, { PoolClass: FakePool })

    assert.deepEqual(receivedConfig.ssl, {
      ca: 'test-ca-certificate',
      rejectUnauthorized: true,
    })
    assert.equal(receivedConfig.max, 5)
    assert.equal(receivedConfig.statement_timeout, 30000)
  })
})

describe('PostgreSQL bigint diagnostics', () => {
  it('compares pg bigint strings without converting through Number', () => {
    assert.equal(integerEquals('10', 10), true)
    assert.equal(integerEquals('9007199254740993', '9007199254740993'), true)
    assert.equal(integerEquals('9007199254740993', 9007199254740993), false)
    assert.equal(integerEquals('11', 10), false)
  })
})

describe('User transaction context', () => {
  it('accepts only the supported admin and trainer claims', () => {
    const trainerClaims = validateUserContext({
      sub: '123e4567-e89b-12d3-a456-426614174000',
      app_metadata: { role: 'trainer', trainer_id: 10 },
    })
    assert.deepEqual(trainerClaims.app_metadata, { role: 'trainer', trainer_id: 10 })

    assert.throws(
      () => validateUserContext({
        sub: '123e4567-e89b-12d3-a456-426614174000',
        app_metadata: { role: 'trainer', trainer_id: 10 },
        user_metadata: { role: 'admin' },
      }),
      /unsupported claims/,
    )
    assert.throws(
      () => validateUserContext({
        sub: '123e4567-e89b-12d3-a456-426614174000',
        app_metadata: { role: 'trainer', trainer_id: 0 },
      }),
      /positive integer trainer_id/,
    )
  })

  it('runs BEGIN, claims, operation and COMMIT on one connection', async () => {
    const queries = []
    const client = {
      async query(text, values) {
        queries.push({ text, values })
      },
      release() {
        queries.push({ text: 'RELEASE' })
      },
    }
    const pool = { connect: async () => client }
    const result = await withUserTransaction({
      sub: '123e4567-e89b-12d3-a456-426614174000',
      app_metadata: { role: 'admin' },
    }, async (connection) => {
      assert.equal(connection, client)
      queries.push({ text: 'OPERATION' })
      return 'done'
    }, { pool })

    assert.equal(result, 'done')
    assert.deepEqual(queries.map((entry) => entry.text), [
      'BEGIN',
      "SELECT set_config('request.jwt.claims', $1, true)",
      'OPERATION',
      'COMMIT',
      'RELEASE',
    ])
    assert.deepEqual(JSON.parse(queries[1].values[0]), {
      sub: '123e4567-e89b-12d3-a456-426614174000',
      app_metadata: { role: 'admin' },
    })
  })

  it('rolls back and releases the connection after an operation error', async () => {
    const queries = []
    const client = {
      async query(text) {
        queries.push(text)
        if (text === 'OPERATION') throw new Error('operation failed')
      },
      release() {
        queries.push('RELEASE')
      },
    }

    await assert.rejects(
      withUserTransaction({
        sub: '123e4567-e89b-12d3-a456-426614174000',
        app_metadata: { role: 'admin' },
      }, async (connection) => {
        await connection.query('OPERATION')
      }, { pool: { connect: async () => client } }),
      /operation failed/,
    )
    assert.deepEqual(queries, [
      'BEGIN',
      "SELECT set_config('request.jwt.claims', $1, true)",
      'OPERATION',
      'ROLLBACK',
      'RELEASE',
    ])
  })

  it('releases the connection when BEGIN fails', async () => {
    const queries = []
    const client = {
      async query(text) {
        queries.push(text)
        if (text === 'BEGIN') throw new Error('begin failed')
      },
      release() {
        queries.push('RELEASE')
      },
    }

    await assert.rejects(
      withUserTransaction({
        sub: '123e4567-e89b-12d3-a456-426614174000',
        app_metadata: { role: 'admin' },
      }, async () => {}, { pool: { connect: async () => client } }),
      /begin failed/,
    )
    assert.deepEqual(queries, ['BEGIN', 'RELEASE'])
  })

  it('releases a broken connection when ROLLBACK fails', async () => {
    let releaseError
    const client = {
      async query(text) {
        if (text === 'OPERATION') throw new Error('operation failed')
        if (text === 'ROLLBACK') throw new Error('rollback failed')
      },
      release(error) {
        releaseError = error
      },
    }

    await assert.rejects(
      withUserTransaction({
        sub: '123e4567-e89b-12d3-a456-426614174000',
        app_metadata: { role: 'admin' },
      }, async (connection) => connection.query('OPERATION'), {
        pool: { connect: async () => client },
      }),
      /operation failed/,
    )
    assert.equal(releaseError?.message, 'operation failed')
  })
})
