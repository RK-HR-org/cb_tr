import fs from 'node:fs'
import path from 'node:path'
import pg from 'pg'
import { loadDatabaseConfig } from '../config.mjs'

const { Pool } = pg
let sharedPool = null

function readCaCertificate(databaseConfig) {
  if (databaseConfig.sslCa) return databaseConfig.sslCa
  if (!databaseConfig.sslCaPath) {
    throw new Error('A trusted PostgreSQL CA certificate is required for SSL')
  }

  try {
    return fs.readFileSync(path.resolve(databaseConfig.sslCaPath), 'utf8')
  } catch {
    throw new Error('The configured PostgreSQL CA certificate could not be read')
  }
}

export function createPool(databaseConfig, { PoolClass = Pool } = {}) {
  const ssl = databaseConfig.ssl
    ? {
        ca: readCaCertificate(databaseConfig),
        rejectUnauthorized: true,
      }
    : false

  const pool = new PoolClass({
    host: databaseConfig.host,
    port: databaseConfig.port,
    database: databaseConfig.database,
    user: databaseConfig.user,
    password: databaseConfig.password,
    max: databaseConfig.max,
    idleTimeoutMillis: databaseConfig.idleTimeoutMillis,
    connectionTimeoutMillis: databaseConfig.connectionTimeoutMillis,
    statement_timeout: databaseConfig.statementTimeoutMillis,
    ssl,
  })

  pool.on('error', (error) => {
    console.error('PostgreSQL pool idle client error', {
      code: error?.code || 'UNKNOWN',
    })
  })

  return pool
}

export function getPool() {
  if (!sharedPool) sharedPool = createPool(loadDatabaseConfig())
  return sharedPool
}

export async function closePool() {
  if (!sharedPool) return
  const pool = sharedPool
  sharedPool = null
  await pool.end()
}

export function setPoolForTests(pool) {
  sharedPool = pool
}
