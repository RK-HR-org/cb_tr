import express from 'express'
import helmet from 'helmet'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { errorHandler, notFoundApi } from './middleware/error-handler.mjs'
import { createAuthRouter } from './routes/auth.mjs'
import { createDataRouter } from './routes/data.mjs'
import { healthRouter } from './routes/health.mjs'

export function createApp(authOptions = {}) {
  const app = express()
  const projectDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

  app.disable('x-powered-by')
  app.use(helmet())
  app.use((request, response, next) => {
    if (request.path.startsWith('/api/auth')) {
      response.setHeader('Cache-Control', 'no-store')
    }
    const runtime = authOptions.runtimeConfig
    if (
      runtime?.appOrigin &&
      request.path.startsWith('/api/') &&
      ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method) &&
      request.headers.origin &&
      request.headers.origin !== runtime.appOrigin
    ) {
      response.status(403).json({ error: { code: 'ORIGIN_NOT_ALLOWED', message: 'Origin is not allowed' } })
      return
    }
    next()
  })
  app.use('/api', healthRouter)
  app.use('/api/auth', createAuthRouter(authOptions))
  app.use(express.json({ limit: '100kb' }))
  app.use('/api/data', createDataRouter())
  app.use(express.static(path.join(projectDirectory, 'dist'), { index: false }))
  app.get(/^(?!\/api(?:\/|$)).*/, (_request, response, next) => {
    response.sendFile(path.join(projectDirectory, 'dist', 'index.html'), (error) => {
      if (error) next(error)
    })
  })
  app.use('/api', notFoundApi)
  app.use(errorHandler)

  return app
}
