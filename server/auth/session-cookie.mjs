const COOKIE_NAME = 'planner_session'
const SESSION_TOKEN_PATTERN = /^[0-9a-f]{64}$/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1'])

function isLocalDevelopment(runtimeConfig = {}) {
  return runtimeConfig.nodeEnv === 'development' && LOOPBACK_HOSTS.has(runtimeConfig.host)
}

function secureCookie(runtimeConfig = {}) {
  if (runtimeConfig.nodeEnv === 'production') return true
  return !isLocalDevelopment(runtimeConfig)
}

function validateSessionCookieInput(token, expiresAt) {
  if (typeof token !== 'string' || !SESSION_TOKEN_PATTERN.test(token)) {
    throw new Error('Invalid session cookie token')
  }
  if (!(expiresAt instanceof Date) || Number.isNaN(expiresAt.getTime())) {
    throw new Error('Invalid session cookie expiration')
  }
}

function serializeCookie(token, expiresAt, runtimeConfig) {
  validateSessionCookieInput(token, expiresAt)
  const maxAge = Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000))
  const attributes = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    `Max-Age=${maxAge}`,
    `Expires=${expiresAt.toUTCString()}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
  ]
  if (secureCookie(runtimeConfig)) attributes.push('Secure')
  return attributes.join('; ')
}

export function setSessionCookie(response, token, expiresAt, runtimeConfig) {
  response.setHeader('Set-Cookie', serializeCookie(token, expiresAt, runtimeConfig))
}

export function clearSessionCookie(response, runtimeConfig = {}) {
  const attributes = [
    `${COOKIE_NAME}=`,
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
  ]
  if (secureCookie(runtimeConfig)) attributes.push('Secure')
  response.setHeader('Set-Cookie', attributes.join('; '))
}

export { COOKIE_NAME }
