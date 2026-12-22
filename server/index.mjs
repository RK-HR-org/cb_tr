import { createServer } from 'node:http'
import { createApp } from './app.mjs'
import { config } from './config.mjs'
import { closePool } from './db/pool.mjs'

const app = createApp()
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

    try {
      await closePool()
    } catch {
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

server.listen(config.port, config.host, () => {
  console.log(`Planner API listening on http://${config.host}:${config.port}`)
})
