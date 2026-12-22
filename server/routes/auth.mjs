import { Router } from 'express'
import { CredentialsInputError, logAuthDiagnostic } from '../auth/credentials.mjs'
import { createSession, revokeSession } from '../auth/sessions.mjs'
import {
  clearSessionCookie,
  extractSessionToken,
  setSessionCookie,
} from '../auth/session-cookie.mjs'
import { requireAuth } from '../middleware/require-auth.mjs'
import { loadRuntimeConfig } from '../config.mjs'

const invalidCredentialsResponse = {
  error: {
    code: 'INVALID_CREDENTIALS',
    message: 'Invalid login or password',
  },
}

export function createAuthRouter({
  create = createSession,
  revoke = revokeSession,
  requireAuth: authMiddleware = requireAuth,
  isEnabled = () => loadRuntimeConfig().authLoginEnabled,
  getRuntimeConfig = () => loadRuntimeConfig({ loadEnv: false }),
} = {}) {
  const router = Router()

  router.get('/session', (request, response, next) => {
    response.setHeader('Cache-Control', 'no-store')
    if (!isEnabled()) {
      response.status(404).json({
        error: {
          code: 'AUTH_SESSION_DISABLED',
          message: 'Not found',
        },
      })
      return
    }
    return authMiddleware(request, response, next)
  }, (request, response) => {
    response.status(200).json({
      status: 'authenticated',
      user: {
        id: request.auth.userId,
        email: request.auth.email,
        role: request.auth.role,
        trainerId: request.auth.trainerId,
      },
    })
  })

  router.post('/logout', async (request, response, next) => {
    response.setHeader('Cache-Control', 'no-store')
    if (!isEnabled()) {
      response.status(404).json({
        error: {
          code: 'AUTH_LOGOUT_DISABLED',
          message: 'Not found',
        },
      })
      return
    }

    const token = extractSessionToken(request.headers.cookie)
    try {
      if (token) await revoke(token)
      clearSessionCookie(response, getRuntimeConfig())
      response.status(200).json({ status: 'logged_out' })
    } catch (error) {
      logAuthDiagnostic('http-response', 'LOGOUT_INTERNAL_ERROR', error)
      next(error)
    }
  })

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

      const session = await create(body.login, body.password)
      if (!session) {
        response.status(401).json(invalidCredentialsResponse)
        return
      }

      try {
        setSessionCookie(response, session.sessionToken, session.expiresAt, getRuntimeConfig())
        response.status(200).json({
          status: 'authenticated',
          user: {
            id: session.userId,
            email: session.email,
            role: session.role,
            trainerId: session.trainerId,
          },
        })
      } catch (error) {
        try {
          await revoke(session.sessionToken)
        } catch (cleanupError) {
          logAuthDiagnostic('session-cleanup', 'LOGIN_SESSION_CLEANUP_FAILED', cleanupError)
        }
        throw error
      }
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
