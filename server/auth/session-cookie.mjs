const COOKIE_NAME = 'planner_session'
const SESSION_TOKEN_PATTERN = /^[0-9a-f]{64}$/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1'])

export function isSessionToken(value) {
  return typeof value === 'string' && SESSION_TOKEN_PATTERN.test(value)
}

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

export function extractSessionToken(cookieHeader) {
  if (typeof cookieHeader !== 'string' || !cookieHeader) return null

  let token = null
  let tokenCount = 0

  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=')
    if (separator < 0) continue

    const name = part.slice(0, separator).trim()
    if (name !== COOKIE_NAME) continue

    tokenCount += 1
    if (tokenCount > 1) return null

    const encodedValue = part.slice(separator + 1).trim()
    if (!encodedValue) return null

    let decodedValue
    try {
      decodedValue = decodeURIComponent(encodedValue)
    } catch {
      return null
    }

    if (!isSessionToken(decodedValue)) return null
    token = decodedValue
  }

  return tokenCount === 1 ? token : null
}

export { COOKIE_NAME }
