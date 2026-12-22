import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  SessionDatabaseError,
  SessionInputError,
  SessionResultValidationError,
  createSession,
  revokeSession,
  validateSession,
} from '../auth/sessions.mjs'

const ADMIN_UUID = '123e4567-e89b-12d3-a456-426614174000'
const TRAINER_UUID = '123e4567-e89b-12d3-a456-426614174001'
const SESSION_UUID = '123e4567-e89b-12d3-a456-426614174002'
const TOKEN = '0123456789abcdef'.repeat(4)
const EXPIRES_AT = new Date('2030-01-01T00:00:00.000Z')

function fakePool(result, { error } = {}) {
  const calls = []
  return {
    calls,
    query: async (text, values) => {
      calls.push({ text, values })
      if (error) throw error
      return result
    },
  }
}

function createRow(overrides = {}) {
  return {
    session_token: TOKEN,
    user_id: ADMIN_UUID,
    email: 'admin@cb-tr.local',
    app_role: 'admin',
    trainer_id: null,
    expires_at: EXPIRES_AT,
    ...overrides,
  }
}

describe('PostgreSQL session service', () => {
  it('creates an administrator session with normalized login', async () => {
    const pool = fakePool({ rows: [createRow()] })
    const result = await createSession(' Admin ', 'password1', { pool })

    assert.deepEqual(result, {
      sessionToken: TOKEN,
      userId: ADMIN_UUID,
      email: 'admin@cb-tr.local',
      role: 'admin',
      trainerId: null,
      expiresAt: EXPIRES_AT,
    })
    assert.match(pool.calls[0].text, /SELECT \* FROM auth\.create_app_session\(\$1::text, \$2::text\)/)
    assert.deepEqual(pool.calls[0].values, ['admin@cb-tr.local', 'password1'])
  })

  it('creates a trainer session and converts bigint trainer_id locally', async () => {
    const pool = fakePool({
      rows: [createRow({
        user_id: TRAINER_UUID,
        email: 'trainer@cb-tr.local',
        app_role: 'trainer',
        trainer_id: '10',
      })],
    })
    const result = await createSession('trainer', 'password1', { pool })

    assert.equal(result.role, 'trainer')
    assert.equal(result.trainerId, 10)
    assert.equal(typeof result.trainerId, 'number')
  })

  it('treats invalid credentials as an expected denial', async () => {
    const pool = fakePool({ rows: [] })
    assert.equal(await createSession('unknown', 'password1', { pool }), null)
    assert.equal(await createSession('bad-login!', 'password1', { pool }), null)
    assert.equal(pool.calls.length, 1)
  })

  it('validates an active session and returns null for an invalid one', async () => {
    const pool = fakePool({
      rows: [{
        session_id: SESSION_UUID,
        user_id: TRAINER_UUID,
        email: 'trainer@cb-tr.local',
        app_role: 'trainer',
        trainer_id: '10',
        expires_at: EXPIRES_AT,
      }],
    })
    const result = await validateSession(TOKEN, { pool })

    assert.equal(result.sessionId, SESSION_UUID)
    assert.equal(result.trainerId, 10)
    assert.match(pool.calls[0].text, /SELECT \* FROM auth\.validate_app_session\(\$1::text\)/)
    assert.deepEqual(pool.calls[0].values, [TOKEN])

    const invalidPool = fakePool({ rows: [] })
    assert.equal(await validateSession(TOKEN, { pool: invalidPool }), null)
  })

  it('rejects tokens that are not exactly 64 lowercase hexadecimal characters', async () => {
    for (const token of ['', 'A'.repeat(64), '0'.repeat(63), '0'.repeat(65), `${'0'.repeat(63)}g`]) {
      const pool = fakePool({ rows: [] })
      await assert.rejects(
        validateSession(token, { pool }),
        (error) => error instanceof SessionInputError && error.diagnosticCode === 'INVALID_SESSION_TOKEN',
      )
      assert.equal(pool.calls.length, 0)
    }
  })

  it('returns true and false from revoke_app_session without coercion', async () => {
    const revokedPool = fakePool({ rows: [{ revoked: true }] })
    assert.equal(await revokeSession(TOKEN, { pool: revokedPool }), true)
    assert.match(revokedPool.calls[0].text, /SELECT auth\.revoke_app_session\(\$1::text\) AS revoked/)

    const alreadyRevokedPool = fakePool({ rows: [{ revoked: false }] })
    assert.equal(await revokeSession(TOKEN, { pool: alreadyRevokedPool }), false)
  })

  it('rejects malformed SQL result structures', async () => {
    const cases = [
      [{}, 'INVALID_RESULT_STRUCTURE'],
      [{ rows: [createRow(), createRow()] }, 'INVALID_RESULT_ROW_COUNT'],
      [{ rows: [{ ...createRow(), session_token: 'ABC' }] }, 'INVALID_SESSION_TOKEN_RESULT'],
      [{ rows: [{ ...createRow(), email: 'invalid-email' }] }, 'INVALID_EMAIL'],
      [{ rows: [{ ...createRow(), expires_at: '2030-01-01T00:00:00.000Z' }] }, 'INVALID_EXPIRES_AT'],
    ]

    for (const [result, code] of cases) {
      await assert.rejects(
        createSession('admin', 'password1', { pool: fakePool(result) }),
        (error) => error instanceof SessionResultValidationError && error.diagnosticCode === code,
      )
    }

    await assert.rejects(
      revokeSession(TOKEN, { pool: fakePool({ rows: [{ revoked: 'true' }] }) }),
      (error) => error instanceof SessionResultValidationError && error.diagnosticCode === 'INVALID_REVOKED_RESULT',
    )
  })

  it('wraps database connectivity errors without exposing raw PostgreSQL errors', async () => {
    const databaseError = Object.assign(new Error('private connection detail'), { code: '08006' })
    await assert.rejects(
      createSession('admin', 'password1', {
        pool: fakePool(null, { error: databaseError }),
      }),
      (error) => (
        error instanceof SessionDatabaseError &&
        error.diagnosticCode === 'SESSION_DATABASE_UNAVAILABLE' &&
        error.message === 'Session database unavailable' &&
        error.sqlState === '08006'
      ),
    )
  })
})
