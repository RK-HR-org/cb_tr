import { normalizeLogin } from '../auth/credentials.mjs'

const MAX_LOGIN_KEY_LENGTH = 128

export class LoginRateLimitError extends Error {
  constructor(retryAfterSeconds = 1) {
    super('Login rate limit exceeded')
    this.name = 'LoginRateLimitError'
    this.statusCode = 429
    this.rateLimit = true
    this.retryAfterSeconds = Math.max(1, Math.ceil(retryAfterSeconds))
  }
}

function normalizeLoginKey(login) {
  if (typeof login !== 'string') return null
  const normalized = normalizeLogin(login)
  if (!normalized || normalized.length > MAX_LOGIN_KEY_LENGTH) return null
  return normalized
}

export class LoginRateLimiter {
  constructor({
    ipMaxRequests = 50,
    loginMaxFailures = 5,
    windowMs = 15 * 60 * 1000,
    maxEntries = 10000,
    now = () => Date.now(),
  } = {}) {
    this.ipMaxRequests = ipMaxRequests
    this.loginMaxFailures = loginMaxFailures
    this.windowMs = windowMs
    this.maxEntries = maxEntries
    this.now = now
    this.ipEntries = new Map()
    this.loginEntries = new Map()
    this.loginEntryObjects = new Set()
  }

  pruneExpired(now = this.now()) {
    for (const [key, entry] of this.ipEntries) {
      if (entry.expiresAt <= now) this.ipEntries.delete(key)
    }
    for (const [key, entry] of this.loginEntries) {
      if (entry.expiresAt <= now && entry.inFlight === 0) {
        this.loginEntries.delete(key)
        this.loginEntryObjects.delete(entry)
      }
    }
    for (const entry of this.loginEntryObjects) {
      if (entry.expiresAt <= now && entry.inFlight === 0) {
        if (this.loginEntries.get(entry.key) === entry) this.loginEntries.delete(entry.key)
        this.loginEntryObjects.delete(entry)
      }
    }
  }

  getStorageEntryCount() {
    return this.ipEntries.size + this.loginEntryObjects.size
  }

  retryAfter(entry, now) {
    return Math.max(1, Math.ceil((entry?.expiresAt - now) / 1000))
  }

  reserve(ip, login) {
    const now = this.now()
    this.pruneExpired(now)
    const ipKey = typeof ip === 'string' && ip ? ip : 'unknown'
    const loginKey = normalizeLoginKey(login)
    const ipEntry = this.ipEntries.get(ipKey)

    if (ipEntry && ipEntry.count >= this.ipMaxRequests) {
      throw new LoginRateLimitError(this.retryAfter(ipEntry, now))
    }
    if (!ipEntry && this.getStorageEntryCount() >= this.maxEntries) {
      throw new LoginRateLimitError(Math.ceil(this.windowMs / 1000))
    }
    const nextIpEntry = ipEntry || { count: 0, expiresAt: now + this.windowMs }
    nextIpEntry.count += 1
    this.ipEntries.set(ipKey, nextIpEntry)

    const reservation = { ipKey, loginKey: null, loginEntry: null, completed: false }
    if (loginKey) this.reserveLogin(reservation, loginKey)
    return reservation
  }

  reserveLogin(reservation, login) {
    if (!reservation || reservation.loginKey) return reservation
    const now = this.now()
    this.pruneExpired(now)
    const loginKey = normalizeLoginKey(login)
    if (!loginKey) return reservation

    let loginEntry = this.loginEntries.get(loginKey)
    if (loginEntry && loginEntry.expiresAt <= now) {
      if (loginEntry.inFlight === 0) {
        this.loginEntries.delete(loginKey)
        this.loginEntryObjects.delete(loginEntry)
      }
      loginEntry = null
    }
    if (loginEntry && loginEntry.failures + loginEntry.inFlight >= this.loginMaxFailures) {
      throw new LoginRateLimitError(this.retryAfter(loginEntry, now))
    }
    if (!loginEntry && this.getStorageEntryCount() >= this.maxEntries) {
      throw new LoginRateLimitError(Math.ceil(this.windowMs / 1000))
    }

    const nextLoginEntry = loginEntry || {
      key: loginKey,
      failures: 0,
      inFlight: 0,
      expiresAt: now + this.windowMs,
    }
    nextLoginEntry.inFlight += 1
    this.loginEntries.set(loginKey, nextLoginEntry)
    this.loginEntryObjects.add(nextLoginEntry)
    reservation.loginKey = loginKey
    reservation.loginEntry = nextLoginEntry
    return reservation
  }

  complete(reservation, outcome) {
    if (!reservation?.loginKey || reservation.completed) return
    reservation.completed = true
    const entry = reservation.loginEntry
    if (!entry) return

    entry.inFlight = Math.max(0, entry.inFlight - 1)
    if (outcome === 'failure' && this.now() < entry.expiresAt) entry.failures += 1
    if (outcome === 'success') entry.failures = 0

    if (entry.inFlight === 0 && (entry.expiresAt <= this.now() || entry.failures === 0)) {
      if (this.loginEntries.get(reservation.loginKey) === entry) {
        this.loginEntries.delete(reservation.loginKey)
      }
      this.loginEntryObjects.delete(entry)
    }
  }

  getEntryCounts() {
    this.pruneExpired()
    return {
      ip: this.ipEntries.size,
      login: this.loginEntryObjects.size,
    }
  }
}

export function createLoginRateLimiter(options) {
  return new LoginRateLimiter(options)
}
