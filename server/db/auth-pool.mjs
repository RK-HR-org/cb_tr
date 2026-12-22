import pg from 'pg'
import { createPool } from './pool.mjs'
import { loadAuthDatabaseConfig } from '../config.mjs'

const { Pool } = pg
let sharedAuthPool = null

export function createAuthPool(databaseConfig, { PoolClass = Pool } = {}) {
  return createPool(databaseConfig, { PoolClass })
}

export function getAuthPool() {
  if (!sharedAuthPool) sharedAuthPool = createAuthPool(loadAuthDatabaseConfig())
  return sharedAuthPool
}

export async function closeAuthPool() {
  if (!sharedAuthPool) return
  const pool = sharedAuthPool
  sharedAuthPool = null
  await pool.end()
}
