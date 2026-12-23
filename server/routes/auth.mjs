import express, { Router } from 'express'
import { CredentialsInputError, logAuthDiagnostic, normalizeLogin } from '../auth/credentials.mjs'
import { createSession, revokeSession } from '../auth/sessions.mjs'
import {
  clearSessionCookie,
  extractSessionToken,
  setSessionCookie,
} from '../auth/session-cookie.mjs'
import { requireAuth } from '../middleware/require-auth.mjs'
import { createLoginRateLimiter } from '../middleware/login-rate-limit.mjs'
import { loadRuntimeConfig } from '../config.mjs'

const invalidCredentialsResponse = {
  error: {
    code: 'INVALID_CREDENTIALS',
    message: 'Invalid login or password',
  },
}

export function createAuthRouter({
  runtimeConfig,
  create = createSession,
  revoke = revokeSession,
  requireAuth: authMiddleware = requireAuth,
  rateLimiter,
  isEnabled,
  getRuntimeConfig,
} = {}) {
  const router = Router()
  const resolvedRuntimeConfig = runtimeConfig || loadRuntimeConfig()
  const authEnabled = isEnabled || (() => resolvedRuntimeConfig.authLoginEnabled)
  const readRuntimeConfig = getRuntimeConfig || (() => resolvedRuntimeConfig)
  const loginLimiter = rateLimiter || createLoginRateLimiter(resolvedRuntimeConfig.authLoginRateLimit)

  router.use((request, _response, next) => {
    if (request.method !== 'POST' || request.path !== '/login' || !authEnabled()) {
      next()
      return
    }
    try {
      request.loginRateLimitReservation = loginLimiter.reserve(request.ip, null)
      next()
    } catch (error) {
      next(error)
    }
  })
  router.use(express.json({ limit: '100kb' }))
  router.use((error, request, _response, next) => {
    if (request.loginRateLimitReservation) {
      loginLimiter.complete(request.loginRateLimitReservation, 'error')
      request.loginRateLimitReservation = null
    }
    next(error)
  })

  router.get('/session', (request, response, next) => {
    response.setHeader('Cache-Control', 'no-store')
    if (!authEnabled()) {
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
      clearSessionCookie(response, readRuntimeConfig())
      response.status(200).json({ status: 'logged_out' })
    } catch (error) {
      logAuthDiagnostic('http-response', 'LOGOUT_INTERNAL_ERROR', error)
      next(error)
    }
  })

  router.post('/login', async (request, response, next) => {
    try {
      if (!authEnabled()) {
        response.status(404).json({
          error: {
            code: 'AUTH_LOGIN_DISABLED',
            message: 'Not found',
          },
        })
        return
      }

      const body = request.body
      const reservation = request.loginRateLimitReservation
      if (reservation) {
        loginLimiter.reserveLogin(
          reservation,
          typeof body?.login === 'string' ? normalizeLogin(body.login) : null,
        )
      }
      const finishAttempt = (outcome) => {
        if (!request.loginRateLimitReservation) return
        loginLimiter.complete(request.loginRateLimitReservation, outcome)
        request.loginRateLimitReservation = null
      }
      if (
        !body ||
        typeof body !== 'object' ||
        Array.isArray(body) ||
        typeof body.login !== 'string' ||
        typeof body.password !== 'string' ||
        !body.login.trim() ||
        !body.password
      ) {
        finishAttempt('release')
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
        finishAttempt('failure')
        response.status(401).json(invalidCredentialsResponse)
        return
      }
      finishAttempt('success')

      try {
        setSessionCookie(response, session.sessionToken, session.expiresAt, readRuntimeConfig())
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
      if (request.loginRateLimitReservation) {
        loginLimiter.complete(request.loginRateLimitReservation, 'error')
        request.loginRateLimitReservation = null
      }
      if (error instanceof CredentialsInputError) {
        response.status(400).json({
          error: {
            code: 'INVALID_REQUEST',
            message: 'Login and password are required',
          },
        })
        return
      }
      if (error?.rateLimit === true && error?.statusCode === 429) {
        next(error)
        return
      }
      logAuthDiagnostic('http-response', 'LOGIN_INTERNAL_ERROR', error)
      next(error)
    }
  })

  return router
}
