import { getAuthPool, closeAuthPool } from '../db/auth-pool.mjs'
import {
  AUTH_FUNCTION_SIGNATURES,
  PrivilegeDiagnosticError,
  validatePlannerAuthDiagnostics,
} from '../db/privilege-policy.mjs'

const expectedDatabase = 'planner_test'
const expectedUser = 'planner_auth'
const unknownLogin = '__auth_diagnostic_unknown__@cb-tr.local'
const unknownPassword = 'diagnostic-invalid-password'

function assertCheck(condition, actual, expected) {
  if (!condition) throw new Error(`${actual} (expected ${expected})`)
}

async function run() {
  const pool = getAuthPool()
  let client

  try {
    client = await pool.connect()
    const identity = await client.query(`
      SELECT current_database() AS database_name,
             current_user AS current_user_name,
             session_user AS session_user_name,
             version() AS postgres_version
    `)
    const row = identity.rows[0]
    assertCheck(row.database_name === expectedDatabase, 'unexpected database', expectedDatabase)
    assertCheck(row.current_user_name === expectedUser, 'unexpected current_user', expectedUser)
    assertCheck(row.session_user_name === expectedUser, 'unexpected session_user', expectedUser)

    const ssl = await client.query(`
      SELECT ssl
      FROM pg_stat_ssl
      WHERE pid = pg_backend_pid()
    `)
    assertCheck(ssl.rows[0]?.ssl === true, 'SSL is not enabled', true)

    const role = await client.query(`
      SELECT rolsuper, rolbypassrls
      FROM pg_roles
      WHERE rolname = current_user
    `)
    assertCheck(role.rows[0]?.rolsuper === false, 'user is SUPERUSER', false)
    assertCheck(role.rows[0]?.rolbypassrls === false, 'user has BYPASSRLS', false)

    const grants = await client.query(`
      SELECT
        to_regclass('auth.users') IS NOT NULL AS auth_users_exists,
        to_regclass('auth.app_sessions') IS NOT NULL AS auth_app_sessions_exists,
        jsonb_build_object(
          'select', CASE WHEN to_regclass('auth.users') IS NULL THEN false ELSE has_table_privilege(current_user, 'auth.users', 'SELECT') END,
          'insert', CASE WHEN to_regclass('auth.users') IS NULL THEN false ELSE has_table_privilege(current_user, 'auth.users', 'INSERT') END,
          'update', CASE WHEN to_regclass('auth.users') IS NULL THEN false ELSE has_table_privilege(current_user, 'auth.users', 'UPDATE') END,
          'delete', CASE WHEN to_regclass('auth.users') IS NULL THEN false ELSE has_table_privilege(current_user, 'auth.users', 'DELETE') END,
          'truncate', CASE WHEN to_regclass('auth.users') IS NULL THEN false ELSE has_table_privilege(current_user, 'auth.users', 'TRUNCATE') END,
          'references', CASE WHEN to_regclass('auth.users') IS NULL THEN false ELSE has_table_privilege(current_user, 'auth.users', 'REFERENCES') END,
          'trigger', CASE WHEN to_regclass('auth.users') IS NULL THEN false ELSE has_table_privilege(current_user, 'auth.users', 'TRIGGER') END
        ) AS auth_users_privileges,
        jsonb_build_object(
          'select', CASE WHEN to_regclass('auth.app_sessions') IS NULL THEN false ELSE has_table_privilege(current_user, 'auth.app_sessions', 'SELECT') END,
          'insert', CASE WHEN to_regclass('auth.app_sessions') IS NULL THEN false ELSE has_table_privilege(current_user, 'auth.app_sessions', 'INSERT') END,
          'update', CASE WHEN to_regclass('auth.app_sessions') IS NULL THEN false ELSE has_table_privilege(current_user, 'auth.app_sessions', 'UPDATE') END,
          'delete', CASE WHEN to_regclass('auth.app_sessions') IS NULL THEN false ELSE has_table_privilege(current_user, 'auth.app_sessions', 'DELETE') END,
          'truncate', CASE WHEN to_regclass('auth.app_sessions') IS NULL THEN false ELSE has_table_privilege(current_user, 'auth.app_sessions', 'TRUNCATE') END,
          'references', CASE WHEN to_regclass('auth.app_sessions') IS NULL THEN false ELSE has_table_privilege(current_user, 'auth.app_sessions', 'REFERENCES') END,
          'trigger', CASE WHEN to_regclass('auth.app_sessions') IS NULL THEN false ELSE has_table_privilege(current_user, 'auth.app_sessions', 'TRIGGER') END
        ) AS auth_app_sessions_privileges,
        CASE WHEN to_regclass('public.trainers') IS NULL THEN false
          ELSE has_table_privilege(current_user, 'public.trainers', 'SELECT') END AS trainers_select,
        CASE WHEN to_regclass('public.trainers') IS NULL THEN false
          ELSE has_table_privilege(current_user, 'public.trainers', 'INSERT') END AS trainers_insert,
        CASE WHEN to_regclass('public.trainers') IS NULL THEN false
          ELSE has_table_privilege(current_user, 'public.trainers', 'UPDATE') END AS trainers_update,
        CASE WHEN to_regclass('public.trainers') IS NULL THEN false
          ELSE has_table_privilege(current_user, 'public.trainers', 'DELETE') END AS trainers_delete
        ,EXISTS (
          SELECT 1
          FROM information_schema.columns c
          WHERE c.table_schema = 'auth' AND c.table_name = 'users'
            AND (
              has_column_privilege(current_user, format('%I.%I', c.table_schema, c.table_name), c.column_name, 'SELECT')
              OR has_column_privilege(current_user, format('%I.%I', c.table_schema, c.table_name), c.column_name, 'INSERT')
              OR has_column_privilege(current_user, format('%I.%I', c.table_schema, c.table_name), c.column_name, 'UPDATE')
              OR has_column_privilege(current_user, format('%I.%I', c.table_schema, c.table_name), c.column_name, 'REFERENCES')
            )
        ) AS auth_users_column_privileges
        ,EXISTS (
          SELECT 1
          FROM information_schema.columns c
          WHERE c.table_schema = 'auth' AND c.table_name = 'app_sessions'
            AND (
              has_column_privilege(current_user, format('%I.%I', c.table_schema, c.table_name), c.column_name, 'SELECT')
              OR has_column_privilege(current_user, format('%I.%I', c.table_schema, c.table_name), c.column_name, 'INSERT')
              OR has_column_privilege(current_user, format('%I.%I', c.table_schema, c.table_name), c.column_name, 'UPDATE')
              OR has_column_privilege(current_user, format('%I.%I', c.table_schema, c.table_name), c.column_name, 'REFERENCES')
            )
        ) AS auth_app_sessions_column_privileges
        ,EXISTS (
          SELECT 1
          FROM information_schema.tables t
          WHERE t.table_schema = 'public' AND t.table_type = 'BASE TABLE'
            AND (
              has_table_privilege(current_user, format('%I.%I', t.table_schema, t.table_name), 'SELECT')
              OR has_table_privilege(current_user, format('%I.%I', t.table_schema, t.table_name), 'INSERT')
              OR has_table_privilege(current_user, format('%I.%I', t.table_schema, t.table_name), 'UPDATE')
              OR has_table_privilege(current_user, format('%I.%I', t.table_schema, t.table_name), 'DELETE')
              OR has_table_privilege(current_user, format('%I.%I', t.table_schema, t.table_name), 'TRUNCATE')
            )
        ) AS application_table_privileges
        ,has_schema_privilege(current_user, 'public', 'CREATE') AS public_create
        ,has_schema_privilege(current_user, 'auth', 'CREATE') AS auth_create
        ,EXISTS (
          SELECT 1
          FROM pg_default_acl d
          CROSS JOIN LATERAL aclexplode(d.defaclacl) acl
          WHERE acl.grantee = current_user::regrole
            AND d.defaclrole <> current_user::regrole
        ) AS unexpected_default_privileges
    `)
    const grantRow = grants.rows[0]
    const authFunctionSignatures = [
      ['verify', AUTH_FUNCTION_SIGNATURES.verify],
      ['createSession', AUTH_FUNCTION_SIGNATURES.createSession],
      ['validateSession', AUTH_FUNCTION_SIGNATURES.validateSession],
      ['revokeSession', AUTH_FUNCTION_SIGNATURES.revokeSession],
      ['revokeAllSessions', AUTH_FUNCTION_SIGNATURES.revokeAllSessions],
      ['uid', AUTH_FUNCTION_SIGNATURES.uid],
      ['jwt', AUTH_FUNCTION_SIGNATURES.jwt],
    ]
    const authFunctionsResult = await client.query(`
      SELECT expected.name,
             to_regprocedure(expected.signature) IS NOT NULL AS function_exists,
             CASE WHEN to_regprocedure(expected.signature) IS NULL THEN false
                  ELSE has_function_privilege(current_user, to_regprocedure(expected.signature)::oid, 'EXECUTE')
             END AS can_execute
      FROM (VALUES ${authFunctionSignatures.map(([, signature], index) => `($${index + 1}::text, $${index + 1 + authFunctionSignatures.length}::text)`).join(', ')})
        AS expected(name, signature)
    `, [
      ...authFunctionSignatures.map(([name]) => name),
      ...authFunctionSignatures.map(([, signature]) => signature),
    ])
    const authFunctions = Object.fromEntries(authFunctionsResult.rows.map((functionRow) => [
      functionRow.name,
      { exists: functionRow.function_exists === true, canExecute: functionRow.can_execute === true },
    ]))

    const unexpectedFunctions = await client.query(`
      SELECT
        n.nspname AS schema_name,
        p.proname AS function_name,
        pg_get_function_identity_arguments(p.oid) AS arguments
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname IN ('public', 'auth')
        AND p.prokind = 'f'
        AND NOT EXISTS (
          SELECT 1
          FROM pg_depend d
          WHERE d.classid = 'pg_proc'::regclass
            AND d.objid = p.oid
            AND d.deptype = 'e'
        )
        AND p.oid IS DISTINCT FROM
          to_regprocedure('auth.verify_credentials(text,text)')::oid
        AND p.oid IS DISTINCT FROM
          to_regprocedure('auth.create_app_session(text,text)')::oid
        AND p.oid IS DISTINCT FROM
          to_regprocedure('auth.validate_app_session(text)')::oid
        AND p.oid IS DISTINCT FROM
          to_regprocedure('auth.revoke_app_session(text)')::oid
        AND has_function_privilege(current_user, p.oid, 'EXECUTE')
      ORDER BY n.nspname, p.proname, arguments
    `)
    validatePlannerAuthDiagnostics({
      currentUserMatchesSession: row.current_user_name === row.session_user_name,
      ssl: ssl.rows[0]?.ssl === true,
      superuser: role.rows[0]?.rolsuper === true,
      bypassRls: role.rows[0]?.rolbypassrls === true,
      authUsers: {
        exists: grantRow.auth_users_exists,
        privileges: grantRow.auth_users_privileges,
        columnPrivileges: grantRow.auth_users_column_privileges,
      },
      authAppSessions: {
        exists: grantRow.auth_app_sessions_exists,
        privileges: grantRow.auth_app_sessions_privileges,
        columnPrivileges: grantRow.auth_app_sessions_column_privileges,
      },
      applicationTablePrivileges: grantRow.application_table_privileges,
      authFunctions,
      unexpectedApplicationFunctions: unexpectedFunctions.rows.map((functionRow) => ({
        schema: functionRow.schema_name,
        name: functionRow.function_name,
        signature: functionRow.arguments,
      })),
      publicCreate: grantRow.public_create,
      authCreate: grantRow.auth_create,
      unexpectedDefaultPrivileges: grantRow.unexpected_default_privileges,
    })

    const authResult = await client.query(
      `SELECT count(*)::integer AS count
       FROM auth.verify_credentials($1::text, $2::text)`,
      [unknownLogin, unknownPassword],
    )
    assertCheck(authResult.rows[0]?.count === 0, 'unknown credentials returned a row', 0)

    const settings = {}
    for (const name of [
      'log_parameter_max_length_on_error',
      'log_statement',
      'log_min_duration_statement',
      'log_min_duration_sample',
    ]) {
      const result = await client.query(
        'SELECT current_setting($1, true) AS value',
        [name],
      )
      settings[name] = result.rows[0]?.value
    }
    assertCheck(settings.log_parameter_max_length_on_error === '0', 'unexpected log_parameter_max_length_on_error', '0')
    assertCheck(settings.log_statement === 'none', 'unexpected log_statement', 'none')
    assertCheck(settings.log_min_duration_statement === '-1', 'unexpected log_min_duration_statement', '-1')
    assertCheck(settings.log_min_duration_sample === '-1', 'unexpected log_min_duration_sample', '-1')

    console.log(JSON.stringify({
      status: 'ok',
      database: row.database_name,
      current_user: row.current_user_name,
      session_user: row.session_user_name,
      postgres_version: row.postgres_version,
      ssl: true,
      auth_functions: authFunctions,
      auth_users_privileges: grantRow.auth_users_privileges,
      auth_app_sessions_privileges: grantRow.auth_app_sessions_privileges,
      auth_users_column_privileges: grantRow.auth_users_column_privileges,
      auth_app_sessions_column_privileges: grantRow.auth_app_sessions_column_privileges,
      application_table_privileges: false,
      auth_users_truncate: false,
      trainers_select: false,
      trainers_write: false,
      can_execute_is_admin: false,
      unknown_credentials_rows: 0,
      logging: settings,
    }))
  } catch (error) {
    if (error instanceof PrivilegeDiagnosticError && error.details) {
      console.error(`Auth database check failed: ${JSON.stringify({
        code: error.code,
        ...error.details,
      })}`)
    } else {
      console.error(`Auth database check failed: ${error?.code || 'CHECK_FAILED'}`)
    }
    process.exitCode = 1
  } finally {
    client?.release()
    await closeAuthPool().catch(() => {
      console.error('Auth database pool close failed')
      process.exitCode = 1
    })
  }
}

run().catch(() => {
  console.error('Auth database check failed: INITIALIZATION_FAILED')
  process.exitCode = 1
})
