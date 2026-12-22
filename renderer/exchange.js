(function attachExchange(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PostgirlExchange = api;
})(globalThis, () => {
  'use strict';

  // Scope tags in earlier exports were namespaced by the producing client.
  // Use the same rule for drag-and-drop, CLI inputs and backup imports.
  function variableScope(document) {
    if (!document || typeof document !== 'object' || Array.isArray(document)) return undefined;
    if (Object.hasOwn(document, 'variableScope')) return document.variableScope;
    const key = Object.keys(document).find(name => /^_[a-z0-9]+_variable_scope$/i.test(name));
    return key ? document[key] : undefined;
  }

  return { variableScope };
});
