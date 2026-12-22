const { flattenItems } = require('./collection.cjs');

// Only identifiers of saved requests belong on disk. A draft can contain
// incomplete JSON, local files or secrets and remains in the renderer.
function editorSession(state, workspaceId, input) {
  const write = input !== undefined;
  const source = write ? input : state.editorSessions?.find?.((item) => item?.workspaceId === workspaceId);
  if (!Array.isArray(source?.tabs) || source.tabs.length > 100) {
    if (write) throw new Error('Provide at most 100 saved tabs.');
    return null;
  }
  const available = new Map();
  for (const collection of state.collections) {
    if (collection.workspaceId !== workspaceId) continue;
    for (const { id } of flattenItems(collection.items)) {
      if (!available.has(id)) available.set(id, []);
      available.get(id).push(collection.id);
    }
  }
  const seen = new Set();
  const tabs = [];
  let activeIndex = 0;
  source.tabs.forEach((tab, index) => {
    const ids = typeof tab?.requestId === 'string' && available.get(tab.requestId);
    // A move can change the collection ID of a saved request.
    const collectionId = ids && (ids.includes(tab.collectionId) ? tab.collectionId : !write && ids.length === 1 && ids[0]);
    const key = collectionId && JSON.stringify([collectionId, tab.requestId]);
    if (!key || seen.has(key)) {
      if (write) throw new Error('Select unique saved requests in this workspace.');
      return;
    }
    seen.add(key);
    if (source.activeIndex === index) activeIndex = tabs.length;
    tabs.push({ collectionId, requestId: tab.requestId });
  });
  if (write && (!Number.isInteger(source.activeIndex) || source.activeIndex < 0 || source.activeIndex >= Math.max(1, tabs.length))) {
    throw new Error('Invalid active tab.');
  }
  return { workspaceId, tabs, activeIndex, layout: source.layout === 'stacked' ? 'stacked' : 'split' };
}

module.exports = { editorSession };
