import express from 'express'
import helmet from 'helmet'
import { errorHandler, notFoundApi } from './middleware/error-handler.mjs'
import { healthRouter } from './routes/health.mjs'

export function createApp() {
  const app = express()

  app.disable('x-powered-by')
  app.use(helmet())
  app.use(express.json({ limit: '100kb' }))

  app.use('/api', healthRouter)
  app.use('/api', notFoundApi)
  app.use(errorHandler)

  return app
}
