import { generateKeyPairSync } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const githubApp = require('../github-app-token')
const { buildModuleContext } = require('../module-context')
const { SecretRegistry } = require('../secret-registry')
const platformSecrets = require('../platform-secrets')
const teamTracker = require('../../../modules/team-tracker/module.json')
const { inferUsernames } = require('../roster-sync/username-inference')

const exchangeUrl = 'https://api.github.com/app/installations/42/access_tokens'
const validationUrl = 'https://api.github.com/installation/repositories?per_page=1'
const membersUrl = 'https://api.github.com/orgs/test-org/members?per_page=100&page=1'
const pat = 'ghp_' + 'x'.repeat(36)
const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs1', format: 'pem' })

function configureApp() {
  vi.stubEnv('GITHUB_APP_ID', '17')
  vi.stubEnv('GITHUB_APP_INSTALLATION_ID', '42')
  vi.stubEnv('GITHUB_APP_PRIVATE_KEY', privateKey)
}

function installation(token) {
  return { token, expires_at: new Date(Date.now() + 3600000).toISOString() }
}

function contexts() {
  const secretRegistry = new SecretRegistry(platformSecrets)
  secretRegistry.registerModuleSecrets(teamTracker.slug, teamTracker.secrets)
  // Old manifests cannot reintroduce this name as an environment secret.
  secretRegistry.registerModuleSecrets('other', { module: [{ key: 'GITHUB_TOKEN' }] })
  secretRegistry.resolve()
  const context = buildModuleContext({ secretRegistry }, teamTracker.slug)
  const other = buildModuleContext({ secretRegistry }, 'other')
  expect(other.secrets.GITHUB_TOKEN === undefined).toBe(true)
  expect(other.resolveSecret('GITHUB_TOKEN') === undefined).toBe(true)
  expect(context.resolveSecret('GITHUB_TOKEN') === undefined).toBe(true)
  expect(JSON.stringify(secretRegistry.getStatus()).includes('GITHUB_TOKEN')).toBe(false)
  return { context, other, secretRegistry }
}

describe('GitHub App module credentials', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    for (const key of ['GITHUB_TOKEN', 'GITHUB_APP_ID', 'GITHUB_APP_INSTALLATION_ID',
      'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_PRIVATE_KEY_FILE']) vi.stubEnv(key, undefined)
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    githubApp.shutdown()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it.each([false, true])('uses the live token before and after rotation (legacy key present = %s)', async withPat => {
    if (withPat) vi.stubEnv('GITHUB_TOKEN', pat)
    configureApp()
    const { context, other, secretRegistry } = contexts()
    expect(Object.isFrozen(context.secrets)).toBe(true)
    expect(context.secrets.GITHUB_TOKEN === null).toBe(true)

    let generation = 0
    fetch.mockImplementation(async url => {
      if (url === exchangeUrl) return { ok: true, json: async () => installation('installation-' + ++generation) }
      return { ok: true, json: async () => [] }
    })
    await githubApp.init()

    for (const expectedGeneration of [1, 2]) {
      if (expectedGeneration === 2) await vi.advanceTimersByTimeAsync(50 * 60 * 1000)
      expect(secretRegistry.getStatus().platform.github.authenticationAvailable).toBe(true)
      const expectedToken = 'installation-' + expectedGeneration
      expect(context.secrets.GITHUB_TOKEN === expectedToken).toBe(true)
      expect(other.secrets.GITHUB_TOKEN === undefined).toBe(true)
      expect(other.resolveSecret('GITHUB_TOKEN') === undefined).toBe(true)
      expect((await githubApp.validate()).valid).toBe(true)
      await inferUsernames({ orgs: {} }, { githubOrg: 'test-org' }, { githubToken: context.secrets.GITHUB_TOKEN })
      const [exchange, validation, members] = fetch.mock.calls.slice(-3)
      expect(exchange[0]).toBe(exchangeUrl)
      expect(exchange[1].headers.Authorization.startsWith('Bearer eyJ')).toBe(true)
      expect(validation[0]).toBe(validationUrl)
      expect(validation[1].headers.Authorization === 'Bearer ' + expectedToken).toBe(true)
      expect(members[0]).toBe(membersUrl)
      expect(members[1].headers.Authorization === 'token ' + expectedToken).toBe(true)
    }
  })

  it.each(['absent configuration', 'missing key', 'failed exchange', 'empty token', 'expired token'])(
    'reports authentication unavailable with %s despite a legacy key', async scenario => {
      vi.stubEnv('GITHUB_TOKEN', pat)
      if (scenario !== 'absent configuration') configureApp()
      if (scenario === 'missing key') vi.stubEnv('GITHUB_APP_PRIVATE_KEY', undefined)
      const { context, secretRegistry } = contexts()
      const token = installation(scenario === 'empty token' ? '' : 'installation')
      if (scenario === 'expired token') token.expires_at = new Date(Date.now() - 1).toISOString()
      fetch.mockResolvedValue({ ok: scenario !== 'failed exchange', status: 401, json: async () => token })
      await githubApp.init()
      expect(secretRegistry.getStatus().platform.github.authenticationAvailable).toBe(false)
      expect(context.secrets.GITHUB_TOKEN === null).toBe(true)
      expect(context.resolveSecret('GITHUB_TOKEN') === undefined).toBe(true)
      expect((await githubApp.validate()).valid).toBe(false)
      await inferUsernames({ orgs: {} }, { githubOrg: 'test-org' }, { githubToken: context.secrets.GITHUB_TOKEN })
      expect(fetch.mock.calls.map(([url]) => url)).toEqual(
        ['absent configuration', 'missing key'].includes(scenario) ? [] : [exchangeUrl])
      expect(fetch.mock.calls.some(([, options]) => options.headers.Authorization.includes(pat))).toBe(false)
    })

  it('withdraws a rejected installation token from existing contexts', async () => {
    configureApp()
    vi.stubEnv('GITHUB_TOKEN', pat)
    const { context, secretRegistry } = contexts()
    fetch.mockResolvedValueOnce({ ok: true, json: async () => installation('revoked') })
      .mockResolvedValueOnce({ ok: false, status: 401 })
    await githubApp.init()
    expect((await githubApp.validate()).valid).toBe(false)
    expect(context.secrets.GITHUB_TOKEN === null).toBe(true)
    expect(secretRegistry.getStatus().platform.github.authenticationAvailable).toBe(false)
    expect(fetch.mock.calls[1][1].headers.Authorization === 'Bearer revoked').toBe(true)
  })

  it('stops serving an expired token after refresh fails and recovers on the next refresh', async () => {
    configureApp()
    const { context } = contexts()
    fetch.mockResolvedValueOnce({ ok: true, json: async () => installation('first') })
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: true, json: async () => installation('next') })
    await githubApp.init()
    await vi.advanceTimersByTimeAsync(50 * 60 * 1000)
    expect(context.secrets.GITHUB_TOKEN === 'first').toBe(true)
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    expect(context.secrets.GITHUB_TOKEN === null).toBe(true)
    expect((await githubApp.validate()).valid).toBe(false)
    await vi.advanceTimersByTimeAsync(40 * 60 * 1000)
    expect(context.secrets.GITHUB_TOKEN === 'next').toBe(true)
  })
})
