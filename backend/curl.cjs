const { id, now } = require('./store.cjs');
const { parseCurlRequest, tokenizeCurl } = require('../renderer/curl.js');

function parseCurl(source) {
  const { request, warnings } = parseCurlRequest(source);
  const item = { ...request, id: id(), updatedAt: now() };
  const collection = { id: id(), name: 'Imported cURL', items: [item], createdAt: now(), updatedAt: now() };
  return { collection, warnings };
}

module.exports = { parseCurl, tokenizeCurl };
