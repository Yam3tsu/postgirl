'use strict';

const {
  buildASTSchema,
  buildClientSchema,
  getNamedType,
  isCompositeType,
  isEnumType,
  isInputObjectType,
  isListType,
  isNonNullType,
  isUnionType,
  parse,
  validateSchema
} = require('graphql');
const { id } = require('./store.cjs');

const COLLECTION_NAME = 'Postgirl Collection (from GraphQL)';
const { COLLECTION_SCHEMA } = require('./collection.cjs');
const MAX_SCHEMA_BYTES = 10 * 1024 * 1024;
const MAX_SCHEMA_TOKENS = 100_000;
const MAX_ROOT_OPERATIONS = 5_000;
const MAX_GENERATED_FIELDS = 50_000;

function encodedSize(source) {
  if (typeof source === 'string') return Buffer.byteLength(source, 'utf8');
  try {
    const serialized = JSON.stringify(source);
    if (typeof serialized !== 'string') throw new Error('GraphQL schema source must be text or an introspection object.');
    return Buffer.byteLength(serialized, 'utf8');
  } catch (error) {
    if (error?.message?.includes('GraphQL schema source')) throw error;
    throw new Error('GraphQL introspection data must be a serializable object.', { cause: error });
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function introspectionDocument(value) {
  if (!isRecord(value)) return null;
  const data = Object.hasOwn(value, 'data') ? value.data : value;
  return isRecord(data) && isRecord(data.__schema) ? data : null;
}

function parseSchema(source) {
  const sourceBytes = encodedSize(source);
  if (sourceBytes > MAX_SCHEMA_BYTES) throw new Error(`GraphQL schema is limited to ${MAX_SCHEMA_BYTES / (1024 * 1024)} MiB.`);

  let schema;
  if (typeof source === 'string') {
    const text = source.trim();
    if (!text) throw new Error('GraphQL schema is empty.');
    let parsedJson;
    try { parsedJson = JSON.parse(text); }
    catch { parsedJson = null; }

    if (parsedJson !== null) {
      const introspection = introspectionDocument(parsedJson);
      if (!introspection) throw new Error('JSON is not a GraphQL introspection schema.');
      try { schema = buildClientSchema(introspection); }
      catch (error) { throw new Error(`GraphQL introspection schema is invalid: ${error.message}`, { cause: error }); }
    } else {
      let document;
      try { document = parse(text, { maxTokens: MAX_SCHEMA_TOKENS }); }
      catch (error) { throw new Error(`GraphQL SDL is invalid: ${error.message}`, { cause: error }); }
      try { schema = buildASTSchema(document); }
      catch (error) { throw new Error(`GraphQL SDL is invalid: ${error.message}`, { cause: error }); }
    }
  } else {
    const introspection = introspectionDocument(source);
    if (!introspection) throw new Error('GraphQL schema source must be SDL or a GraphQL introspection object.');
    try { schema = buildClientSchema(introspection); }
    catch (error) { throw new Error(`GraphQL introspection schema is invalid: ${error.message}`, { cause: error }); }
  }

  const errors = validateSchema(schema);
  if (errors.length) throw new Error(`GraphQL schema is invalid: ${errors.map((error) => error.message).join(' ')}`);
  const roots = [schema.getMutationType(), schema.getQueryType(), schema.getSubscriptionType()];
  if (!roots.some(Boolean)) throw new Error('GraphQL schema must define a query, mutation, or subscription root operation.');
  return { schema, sourceBytes };
}

function normalizeOptions(options) {
  if (!isRecord(options)) throw new TypeError('GraphQL schema options must be an object.');
  const depth = options.depth === undefined ? 1 : options.depth;
  if (!Number.isInteger(depth) || depth < 1 || depth > 4) throw new RangeError('GraphQL query depth must be an integer from 1 to 4.');
  const includeDeprecatedFields = options.includeDeprecatedFields === undefined ? false : options.includeDeprecatedFields;
  const optimizeConversion = options.optimizeConversion === undefined ? false : options.optimizeConversion;
  if (typeof includeDeprecatedFields !== 'boolean' || typeof optimizeConversion !== 'boolean') {
    throw new TypeError('GraphQL conversion flags must be booleans.');
  }
  return { depth, includeDeprecatedFields, optimizeConversion };
}

function sampleInputValue(type, options, depth = 1, comparisonType = type) {
  if (isNonNullType(type)) return sampleInputValue(type.ofType, options, depth, comparisonType);
  if (isListType(type)) return [sampleInputValue(type.ofType, options, depth, comparisonType)];
  const named = getNamedType(type);
  if (isInputObjectType(named)) {
    if (depth > options.variableDepth) return {};
    const result = {};
    for (const field of Object.values(named.getFields())) {
      result[field.name] = field.type === comparisonType
        ? `<Same as ${String(comparisonType)}>`
        : sampleInputValue(field.type, options, depth + 1, field.type);
    }
    return result;
  }
  if (isEnumType(named)) return '';
  if (named.name === 'Int' || named.name === 'ID') return 0;
  if (named.name === 'Float') return '';
  if (named.name === 'Boolean') return true;
  if (named.name === 'String') return '';
  return '';
}

function isDeprecated(field) {
  return field.isDeprecated === true || field.deprecationReason != null;
}

function createVariableAllocator(options) {
  const names = new Set();
  const definitions = [];
  const values = {};
  return {
    definitions,
    values,
    bind(args) {
      if (!args.length) return '';
      const bindings = args.map((argument) => {
        const base = argument.name;
        let name = base;
        let suffix = 2;
        while (names.has(name)) name = `${base}${suffix++}`;
        names.add(name);
        definitions.push(`$${name}: ${argument.type}`);
        values[name] = sampleInputValue(argument.type, options);
        return `${argument.name}: $${name}`;
      });
      return `(${bindings.join(', ')})`;
    }
  };
}

function renderSelection(type, level, indent, { options, variables, pathFields, budget }) {
  const padding = '  '.repeat(indent);
  if (isUnionType(type)) {
    const fragments = type.getTypes().map((member) => {
      const content = renderObjectSelection(member, level, indent + 1, { options, variables, pathFields, budget });
      return `${padding}... on ${member.name} {\n${content}\n${padding}}`;
    });
    return fragments.length ? fragments.join('\n') : `${padding}__typename`;
  }
  return renderObjectSelection(type, level, indent, { options, variables, pathFields, budget });
}

function renderObjectSelection(type, level, indent, { options, variables, pathFields, budget }) {
  const padding = '  '.repeat(indent);
  const fields = Object.values(type.getFields());
  const rendered = [];
  for (const field of fields) {
    if (!options.includeDeprecatedFields && isDeprecated(field)) continue;
    const namedType = getNamedType(field.type);
    const childPadding = '  '.repeat(indent);
    const argumentsText = variables.bind(field.args);
    if (isCompositeType(namedType)) {
      if (level >= options.depth || pathFields.has(field.name)) continue;
      const nextPath = new Set(pathFields);
      nextPath.add(field.name);
      const child = renderSelection(namedType, level + 1, indent + 1, { options, variables, pathFields: nextPath, budget });
      rendered.push(`${childPadding}${field.name}${argumentsText} {\n${child}\n${childPadding}}`);
    } else {
      rendered.push(`${childPadding}${field.name}${argumentsText}`);
    }
    budget.fields++;
    if (budget.fields > MAX_GENERATED_FIELDS) throw new Error(`GraphQL conversion exceeds the ${MAX_GENERATED_FIELDS} generated-field limit.`);
  }
  if (!rendered.length) rendered.push(`${padding}__typename`);
  return rendered.join('\n');
}

function buildRequest(operationType, field, options, budget) {
  const variables = createVariableAllocator(options);
  const rootArguments = variables.bind(field.args);
  const namedType = getNamedType(field.type);
  const selection = isCompositeType(namedType)
    ? ` {\n${renderSelection(namedType, 1, 2, { options, variables, pathFields: new Set(), budget })}\n  }`
    : '';
  const variableDefinitions = variables.definitions.length ? ` (${variables.definitions.join(', ')})` : '';
  const query = `${operationType} ${field.name}${variableDefinitions} {\n  ${field.name}${rootArguments}${selection}\n}`;
  return {
    name: field.name,
    request: {
      method: 'POST',
      url: '{{url}}',
      body: {
        mode: 'graphql',
        graphql: { query, variables: JSON.stringify(variables.values, null, 2) }
      }
    }
  };
}

function fromGraphqlSchema(source, options = {}) {
  const normalized = normalizeOptions(options);
  const { schema, sourceBytes } = parseSchema(source);
  normalized.variableDepth = normalized.optimizeConversion || sourceBytes >= 5 * 1024 * 1024 ? 2 : 4;

  const collection = {
    info: { id: id(), name: COLLECTION_NAME, schema: COLLECTION_SCHEMA },
    item: [],
    variable: [{ id: id(), key: 'url', value: '', type: 'string', description: 'URL for the request.' }]
  };
  const operations = [
    ['Mutation', 'mutations', schema.getMutationType()],
    ['Query', 'queries', schema.getQueryType()],
    ['Subscription', 'subscriptions', schema.getSubscriptionType()]
  ];
  const budget = { fields: 0 };
  let operationCount = 0;
  for (const [operationType, folderName, rootType] of operations) {
    if (!rootType) continue;
    const items = [];
    for (const field of Object.values(rootType.getFields())) {
      if (!normalized.includeDeprecatedFields && isDeprecated(field)) continue;
      if (++operationCount > MAX_ROOT_OPERATIONS) throw new Error(`GraphQL schema exceeds the ${MAX_ROOT_OPERATIONS} operation limit.`);
      items.push(buildRequest(operationType.toLowerCase(), field, normalized, budget));
    }
    collection.item.push({ name: folderName, item: items });
  }
  return collection;
}

module.exports = { fromGraphqlSchema };
