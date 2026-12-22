import { getPool, closePool } from '../db/pool.mjs'
import { loadDatabaseConfig } from '../config.mjs'
import {
  PrivilegeDiagnosticError,
  normalizeIsAdminFunctionCheck,
  validatePlannerApiDiagnostics,
} from '../db/privilege-policy.mjs'

const expectedDatabase = 'planner_test'
const expectedUser = 'planner_api'

function fail(code) {
  console.error(`Database check failed: ${code}`)
  process.exitCode = 1
}

async function run() {
  const databaseConfig = loadDatabaseConfig()
  const pool = getPool()
  let client

  try {
    client = await pool.connect()
    const identity = await client.query(`
      SELECT
        current_database() AS database_name,
        current_user AS user_name,
        session_user AS session_user_name,
        version() AS server_version
    `)
    const row = identity.rows[0]

    if (row.database_name !== expectedDatabase) {
      throw new Error('Connected database does not match the expected database')
    }
    if (row.user_name !== expectedUser) {
      throw new Error('Connected user does not match the expected API user')
    }
    if (row.session_user_name !== expectedUser) {
      throw new Error('Connected session user does not match the expected API user')
    }

    const sslResult = await client.query(`
      SELECT ssl, version AS ssl_version, cipher
      FROM pg_stat_ssl
      WHERE pid = pg_backend_pid()
    `)
    if (databaseConfig.ssl && sslResult.rows[0]?.ssl !== true) {
      throw new Error('The PostgreSQL connection is not using SSL')
    }

    const authContextResult = await client.query(`
      SELECT
        COALESCE(public.auth_role(), '') AS auth_role,
        public.auth_trainer_id() AS auth_trainer_id
    `)
    const authContext = authContextResult.rows[0]
    if (authContext.auth_role !== '' || authContext.auth_trainer_id !== null) {
      throw new Error('Unexpected user context exists outside an authenticated transaction')
    }

    const roleResult = await client.query(`
      SELECT rolsuper, rolbypassrls
      FROM pg_roles
      WHERE rolname = current_user
    `)
    const role = roleResult.rows[0]
    const grants = await client.query(`
      SELECT
        has_table_privilege(current_user, 'auth.users', 'SELECT') AS auth_users_select,
        has_table_privilege(current_user, 'auth.users', 'INSERT') AS auth_users_insert,
        has_table_privilege(current_user, 'auth.users', 'UPDATE') AS auth_users_update,
        has_table_privilege(current_user, 'auth.users', 'DELETE') AS auth_users_delete,
        has_table_privilege(current_user, 'auth.users', 'TRUNCATE') AS auth_users_truncate,
        EXISTS (
          SELECT 1
          FROM information_schema.columns c
          WHERE c.table_schema = 'auth' AND c.table_name = 'users'
            AND (
              has_column_privilege(current_user, format('%I.%I', c.table_schema, c.table_name), c.column_name, 'SELECT')
              OR has_column_privilege(current_user, format('%I.%I', c.table_schema, c.table_name), c.column_name, 'INSERT')
              OR has_column_privilege(current_user, format('%I.%I', c.table_schema, c.table_name), c.column_name, 'UPDATE')
            )
        ) AS auth_users_column_privileges,
        has_function_privilege(current_user, 'auth.verify_credentials(text,text)', 'EXECUTE') AS can_execute_verify,
        has_schema_privilege(current_user, 'public', 'CREATE') AS public_create,
        has_schema_privilege(current_user, 'auth', 'CREATE') AS auth_create,
        EXISTS (
          SELECT 1
          FROM pg_default_acl d
          CROSS JOIN LATERAL aclexplode(d.defaclacl) acl
          WHERE acl.grantee = current_user::regrole
            AND d.defaclrole <> current_user::regrole
        ) AS unexpected_default_privileges
    `)
    const grantRow = grants.rows[0]
    const isAdminFunction = await client.query(`
      SELECT
        to_regprocedure('public.is_admin()') IS NOT NULL AS function_exists,
        to_regprocedure('public.is_admin()')::text AS function_signature,
        CASE
          WHEN to_regprocedure('public.is_admin()') IS NULL THEN false
          ELSE has_function_privilege(
            current_user,
            to_regprocedure('public.is_admin()')::oid,
            'EXECUTE'
          )
        END AS can_execute
    `)
    const isAdminCheck = normalizeIsAdminFunctionCheck(isAdminFunction.rows[0])
    validatePlannerApiDiagnostics({
      currentUserMatchesSession: row.user_name === row.session_user_name,
      ssl: sslResult.rows[0]?.ssl === true,
      superuser: role?.rolsuper === true,
      bypassRls: role?.rolbypassrls === true,
      ...isAdminCheck,
      ...grantRow,
    })

    console.log(JSON.stringify({
      status: 'ok',
      database: row.database_name,
      user: row.user_name,
      postgres_version: row.server_version,
      ssl: sslResult.rows[0]?.ssl === true,
      auth_users_select: false,
      auth_users_insert: false,
      auth_users_update: false,
      auth_users_delete: false,
      auth_users_truncate: false,
      auth_users_column_privileges: false,
      can_execute_verify: false,
      is_admin_function_exists: isAdminCheck.isAdminFunctionExists,
      is_admin_function_signature: isAdminCheck.isAdminFunctionSignature,
      can_execute_is_admin: isAdminCheck.canExecuteIsAdmin,
      public_create: false,
      auth_create: false,
      unexpected_default_privileges: false,
      auth_role_available: true,
      auth_role: '',
      auth_trainer_id: null,
      no_user_context: true,
      superuser: false,
      bypassrls: false,
    }))
  } catch (error) {
    if (error instanceof PrivilegeDiagnosticError && error.details) {
      console.error(`Database check failed: ${JSON.stringify({
        code: error.code,
        ...error.details,
      })}`)
    } else {
      fail(error?.code || 'CHECK_FAILED')
    }
  } finally {
    client?.release()
    await closePool().catch(() => {
      fail('POOL_CLOSE_FAILED')
    })
  }
}

run().catch(() => fail('INITIALIZATION_FAILED'))
