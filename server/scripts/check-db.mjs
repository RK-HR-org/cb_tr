import { getPool, closePool } from '../db/pool.mjs'
import { loadDatabaseConfig } from '../config.mjs'

const expectedDatabase = 'planner_test'
const expectedUser = 'planner_api'

function fail(message) {
  console.error(`Database check failed: ${message}`)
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
        version() AS server_version
    `)
    const row = identity.rows[0]

    if (row.database_name !== expectedDatabase) {
      throw new Error('Connected database does not match the expected database')
    }
    if (row.user_name !== expectedUser) {
      throw new Error('Connected user does not match the expected API user')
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

    const authAccess = await client.query(`
      SELECT to_regclass('auth.users') AS auth_users,
             CASE
               WHEN to_regclass('auth.users') IS NULL THEN false
               ELSE has_table_privilege(current_user, 'auth.users', 'SELECT')
             END AS can_select_auth_users
    `)
    const authRow = authAccess.rows[0]
    if (authRow.auth_users && authRow.can_select_auth_users) {
      throw new Error('The API user has direct SELECT access to auth.users')
    }

    const roleResult = await client.query(`
      SELECT rolsuper, rolbypassrls
      FROM pg_roles
      WHERE rolname = current_user
    `)
    const role = roleResult.rows[0]
    if (!role || role.rolsuper || role.rolbypassrls) {
      throw new Error('The API user must not be SUPERUSER or BYPASSRLS')
    }

    console.log(JSON.stringify({
      status: 'ok',
      database: row.database_name,
      user: row.user_name,
      postgres_version: row.server_version,
      ssl: sslResult.rows[0]?.ssl === true,
      auth_users_select: false,
      auth_role_available: true,
      auth_role: '',
      auth_trainer_id: null,
      no_user_context: true,
      superuser: false,
      bypassrls: false,
    }))
  } catch (error) {
    fail(error.message || 'Unable to complete database diagnostics')
  } finally {
    client?.release()
    await closePool().catch(() => {
      fail('Unable to close the PostgreSQL pool')
    })
  }
}

run().catch(() => fail('Unable to initialize database diagnostics'))
