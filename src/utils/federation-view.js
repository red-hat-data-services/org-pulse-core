/**
 * Resolve an Org Pulse federation view selector against registered manifests.
 *
 * Selectors use either the legacy `<module>::<view>` form or the declarative
 * `<module>::<group>::<view>` form. The latter lets modules expose a stable
 * embed selector without coupling Org Pulse to their internal route IDs.
 */
export function resolveFederationView(selector, manifests) {
  if (typeof selector !== 'string' || !Array.isArray(manifests)) return null

  const parts = selector.split('::')
  if (parts.length !== 2 && parts.length !== 3) return null

  const [moduleSlug, viewGroup, viewName] = parts
  if (!moduleSlug || !viewGroup || (parts.length === 3 && !viewName)) return null

  const manifest = manifests.find(item => item.slug === moduleSlug)
  if (!manifest) return null

  if (parts.length === 2) {
    const isKnownView = manifest.client?.navItems?.some(item => item.id === viewGroup)
    return isKnownView ? { moduleSlug, viewId: viewGroup } : null
  }

  const federationView = manifest.client?.federationViews?.find(
    item => item.id === `${viewGroup}::${viewName}`
  )
  if (!federationView?.viewId) return null

  return { moduleSlug, viewId: federationView.viewId }
}
