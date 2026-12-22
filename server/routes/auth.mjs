import { Router } from 'express'
import { CredentialsInputError, logAuthDiagnostic, verifyCredentials } from '../auth/credentials.mjs'
import { loadRuntimeConfig } from '../config.mjs'

const invalidCredentialsResponse = {
  error: {
    code: 'INVALID_CREDENTIALS',
    message: 'Invalid login or password',
  },
}

export function createAuthRouter({
  verify = verifyCredentials,
  isEnabled = () => loadRuntimeConfig().authLoginEnabled,
} = {}) {
  const router = Router()

  router.post('/login', async (request, response, next) => {
    try {
      if (!isEnabled()) {
        response.status(404).json({
          error: {
            code: 'AUTH_LOGIN_DISABLED',
            message: 'Not found',
          },
        })
        return
      }

      const body = request.body
      if (
        !body ||
        typeof body !== 'object' ||
        Array.isArray(body) ||
        typeof body.login !== 'string' ||
        typeof body.password !== 'string' ||
        !body.login.trim() ||
        !body.password
      ) {
        response.status(400).json({
          error: {
            code: 'INVALID_REQUEST',
            message: 'Login and password are required',
          },
        })
        return
      }

      const profile = await verify(body.login, body.password)
      if (!profile) {
        response.status(401).json(invalidCredentialsResponse)
        return
      }

      response.status(200).json({ status: 'credentials_verified' })
    } catch (error) {
      if (error instanceof CredentialsInputError) {
        response.status(400).json({
          error: {
            code: 'INVALID_REQUEST',
            message: 'Login and password are required',
          },
        })
        return
      }
      logAuthDiagnostic('http-response', 'LOGIN_INTERNAL_ERROR', error)
      next(error)
    }
  })

  return router
}
