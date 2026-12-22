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

function requireCondition(condition, code) {
  if (!condition) throw new PrivilegeDiagnosticError(code)
}

export function validatePlannerApiDiagnostics(checks) {
  requireCondition(checks.currentUserMatchesSession, 'API_IDENTITY_MISMATCH')
  requireCondition(checks.ssl, 'API_SSL_REQUIRED')
  requireCondition(!checks.superuser, 'API_SUPERUSER_FORBIDDEN')
  requireCondition(!checks.bypassRls, 'API_BYPASSRLS_FORBIDDEN')
  requireCondition(!checks.authUsersSelect, 'API_AUTH_USERS_SELECT_FORBIDDEN')
  requireCondition(!checks.authUsersInsert, 'API_AUTH_USERS_INSERT_FORBIDDEN')
  requireCondition(!checks.authUsersUpdate, 'API_AUTH_USERS_UPDATE_FORBIDDEN')
  requireCondition(!checks.authUsersDelete, 'API_AUTH_USERS_DELETE_FORBIDDEN')
  requireCondition(!checks.authUsersTruncate, 'API_AUTH_USERS_TRUNCATE_FORBIDDEN')
  requireCondition(!checks.authUsersColumnPrivileges, 'API_AUTH_USERS_COLUMN_PRIVILEGES_FORBIDDEN')
  requireCondition(!checks.canExecuteVerify, 'API_VERIFY_EXECUTE_FORBIDDEN')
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
  requireCondition(!checks.authUsersSelect, 'AUTH_USERS_SELECT_FORBIDDEN')
  requireCondition(!checks.authUsersInsert, 'AUTH_USERS_INSERT_FORBIDDEN')
  requireCondition(!checks.authUsersUpdate, 'AUTH_USERS_UPDATE_FORBIDDEN')
  requireCondition(!checks.authUsersDelete, 'AUTH_USERS_DELETE_FORBIDDEN')
  requireCondition(!checks.authUsersTruncate, 'AUTH_USERS_TRUNCATE_FORBIDDEN')
  requireCondition(!checks.authUsersColumnPrivileges, 'AUTH_USERS_COLUMN_PRIVILEGES_FORBIDDEN')
  requireCondition(!checks.applicationTablePrivileges, 'AUTH_APPLICATION_TABLE_PRIVILEGES_FORBIDDEN')
  requireCondition(checks.canExecuteVerify, 'AUTH_VERIFY_EXECUTE_REQUIRED')
  if (checks.unexpectedApplicationFunctionExecute || checks.unexpectedApplicationFunctions?.length) {
    throw new PrivilegeDiagnosticError('AUTH_APPLICATION_EXECUTE_FORBIDDEN', {
      functions: checks.unexpectedApplicationFunctions,
    })
  }
  requireCondition(!checks.publicCreate, 'AUTH_PUBLIC_CREATE_FORBIDDEN')
  requireCondition(!checks.authCreate, 'AUTH_AUTH_CREATE_FORBIDDEN')
  requireCondition(!checks.unexpectedDefaultPrivileges, 'AUTH_DEFAULT_PRIVILEGES_UNEXPECTED')
}
