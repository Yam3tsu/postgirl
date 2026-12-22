const test = require('node:test');
const assert = require('node:assert/strict');
const { getIntrospectionQuery, graphqlSync, parse, validate, buildSchema } = require('graphql');
const { importCollectionV21 } = require('../backend/collection.cjs');
const { fromGraphqlSchema } = require('../backend/graphql-schema.cjs');

const SDL = `
  enum State { ACTIVE ARCHIVED }
  input AddressInput { city: String! }
  input UserInput { name: String!, state: State!, labels: [String!]!, address: AddressInput }
  type Address { city: String! }
  type User { id: ID!, name: String!, address: Address, manager: User, state: State! }
  type Event { id: ID!, message: String! }
  type Query {
    user(id: ID!, filter: UserInput): User
    search(states: [State!]!): [User!]!
    legacyUser: User @deprecated(reason: "Use user")
  }
  type Mutation { createUser(input: UserInput!): User! }
  type Subscription { events(limit: Int): Event! }
`;

function operationsByFolder(collection) {
  return Object.fromEntries(collection.item.map((folder) => [folder.name, folder.item]));
}

function queryFor(item) {
  return item.request.body.graphql.query;
}

function validateGeneratedQueries(source, collection) {
  const schema = buildSchema(source);
  for (const folder of collection.item) {
    for (const item of folder.item) {
      const errors = validate(schema, parse(queryFor(item)));
      assert.deepEqual(errors, [], `Generated query for ${folder.name}/${item.name} must validate`);
    }
  }
}

test('GraphQL SDL converts to a valid Collection v2.1 with operation folders and variables', () => {
  const collection = fromGraphqlSchema(SDL);
  assert.equal(collection.info.name, 'Postgirl Collection (from GraphQL)');
  assert.match(collection.info.schema, /collection\/v2\.1\.0\/collection\.json$/);
  assert.deepEqual(collection.variable.map(({ key, value }) => [key, value]), [['url', '']]);

  const folders = operationsByFolder(collection);
  assert.deepEqual(Object.keys(folders), ['mutations', 'queries', 'subscriptions']);
  assert.deepEqual(folders.mutations.map((item) => item.name), ['createUser']);
  assert.deepEqual(folders.queries.map((item) => item.name), ['user', 'search']);
  assert.deepEqual(folders.subscriptions.map((item) => item.name), ['events']);

  const user = folders.queries[0];
  assert.equal(user.request.method, 'POST');
  assert.equal(user.request.url, '{{url}}');
  assert.equal(user.request.body.mode, 'graphql');
  assert.match(queryFor(user), /^query user \(\$id: ID!, \$filter: UserInput\)/);
  assert.deepEqual(JSON.parse(user.request.body.graphql.variables), {
    id: 0,
    filter: { name: '', state: '', labels: [''], address: { city: '' } }
  });
  validateGeneratedQueries(SDL, collection);

  const imported = importCollectionV21(collection);
  const importedFolders = operationsByFolder({ item: imported.items });
  assert.equal(importedFolders.queries[0].graphql.query, queryFor(user));
  assert.deepEqual(importedFolders.queries[0].graphql.variables, JSON.parse(user.request.body.graphql.variables));
});

test('GraphQL introspection JSON accepts direct and data-wrapped schema payloads', () => {
  const schema = buildSchema('type Query { hello(name: String): String! }');
  const response = graphqlSync({ schema, source: getIntrospectionQuery() });
  assert.equal(response.errors, undefined);
  const direct = fromGraphqlSchema(response.data);
  const wrapped = fromGraphqlSchema(JSON.stringify({ data: response.data }));
  assert.deepEqual(direct.item.map((folder) => [folder.name, folder.item.map((item) => item.name)]), [
    ['queries', ['hello']]
  ]);
  assert.equal(queryFor(wrapped.item[0].item[0]), queryFor(direct.item[0].item[0]));
  validateGeneratedQueries('type Query { hello(name: String): String! }', direct);
});

test('depth bounds nested selections and deprecated fields can be included explicitly', () => {
  const defaultCollection = fromGraphqlSchema(SDL);
  const defaultQuery = queryFor(operationsByFolder(defaultCollection).queries[0]);
  assert.match(defaultQuery, /\bname\b/);
  assert.doesNotMatch(defaultQuery, /legacyUser/);
  assert.doesNotMatch(defaultQuery, /address\s*\{/);

  const depthTwo = fromGraphqlSchema(SDL, { depth: 2 });
  const depthTwoQuery = queryFor(operationsByFolder(depthTwo).queries[0]);
  assert.match(depthTwoQuery, /address\s*\{/);
  assert.match(depthTwoQuery, /manager\s*\{\s*id\b/);

  const withDeprecated = fromGraphqlSchema(SDL, { includeDeprecatedFields: true });
  assert.deepEqual(operationsByFolder(withDeprecated).queries.map((item) => item.name), ['user', 'search', 'legacyUser']);
  validateGeneratedQueries(SDL, depthTwo);
  validateGeneratedQueries(SDL, withDeprecated);
});

test('recursive output and input types terminate with bounded valid selections and values', () => {
  const source = `
    input NodeInput { value: String, next: NodeInput }
    type Node { value: String, next: Node }
    type Query { node(input: NodeInput): Node }
  `;
  const collection = fromGraphqlSchema(source, { depth: 4 });
  const request = collection.item[0].item[0];
  const query = queryFor(request);
  assert.match(query, /next\s*\{\s*value\s*\}/);
  assert.deepEqual(JSON.parse(request.request.body.graphql.variables), { input: { value: '', next: '<Same as NodeInput>' } });
  assert.ok(query.length < 2_000);
  validateGeneratedQueries(source, collection);
});

test('unions generate inline fragments and enum/list defaults remain valid GraphQL inputs', () => {
  const source = `
    enum Kind { CAT DOG }
    type Cat { name: String! }
    type Dog { bark: Boolean! }
    union Pet = Cat | Dog
    type Query { pets(kind: Kind!, limit: Int!): [Pet!]! }
  `;
  const collection = fromGraphqlSchema(source);
  const request = collection.item[0].item[0];
  assert.match(queryFor(request), /\.\.\. on Cat/);
  assert.match(queryFor(request), /\.\.\. on Dog/);
  assert.deepEqual(JSON.parse(request.request.body.graphql.variables), { kind: '', limit: 0 });
  validateGeneratedQueries(source, collection);
});

test('optimizeConversion reduces nested input samples while query depth remains independently bounded', () => {
  const source = `
    input Level3 { value: String }
    input Level2 { next: Level3 }
    input Level1 { next: Level2 }
    type Query { result(input: Level1): String }
  `;
  const normal = fromGraphqlSchema(source);
  const optimized = fromGraphqlSchema(source, { optimizeConversion: true, depth: 2 });
  const normalValues = JSON.parse(normal.item[0].item[0].request.body.graphql.variables);
  const optimizedValues = JSON.parse(optimized.item[0].item[0].request.body.graphql.variables);
  assert.deepEqual(normalValues, { input: { next: { next: { value: '' } } } });
  assert.deepEqual(optimizedValues, { input: { next: { next: {} } } });
  assert.equal(optimized.item[0].item[0].request.body.graphql.query, normal.item[0].item[0].request.body.graphql.query);
});

test('invalid source, invalid schema roots, options, and over-limit inputs are rejected', () => {
  assert.throws(() => fromGraphqlSchema('type Query { broken: }'), /GraphQL SDL is invalid/);
  assert.throws(() => fromGraphqlSchema('{"hello":"world"}'), /introspection schema/);
  assert.throws(() => fromGraphqlSchema('type NotRoot { field: String }'), /GraphQL SDL is invalid|GraphQL schema is invalid/);
  assert.throws(() => fromGraphqlSchema(SDL, { depth: 0 }), /depth.*1 to 4/);
  assert.throws(() => fromGraphqlSchema(SDL, { depth: 5 }), /depth.*1 to 4/);
  assert.throws(() => fromGraphqlSchema(SDL, { includeDeprecatedFields: 'yes' }), /flags must be booleans/);
  assert.throws(() => fromGraphqlSchema(SDL, { optimizeConversion: 1 }), /flags must be booleans/);
  assert.throws(() => fromGraphqlSchema(' '.repeat(10 * 1024 * 1024 + 1)), /limited to 10 MiB/);
});
