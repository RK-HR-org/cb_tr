import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { loadDatabaseConfig } from '../config.mjs'
import { createPool } from '../db/pool.mjs'
import { validateUserContext, withUserTransaction } from '../db/transaction.mjs'
import { integerEquals } from '../db/diagnostic-values.mjs'
import { isCanonicalUuid } from '../utils/uuid.mjs'
import {
  normalizeIsAdminFunctionCheck,
  validatePlannerApiDiagnostics,
  validatePlannerAuthDiagnostics,
} from '../db/privilege-policy.mjs'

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

  it('can load connection settings without a business-role password', () => {
    const config = withEnvironment(
      { ...validEnvironment, DB_PASSWORD: undefined },
      () => loadDatabaseConfig({ loadEnv: false, requirePassword: false }),
    )
    assert.equal(config.password, '')
    assert.equal(config.host, 'db.example.test')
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

describe('PostgreSQL UUID validation', () => {
  it('accepts canonical UUIDs regardless of version and variant bits', () => {
    assert.equal(isCanonicalUuid('123e4567-e89b-12d3-a456-426614174000'), true)
    assert.equal(isCanonicalUuid('018f22c4-7b3a-7abc-8def-0123456789ab'), true)
    assert.equal(isCanonicalUuid('ffffffff-ffff-fabc-0123-ffffffffffff'), true)
  })

  it('rejects non-canonical or non-string UUID identifiers', () => {
    assert.equal(isCanonicalUuid('123e4567e89b12d3a456426614174000'), false)
    assert.equal(isCanonicalUuid('123e4567-e89b-12d3-a456-42661417400'), false)
    assert.equal(isCanonicalUuid('123e4567-e89b-12d3-a456-426614174000-extra'), false)
    assert.equal(isCanonicalUuid('not-a-uuid'), false)
    assert.equal(isCanonicalUuid(null), false)
    assert.equal(isCanonicalUuid(123), false)
  })
})

describe('PostgreSQL privilege diagnostics', () => {
  it('maps PostgreSQL boolean aliases without string coercion', () => {
    assert.deepEqual(
      normalizeIsAdminFunctionCheck({
        function_exists: true,
        function_signature: 'public.is_admin()',
        can_execute: true,
      }),
      {
        isAdminFunctionExists: true,
        isAdminFunctionSignature: 'public.is_admin()',
        canExecuteIsAdmin: true,
      },
    )
    assert.deepEqual(
      normalizeIsAdminFunctionCheck({
        function_exists: null,
        function_signature: null,
        can_execute: null,
      }),
      {
        isAdminFunctionExists: false,
        isAdminFunctionSignature: null,
        canExecuteIsAdmin: false,
      },
    )
  })

  it('uses the allowed auth function OID and keeps named arguments diagnostic-only', () => {
    const source = readFileSync(
      new URL('../scripts/check-auth-db.mjs', import.meta.url),
      'utf8',
    )
    assert.match(source, /p\.oid IS DISTINCT FROM[\s\S]*to_regprocedure\('auth\.verify_credentials\(text,text\)'\)/)
    assert.match(source, /to_regprocedure\('auth\.create_app_session\(text,text\)'\)/)
    assert.match(source, /to_regprocedure\('auth\.validate_app_session\(text\)'\)/)
    assert.match(source, /to_regprocedure\('auth\.revoke_app_session\(text\)'\)/)
    assert.match(source, /AUTH_FUNCTION_SIGNATURES\.revokeAllSessions/)
    assert.match(source, /pg_get_function_identity_arguments\(p\.oid\) AS arguments/)
    assert.doesNotMatch(source, /pg_get_function_identity_arguments\(p\.oid\)\s*===\s*['"]text, text['"] /)

    const actualPostgresRow = {
      oid: 123,
      arguments: 'p_email text, p_password text',
    }
    assert.equal(actualPostgresRow.arguments.includes('p_email text'), true)
  })

  it('accepts the expected planner_api privilege profile', () => {
    const noTablePrivileges = {
      exists: true,
      privileges: {
        select: false, insert: false, update: false, delete: false,
        truncate: false, references: false, trigger: false,
      },
      columnPrivileges: false,
    }
    const forbiddenAuthFunctions = Object.fromEntries([
      'verify', 'createSession', 'validateSession', 'revokeSession', 'revokeAllSessions',
    ].map((name) => [name, { exists: true, canExecute: false }]))
    assert.doesNotThrow(() => validatePlannerApiDiagnostics({
      currentUserMatchesSession: true,
      ssl: true,
      superuser: false,
      bypassRls: false,
      authUsers: noTablePrivileges,
      authAppSessions: noTablePrivileges,
      authFunctions: forbiddenAuthFunctions,
      isAdminFunctionExists: true,
      isAdminFunctionSignature: 'public.is_admin()',
      canExecuteIsAdmin: true,
      publicCreate: false,
      authCreate: false,
      unexpectedDefaultPrivileges: false,
    }))
  })

  it('rejects every forbidden planner_api privilege condition', () => {
    const noTablePrivileges = {
      exists: true,
      privileges: {
        select: false, insert: false, update: false, delete: false,
        truncate: false, references: false, trigger: false,
      },
      columnPrivileges: false,
    }
    const base = {
      currentUserMatchesSession: true,
      ssl: true,
      superuser: false,
      bypassRls: false,
      authUsers: noTablePrivileges,
      authAppSessions: noTablePrivileges,
      authFunctions: Object.fromEntries([
        'verify', 'createSession', 'validateSession', 'revokeSession', 'revokeAllSessions',
      ].map((name) => [name, { exists: true, canExecute: false }])),
      isAdminFunctionExists: true,
      isAdminFunctionSignature: 'public.is_admin()',
      canExecuteIsAdmin: true,
      publicCreate: false,
      authCreate: false,
      unexpectedDefaultPrivileges: false,
    }
    const cases = [
      ['currentUserMatchesSession', 'API_IDENTITY_MISMATCH'],
      ['ssl', 'API_SSL_REQUIRED'],
      ['superuser', 'API_SUPERUSER_FORBIDDEN'],
      ['bypassRls', 'API_BYPASSRLS_FORBIDDEN'],
      ['isAdminFunctionExists', 'API_IS_ADMIN_FUNCTION_MISSING'],
      ['canExecuteIsAdmin', 'API_IS_ADMIN_EXECUTE_REQUIRED'],
      ['publicCreate', 'API_PUBLIC_CREATE_FORBIDDEN'],
      ['authCreate', 'API_AUTH_CREATE_FORBIDDEN'],
      ['unexpectedDefaultPrivileges', 'API_DEFAULT_PRIVILEGES_UNEXPECTED'],
    ]
    for (const [field, code] of cases) {
      assert.throws(
        () => validatePlannerApiDiagnostics({
          ...base,
          [field]: ['currentUserMatchesSession', 'ssl', 'isAdminFunctionExists', 'canExecuteIsAdmin'].includes(field) ? false : true,
        }),
        { code },
      )
    }
    assert.throws(
      () => validatePlannerApiDiagnostics({
        ...base,
        authAppSessions: { ...noTablePrivileges, exists: false },
      }),
      { code: 'API_AUTH_APP_SESSIONS_TABLE_MISSING' },
    )
    assert.throws(
      () => validatePlannerApiDiagnostics({
        ...base,
        authUsers: { ...noTablePrivileges, privileges: { ...noTablePrivileges.privileges, references: true } },
      }),
      { code: 'API_AUTH_USERS_REFERENCES_FORBIDDEN' },
    )
    assert.throws(
      () => validatePlannerApiDiagnostics({
        ...base,
        authFunctions: { ...base.authFunctions, revokeSession: { exists: true, canExecute: true } },
      }),
      { code: 'API_REVOKE_SESSION_EXECUTE_FORBIDDEN' },
    )
    assert.throws(
      () => validatePlannerApiDiagnostics({
        ...base,
        authFunctions: { ...base.authFunctions, createSession: { exists: false, canExecute: false } },
      }),
      { code: 'API_CREATE_SESSION_FUNCTION_MISSING' },
    )
  })

  it('accepts the complete planner_auth profile with four allowed functions', () => {
    const noTablePrivileges = {
      exists: true,
      privileges: {
        select: false, insert: false, update: false, delete: false,
        truncate: false, references: false, trigger: false,
      },
      columnPrivileges: false,
    }
    const base = {
      currentUserMatchesSession: true,
      ssl: true,
      superuser: false,
      bypassRls: false,
      authUsers: noTablePrivileges,
      authAppSessions: noTablePrivileges,
      applicationTablePrivileges: false,
      authFunctions: {
        verify: { exists: true, canExecute: true },
        createSession: { exists: true, canExecute: true },
        validateSession: { exists: true, canExecute: true },
        revokeSession: { exists: true, canExecute: true },
        revokeAllSessions: { exists: true, canExecute: false },
        uid: { exists: true, canExecute: false },
        jwt: { exists: true, canExecute: false },
      },
      unexpectedApplicationFunctionExecute: false,
      unexpectedApplicationFunctions: [],
      publicCreate: false,
      authCreate: false,
      unexpectedDefaultPrivileges: false,
    }
    assert.doesNotThrow(() => validatePlannerAuthDiagnostics(base))

    for (const [name, code] of [
      ['verify', 'AUTH_VERIFY_EXECUTE_REQUIRED'],
      ['createSession', 'AUTH_CREATE_SESSION_EXECUTE_REQUIRED'],
      ['validateSession', 'AUTH_VALIDATE_SESSION_EXECUTE_REQUIRED'],
      ['revokeSession', 'AUTH_REVOKE_SESSION_EXECUTE_REQUIRED'],
    ]) {
      assert.throws(
        () => validatePlannerAuthDiagnostics({
          ...base,
          authFunctions: {
            ...base.authFunctions,
            [name]: { exists: true, canExecute: false },
          },
        }),
        { code },
      )
    }

    assert.throws(
      () => validatePlannerAuthDiagnostics({
        ...base,
        authFunctions: { ...base.authFunctions, revokeAllSessions: { exists: true, canExecute: true } },
      }),
      { code: 'AUTH_REVOKE_ALL_SESSIONS_EXECUTE_FORBIDDEN' },
    )

    const cases = [
      ['currentUserMatchesSession', 'AUTH_IDENTITY_MISMATCH'],
      ['ssl', 'AUTH_SSL_REQUIRED'],
      ['superuser', 'AUTH_SUPERUSER_FORBIDDEN'],
      ['bypassRls', 'AUTH_BYPASSRLS_FORBIDDEN'],
      ['applicationTablePrivileges', 'AUTH_APPLICATION_TABLE_PRIVILEGES_FORBIDDEN'],
      ['unexpectedApplicationFunctionExecute', 'AUTH_APPLICATION_EXECUTE_FORBIDDEN'],
      ['publicCreate', 'AUTH_PUBLIC_CREATE_FORBIDDEN'],
      ['authCreate', 'AUTH_AUTH_CREATE_FORBIDDEN'],
      ['unexpectedDefaultPrivileges', 'AUTH_DEFAULT_PRIVILEGES_UNEXPECTED'],
    ]
    for (const [field, code] of cases) {
      assert.throws(
        () => validatePlannerAuthDiagnostics({
          ...base,
          [field]: ['currentUserMatchesSession', 'ssl'].includes(field) ? false : true,
          ...(field === 'unexpectedApplicationFunctionExecute'
            ? { unexpectedApplicationFunctions: [{ schema: 'public', name: 'test_function', signature: '' }] }
            : {}),
        }),
        { code },
      )
    }
    assert.throws(
      () => validatePlannerAuthDiagnostics({
        ...base,
        authUsers: { ...noTablePrivileges, columnPrivileges: true },
      }),
      { code: 'AUTH_USERS_COLUMN_PRIVILEGES_FORBIDDEN' },
    )
    assert.throws(
      () => validatePlannerAuthDiagnostics({
        ...base,
        authFunctions: { ...base.authFunctions, verify: { exists: false, canExecute: false } },
      }),
      { code: 'AUTH_VERIFY_FUNCTION_MISSING' },
    )
    assert.throws(
      () => validatePlannerAuthDiagnostics({
        ...base,
        authFunctions: { ...base.authFunctions, uid: { exists: true, canExecute: true } },
      }),
      { code: 'AUTH_UID_EXECUTE_FORBIDDEN' },
    )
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
