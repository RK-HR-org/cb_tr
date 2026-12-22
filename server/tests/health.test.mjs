import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createApp } from '../app.mjs'

describe('Planner API health endpoints', () => {
  let server
  let baseUrl

  before(async () => {
    const app = createApp()
    server = app.listen(0, '127.0.0.1')
    await new Promise((resolve, reject) => {
      server.once('listening', resolve)
      server.once('error', reject)
    })
    const address = server.address()
    baseUrl = `http://127.0.0.1:${address.port}`
  })

  after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  })

  it('returns a healthy HTTP response', async () => {
    const response = await fetch(`${baseUrl}/api/health`)
    const body = await response.json()

    assert.equal(response.status, 200)
    assert.equal(body.status, 'ok')
    assert.equal(body.service, 'planner-api')
    assert.equal(response.headers.get('x-powered-by'), null)
  })

  it('returns JSON 404 for an unknown API route', async () => {
    const response = await fetch(`${baseUrl}/api/does-not-exist`)
    const body = await response.json()

    assert.equal(response.status, 404)
    assert.equal(body.error.code, 'NOT_FOUND')
    assert.equal(typeof body.error.message, 'string')
  })
})
