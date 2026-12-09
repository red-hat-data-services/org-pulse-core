import { describe, expect, it } from 'vitest'
import { resolveFederationView } from '../federation-view'

const manifests = [{
  slug: 'team-tracker',
  client: {
    navItems: [{ id: 'home' }, { id: 'people' }, { id: 'org-dashboard' }]
  }
}]

describe('resolveFederationView', () => {
  it('resolves a module sidebar route selector', () => {
    expect(resolveFederationView('team-tracker::people', manifests))
      .toEqual({ moduleSlug: 'team-tracker', viewId: 'people' })
  })

  it('resolves the core home sidebar entry', () => {
    expect(resolveFederationView('core::home', manifests))
      .toEqual({ moduleSlug: 'core', viewId: 'home' })
  })

  it('rejects unknown and malformed selectors', () => {
    expect(resolveFederationView('team-tracker::unknown', manifests)).toBeNull()
    expect(resolveFederationView('team-tracker::people::detail', manifests)).toBeNull()
  })
})
