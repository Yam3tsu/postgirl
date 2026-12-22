const chai = require('chai');
const Ajv = require('ajv');
const { isRegExp } = require('node:util/types');

const responses = new WeakSet();
const { Assertion, expect } = chai;
const classes = { info: 1, success: 2, redirection: 3, clientError: 4, serverError: 5 };
const reasons = {
  accepted: [202, 'Accepted'], withoutContent: [204, 'No Content'], badRequest: [400, 'Bad Request'],
  unauthorized: [401, 'Unauthorized'], unauthorised: [401, 'Unauthorised'], forbidden: [403, 'Forbidden'],
  notFound: [404, 'Not Found'], notAcceptable: [406, 'Not Acceptable'], rateLimited: [429, 'Too Many Requests']
};

function check(assertion, pass, description) {
  assertion.assert(pass, 'expected response ' + description, 'expected response not ' + description);
}

function responseOf(assertion) {
  const value = assertion._obj;
  if (!responses.has(value)) throw new TypeError('Expected a response object.');
  return value;
}

for (const [name, group] of Object.entries(classes)) {
  Assertion.addProperty(name, function () {
    check(this, Math.floor(responseOf(this).code / 100) === group, 'to be ' + group + 'xx');
  });
}
Assertion.addProperty('error', function () {
  const { code } = responseOf(this);
  check(this, code >= 400 && code < 600, 'to be 4xx or 5xx');
});
Assertion.addMethod('statusCodeClass', function (group) {
  check(this, Math.floor(responseOf(this).code / 100) === group, 'to be ' + group + 'xx');
});
for (const [name, [code, reason]] of Object.entries(reasons)) {
  Assertion.addProperty(name, function () {
    const response = responseOf(this);
    check(this, response.code === code && response.reason().toLowerCase() === reason.toLowerCase(), 'to be ' + reason);
  });
}
Assertion.overwriteProperty('ok', (original) => function () {
  if (!responses.has(this._obj)) return original.call(this);
  check(this, this._obj.code === 200 && this._obj.reason().toUpperCase() === 'OK', 'to be 200 OK');
});
for (const name of ['status', 'statusCode', 'statusReason']) {
  Assertion.addMethod(name, function (expected) {
    const response = responseOf(this);
    const byCode = name === 'statusCode' || (name === 'status' && typeof expected === 'number');
    const actual = byCode ? response.code : response.reason();
    this.assert(actual === (byCode ? Number(expected) : String(expected)),
      'expected status #{exp} but got #{act}', 'expected status to differ from #{exp}', expected, actual);
  });
}
Assertion.addMethod('header', function (name, value) {
  const headers = this._obj?.headers;
  check(this, headers?.has(name) && (arguments.length === 1 || headers.get(name) === value), 'to have matching header ' + name);
});
Assertion.addProperty('withBody', function () {
  check(this, Boolean(responseOf(this).text()), 'to include a body');
});

function parsed(response) {
  try { return { valid: true, data: response.json() }; }
  catch { return { valid: false }; }
}

Assertion.addProperty('json', function () {
  check(this, parsed(responseOf(this)).valid, 'to contain valid JSON');
});
Assertion.addMethod('body', function (expected) {
  const response = responseOf(this);
  const text = response.text();
  let pass;
  if (!arguments.length) pass = Boolean(text);
  else if (isRegExp(expected)) pass = expected.test(text);
  else if (expected && typeof expected === 'object') pass = chai.util.eql(parsed(response).data, expected);
  else pass = text === expected;
  check(this, pass, 'to have a matching body');
});
Assertion.addMethod('jsonBody', function (path, expected) {
  const { valid, data } = parsed(responseOf(this));
  if (!arguments.length) return check(this, valid, 'to contain valid JSON');
  if (typeof path !== 'string') throw new TypeError('JSON path must be a string.');
  const segments = data != null && Object.hasOwn(data, path) ? [path] : path.replace(/\[(\d+)\]/g, '.$1').split('.');
  let value = data;
  let found = valid;
  for (const key of segments) {
    if (value == null || !Object.hasOwn(value, key)) { found = false; break; }
    value = value[key];
  }
  check(this, found && (arguments.length === 1 || chai.util.eql(value, expected)), 'to match JSON path ' + path);
});
for (const key of ['responseTime', 'responseSize']) {
  Assertion.addChainableMethod(key, function (value) {
    check(this, Number.isFinite(this._obj) && (!arguments.length || this._obj === value), 'to have a matching ' + key);
  }, function () { this._obj = responseOf(this)[key]; });
}

Assertion.addMethod('jsonSchema', function (schema, options = {}) {
  const data = responses.has(this._obj) ? this._obj.json() : this._obj;
  const source = JSON.stringify(schema);
  if (!source || Buffer.byteLength(source) > 65536) throw new RangeError('Schema must fit in 64 KiB.');
  const local = JSON.parse(source);
  if (local?.$async) throw new TypeError('Asynchronous schemas are unsupported.');
  const validator = new Ajv({ logger: false, strict: false, allErrors: options.allErrors !== false, ownProperties: true });
  const valid = validator.validate(local, data);
  this.assert(valid === true, 'JSON schema validation failed. ' + validator.errorsText().slice(0, 2048), 'Expected JSON schema validation to fail.');
});

function responseAssertions(response) {
  responses.add(response);
  Object.defineProperty(response, 'to', { get: () => expect(response).to });
  return response;
}

module.exports = { expect, responseAssertions };
