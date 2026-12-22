export class PrivilegeDiagnosticError extends Error {
  constructor(code, details = {}) {
    super(code)
    this.name = 'PrivilegeDiagnosticError'
    this.code = code
    this.details = details
  }
}

export function normalizeIsAdminFunctionCheck(row) {
  return {
    isAdminFunctionExists: row?.function_exists === true,
    isAdminFunctionSignature: typeof row?.function_signature === 'string'
      ? row.function_signature
      : null,
    canExecuteIsAdmin: row?.can_execute === true,
  }
}

export const AUTH_FUNCTION_SIGNATURES = Object.freeze({
  verify: 'auth.verify_credentials(text,text)',
  createSession: 'auth.create_app_session(text,text)',
  validateSession: 'auth.validate_app_session(text)',
  revokeSession: 'auth.revoke_app_session(text)',
  revokeAllSessions: 'auth.revoke_all_app_sessions(uuid)',
  uid: 'auth.uid()',
  jwt: 'auth.jwt()',
})

function requireCondition(condition, code) {
  if (!condition) throw new PrivilegeDiagnosticError(code)
}

function requireProtectedTable(checks, prefix) {
  requireCondition(checks?.exists === true, `${prefix}_TABLE_MISSING`)
  for (const privilege of ['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger']) {
    requireCondition(!checks.privileges?.[privilege], `${prefix}_${privilege.toUpperCase()}_FORBIDDEN`)
  }
  requireCondition(!checks.columnPrivileges, `${prefix}_COLUMN_PRIVILEGES_FORBIDDEN`)
}

function requireFunction(checks, name, missingCode, executeCode) {
  const functionCheck = checks?.[name]
  requireCondition(functionCheck?.exists === true, missingCode)
  requireCondition(functionCheck?.canExecute === true, executeCode)
}

function forbidFunction(checks, name, code) {
  requireCondition(checks?.[name]?.canExecute !== true, code)
}

function requireUnavailableFunction(checks, name, missingCode, forbiddenCode) {
  requireCondition(checks?.[name]?.exists === true, missingCode)
  forbidFunction(checks, name, forbiddenCode)
}

export function validatePlannerApiDiagnostics(checks) {
  requireCondition(checks.currentUserMatchesSession, 'API_IDENTITY_MISMATCH')
  requireCondition(checks.ssl, 'API_SSL_REQUIRED')
  requireCondition(!checks.superuser, 'API_SUPERUSER_FORBIDDEN')
  requireCondition(!checks.bypassRls, 'API_BYPASSRLS_FORBIDDEN')
  requireProtectedTable(checks.authUsers, 'API_AUTH_USERS')
  requireProtectedTable(checks.authAppSessions, 'API_AUTH_APP_SESSIONS')
  for (const [name, missingCode, forbiddenCode] of [
    ['verify', 'API_VERIFY_FUNCTION_MISSING', 'API_VERIFY_EXECUTE_FORBIDDEN'],
    ['createSession', 'API_CREATE_SESSION_FUNCTION_MISSING', 'API_CREATE_SESSION_EXECUTE_FORBIDDEN'],
    ['validateSession', 'API_VALIDATE_SESSION_FUNCTION_MISSING', 'API_VALIDATE_SESSION_EXECUTE_FORBIDDEN'],
    ['revokeSession', 'API_REVOKE_SESSION_FUNCTION_MISSING', 'API_REVOKE_SESSION_EXECUTE_FORBIDDEN'],
    ['revokeAllSessions', 'API_REVOKE_ALL_SESSIONS_FUNCTION_MISSING', 'API_REVOKE_ALL_SESSIONS_EXECUTE_FORBIDDEN'],
  ]) requireUnavailableFunction(checks.authFunctions, name, missingCode, forbiddenCode)
  if (!checks.isAdminFunctionExists) {
    throw new PrivilegeDiagnosticError('API_IS_ADMIN_FUNCTION_MISSING', {
      functionExists: false,
      functionSignature: checks.isAdminFunctionSignature ?? null,
      canExecute: false,
    })
  }
  if (!checks.canExecuteIsAdmin) {
    throw new PrivilegeDiagnosticError('API_IS_ADMIN_EXECUTE_REQUIRED', {
      functionExists: true,
      functionSignature: checks.isAdminFunctionSignature ?? null,
      canExecute: false,
    })
  }
  requireCondition(!checks.publicCreate, 'API_PUBLIC_CREATE_FORBIDDEN')
  requireCondition(!checks.authCreate, 'API_AUTH_CREATE_FORBIDDEN')
  requireCondition(!checks.unexpectedDefaultPrivileges, 'API_DEFAULT_PRIVILEGES_UNEXPECTED')
}

export function validatePlannerAuthDiagnostics(checks) {
  requireCondition(checks.currentUserMatchesSession, 'AUTH_IDENTITY_MISMATCH')
  requireCondition(checks.ssl, 'AUTH_SSL_REQUIRED')
  requireCondition(!checks.superuser, 'AUTH_SUPERUSER_FORBIDDEN')
  requireCondition(!checks.bypassRls, 'AUTH_BYPASSRLS_FORBIDDEN')
  requireProtectedTable(checks.authUsers, 'AUTH_USERS')
  requireProtectedTable(checks.authAppSessions, 'AUTH_APP_SESSIONS')
  requireCondition(!checks.applicationTablePrivileges, 'AUTH_APPLICATION_TABLE_PRIVILEGES_FORBIDDEN')
  for (const [name, missingCode, executeCode] of [
    ['verify', 'AUTH_VERIFY_FUNCTION_MISSING', 'AUTH_VERIFY_EXECUTE_REQUIRED'],
    ['createSession', 'AUTH_CREATE_SESSION_FUNCTION_MISSING', 'AUTH_CREATE_SESSION_EXECUTE_REQUIRED'],
    ['validateSession', 'AUTH_VALIDATE_SESSION_FUNCTION_MISSING', 'AUTH_VALIDATE_SESSION_EXECUTE_REQUIRED'],
    ['revokeSession', 'AUTH_REVOKE_SESSION_FUNCTION_MISSING', 'AUTH_REVOKE_SESSION_EXECUTE_REQUIRED'],
  ]) requireFunction(checks.authFunctions, name, missingCode, executeCode)
  for (const [name, code] of [
    ['revokeAllSessions', 'AUTH_REVOKE_ALL_SESSIONS_EXECUTE_FORBIDDEN'],
    ['uid', 'AUTH_UID_EXECUTE_FORBIDDEN'],
    ['jwt', 'AUTH_JWT_EXECUTE_FORBIDDEN'],
  ]) forbidFunction(checks.authFunctions, name, code)
  if (checks.unexpectedApplicationFunctionExecute || checks.unexpectedApplicationFunctions?.length) {
    throw new PrivilegeDiagnosticError('AUTH_APPLICATION_EXECUTE_FORBIDDEN', {
      functions: checks.unexpectedApplicationFunctions,
    })
  }
  requireCondition(!checks.publicCreate, 'AUTH_PUBLIC_CREATE_FORBIDDEN')
  requireCondition(!checks.authCreate, 'AUTH_AUTH_CREATE_FORBIDDEN')
  requireCondition(!checks.unexpectedDefaultPrivileges, 'AUTH_DEFAULT_PRIVILEGES_UNEXPECTED')
}
