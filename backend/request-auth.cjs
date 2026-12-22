const { signAwsV4 } = require('./sigv4.cjs');
const { signEdgeGrid } = require('./edgegrid.cjs');
const { signHawk } = require('./hawk.cjs');
const { signOAuth1 } = require('./oauth1.cjs');
const { createJwtToken } = require('./auth-http.cjs');
const { interpolate } = require('./request-input.cjs');

function setHeader(headers, name, value) {
  const existing = Object.keys(headers).find((key) => key.toLowerCase() === String(name).toLowerCase());
  headers[existing || name] = value;
}

function replaceHeaders(headers, replacement) {
  for (const name of Object.keys(headers)) delete headers[name];
  Object.assign(headers, replacement);
}

function applyAuth(headers, auth, values, requestUrl) {
  if (!auth || auth.type === 'none') return;
  const data = Object.fromEntries((auth.values || []).map((item) => [item.key, item.value]));
  if (auth.type === 'bearer' && data.token) setHeader(headers, 'authorization', `Bearer ${interpolate(data.token, values)}`);
  if (auth.type === 'basic' && data.username != null) {
    const raw = `${interpolate(data.username, values)}:${interpolate(data.password || '', values)}`;
    setHeader(headers, 'authorization', `Basic ${Buffer.from(raw).toString('base64')}`);
  }
  if (auth.type === 'apikey' && data.key) {
    const key = interpolate(data.key, values);
    const value = interpolate(data.value || '', values);
    if ((data.addTo || 'header') === 'query') {
      requestUrl.searchParams.set(key, value);
    } else setHeader(headers, key, value);
  }
}

function applyOAuthCode(input, values, headers) {
  const data = Object.fromEntries((input.auth.values || []).map((item) => [item.key, item.value]));
  const token = interpolate(data.accessToken || '', values);
  if (!token) throw new Error('Complete OAuth Authorization Code with PKCE before sending this request.');
  if (data.expiresAt && Number(data.expiresAt) <= Date.now()) throw new Error('OAuth access token expired. Authorize again to continue.');
  const tokenType = String(data.tokenType || 'Bearer');
  if (tokenType.toLowerCase() !== 'bearer') throw new Error(`Unsupported OAuth token type: ${tokenType}.`);
  setHeader(headers, 'authorization', `${tokenType} ${token}`);
}

function applyJwt(input, values, headers, requestUrl) {
  const data = Object.fromEntries((input.auth.values || []).map((item) => [item.key, item.value]));
  const interpolateAuth = (key) => data[key] == null ? data[key] : interpolate(String(data[key]), values);
  const token = createJwtToken({
    algorithm: interpolateAuth('algorithm'), secret: interpolateAuth('secret'), privateKey: interpolateAuth('privateKey'),
    isSecretBase64Encoded: data.isSecretBase64Encoded, header: interpolateAuth('header'), payload: interpolateAuth('payload')
  });
  const placement = String(data.addTokenTo || 'header');
  if (placement === 'header') {
    const prefix = data.headerPrefix == null ? 'Bearer' : interpolate(String(data.headerPrefix), values);
    setHeader(headers, 'authorization', prefix ? `${prefix} ${token}` : token);
  } else if (placement === 'queryParam') {
    const key = interpolate(String(data.queryParamKey || 'token'), values);
    if (!key) throw new Error('JWT query parameter name cannot be empty.');
    requestUrl.searchParams.set(key, token);
  } else throw new Error('JWT placement must be header or queryParam.');
}

function signingFields(input, values) {
  const authData = Object.fromEntries((input.auth.values || []).map(item => [item.key, item.value]));
  const interpolated = (key, fallback = '') => {
    const raw = authData[key];
    return raw == null || raw === '' ? fallback : interpolate(String(raw), values);
  };
  const asBoolean = key => String(authData[key]).toLowerCase() === 'true';
  return { authData, interpolated, asBoolean };
}

function resolveOption(value) {
  return typeof value === 'function' ? value() : value;
}

function signAws({ url, method, headers, body }, input, values, { awsSigV4Timestamp }) {
  const { interpolated, asBoolean } = signingFields(input, values);
  return signAwsV4({
    url,
    method,
    headers,
    // The original runtime hashes raw, URL-encoded, binary and GraphQL bodies.
    // Multipart FormData is streamed by undici, so it has no stable local byte form.
    body: input.bodyMode === 'formdata' ? undefined : body
  }, {
    accessKey: interpolated('accessKey'),
    secretKey: interpolated('secretKey'),
    sessionToken: interpolated('sessionToken'),
    service: interpolated('service', 'execute-api'),
    region: interpolated('region', 'us-east-1'),
    addAuthDataToQuery: asBoolean('addAuthDataToQuery')
  }, {
    timestamp: resolveOption(awsSigV4Timestamp)
  });
}

function signEdge({ url, method, headers, body }, input, values, { edgeGridTimestamp, edgeGridNonce }) {
  const { authData, interpolated } = signingFields(input, values);
  return signEdgeGrid({
    url,
    method,
    headers,
    body: input.bodyMode === 'formdata' ? undefined : body
  }, {
    accessToken: interpolated('accessToken'),
    clientToken: interpolated('clientToken'),
    clientSecret: interpolated('clientSecret'),
    nonce: interpolated('nonce'),
    timestamp: interpolated('timestamp'),
    baseURL: interpolated('baseURL'),
    headersToSign: interpolated('headersToSign'),
    maxBodySize: authData.maxBodySize === '' || authData.maxBodySize == null ? undefined : Number(interpolated('maxBodySize'))
  }, {
    timestamp: resolveOption(edgeGridTimestamp),
    nonce: resolveOption(edgeGridNonce)
  });
}

function signHawkRequest({ url, method, headers, body }, input, values, { hawkTimestamp, hawkNonce }) {
  const { interpolated, asBoolean } = signingFields(input, values);
  return signHawk({
    url,
    method,
    headers,
    body: input.bodyMode === 'formdata' ? undefined : body
  }, {
    authId: interpolated('authId'),
    authKey: interpolated('authKey'),
    algorithm: interpolated('algorithm') || 'sha256',
    timestamp: interpolated('timestamp'),
    nonce: interpolated('nonce'),
    includePayloadHash: asBoolean('includePayloadHash'),
    delegation: interpolated('delegation'),
    app: interpolated('app'),
    extraData: interpolated('extraData'),
    user: interpolated('user')
  }, {
    timestamp: resolveOption(hawkTimestamp),
    nonce: resolveOption(hawkNonce)
  });
}

function signOAuth({ url, method, headers, body }, input, values, { oauth1Timestamp, oauth1Nonce }) {
  const { interpolated, asBoolean } = signingFields(input, values);
  const bodyParameters = (input.bodyData || []).map((field) => ({
    key: interpolate(String(field.key || ''), values), value: interpolate(String(field.value ?? ''), values), disabled: field.enabled === false
  }));
  return signOAuth1({
    url,
    method,
    headers,
    body,
    bodyMode: input.bodyMode,
    bodyParams: bodyParameters,
    bodyBytes: input.bodyMode === 'formdata' ? undefined : body
  }, {
    consumerKey: interpolated('consumerKey'),
    consumerSecret: interpolated('consumerSecret'),
    token: interpolated('token'),
    tokenSecret: interpolated('tokenSecret'),
    signatureMethod: interpolated('signatureMethod') || 'HMAC-SHA1',
    timestamp: interpolated('timestamp'),
    nonce: interpolated('nonce'),
    version: interpolated('version') || '1.0',
    callback: interpolated('callback'),
    verifier: interpolated('verifier'),
    realm: interpolated('realm'),
    privateKey: interpolated('privateKey'),
    includeBodyHash: asBoolean('includeBodyHash'),
    addParamsToHeader: asBoolean('addParamsToHeader'),
    addEmptyParamsToSign: asBoolean('addEmptyParamsToSign'),
    disableHeaderEncoding: asBoolean('disableHeaderEncoding')
  }, {
    timestamp: resolveOption(oauth1Timestamp),
    nonce: resolveOption(oauth1Nonce),
    disableUrlEncoding: input.importSource?.protocolProfileBehavior?.disableUrlEncoding === true
  });
}

const signers = {
  awsv4: signAws,
  edgegrid: signEdge,
  hawk: signHawkRequest,
  oauth1: signOAuth
};

function signRequest(request, input, values, options) {
  const type = input.auth?.type;
  if (!Object.hasOwn(signers, type)) return;
  const signed = signers[type](request, input, values, options);
  request.url = signed.url;
  replaceHeaders(request.headers, signed.headers);
  if (type !== 'oauth1') return;
  if (input.bodyMode === 'urlencoded') {
    const bodyForm = new URLSearchParams();
    for (const field of signed.bodyParams || []) if (field.disabled !== true && field.key) bodyForm.append(String(field.key), String(field.value ?? ''));
    request.body = bodyForm.toString();
  } else if (signed.body !== undefined) request.body = signed.body;
}

module.exports = { applyAuth, applyOAuthCode, applyJwt, signRequest, setHeader };
