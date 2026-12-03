import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

describe('getApiBase', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    window.history.replaceState(null, '', '/')
  })

  it('defaults to /api when VITE_API_ENDPOINT is unset', async () => {
    vi.stubEnv('VITE_API_ENDPOINT', undefined)
    const { getApiBase } = await import('../services/api.js')
    expect(getApiBase()).toBe('/api')
  })

  it('uses the signed federation frame route for API requests', async () => {
    vi.stubEnv('VITE_API_ENDPOINT', undefined)
    window.history.replaceState(null, '', '/federation/f/85/frame-token/')
    const { getApiBase } = await import('../services/api.js')
    expect(getApiBase()).toBe('/federation/f/85/frame-token/api')
  })

  it('appends /api for bare origin URLs', async () => {
    vi.stubEnv('VITE_API_ENDPOINT', 'http://localhost:3001')
    const { getApiBase } = await import('../services/api.js')
    expect(getApiBase()).toBe('http://localhost:3001/api')
  })

  it('does not double-append when path already includes /api', async () => {
    vi.stubEnv('VITE_API_ENDPOINT', 'http://localhost:3001/api')
    const { getApiBase } = await import('../services/api.js')
    expect(getApiBase()).toBe('http://localhost:3001/api')
  })
})
