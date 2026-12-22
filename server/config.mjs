import path from 'node:path'
import { fileURLToPath } from 'node:url'
import dotenv from 'dotenv'

const serverDirectory = path.dirname(fileURLToPath(import.meta.url))
const projectDirectory = path.resolve(serverDirectory, '..')

dotenv.config({
  path: path.join(projectDirectory, '.env.server'),
  quiet: true,
})

const DEFAULT_PORT = 3001
const DEFAULT_HOST = '127.0.0.1'

function parsePort(value) {
  if (value === undefined || value === '') return DEFAULT_PORT

  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535')
  }

  return port
}

export const config = Object.freeze({
  port: parsePort(process.env.PORT),
  host: process.env.HOST || DEFAULT_HOST,
  nodeEnv: process.env.NODE_ENV || 'development',
})
