type Filter = { column: string; operator: string; value: unknown }
type Order = { column: string; ascending?: boolean; nullsFirst?: boolean }

export class HttpError extends Error {
  code: string
  status: number

  constructor(message: string, code = 'HTTP_REQUEST_FAILED', status = 0) {
    super(message)
    this.name = 'HttpError'
    this.code = code
    this.status = status
  }
}

async function request(body: Record<string, unknown>): Promise<any> {
  const response = await fetch('/api/data/query', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok || payload?.error) {
    throw new HttpError(
      payload?.error?.message || 'Request failed',
      payload?.error?.code,
      response.status,
    )
  }
  return payload
}

class QueryBuilder implements PromiseLike<any> {
  private readonly body: Record<string, unknown>

  constructor(table: string) {
    this.body = { kind: 'table', table, operation: 'select', filters: [], order: [] }
  }

  select(fields = '*', options: { count?: 'exact'; head?: boolean } = {}) {
    this.body.select = fields
    this.body.returning = this.body.operation !== 'select'
    this.body.countHead = options.count === 'exact' && options.head === true
    return this
  }

  insert(payload: unknown) {
    this.body.operation = 'insert'
    this.body.payload = payload
    return this
  }

  update(payload: unknown) {
    this.body.operation = 'update'
    this.body.payload = payload
    return this
  }

  upsert(payload: unknown) {
    this.body.operation = 'upsert'
    this.body.payload = payload
    return this
  }

  delete() {
    this.body.operation = 'delete'
    return this
  }

  eq(column: string, value: unknown) { return this.addFilter(column, 'eq', value) }
  neq(column: string, value: unknown) { return this.addFilter(column, 'neq', value) }
  gt(column: string, value: unknown) { return this.addFilter(column, 'gt', value) }
  gte(column: string, value: unknown) { return this.addFilter(column, 'gte', value) }
  lt(column: string, value: unknown) { return this.addFilter(column, 'lt', value) }
  lte(column: string, value: unknown) { return this.addFilter(column, 'lte', value) }
  in(column: string, value: unknown[]) { return this.addFilter(column, 'in', value) }
  is(column: string, value: unknown) { return this.addFilter(column, 'is', value) }

  or(expression: string) {
    const filters = expression.split(',').map((part) => {
      const [column, operator, raw] = part.split('.')
      return { column, operator, value: raw === 'true' ? true : raw === 'false' ? false : Number.isNaN(Number(raw)) ? raw : Number(raw) }
    })
    this.body.or = filters
    return this
  }

  order(column: string, options: { ascending?: boolean; nullsFirst?: boolean } = {}) {
    ;(this.body.order as Order[]).push({ column, ...options })
    return this
  }

  range(from: number, to: number) {
    this.body.rangeFrom = from
    this.body.rangeTo = to
    return this
  }

  single() { this.body.single = true; return this }
  maybeSingle() { this.body.single = true; return this }

  private addFilter(column: string, operator: string, value: unknown) {
    ;(this.body.filters as Filter[]).push({ column, operator, value })
    return this
  }

  then(onfulfilled?: ((value: any) => any) | null, onrejected?: ((reason: unknown) => any) | null): Promise<any> {
    return request(this.body).then(
      (payload) => ({ data: payload.data, error: null, count: payload.count }),
    ).then(onfulfilled, onrejected)
  }
}

class RpcBuilder implements PromiseLike<any> {
  private readonly body: Record<string, unknown>

  constructor(name: string, args: Record<string, unknown>) {
    this.body = { kind: 'rpc', function: name, args }
  }

  range(from: number, to: number) { this.body.rangeFrom = from; this.body.rangeTo = to; return this }

  then(onfulfilled?: ((value: any) => any) | null, onrejected?: ((reason: unknown) => any) | null): Promise<any> {
    return request(this.body).then((payload) => ({ data: payload.data, error: null })).then(onfulfilled, onrejected)
  }
}

export const api: any = {
  from(table: string) { return new QueryBuilder(table) },
  rpc(name: string, args: Record<string, unknown> = {}) { return new RpcBuilder(name, args) },
}

export const httpAuth = {
  ...api,
  auth: {
    async signInWithPassword({ email, password }: { email: string; password: string }) {
      try {
        const login = email.replace(/@cb-tr\.local$/i, '')
        const response = await apiRequest<{ user: { id: string; email: string; role: 'admin' | 'trainer'; trainerId: number | null } }>('/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ login, password }),
        })
        return { data: { user: { id: response.user.id, email: response.user.email, app_metadata: { role: response.user.role, ...(response.user.trainerId === null ? {} : { trainer_id: response.user.trainerId }) } } }, error: null }
      } catch (error) {
        return { data: { user: null }, error }
      }
    },
    async signOut() {
      await apiRequest('/auth/logout', { method: 'POST' })
      return { error: null }
    },
    async getSession() {
      try {
        const response = await apiRequest<{ user: { id: string; email: string; role: 'admin' | 'trainer'; trainerId: number | null } }>('/auth/session')
        return { data: { session: { user: { id: response.user.id, email: response.user.email, app_metadata: { role: response.user.role, ...(response.user.trainerId === null ? {} : { trainer_id: response.user.trainerId }) } } } }, error: null }
      } catch (error) {
        return { data: { session: null }, error }
      }
    },
    onAuthStateChange() {
      return { data: { subscription: { unsubscribe() {} } } }
    },
  },
  functions: {
    async invoke(name: string, { body }: { body: unknown }) {
      const path = name === 'manage-trainer-auth' ? '/admin/trainer-auth' : '/account'
      try {
        return { data: await apiRequest(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), error: null }
      } catch (error) {
        return { data: null, error }
      }
    },
  },
}

export async function apiRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`/api${path}`, { credentials: 'include', ...options })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new HttpError(
      body?.error?.message || 'Request failed',
      body?.error?.code,
      response.status,
    )
  }
  return body as T
}
