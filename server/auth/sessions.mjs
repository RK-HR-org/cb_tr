import { getAuthPool } from '../db/auth-pool.mjs'
import {
  logAuthDiagnostic,
  normalizeAuthProfile,
  prepareCredentials,
} from './credentials.mjs'
import { isCanonicalUuid } from '../utils/uuid.mjs'

const SESSION_TOKEN_PATTERN = /^[0-9a-f]{64}$/

export class SessionInputError extends Error {
  constructor(code = 'INVALID_SESSION_INPUT') {
    super('Invalid session input')
    this.name = 'SessionInputError'
    this.diagnosticCode = code
    this.statusCode = 400
  }
}

export class SessionResultValidationError extends Error {
  constructor(code) {
    super('Invalid session SQL result')
    this.name = 'SessionResultValidationError'
    this.diagnosticCode = code
  }
}

export class SessionDatabaseError extends Error {
  constructor(error) {
    super('Session database unavailable')
    this.name = 'SessionDatabaseError'
    this.diagnosticCode = 'SESSION_DATABASE_UNAVAILABLE'
    this.sqlState = typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)
      ? error.code
      : undefined
  }
}

function invalidResult(code) {
  throw new SessionResultValidationError(code)
}

function isRowObject(row) {
  return Boolean(row && typeof row === 'object' && !Array.isArray(row))
}

function requireField(row, field) {
  if (!Object.prototype.hasOwnProperty.call(row, field)) {
    invalidResult(`INVALID_RESULT_MISSING_${field.toUpperCase()}`)
  }
}

function validateToken(token) {
  if (typeof token !== 'string' || !SESSION_TOKEN_PATTERN.test(token)) {
    throw new SessionInputError('INVALID_SESSION_TOKEN')
  }
}

function normalizeExpiresAt(value) {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    invalidResult('INVALID_EXPIRES_AT')
  }
  return value
}

function describeResultShape(result, fields) {
  const details = {
    rowCount: Array.isArray(result?.rows) ? result.rows.length : null,
  }
  const row = Array.isArray(result?.rows) && result.rows.length === 1
    ? result.rows[0]
    : null

  if (isRowObject(row)) {
    details.fields = {}
    for (const field of fields) {
      const present = Object.prototype.hasOwnProperty.call(row, field)
      const value = row[field]
      details.fields[field] = {
        present,
        type: present ? typeof value : 'missing',
        isNull: present ? value === null : false,
      }
    }
  }

  return details
}

function normalizeResult(result, fields, operation) {
  if (!result || !Array.isArray(result.rows)) {
    invalidResult('INVALID_RESULT_STRUCTURE')
  }
  if (result.rows.length === 0) return null
  if (result.rows.length !== 1 || !isRowObject(result.rows[0])) {
    invalidResult(result.rows.length !== 1
      ? 'INVALID_RESULT_ROW_COUNT'
      : 'INVALID_RESULT_STRUCTURE')
  }

  const row = result.rows[0]
  for (const field of fields) requireField(row, field)

  try {
    const profile = normalizeAuthProfile(row)
    const expiresAt = normalizeExpiresAt(row.expires_at)
    if (operation === 'create') {
      if (typeof row.session_token !== 'string' || !SESSION_TOKEN_PATTERN.test(row.session_token)) {
        invalidResult('INVALID_SESSION_TOKEN_RESULT')
      }
      return {
        sessionToken: row.session_token,
        ...profile,
        expiresAt,
      }
    }

    if (!isCanonicalUuid(row.session_id)) invalidResult('INVALID_SESSION_ID')
    return {
      sessionId: row.session_id,
      ...profile,
      expiresAt,
    }
  } catch (error) {
    if (error instanceof SessionResultValidationError) throw error
    if (error?.diagnosticCode) {
      throw new SessionResultValidationError(error.diagnosticCode)
    }
    throw error
  }
}

function logResultError(operation, error, result, fields) {
  logAuthDiagnostic(
    'result-validation',
    error?.diagnosticCode || 'INVALID_RESULT_STRUCTURE',
    error,
    { operation, ...describeResultShape(result, fields) },
  )
}

async function queryAuthPool(pool, text, values, operation) {
  try {
    return await (pool || getAuthPool()).query(text, values)
  } catch (error) {
    logAuthDiagnostic('sql-execution', `${operation}_FAILED`, error)
    throw new SessionDatabaseError(error)
  }
}

export async function createSession(login, password, { pool } = {}) {
  let prepared
  try {
    prepared = prepareCredentials(login, password)
  } catch (error) {
    logAuthDiagnostic('input-normalization', 'INVALID_INPUT_TYPES')
    throw error
  }
  if (!prepared) {
    logAuthDiagnostic('input-normalization', 'INVALID_INPUT_VALUES')
    return null
  }

  const fields = ['session_token', 'user_id', 'email', 'app_role', 'trainer_id', 'expires_at']
  const result = await queryAuthPool(
    pool,
    'SELECT * FROM auth.create_app_session($1::text, $2::text)',
    [prepared.email, prepared.password],
    'CREATE_SESSION',
  )

  try {
    return normalizeResult(result, fields, 'create')
  } catch (error) {
    logResultError('CREATE_SESSION', error, result, fields)
    throw error
  }
}

export async function validateSession(token, { pool } = {}) {
  validateToken(token)

  const fields = ['session_id', 'user_id', 'email', 'app_role', 'trainer_id', 'expires_at']
  const result = await queryAuthPool(
    pool,
    'SELECT * FROM auth.validate_app_session($1::text)',
    [token],
    'VALIDATE_SESSION',
  )

  try {
    return normalizeResult(result, fields, 'validate')
  } catch (error) {
    logResultError('VALIDATE_SESSION', error, result, fields)
    throw error
  }
}

export async function revokeSession(token, { pool } = {}) {
  validateToken(token)

  const result = await queryAuthPool(
    pool,
    'SELECT auth.revoke_app_session($1::text) AS revoked',
    [token],
    'REVOKE_SESSION',
  )

  try {
    if (!result || !Array.isArray(result.rows) || result.rows.length !== 1) {
      invalidResult('INVALID_RESULT_ROW_COUNT')
    }
    const row = result.rows[0]
    if (!isRowObject(row) || !Object.prototype.hasOwnProperty.call(row, 'revoked')) {
      invalidResult('INVALID_RESULT_STRUCTURE')
    }
    if (typeof row.revoked !== 'boolean') invalidResult('INVALID_REVOKED_RESULT')
    return row.revoked
  } catch (error) {
    logResultError('REVOKE_SESSION', error, result, ['revoked'])
    throw error
  }
}
