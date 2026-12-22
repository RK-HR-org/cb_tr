import path from 'node:path'
import { fileURLToPath } from 'node:url'
import dotenv from 'dotenv'

const serverDirectory = path.dirname(fileURLToPath(import.meta.url))
const projectDirectory = path.resolve(serverDirectory, '..')

let serverEnvLoaded = false

function loadServerEnv() {
  if (serverEnvLoaded) return
  dotenv.config({
    path: path.join(projectDirectory, '.env.server'),
    quiet: true,
  })
  serverEnvLoaded = true
}

const DEFAULT_PORT = 3001
const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_DB_PORT = 5432
const DEFAULT_DB_SSL = true
const DEFAULT_DB_POOL_MAX = 5
const DEFAULT_DB_IDLE_TIMEOUT_MS = 30000
const DEFAULT_DB_CONNECTION_TIMEOUT_MS = 10000
const DEFAULT_DB_STATEMENT_TIMEOUT_MS = 30000
const DEFAULT_LOGIN_RATE_LIMIT_IP_MAX = 50
const DEFAULT_LOGIN_RATE_LIMIT_FAILURE_MAX = 5
const DEFAULT_LOGIN_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000
const DEFAULT_LOGIN_RATE_LIMIT_MAX_ENTRIES = 10000

function parsePort(value) {
  if (value === undefined || value === '') return DEFAULT_PORT

  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535')
  }

  return port
}

function parseInteger(value, name, { min = 0, max = Number.MAX_SAFE_INTEGER, defaultValue } = {}) {
  if (value === undefined || value === '') {
    if (defaultValue !== undefined) return defaultValue
    throw new Error(`${name} is required`)
  }

  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`)
  }

  return parsed
}

function parseBoolean(value, name, defaultValue) {
  if (value === undefined || value === '') return defaultValue
  if (value === 'true') return true
  if (value === 'false') return false
  throw new Error(`${name} must be true or false`)
}

export const config = Object.freeze({
  port: parsePort(process.env.PORT),
  host: process.env.HOST || DEFAULT_HOST,
  nodeEnv: process.env.NODE_ENV || 'development',
})

export function loadRuntimeConfig({ loadEnv = true } = {}) {
  if (loadEnv) loadServerEnv()

  const runtimeConfig = Object.freeze({
    port: parsePort(process.env.PORT),
    host: process.env.HOST || DEFAULT_HOST,
    nodeEnv: process.env.NODE_ENV || 'development',
    appOrigin: process.env.APP_ORIGIN || '',
    authLoginEnabled: parseBoolean(
      process.env.AUTH_LOGIN_ENABLED,
      'AUTH_LOGIN_ENABLED',
      false,
    ),
    authLoginRateLimit: Object.freeze({
      ipMaxRequests: parseInteger(
        process.env.AUTH_LOGIN_RATE_LIMIT_IP_MAX,
        'AUTH_LOGIN_RATE_LIMIT_IP_MAX',
        { min: 1, max: 10000, defaultValue: DEFAULT_LOGIN_RATE_LIMIT_IP_MAX },
      ),
      loginMaxFailures: parseInteger(
        process.env.AUTH_LOGIN_RATE_LIMIT_FAILURE_MAX,
        'AUTH_LOGIN_RATE_LIMIT_FAILURE_MAX',
        { min: 1, max: 1000, defaultValue: DEFAULT_LOGIN_RATE_LIMIT_FAILURE_MAX },
      ),
      windowMs: parseInteger(
        process.env.AUTH_LOGIN_RATE_LIMIT_WINDOW_MS,
        'AUTH_LOGIN_RATE_LIMIT_WINDOW_MS',
        { min: 1000, max: 24 * 60 * 60 * 1000, defaultValue: DEFAULT_LOGIN_RATE_LIMIT_WINDOW_MS },
      ),
      maxEntries: parseInteger(
        process.env.AUTH_LOGIN_RATE_LIMIT_MAX_ENTRIES,
        'AUTH_LOGIN_RATE_LIMIT_MAX_ENTRIES',
        { min: 10, max: 100000, defaultValue: DEFAULT_LOGIN_RATE_LIMIT_MAX_ENTRIES },
      ),
    }),
  })

  if (
    runtimeConfig.authLoginEnabled &&
    runtimeConfig.nodeEnv !== 'production' &&
    runtimeConfig.host !== '127.0.0.1' &&
    runtimeConfig.host !== '::1'
  ) {
    throw new Error('AUTH_LOGIN_ENABLED requires HOST to be a loopback address')
  }
  if (runtimeConfig.authLoginEnabled && runtimeConfig.nodeEnv === 'production') {
    let validOrigin = false
    try {
      const origin = new URL(runtimeConfig.appOrigin)
      validOrigin = origin.protocol === 'https:'
        && origin.origin === runtimeConfig.appOrigin
        && !origin.username
        && !origin.password
    } catch {
      validOrigin = false
    }
    if (!validOrigin) {
      throw new Error('APP_ORIGIN must be an HTTPS origin when AUTH_LOGIN_ENABLED is enabled in production')
    }
  }

  return runtimeConfig
}

export function loadDatabaseConfig({ loadEnv = true, requirePassword = true } = {}) {
  if (loadEnv) loadServerEnv()

  const dbHost = process.env.DB_HOST
  const dbName = process.env.DB_NAME
  const dbUser = process.env.DB_USER
  const dbPassword = process.env.DB_PASSWORD
  const ssl = parseBoolean(process.env.DB_SSL, 'DB_SSL', DEFAULT_DB_SSL)
  const sslCa = process.env.DB_SSL_CA || ''
  const sslCaPath = process.env.DB_SSL_CA_PATH || ''

  if (!dbHost) throw new Error('DB_HOST is required')
  if (!dbName) throw new Error('DB_NAME is required')
  if (!dbUser) throw new Error('DB_USER is required')
  if (requirePassword && !dbPassword) throw new Error('DB_PASSWORD is required')
  if (ssl && !sslCa && !sslCaPath) {
    throw new Error('DB_SSL_CA or DB_SSL_CA_PATH is required when DB_SSL=true')
  }

  return Object.freeze({
    host: dbHost,
    port: parseInteger(process.env.DB_PORT, 'DB_PORT', {
      min: 1,
      defaultValue: DEFAULT_DB_PORT,
    }),
    database: dbName,
    user: dbUser,
    password: dbPassword || '',
    ssl,
    sslCa,
    sslCaPath,
    max: parseInteger(process.env.DB_POOL_MAX, 'DB_POOL_MAX', {
      min: 1,
      defaultValue: DEFAULT_DB_POOL_MAX,
    }),
    idleTimeoutMillis: parseInteger(
      process.env.DB_IDLE_TIMEOUT_MS,
      'DB_IDLE_TIMEOUT_MS',
      { defaultValue: DEFAULT_DB_IDLE_TIMEOUT_MS },
    ),
    connectionTimeoutMillis: parseInteger(
      process.env.DB_CONNECTION_TIMEOUT_MS,
      'DB_CONNECTION_TIMEOUT_MS',
      { defaultValue: DEFAULT_DB_CONNECTION_TIMEOUT_MS },
    ),
    statementTimeoutMillis: parseInteger(
      process.env.DB_STATEMENT_TIMEOUT_MS,
      'DB_STATEMENT_TIMEOUT_MS',
      { defaultValue: DEFAULT_DB_STATEMENT_TIMEOUT_MS },
    ),
  })
}

export function loadAuthDatabaseConfig({ loadEnv = true } = {}) {
  if (loadEnv) loadServerEnv()

  const databaseConfig = loadDatabaseConfig({ loadEnv: false })
  if (!databaseConfig.ssl) {
    throw new Error('DB_SSL must be true for the auth pool')
  }
  const authUser = process.env.AUTH_DB_USER || 'planner_auth'
  const authPassword = process.env.AUTH_DB_PASSWORD
  if (authUser !== 'planner_auth') throw new Error('AUTH_DB_USER must be planner_auth')
  if (!authPassword) throw new Error('AUTH_DB_PASSWORD is required')

  return Object.freeze({
    ...databaseConfig,
    user: authUser,
    password: authPassword,
    max: parseInteger(process.env.AUTH_DB_POOL_MAX, 'AUTH_DB_POOL_MAX', {
      min: 1,
      defaultValue: 2,
    }),
  })
}
