import express from 'express'
import helmet from 'helmet'
import { errorHandler, notFoundApi } from './middleware/error-handler.mjs'
import { createAuthRouter } from './routes/auth.mjs'
import { healthRouter } from './routes/health.mjs'

export function createApp(authOptions = {}) {
  const app = express()

  app.disable('x-powered-by')
  app.use(helmet())
  app.use((request, response, next) => {
    if (request.path.startsWith('/api/auth')) {
      response.setHeader('Cache-Control', 'no-store')
    }
    next()
  })
  app.use(express.json({ limit: '100kb' }))

  app.use('/api', healthRouter)
  app.use('/api/auth', createAuthRouter(authOptions))
  app.use('/api', notFoundApi)
  app.use(errorHandler)

  return app
}
