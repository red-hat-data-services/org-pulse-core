import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import express from 'express'
import http from 'http'

const registerRoutes = require('../../server/routes/ipa-registry')
const ipa = require('../../../../shared/server/roster-sync/ipa-client')
const baseDn = 'ou=people,dc=example,dc=com'
const rootDn = `uid=leader,${baseDn}`
const reportDn = `uid=outside-pillar,${baseDn}`
const servers = []

function ldapEntry(dn, attrs) {
  return {
    objectName: { toString: () => dn },
    attributes: Object.entries(attrs).map(([type, value]) => ({ type, values: Array.isArray(value) ? value : [value] }))
  }
}

function fakeLdap({ failReportSearch = false } = {}) {
  const root = ldapEntry(rootDn, { uid: 'leader', cn: 'Leader', title: 'Director', memberOf: ['group'] })
  const report = ldapEntry(reportDn, { uid: 'outside-pillar', cn: 'Outside Pillar', title: 'Engineer', manager: rootDn })
  const client = {
    search: vi.fn((base, options, cb) => {
      expect(base).toBe(baseDn)
      const result = new EventEmitter()
      cb(null, result)
      queueMicrotask(() => {
        if (options.filter === '(uid=leader)') {
          result.emit('searchEntry', root)
        } else if (options.filter === `(manager=${rootDn})`) {
          result.emit('searchEntry', report)
          if (failReportSearch) {
            result.emit('end', { status: 4 })
            return
          }
        } else if (options.filter !== `(manager=${reportDn})`) {
          result.emit('error', new Error('Unexpected LDAP filter'))
          return
        }
        result.emit('end', { status: 0 })
      })
    }),
    unbind: vi.fn(cb => cb()),
    destroy: vi.fn()
  }
  const bindClient = vi.fn(async () => {})
  vi.spyOn(ipa, 'createIpaClient').mockReturnValue({
    createConnection: () => ({ client, config: { baseDn, bindDn: 'bind', bindPassword: 'password' } }),
    bindClient
  })
  return { client, bindClient }
}

async function startApp() {
  const app = express()
  const router = express.Router()
  const registry = { people: { leader: { uid: 'leader' } } }
  const storage = {
    readFromStorage: vi.fn(async key => key === 'team-data/registry.json' ? registry : null),
    writeToStorage: vi.fn(async () => {})
  }
  const previousMode = process.env.DEMO_MODE
  process.env.DEMO_MODE = 'false'
  try {
    registerRoutes(router, {
      storage,
      secrets: { IPA_BIND_DN: 'bind', IPA_BIND_PASSWORD: 'password' },
      requireAdmin: (req, res, next) => next(),
      requireScope: () => (req, res, next) => next()
    })
  } finally {
    if (previousMode === undefined) delete process.env.DEMO_MODE
    else process.env.DEMO_MODE = previousMode
  }
  app.use('/api/modules/team-tracker', router)
  const server = http.createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  return { url: `http://127.0.0.1:${server.address().port}/api/modules/team-tracker/ldap/reporting-tree?rootUid=leader`, storage, registry }
}

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(servers.splice(0).map(server => new Promise(resolve => server.close(resolve))))
})

describe('LDAP reporting tree HTTP traversal', () => {
  it('returns a complete live tree including a report outside the registry without mutating it', async () => {
    const ldap = fakeLdap()
    const { url, storage, registry } = await startApp()
    const response = await fetch(url)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      rootUid: 'leader',
      total: 2,
      people: [
        { uid: 'leader', name: 'Leader', title: 'Director', managerUid: null, hasMemberOf: true },
        { uid: 'outside-pillar', name: 'Outside Pillar', title: 'Engineer', managerUid: 'leader', hasMemberOf: false }
      ]
    })
    expect(ldap.bindClient).toHaveBeenCalledOnce()
    expect(ldap.client.search).toHaveBeenCalledTimes(3)
    expect(ldap.client.unbind).toHaveBeenCalledOnce()
    expect(registry).toEqual({ people: { leader: { uid: 'leader' } } })
    expect(storage.writeToStorage).not.toHaveBeenCalled()
  })

  it('returns no partial roster if an LDAP search is incomplete', async () => {
    const ldap = fakeLdap({ failReportSearch: true })
    const { url, storage } = await startApp()
    const response = await fetch(url)
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'LDAP reporting tree request failed', code: 'LDAP_TRAVERSAL_FAILED' })
    expect(ldap.client.unbind).toHaveBeenCalledOnce()
    expect(storage.writeToStorage).not.toHaveBeenCalled()
  })
})
