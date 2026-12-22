import { validateSession } from '../auth/sessions.mjs'
import { extractSessionToken } from '../auth/session-cookie.mjs'

const unauthorizedResponse = {
  error: {
    code: 'AUTH_REQUIRED',
    message: 'Authentication required',
  },
}

function setNoStore(response) {
  response.setHeader('Cache-Control', 'no-store')
}

function sendUnauthorized(response) {
  response.status(401).json(unauthorizedResponse)
}

export function createRequireAuth({ validate = validateSession } = {}) {
  return async function requireAuth(request, response, next) {
    setNoStore(response)

    const token = extractSessionToken(request.headers.cookie)
    if (!token) {
      sendUnauthorized(response)
      return
    }

    try {
      const session = await validate(token)
      if (!session) {
        sendUnauthorized(response)
        return
      }

      request.auth = {
        userId: session.userId,
        email: session.email,
        role: session.role,
        trainerId: session.trainerId,
        sessionId: session.sessionId,
        expiresAt: session.expiresAt,
      }
      next()
    } catch (error) {
      next(error)
    }
  }
}

export const requireAuth = createRequireAuth()
