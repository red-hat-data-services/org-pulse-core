import { describe, expect, it } from 'vitest'
import { resolveFederationView } from '../federation-view'

const manifests = [{
  slug: 'team-tracker',
  client: {
    navItems: [{ id: 'people' }, { id: 'org-dashboard' }],
    federationViews: [
      { id: 'people::teamdirectory', viewId: 'home' },
      { id: 'dashboard::organization', viewId: 'org-dashboard' }
    ]
  }
}]

describe('resolveFederationView', () => {
  it('resolves a declarative content-only federation selector', () => {
    expect(resolveFederationView('team-tracker::people::teamdirectory', manifests))
      .toEqual({ moduleSlug: 'team-tracker', viewId: 'home' })
  })

  it('supports legacy module and route selectors', () => {
    expect(resolveFederationView('team-tracker::people', manifests))
      .toEqual({ moduleSlug: 'team-tracker', viewId: 'people' })
  })

  it('rejects unknown and malformed selectors', () => {
    expect(resolveFederationView('team-tracker::people::unknown', manifests)).toBeNull()
    expect(resolveFederationView('team-tracker::people::teamdirectory::extra', manifests)).toBeNull()
  })
})
