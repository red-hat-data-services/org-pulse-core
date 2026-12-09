/**
 * Resolve an Org Pulse federation view selector against registered manifests.
 *
 * Selectors use the `<module>::<view>` form, where `view` is the ID declared
 * in the module's `client.navItems`. This makes every installed sidebar view
 * selectable without a core-side registry of consumer modules.
 */
export function resolveFederationView(selector, manifests) {
  if (typeof selector !== 'string' || !Array.isArray(manifests)) return null

  const parts = selector.split('::')
  if (parts.length !== 2) return null

  const [moduleSlug, viewId] = parts
  if (!moduleSlug || !viewId) return null

  if (moduleSlug === 'core' && viewId === 'home') {
    return { moduleSlug, viewId }
  }

  const manifest = manifests.find(item => item.slug === moduleSlug)
  if (!manifest) return null

  const isKnownView = manifest.client?.navItems?.some(item => item.id === viewId)
  return isKnownView ? { moduleSlug, viewId } : null
}
