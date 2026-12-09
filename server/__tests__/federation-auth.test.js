import { describe, expect, it } from 'vitest'
import crypto from 'crypto'

const { createFederationAuthenticator } = require('../federation-auth')

function encode(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

function createDelegation(privateKey, kid, claims) {
  const header = encode({ alg: 'EdDSA', typ: 'JWT', kid })
  const payload = encode(claims)
  const signature = crypto.sign(null, Buffer.from(`${header}.${payload}`), privateKey).toString('base64url')
  return `${header}.${payload}.${signature}`
}

async function invoke(middleware, headers, method = 'GET') {
  const req = { headers, method }
  let status = null
  let body = null
  const res = {
    status(code) {
      status = code
      return this
    },
    json(value) {
      body = value
      return this
    }
  }
  let nextCalled = false
  await middleware(req, res, () => { nextCalled = true })
  return { req, status, body, nextCalled }
}

describe('OrgPulse federation authentication', () => {
  const now = 1_800_000_000_000
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
  const jwk = publicKey.export({ format: 'jwk' })
  const claims = {
    iss: 'orgpulse',
    aud: 'team-tracker',
    sub: 'user@example.test',
    email: 'user@example.test',
    scope: ['dashboard:view'],
    exp: Math.floor(now / 1000) + 60
  }

  function middleware() {
    return createFederationAuthenticator({
      serviceToken: 'service-token',
      jwksUrl: 'https://orgpulse.example.test/federation/.well-known/jwks.json',
      audience: 'team-tracker',
      now: () => now,
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ keys: [{ ...jwk, kid: 'test-key', use: 'sig', alg: 'EdDSA' }] })
      })
    })
  }

  it('accepts a valid service credential and delegation', async () => {
    const delegation = createDelegation(privateKey, 'test-key', claims)
    const result = await invoke(middleware(), {
      authorization: 'Bearer service-token',
      'x-orgpulse-delegation': delegation
    })
    expect(result.nextCalled).toBe(true)
    expect(result.status).toBeNull()
    expect(result.req.authMethod).toBe('federation')
    expect(result.req.federationIdentity.sub).toBe('user@example.test')
  })

  it('rejects a delegation without the service credential', async () => {
    const delegation = createDelegation(privateKey, 'test-key', claims)
    const result = await invoke(middleware(), { 'x-orgpulse-delegation': delegation })
    expect(result.nextCalled).toBe(false)
    expect(result.status).toBe(401)
    expect(result.body.error).toBe('Invalid federation service credential')
  })

  it('rejects a delegation with the wrong audience', async () => {
    const delegation = createDelegation(privateKey, 'test-key', { ...claims, aud: 'other-service' })
    const result = await invoke(middleware(), {
      authorization: 'Bearer service-token',
      'x-orgpulse-delegation': delegation
    })
    expect(result.nextCalled).toBe(false)
    expect(result.status).toBe(401)
    expect(result.body.error).toBe('Invalid federation delegation')
  })

  it('accepts an audience array containing the configured audience', async () => {
    const delegation = createDelegation(privateKey, 'test-key', {
      ...claims,
      aud: ['other-service', 'team-tracker']
    })
    const result = await invoke(middleware(), {
      authorization: 'Bearer service-token',
      'x-orgpulse-delegation': delegation
    })
    expect(result.nextCalled).toBe(true)
  })

  it('rejects a delegation when no audience is configured', async () => {
    const federationMiddleware = createFederationAuthenticator({
      serviceToken: 'service-token',
      jwksUrl: 'https://orgpulse.example.test/federation/.well-known/jwks.json',
      now: () => now,
      fetchImpl: async () => ({ ok: true, json: async () => ({ keys: [] }) })
    })
    const result = await invoke(federationMiddleware, {
      authorization: 'Bearer service-token',
      'x-orgpulse-delegation': createDelegation(privateKey, 'test-key', { ...claims, aud: undefined })
    })
    expect(result.status).toBe(401)
  })

  it('rejects expired, wrong-issuer, and missing-view-scope delegations', async () => {
    for (const invalidClaims of [
      { ...claims, exp: Math.floor(now / 1000) },
      { ...claims, nbf: Math.floor(now / 1000) + 60 },
      { ...claims, iss: 'other-issuer' },
      { ...claims, scope: ['roster:read'] }
    ]) {
      const result = await invoke(middleware(), {
        authorization: 'Bearer service-token',
        'x-orgpulse-delegation': createDelegation(privateKey, 'test-key', invalidClaims)
      })
      expect(result.nextCalled).toBe(false)
      expect(result.status).toBe(401)
    }
  })

  it('rejects a tampered delegation and one signed by an unknown key', async () => {
    const validDelegation = createDelegation(privateKey, 'test-key', claims)
    const [header, , signature] = validDelegation.split('.')
    const tampered = `${header}.${encode({ ...claims, sub: 'attacker@example.test' })}.${signature}`
    const { privateKey: otherPrivateKey } = crypto.generateKeyPairSync('ed25519')
    const unknownKey = createDelegation(otherPrivateKey, 'test-key', claims)

    for (const delegation of [tampered, unknownKey]) {
      const result = await invoke(middleware(), {
        authorization: 'Bearer service-token',
        'x-orgpulse-delegation': delegation
      })
      expect(result.nextCalled).toBe(false)
      expect(result.status).toBe(401)
    }
  })

  it('passes requests without a delegation through to browser authentication', async () => {
    const result = await invoke(middleware(), {})
    expect(result.nextCalled).toBe(true)
    expect(result.req.federationIdentity).toBeUndefined()
  })

  it('rejects unavailable JWKS keys', async () => {
    const federationMiddleware = createFederationAuthenticator({
      serviceToken: 'service-token',
      jwksUrl: 'https://orgpulse.example.test/federation/.well-known/jwks.json',
      audience: 'team-tracker',
      now: () => now,
      fetchImpl: async () => ({ ok: false, status: 503 })
    })
    const result = await invoke(federationMiddleware, {
      authorization: 'Bearer service-token',
      'x-orgpulse-delegation': createDelegation(privateKey, 'test-key', claims)
    })
    expect(result.status).toBe(401)
  })

  it('rejects a delegation whose signing key is absent from JWKS', async () => {
    const federationMiddleware = createFederationAuthenticator({
      serviceToken: 'service-token',
      jwksUrl: 'https://orgpulse.example.test/federation/.well-known/jwks.json',
      audience: 'team-tracker',
      now: () => now,
      fetchImpl: async () => ({ ok: true, json: async () => ({ keys: [] }) })
    })
    const result = await invoke(federationMiddleware, {
      authorization: 'Bearer service-token',
      'x-orgpulse-delegation': createDelegation(privateKey, 'test-key', claims)
    })
    expect(result.status).toBe(401)
  })

  it('rejects mutation requests after validating a delegation', async () => {
    const federationMiddleware = middleware()
    const result = await invoke(federationMiddleware, {
      authorization: 'Bearer service-token',
      'x-orgpulse-delegation': createDelegation(privateKey, 'test-key', claims)
    })
    expect(result.nextCalled).toBe(true)

    const postResult = await invoke(
      federationMiddleware,
      {
        authorization: 'Bearer service-token',
        'x-orgpulse-delegation': createDelegation(privateKey, 'test-key', claims)
      },
      'POST'
    )
    expect(postResult.status).toBe(403)
  })
})
