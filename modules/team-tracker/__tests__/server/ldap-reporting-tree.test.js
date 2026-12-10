import { afterEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import http from 'http'

const registerRoutes = require('../../server/routes/ipa-registry')
const ipa = require('../../../../shared/server/roster-sync/ipa-client')
const path = '/api/modules/team-tracker/ldap/reporting-tree'
const people = [
  { uid: 'leader', name: 'Leader', title: 'Director', managerUid: null, hasMemberOf: true },
  { uid: 'outside-pillar', name: 'Outside Pillar', title: 'Engineer', managerUid: 'leader', hasMemberOf: true }
]
const runningServers = []

async function createApp({ allowed = true, credentials = true, demo = false } = {}) {
  const previousDemoMode = process.env.DEMO_MODE
  process.env.DEMO_MODE = demo ? 'true' : 'false'
  const app = express()
  const router = express.Router()
  const storage = {
    readFromStorage: vi.fn(async () => null),
    writeToStorage: vi.fn(async () => {})
  }
  const scopeChecks = []
  registerRoutes(router, {
    storage,
    secrets: credentials ? { IPA_BIND_DN: 'bind', IPA_BIND_PASSWORD: 'sensitive-password' } : {},
    requireAdmin: (req, res, next) => next(),
    requireScope: scope => {
      scopeChecks.push(scope)
      return (req, res, next) => allowed ? next() : res.status(403).json({ error: 'Forbidden' })
    }
  })
  if (previousDemoMode === undefined) delete process.env.DEMO_MODE
  else process.env.DEMO_MODE = previousDemoMode
  app.use('/api/modules/team-tracker', router)
  const server = http.createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  runningServers.push(server)
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, storage, scopeChecks }
}

function mockLdap(traverse = vi.fn(async () => people)) {
  const client = { unbind: vi.fn(cb => cb?.()), destroy: vi.fn() }
  const bindClient = vi.fn(async () => {})
  const factory = vi.spyOn(ipa, 'createIpaClient').mockReturnValue({
    createConnection: vi.fn(() => ({ client, config: { baseDn: 'dc=example,dc=com', bindDn: 'bind', bindPassword: 'sensitive-password' } })),
    bindClient
  })
  vi.spyOn(ipa, 'readReportingTree').mockImplementation(traverse)
  return { client, factory, traverse, bindClient }
}

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(runningServers.splice(0).map(server => new Promise(resolve => server.close(resolve))))
})

describe('LDAP reporting tree route', () => {
  it('requires roster:read before accessing LDAP', async () => {
    const ldap = mockLdap()
    const app = await createApp({ allowed: false })
    const response = await fetch(`${app.baseUrl}${path}?rootUid=leader`)
    expect(response.status).toBe(403)
    expect(app.scopeChecks).toContain('roster:read')
    expect(ldap.factory).not.toHaveBeenCalled()
    expect(app.storage.writeToStorage).not.toHaveBeenCalled()
  })

  it('rejects missing, malformed and repeated root UIDs before LDAP access', async () => {
    const ldap = mockLdap()
    const app = await createApp()
    for (const query of ['', '?rootUid=', '?rootUid=*)(uid=*)', '?rootUid=leader&rootUid=other']) {
      const response = await fetch(`${app.baseUrl}${path}${query}`)
      expect(response.status).toBe(400)
    }
    expect(ldap.factory).not.toHaveBeenCalled()
    expect(app.storage.writeToStorage).not.toHaveBeenCalled()
  })

  it('returns a fresh complete directory tree without changing storage', async () => {
    const ldap = mockLdap()
    const app = await createApp()
    const response = await fetch(`${app.baseUrl}${path}?rootUid=leader`)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('no-store')
    const body = await response.json()
    expect(body).toMatchObject({ rootUid: 'leader', total: 2, people })
    expect(Number.isNaN(Date.parse(body.startedAt))).toBe(false)
    expect(Number.isNaN(Date.parse(body.completedAt))).toBe(false)
    expect(Date.parse(body.completedAt)).toBeGreaterThanOrEqual(Date.parse(body.startedAt))
    expect(ldap.traverse).toHaveBeenCalledOnce()
    expect(ldap.traverse).toHaveBeenCalledWith(ldap.client, 'dc=example,dc=com', 'leader', expect.objectContaining({ maxNodes: 3000, signal: expect.any(AbortSignal) }))
    expect(ldap.client.unbind).toHaveBeenCalledOnce()
    expect(app.storage.writeToStorage).not.toHaveBeenCalled()
  })

  it('fails without partial results and does not disclose LDAP errors', async () => {
    const ldap = mockLdap(vi.fn(async () => { throw new Error('sensitive-password') }))
    const app = await createApp()
    const response = await fetch(`${app.baseUrl}${path}?rootUid=leader`)
    expect(response.status).toBeGreaterThanOrEqual(500)
    const body = await response.text()
    expect(body).not.toContain('sensitive-password')
    expect(body).not.toContain('people')
    expect(ldap.client.unbind).toHaveBeenCalledOnce()
    expect(app.storage.writeToStorage).not.toHaveBeenCalled()
  })

  it('reports unavailable LDAP in demo mode or without credentials', async () => {
    const ldap = mockLdap()
    for (const options of [{ demo: true }, { credentials: false }]) {
      const app = await createApp(options)
      const response = await fetch(`${app.baseUrl}${path}?rootUid=leader`)
      expect(response.status).toBe(503)
      expect(app.storage.writeToStorage).not.toHaveBeenCalled()
    }
    expect(ldap.factory).not.toHaveBeenCalled()
  })

  it('returns 404 if the root is absent in LDAP', async () => {
    const missing = Object.assign(new Error('not found'), { code: 'LDAP_ROOT_NOT_FOUND' })
    const ldap = mockLdap(vi.fn(async () => { throw missing }))
    const app = await createApp()
    const response = await fetch(`${app.baseUrl}${path}?rootUid=missing`)
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ code: 'LDAP_ROOT_NOT_FOUND' })
    expect(ldap.client.unbind).toHaveBeenCalledOnce()
  })

  it('rejects overlapping traversals and allows a later request', async () => {
    let finish
    let started
    const inFlight = new Promise(resolve => { started = resolve })
    const traverse = vi.fn()
      .mockImplementationOnce(() => { started(); return new Promise(resolve => { finish = resolve }) })
      .mockResolvedValue(people)
    mockLdap(traverse)
    const app = await createApp()
    const first = fetch(`${app.baseUrl}${path}?rootUid=leader`)
    await inFlight
    try {
      const second = await fetch(`${app.baseUrl}${path}?rootUid=leader`)
      expect([429, 503]).toContain(second.status)
      expect(traverse).toHaveBeenCalledOnce()
    } finally {
      finish(people)
      await first
    }
    const third = await fetch(`${app.baseUrl}${path}?rootUid=leader`)
    expect(third.status).toBe(200)
    expect(traverse).toHaveBeenCalledTimes(2)
  })

  it('cancels a disconnected client and frees the traversal slot', async () => {
    let started
    let cancelled
    const inFlight = new Promise(resolve => { started = resolve })
    const aborted = new Promise(resolve => { cancelled = resolve })
    const traverse = vi.fn()
      .mockImplementationOnce((client, baseDn, uid, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => { cancelled(); reject(new Error('aborted')) }, { once: true })
        started()
      }))
      .mockResolvedValue(people)
    const ldap = mockLdap(traverse)
    const app = await createApp()
    const request = http.get(`${app.baseUrl}${path}?rootUid=leader`)
    request.on('error', () => {})
    await inFlight
    request.destroy()
    await aborted
    expect(ldap.client.destroy).toHaveBeenCalledOnce()
    const next = await fetch(`${app.baseUrl}${path}?rootUid=leader`)
    expect(next.status).toBe(200)
    expect(traverse).toHaveBeenCalledTimes(2)
  })

  it('returns 504, closes LDAP and frees the slot when the traversal times out', async () => {
    let expire
    let started
    const inFlight = new Promise(resolve => { started = resolve })
    const realSetTimeout = globalThis.setTimeout
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, delay, ...args) => {
      if (delay === 105000) {
        expire = () => fn(...args)
        // Keep a real timer handle so the route can clear it normally. Only
        // its deadline is controlled; HTTP and the event loop use real timers.
        return realSetTimeout(() => {}, delay)
      }
      return realSetTimeout(fn, delay, ...args)
    })
    const traverse = vi.fn()
      .mockImplementationOnce((client, baseDn, uid, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        started()
      }))
      .mockResolvedValue(people)
    const ldap = mockLdap(traverse)
    const app = await createApp()
    const pending = fetch(`${app.baseUrl}${path}?rootUid=leader`)
    await inFlight
    expect(expire).toBeTypeOf('function')
    expire()
    const response = await pending
    expect(response.status).toBe(504)
    expect(await response.json()).toMatchObject({ code: 'LDAP_TIMEOUT' })
    expect(ldap.client.destroy).toHaveBeenCalledOnce()
    expect(ldap.client.unbind).not.toHaveBeenCalled()
    const next = await fetch(`${app.baseUrl}${path}?rootUid=leader`)
    expect(next.status).toBe(200)
    expect(traverse).toHaveBeenCalledTimes(2)
  })

  it('does not start a traversal if the client disconnects during bind', async () => {
    let started
    let finishBind
    const binding = new Promise(resolve => { started = resolve })
    const ldap = mockLdap()
    ldap.bindClient.mockImplementationOnce(() => { started(); return new Promise(resolve => { finishBind = resolve }) })
    const app = await createApp()
    const request = http.get(`${app.baseUrl}${path}?rootUid=leader`)
    request.on('error', () => {})
    await binding
    request.destroy()
    await vi.waitFor(() => expect(ldap.client.destroy).toHaveBeenCalledOnce())
    finishBind()
    await vi.waitFor(() => expect(ldap.traverse).not.toHaveBeenCalled())
    const next = await fetch(`${app.baseUrl}${path}?rootUid=leader`)
    expect(next.status).toBe(200)
    expect(ldap.traverse).toHaveBeenCalledOnce()
  })
})
