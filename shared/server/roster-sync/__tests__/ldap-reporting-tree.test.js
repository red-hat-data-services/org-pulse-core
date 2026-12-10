import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'

const { createIpaClient, readReportingTree } = require('../ipa-client')

const base = 'ou=people,dc=example,dc=com'
const rootDn = 'cn=Boss\\, Person,ou=people,dc=example,dc=com'
const childDn = 'uid=child,ou=people,dc=example,dc=com'
const otherDn = 'uid=other,ou=people,dc=example,dc=com'

function person(dn, attrs) {
  return {
    objectName: { toString: () => dn },
    attributes: Object.entries(attrs).map(([type, value]) => ({ type, values: Array.isArray(value) ? value : [value] }))
  }
}

const boss = () => person(rootDn, { uid: 'boss', cn: 'Boss Person', title: 'VP', memberOf: ['group'], manager: 'uid=senior,dc=example,dc=com' })
const child = () => person(childDn, { uid: 'child', cn: 'Child Person', title: 'Collaborative Partner', manager: rootDn })
const grandchild = () => person(otherDn, { uid: 'other', cn: 'Other Person', manager: childDn, memberOf: ['group'] })

function mockClient(steps) {
  let i = 0
  return {
    search: vi.fn((_base, opts, cb) => {
      const step = steps[i++]
      if (!step) throw new Error('Unexpected LDAP search')
      const events = new EventEmitter()
      cb(null, events)
      queueMicrotask(() => {
        for (const entry of step.entries || []) events.emit('searchEntry', entry)
        if (step.reference) events.emit('searchReference', {})
        if (step.error) events.emit('error', step.error)
        else events.emit('end', { status: step.status ?? 0 })
      })
      if (step.check) step.check(opts)
    })
  }
}

describe('readReportingTree', () => {
  it('walks actual manager DNs and includes accounts regardless of title or group membership', async () => {
    const client = mockClient([
      { entries: [boss()] },
      { entries: [child()], check: opts => expect(opts.filter).toBe('(manager=cn=Boss\\5c, Person,ou=people,dc=example,dc=com)') },
      { entries: [grandchild()] },
      { entries: [] }
    ])
    expect(await readReportingTree(client, base, 'boss')).toEqual([
      { uid: 'boss', name: 'Boss Person', title: 'VP', managerUid: 'senior', hasMemberOf: true },
      { uid: 'child', name: 'Child Person', title: 'Collaborative Partner', managerUid: 'boss', hasMemberOf: false },
      { uid: 'other', name: 'Other Person', title: '', managerUid: 'child', hasMemberOf: true }
    ])
    expect(client.search).toHaveBeenCalledTimes(4)
  })

  it('rejects a missing or ambiguous root', async () => {
    await expect(readReportingTree(mockClient([{ entries: [] }]), base, 'boss')).rejects.toMatchObject({ code: 'LDAP_ROOT_NOT_FOUND' })
    await expect(readReportingTree(mockClient([{ entries: [boss(), boss()] }]), base, 'boss')).rejects.toThrow(/ambiguous/)
  })

  it.each(['UID=Senior,dc=example,dc=com', 'CN=Boss+uId=Senior,dc=example,dc=com'])(
    'extracts the root manager UID from an LDAP DN regardless of attribute name casing',
    async manager => {
      const root = person(rootDn, { uid: 'boss', cn: 'Boss Person', manager })
      const client = mockClient([{ entries: [root] }, { entries: [] }])
      expect((await readReportingTree(client, base, 'boss'))[0].managerUid).toBe('Senior')
    }
  )

  it.each([
    ['LDAP errors', { error: Object.assign(new Error('size limit'), { name: 'SizeLimitExceededError' }) }],
    ['nonzero final status', { status: 4 }],
    ['referrals', { reference: true }]
  ])('rejects partial results when a search returns %s', async (_label, failure) => {
    const client = mockClient([{ entries: [boss()] }, { entries: [child()], ...failure }])
    await expect(readReportingTree(client, base, 'boss')).rejects.toThrow()
  })

  it('rejects missing UIDs and inconsistent manager references', async () => {
    const missing = person(childDn, { cn: 'Person', manager: rootDn })
    await expect(readReportingTree(mockClient([{ entries: [boss()] }, { entries: [missing] }]), base, 'boss')).rejects.toThrow(/missing uid/)
    const wrongManager = person(childDn, { uid: 'child', manager: otherDn })
    await expect(readReportingTree(mockClient([{ entries: [boss()] }, { entries: [wrongManager] }]), base, 'boss')).rejects.toThrow(/inconsistent manager/)
  })

  it('rejects repeated UIDs and cyclic reporting graphs', async () => {
    const cyclic = person(rootDn, { uid: 'boss', cn: 'Boss', manager: childDn })
    const client = mockClient([{ entries: [boss()] }, { entries: [child()] }, { entries: [cyclic] }])
    await expect(readReportingTree(client, base, 'boss')).rejects.toThrow(/cycle or duplicate/)
  })

  it('fails rather than truncating when the node bound is exceeded', async () => {
    const client = mockClient([{ entries: [boss()] }, { entries: [child()] }])
    await expect(readReportingTree(client, base, 'boss', { maxNodes: 1 })).rejects.toThrow(/size limit/)
  })

  it('does not begin a search after cancellation', async () => {
    const controller = new AbortController()
    controller.abort()
    const client = mockClient([])
    await expect(readReportingTree(client, base, 'boss', { signal: controller.signal })).rejects.toMatchObject({ code: 'LDAP_ABORTED' })
    expect(client.search).not.toHaveBeenCalled()
  })

  it('stops waiting when cancellation occurs during a search', async () => {
    const controller = new AbortController()
    const client = { search: vi.fn((_base, _opts, cb) => cb(null, new EventEmitter())) }
    const pending = readReportingTree(client, base, 'boss', { signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'LDAP_ABORTED' })
    expect(client.search).toHaveBeenCalledTimes(1)
  })
})

describe('LDAP factory configuration', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('uses deployment LDAP settings without importing environment credentials', () => {
    vi.stubEnv('IPA_HOST', 'ldaps://ldap.example.com')
    vi.stubEnv('IPA_BASE_DN', 'ou=custom,dc=example,dc=com')
    vi.stubEnv('IPA_CA_CERT_PATH', '/tmp/custom-ca.pem')
    vi.stubEnv('IPA_BIND_DN', 'secret-env-dn')
    vi.stubEnv('IPA_BIND_PASSWORD', 'secret-env-password')
    expect(createIpaClient({}).getConfig()).toEqual({
      host: 'ldaps://ldap.example.com',
      baseDn: 'ou=custom,dc=example,dc=com',
      caCertPath: '/tmp/custom-ca.pem',
      bindDn: '',
      bindPassword: ''
    })
    expect(createIpaClient({ host: 'ldaps://other.example.com', baseDn: 'dc=other', caCertPath: '/tmp/other.pem' }).getConfig())
      .toMatchObject({ host: 'ldaps://other.example.com', baseDn: 'dc=other', caCertPath: '/tmp/other.pem' })
  })
})
