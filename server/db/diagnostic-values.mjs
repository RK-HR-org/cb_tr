export function integerEquals(actual, expected) {
  if (actual === null || actual === undefined || expected === null || expected === undefined) {
    return actual === expected
  }

  try {
    return BigInt(actual) === BigInt(expected)
  } catch {
    return false
  }
}

export function safeDiagnosticValue(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return value
  }
  if (typeof value === 'string' && (/^\d+$/.test(value) || value === '' || value === 'admin' || value === 'trainer')) {
    return value
  }
  return '[redacted]'
}
