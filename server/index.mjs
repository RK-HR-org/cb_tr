import { createServer } from 'node:http'
import { createApp } from './app.mjs'
import { loadRuntimeConfig } from './config.mjs'
import { closeAuthPool } from './db/auth-pool.mjs'
import { closePool } from './db/pool.mjs'

const runtimeConfig = loadRuntimeConfig()
const app = createApp({ runtimeConfig })
const server = createServer(app)

let shuttingDown = false

function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true

  server.close(async (error) => {
    if (error) {
      console.error(`Failed to stop API server after ${signal}`)
      process.exitCode = 1
    }

    const closeResults = await Promise.allSettled([
      closePool(),
      closeAuthPool(),
    ])
    if (closeResults.some((result) => result.status === 'rejected')) {
      console.error('Failed to close PostgreSQL pool')
      process.exitCode = 1
    }
    process.exit()
  })
}

process.once('SIGINT', () => shutdown('SIGINT'))
process.once('SIGTERM', () => shutdown('SIGTERM'))

server.on('error', (error) => {
  console.error('API server failed to start')
  console.error(error.message)
  process.exitCode = 1
})

server.listen(runtimeConfig.port, runtimeConfig.host, () => {
  console.log(`Planner API listening on http://${runtimeConfig.host}:${runtimeConfig.port}`)
})
