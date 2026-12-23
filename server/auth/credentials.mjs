import { getAuthPool } from '../db/auth-pool.mjs'
import { isCanonicalUuid } from '../utils/uuid.mjs'

const AUTH_EMAIL_DOMAIN = 'cb-tr.local'
const LOGIN_PATTERN = /^[a-z0-9_]{3,32}$/
const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+$/
const MAX_PASSWORD_BYTES = 72

function safeSqlState(error) {
  const candidate = error?.sqlState || error?.code
  return typeof candidate === 'string' && /^[0-9A-Z]{5}$/.test(candidate)
    ? candidate
    : undefined
}

function safeErrorReason(error, code) {
  if (typeof code === 'string' && code.startsWith('INVALID_INPUT_')) return 'invalid_authentication_input'
  if (typeof code === 'string' && code.startsWith('INVALID_RESULT_')) return 'invalid_authentication_result'
  if (typeof code === 'string' && code.startsWith('INVALID_')) return 'invalid_authentication_state'
  const sqlState = safeSqlState(error)
  if (sqlState?.startsWith('08')) return 'postgresql_connection_failure'
  if (sqlState === '28P01' || sqlState?.startsWith('28')) return 'postgresql_authentication_failure'
  if (sqlState === '42501') return 'postgresql_permission_denied'
  if (sqlState?.startsWith('42')) return 'postgresql_schema_or_query_failure'
  if (sqlState?.startsWith('53')) return 'postgresql_resource_failure'
  if (sqlState?.startsWith('57')) return 'postgresql_server_failure'
  if (error?.name === 'SessionDatabaseError') return 'postgresql_operation_failure'
  return 'unexpected_internal_error'
}

function safeDetails(input) {
  const details = {}
  if (Number.isInteger(input?.rowCount) && input.rowCount >= 0) details.rowCount = input.rowCount
  if (typeof input?.operation === 'string' && /^[A-Z_]+$/.test(input.operation)) details.operation = input.operation
  if (Number.isInteger(input?.status) && input.status >= 400 && input.status <= 599) details.status = input.status
  if (input?.fields && typeof input.fields === 'object' && !Array.isArray(input.fields)) {
    const fields = {}
    for (const [field, value] of Object.entries(input.fields)) {
      if (!/^[a-z_]+$/.test(field) || !value || typeof value !== 'object') continue
      fields[field] = {
        present: value.present === true,
        type: typeof value.type === 'string' && /^[a-z]+$/.test(value.type) ? value.type : 'unknown',
        isNull: value.isNull === true,
      }
    }
    if (Object.keys(fields).length > 0) details.fields = fields
  }
  return details
}

export function logAuthDiagnostic(stage, code, error, details = {}) {
  const payload = {
    stage: typeof stage === 'string' ? stage : 'unknown',
    code: typeof code === 'string' ? code : 'UNKNOWN_AUTH_ERROR',
    reason: safeErrorReason(error, code),
    ...safeDetails(details),
  }
  const sqlState = safeSqlState(error)
  if (sqlState) payload.sqlState = sqlState
  console.error(`[auth] ${JSON.stringify(payload)}`)
}

class AuthResultValidationError extends Error {
  constructor(code) {
    super('Invalid authentication result')
    this.name = 'AuthResultValidationError'
    this.diagnosticCode = code
  }
}

function invalidResult(code) {
  throw new AuthResultValidationError(code)
}

export class CredentialsInputError extends Error {
  constructor(message = 'Invalid credentials request') {
    super(message)
    this.name = 'CredentialsInputError'
    this.statusCode = 400
  }
}

export function normalizeLogin(login) {
  return login.trim().toLowerCase()
}

export function toAuthEmail(login) {
  return `${normalizeLogin(login)}@${AUTH_EMAIL_DOMAIN}`
}

export function prepareCredentials(login, password) {
  if (typeof login !== 'string' || typeof password !== 'string') {
    throw new CredentialsInputError()
  }

  const normalizedLogin = normalizeLogin(login)
  if (
    !LOGIN_PATTERN.test(normalizedLogin) ||
    Buffer.byteLength(password, 'utf8') < 8 ||
    Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES
  ) {
    return null
  }

  return {
    email: toAuthEmail(normalizedLogin),
    password,
  }
}

function parseTrainerId(value) {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') {
    invalidResult('INVALID_TRAINER_ID')
  }

  let trainerId
  try {
    trainerId = BigInt(value)
  } catch {
    invalidResult('INVALID_TRAINER_ID')
  }

  if (trainerId <= 0n || trainerId > BigInt(Number.MAX_SAFE_INTEGER)) {
    invalidResult('INVALID_TRAINER_ID')
  }
  return Number(trainerId)
}

export function normalizeAuthProfile(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    invalidResult('INVALID_RESULT_STRUCTURE')
  }
  if (!isCanonicalUuid(row.user_id)) {
    invalidResult('INVALID_USER_ID')
  }
  if (typeof row.email !== 'string' || !EMAIL_PATTERN.test(row.email)) {
    invalidResult('INVALID_EMAIL')
  }
  if (row.app_role !== 'admin' && row.app_role !== 'trainer') {
    invalidResult('INVALID_APP_ROLE')
  }

  if (row.app_role === 'admin') {
    if (row.trainer_id !== null) invalidResult('INVALID_ADMIN_TRAINER_ID')
    return {
      userId: row.user_id,
      email: row.email,
      role: row.app_role,
      trainerId: null,
    }
  }

  return {
    userId: row.user_id,
    email: row.email,
    role: row.app_role,
    trainerId: parseTrainerId(row.trainer_id),
  }
}

function describeResultShape(result) {
  const details = {
    rowCount: Array.isArray(result?.rows) ? result.rows.length : null,
  }
  const row = Array.isArray(result?.rows) && result.rows.length === 1
    ? result.rows[0]
    : null

  if (row && typeof row === 'object' && !Array.isArray(row)) {
    details.fields = {}
    for (const field of ['user_id', 'email', 'app_role', 'trainer_id']) {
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

export async function verifyCredentials(login, password, { pool } = {}) {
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

  let result
  try {
    result = await (pool || getAuthPool()).query(
      `SELECT user_id, email, app_role, trainer_id
       FROM auth.verify_credentials($1::text, $2::text)`,
      [prepared.email, prepared.password],
    )
  } catch (error) {
    logAuthDiagnostic('sql-execution', 'VERIFY_CREDENTIALS_FAILED', error)
    throw error
  }

  try {
    if (!result || !Array.isArray(result.rows)) {
      invalidResult('INVALID_RESULT_STRUCTURE')
    }
    if (result.rows.length === 0) return null
    if (result.rows.length !== 1) invalidResult('INVALID_RESULT_ROW_COUNT')
    return normalizeAuthProfile(result.rows[0])
  } catch (error) {
    logAuthDiagnostic(
      'result-validation',
      error?.diagnosticCode || 'INVALID_RESULT_STRUCTURE',
      error,
      describeResultShape(result),
    )
    throw error
  }
}
