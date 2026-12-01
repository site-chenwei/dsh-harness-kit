/**
 * Resolve the tool names visible to one execution step across DSH versions.
 *
 * 0.2.3-alpha.2 exposes `tools.definitions(scope, toolSet)`; 0.2.3-alpha.3
 * replaced that with `tools.getAll(scope)`. Keep both paths so the guard works
 * on either host without probing a missing method.
 *
 * @module dsh-harness-kit/tool-registry
 */

export function availableToolNames(tools, scope, toolSet) {
  let list
  if (typeof tools?.definitions === 'function') {
    list = tools.definitions(scope, toolSet)
  }
  if (!Array.isArray(list) && typeof tools?.getAll === 'function') {
    list = tools.getAll(scope)
  }
  if (!Array.isArray(list)) return null
  return new Set(list.map(tool => tool?.name).filter(name => typeof name === 'string'))
}
