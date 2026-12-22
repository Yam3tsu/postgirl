const assert = require('node:assert/strict');
const test = require('node:test');
const { flattenItems } = require('../backend/collection.cjs');
const { fromOpenApi, openApiMediaTypes } = require('../backend/openapi.cjs');

test('OpenAPI importer groups by tags and resolves basic servers, paths, params and examples', () => {
  const collection = fromOpenApi({
    openapi: '3.0.3', info: { title: 'Directory' }, servers: [{ url: 'https://api.test/v2/' }],
    paths: {
      '/users/{userId}': {
        parameters: [{ name: 'verbose', in: 'query' }],
        get: { operationId: 'getUser', summary: 'Get user', tags: ['Users'], parameters: [{ name: 'X-Trace', in: 'header' }] },
        post: { operationId: 'createUser', requestBody: { content: { 'application/json': { schema: { example: { name: 'Ada' } } } } } }
      }
    }
  });
  assert.equal(collection.name, 'Directory');
  assert.equal(collection.items[0].name, 'Users');
  const requests = flattenItems(collection.items);
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].url, 'https://api.test/v2/users/{{userId}}?verbose={{verbose}}');
  assert.equal(requests[0].headers['X-Trace'], '{{X-Trace}}');
  assert.deepEqual(JSON.parse(requests[1].body), { name: 'Ada' });
  const swagger = fromOpenApi({ swagger: '2.0', host: 'legacy.test', basePath: '/v1', schemes: ['http'], info: { title: 'Legacy' }, paths: { '/ping': { get: {} } } });
  assert.equal(flattenItems(swagger.items)[0].url, 'http://legacy.test/v1/ping');
  assert.throws(() => fromOpenApi({ paths: {} }), /OpenAPI\/Swagger/);
});

test('OpenAPI importer accepts YAML documents and rejects malformed YAML', () => {
  const source = `openapi: 3.0.3
info:
  title: YAML service
  version: 1.0.0
servers:
  - url: https://yaml.example/v1
paths:
  /users/{id}:
    get:
      summary: Fetch user
      tags: [Users]
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
`;
  const collection = fromOpenApi(source);
  assert.equal(collection.name, 'YAML service');
  assert.equal(flattenItems(collection.items)[0].url, 'https://yaml.example/v1/users/{{id}}');
  assert.equal(flattenItems(collection.items)[0].name, 'Fetch user');
  assert.throws(() => fromOpenApi('openapi: [unclosed'), /not valid JSON or YAML/);
});

test('OpenAPI reports available request media types and honors a supported preferred type', () => {
  const spec = {
    openapi: '3.0.3', info: { title: 'Media types' },
    components: { requestBodies: { Upload: { content: {
      'application/octet-stream': { schema: { type: 'string', example: 'binary data' } },
      'text/plain': { schema: { type: 'string', example: 'plain data' } }
    } } } },
    paths: {
      '/upload': { post: { requestBody: { $ref: '#/components/requestBodies/Upload' } } },
      '/json': { post: { requestBody: { content: {
        'text/plain': { schema: { type: 'string', example: 'fallback text' } },
        'application/json': { schema: { type: 'object', example: { ok: true } } }
      } } } }
    }
  };
  assert.deepEqual(openApiMediaTypes(spec), ['application/json', 'application/octet-stream', 'text/plain']);
  const imported = fromOpenApi(spec, { preferredContentType: 'text/plain' });
  const requests = flattenItems(imported.items);
  assert.deepEqual(requests.map((request) => request.headers['content-type']), ['text/plain', 'text/plain']);
  assert.deepEqual(requests.map((request) => request.body), ['plain data', 'fallback text']);
  const fallback = fromOpenApi(spec, { preferredContentType: 'image/png' });
  assert.deepEqual(flattenItems(fallback.items).map((request) => request.headers['content-type']), ['application/octet-stream', 'application/json']);
});

test('OpenAPI resolves local refs, maps supported security schemes, and never fetches external refs', () => {
  const collection = fromOpenApi({
    openapi: '3.0.3', info: { title: 'Referenced API' }, servers: [{ url: 'https://ref.test/v1' }],
    security: [{ Bearer: [] }],
    components: {
      parameters: {
        Filter: { name: 'filter', in: 'query', schema: { type: 'string' } },
        Trace: { name: 'X-Trace', in: 'header', schema: { type: 'string' } }
      },
      schemas: { Payload: { type: 'object', example: { id: 17 } } },
      requestBodies: { Payload: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Payload' } } } } },
      securitySchemes: {
        Bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        ClientKey: { type: 'apiKey', in: 'header', name: 'X-Client-Key' }
      }
    },
    paths: {
      '/items/{itemId}': {
        parameters: [{ $ref: '#/components/parameters/Filter' }],
        get: { summary: 'Get item', parameters: [{ $ref: '#/components/parameters/Trace' }] },
        post: { summary: 'Create item', security: [{ ClientKey: [] }], requestBody: { $ref: '#/components/requestBodies/Payload' } }
      }
    }
  });
  const requests = flattenItems(collection.items);
  assert.equal(requests[0].url, 'https://ref.test/v1/items/{{itemId}}?filter={{filter}}');
  assert.equal(requests[0].headers['X-Trace'], '{{X-Trace}}');
  assert.equal(requests[0].auth.type, 'bearer');
  assert.equal(requests[1].headers['content-type'], 'application/json');
  assert.equal(requests[1].auth.type, 'apikey');
  assert.deepEqual(JSON.parse(requests[1].body), { id: 17 });
  const oauth = fromOpenApi({
    openapi: '3.0.3', info: { title: 'OAuth API' }, security: [{ OAuth: ['items:read'] }],
    components: {
      securitySchemes: {
        OAuth: {
          type: 'oauth2',
          flows: { clientCredentials: { tokenUrl: 'https://auth.test/token', scopes: { 'items:read': 'Read items', 'items:write': 'Write items' } } }
        }
      }
    },
    paths: { '/items': { get: {} } }
  });
  const oauthRequest = flattenItems(oauth.items)[0];
  assert.equal(oauthRequest.auth.type, 'oauth2');
  assert.equal(oauthRequest.auth.values.find((item) => item.key === 'tokenUrl').value, 'https://auth.test/token');
  assert.equal(oauthRequest.auth.values.find((item) => item.key === 'scope').value, 'items:read');
  const swagger = fromOpenApi({
    swagger: '2.0', host: 'swagger.test', securityDefinitions: { Basic: { type: 'basic' } }, security: [{ Basic: [] }], paths: { '/basic': { get: {} } }
  });
  assert.equal(flattenItems(swagger.items)[0].auth.type, 'basic');
  const codeFlow = fromOpenApi({
    swagger: '2.0', host: 'swagger.test',
    securityDefinitions: { OAuth: { type: 'oauth2', flow: 'accessCode', authorizationUrl: 'https://auth.test/authorize', tokenUrl: 'https://auth.test/token', scopes: {} } },
    security: [{ OAuth: ['read'] }], paths: { '/oauth': { get: {} } }
  });
  assert.equal(flattenItems(codeFlow.items)[0].auth.type, 'oauth2code');
  assert.throws(() => fromOpenApi({ openapi: '3.0.3', info: { title: 'Missing auth' }, security: [{ Missing: [] }], paths: { '/x': { get: {} } } }), /is not defined/);
  assert.throws(() => fromOpenApi({ openapi: '3.0.3', info: { title: 'Unsupported auth' }, components: { securitySchemes: { Digest: { type: 'http', scheme: 'digest' } } }, security: [{ Digest: [] }], paths: { '/x': { get: {} } } }), /is not supported/);
  const alternative = fromOpenApi({
    openapi: '3.0.3', info: { title: 'Alternative security' },
    components: { securitySchemes: { Digest: { type: 'http', scheme: 'digest' }, Bearer: { type: 'http', scheme: 'bearer' } } },
    security: [{ Digest: [] }, { Bearer: [] }], paths: { '/x': { get: {} } }
  });
  assert.equal(flattenItems(alternative.items)[0].auth.type, 'bearer');
  assert.throws(() => fromOpenApi({
    openapi: '3.0.3', info: { title: 'Combined security' },
    components: { securitySchemes: { Bearer: { type: 'http', scheme: 'bearer' }, ClientKey: { type: 'apiKey', in: 'header', name: 'X-Key' } } },
    security: [{ Bearer: [], ClientKey: [] }], paths: { '/x': { get: {} } }
  }), /combine multiple schemes/);
  assert.throws(() => fromOpenApi({ openapi: '3.0.3', info: { title: 'No network' }, paths: { '/x': { $ref: 'https://remote.test/openapi.json#/paths/~1x' } } }), /not fetched/);
  assert.throws(() => fromOpenApi({ openapi: '3.0.3', info: { title: 'Cycle' }, components: { parameters: { a: { $ref: '#/components/parameters/b' }, b: { $ref: '#/components/parameters/a' } } }, paths: { '/x': { parameters: [{ $ref: '#/components/parameters/a' }], get: {} } } }), /Circular or excessively deep/);
});

test('OpenAPI resolves nested refs and percent-encoded JSON Pointer segments across reusable path items and examples', () => {
  const collection = fromOpenApi({
    openapi: '3.1.0', info: { title: 'Nested references' },
    components: {
      pathItems: {
        'Shared/Path': {
          parameters: [{ $ref: '#/components/parameters/Trace%2FHeader' }],
          post: {
            summary: 'Create from referenced path item',
            requestBody: { $ref: '#/components/requestBodies/JsonPayload' },
            responses: { 201: { $ref: '#/components/responses/Created' } }
          }
        }
      },
      parameters: { 'Trace/Header': { name: 'X-Trace', in: 'header', schema: { type: 'string' } } },
      requestBodies: {
        JsonPayload: {
          content: { 'application/json': { examples: { success: { $ref: '#/components/examples/Success%2FResponse' } } } }
        }
      },
      examples: { 'Success/Response': { value: { ok: true, id: 9 } } },
      responses: { Created: { description: 'Created' } }
    },
    paths: { '/created': { $ref: '#/components/pathItems/Shared%2FPath' } }
  });
  const [request] = flattenItems(collection.items);
  assert.equal(request.method, 'POST');
  assert.equal(request.url, '{{baseUrl}}/created');
  assert.equal(request.headers['X-Trace'], '{{X-Trace}}');
  assert.deepEqual(JSON.parse(request.body), { ok: true, id: 9 });

  const cyclicOperation = {};
  cyclicOperation.loop = cyclicOperation;
  assert.throws(() => fromOpenApi({
    openapi: '3.1.0', info: { title: 'Object cycle' }, paths: { '/cycle': { get: cyclicOperation } }
  }), /cyclic object graph/);

  const recursiveModel = {
    type: 'object', properties: { child: { $ref: '#/components/schemas/Node' } }
  };
  const recursive = fromOpenApi({
    openapi: '3.1.0', info: { title: 'Recursive model' },
    components: { schemas: { Node: recursiveModel } },
    paths: { '/nodes': { post: { requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Node' } } } } } } }
  });
  assert.deepEqual(JSON.parse(flattenItems(recursive.items)[0].body), {});

  let deepValue = true;
  for (let index = 0; index < 70; index++) deepValue = { child: deepValue };
  assert.throws(() => fromOpenApi({
    openapi: '3.1.0', info: { title: 'Too deep' }, paths: { '/deep': { get: { extension: deepValue } } }
  }), /resolution limit/);

  const refChain = Object.fromEntries(Array.from({ length: 35 }, (_, index) => [
    `S${index}`, { $ref: `#/components/schemas/S${index + 1}` }
  ]).concat([['S35', { type: 'string' }]]));
  assert.throws(() => fromOpenApi({
    openapi: '3.1.0', info: { title: 'Long ref chain' }, components: { schemas: refChain },
    paths: { '/long': { post: { requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/S0' } } } } } } }
  }), /excessively deep/);

  assert.throws(() => fromOpenApi({
    openapi: '3.1.0', info: { title: 'Bad pointer' },
    paths: { '/bad-pointer': { get: { parameters: [{ $ref: '#/components/parameters/Bad%ZZ' }] } } }
  }), /Invalid OpenAPI JSON pointer/);
});

test('OpenAPI generates bounded JSON request examples from composed schemas and prefers JSON media types', () => {
  const collection = fromOpenApi({
    openapi: '3.1.0', info: { title: 'Generated examples' },
    components: {
      schemas: {
        Base: { type: 'object', properties: { id: { type: 'integer' }, readOnly: { type: 'string', readOnly: true } } },
        Payload: {
          allOf: [
            { $ref: '#/components/schemas/Base' },
            { type: 'object', properties: {
              name: { type: 'string', default: 'Ada' },
              enabled: { type: 'boolean' },
              role: { enum: ['reader', 'writer'] },
              nullable: { oneOf: [{ enum: [null] }, { type: 'string', default: 'fallback' }] },
              tags: { type: 'array', items: { type: 'string', enum: ['first', 'second'] } }
            } }
          ]
        }
      }
    },
    paths: {
      '/generated': {
        post: {
          requestBody: { content: {
            'text/plain': { schema: { type: 'string', example: 'plain body' } },
            'application/json': { schema: { $ref: '#/components/schemas/Payload' } }
          } }
        }
      }
    }
  });
  const [request] = flattenItems(collection.items);
  assert.equal(request.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(request.body), {
    id: 0, name: 'Ada', enabled: false, role: 'reader', nullable: null, tags: ['first']
  });
});
