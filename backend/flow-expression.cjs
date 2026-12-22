const invalid = Symbol.for('postgirl.invalid-flow-value');

function parseFlowJsonPath(path) {
  if (typeof path !== 'string' || path.length > 256 || !path.startsWith('$')) return null;
  const tokens = [];
  let offset = 1;
  while (offset < path.length && tokens.length < 32) {
    if (path[offset] === '.') {
      const match = path.slice(offset + 1).match(/^[A-Za-z_$][\w$-]*/);
      if (!match) return null;
      tokens.push({ key: match[0] }); offset += match[0].length + 1; continue;
    }
    if (path[offset] === '[') {
      const match = path.slice(offset).match(/^\[(\d{1,6})\]/);
      if (!match) return null;
      tokens.push({ index: Number(match[1]) });
      offset += match[0].length;
      continue;
    }
    return null;
  }
  return offset === path.length && tokens.length > 0 ? tokens : null;
}

function parseFlowCall(token, peek, take, node) {
  if (token.value === 'jsonPath' && peek('(')) {
    take();
    const path = take();
    if (path?.type !== 'literal' || typeof path.value !== 'string' || !parseFlowJsonPath(path.value) || !peek(')')) return null;
    take(); return node({ type: 'jsonPath', path: path.value });
  }
  if (token.value === 'test' && peek('(')) {
    take();
    const name = take();
    if (name?.type !== 'literal' || typeof name.value !== 'string' || !name.value || name.value.length > 128 || !peek(')')) return null;
    take(); return node({ type: 'test', name: name.value });
  }
  return null;
}

function parseFlowExpression(expression) {
  if (typeof expression !== 'string' || expression.length > 512) return null;
  const tokens = [];
  let offset = 0;
  while (offset < expression.length) {
    if (/\s/.test(expression[offset])) { offset++; continue; }
    const rest = expression.slice(offset);
    const operator = rest.match(/^(===|!==|==|!=|>=|<=|&&|\|\||[()!<>])/);
    if (operator) { tokens.push({ type: 'operator', value: operator[0] }); offset += operator[0].length; continue; }
    if (expression[offset] === '"') {
      let end = offset + 1;
      while (end < expression.length) {
        if (expression[end] === '\\') { end += 2; continue; }
        if (expression[end] === '"') { end++; break; }
        end++;
      }
      if (expression[end - 1] !== '"') return null;
      let value;
      try { value = JSON.parse(expression.slice(offset, end)); } catch { return null; }
      tokens.push({ type: 'literal', value }); offset = end; continue;
    }
    const number = rest.match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
    if (number) { tokens.push({ type: 'literal', value: Number(number[0]) }); offset += number[0].length; continue; }
    const identifier = rest.match(/^(?:response\.(?:status|body)|status|body|true|false|null|jsonPath|test)/);
    if (identifier) { tokens.push({ type: 'identifier', value: identifier[0] }); offset += identifier[0].length; continue; }
    return null;
  }
  if (!tokens.length || tokens.length > 128) return null;
  let cursor = 0;
  let nodeCount = 0;
  const peek = (value) => tokens[cursor]?.value === value;
  const take = () => tokens[cursor++];
  const node = (value) => { nodeCount++; return nodeCount <= 128 ? value : null; };
  const parsePrimary = (depth) => {
    if (depth > 16) return null;
    if (peek('(')) {
      take();
      const value = parseOr(depth + 1);
      if (!value || !peek(')')) return null;
      take(); return value;
    }
    const token = take();
    if (!token) return null;
    if (token.type === 'literal') return node({ type: 'literal', value: token.value });
    if (token.value === 'true' || token.value === 'false' || token.value === 'null') {
      return node({ type: 'literal', value: token.value === 'null' ? null : token.value === 'true' });
    }
    if (['status', 'response.status', 'body', 'response.body'].includes(token.value)) {
      return node({ type: 'field', value: token.value.endsWith('status') ? 'status' : 'body' });
    }
    return parseFlowCall(token, peek, take, node);
  };
  const parseUnary = (depth) => {
    if (peek('!')) { take(); const value = parseUnary(depth + 1); return value ? node({ type: 'not', value }) : null; }
    return parsePrimary(depth);
  };
  const parseCompare = (depth) => {
    let left = parseUnary(depth);
    if (!left) return null;
    while (['===', '!==', '==', '!=', '>', '>=', '<', '<='].some(peek)) {
      const operator = take().value;
      const right = parseUnary(depth);
      if (!right) return null;
      left = node({ type: 'compare', operator, left, right });
      if (!left) return null;
    }
    return left;
  };
  const parseAnd = (depth) => {
    let left = parseCompare(depth);
    if (!left) return null;
    while (peek('&&')) {
      take(); const right = parseCompare(depth);
      if (!right) return null;
      left = node({ type: 'and', left, right });
      if (!left) return null;
    }
    return left;
  };
  const parseOr = (depth = 0) => {
    let left = parseAnd(depth);
    if (!left) return null;
    while (peek('||')) {
      take(); const right = parseAnd(depth);
      if (!right) return null;
      left = node({ type: 'or', left, right });
      if (!left) return null;
    }
    return left;
  };
  const ast = parseOr();
  return ast && cursor === tokens.length ? ast : null;
}

function flowJsonPathValue(response, path, cache) {
  const tokens = parseFlowJsonPath(path);
  if (!tokens || typeof response?.body !== 'string' || Buffer.byteLength(response.body) > 1024 * 1024) return undefined;
  if (!cache.parsed) {
    try { cache.value = JSON.parse(response.body); cache.parsed = true; }
    catch { cache.invalid = true; return undefined; }
  }
  if (cache.invalid) return undefined;
  let value = cache.value;
  for (const token of tokens) {
    if (token.index !== undefined) {
      if (!Array.isArray(value) || !Object.hasOwn(value, token.index)) return undefined;
      value = value[token.index];
    } else {
      if (!value || typeof value !== 'object' || !Object.hasOwn(value, token.key)) return undefined;
      value = value[token.key];
    }
  }
  return value;
}

function evaluateField(ast, response) {
  if (ast.value === 'status') return Number.isFinite(Number(response?.code)) ? Number(response.code) : invalid;
  return typeof response?.body === 'string' && Buffer.byteLength(response.body) <= 1024 * 1024 ? response.body : invalid;
}

function evaluatePath(response, ast, cache, allowStructured) {
  const value = flowJsonPathValue(response, ast.path, cache);
  return value === undefined || (!allowStructured && value !== null && !['string', 'number', 'boolean'].includes(typeof value)) ? invalid : value;
}

function evaluateTest(response, ast) {
  const result = Array.isArray(response?.tests) ? response.tests.find((item) => item?.name === ast.name) : null;
  return result && !result.skipped && typeof result.passed === 'boolean' ? result.passed : invalid;
}

function evaluateLogical(ast, response, cache, allowStructured) {
  const left = evaluateFlowExpression(ast.left, response, cache, allowStructured);
  if (typeof left !== 'boolean') return invalid;
  if (ast.type === 'and' && !left) return false;
  if (ast.type === 'or' && left) return true;
  const right = evaluateFlowExpression(ast.right, response, cache, allowStructured);
  return typeof right === 'boolean' ? right : invalid;
}

function evaluateComparison(ast, response, cache, allowStructured) {
  const left = evaluateFlowExpression(ast.left, response, cache, allowStructured);
  const right = evaluateFlowExpression(ast.right, response, cache, allowStructured);
  if (left === invalid || right === invalid) return invalid;
  if (['===', '=='].includes(ast.operator)) return Object.is(left, right);
  if (['!==', '!='].includes(ast.operator)) return !Object.is(left, right);
  if (typeof left !== typeof right || !['number', 'string'].includes(typeof left)) return invalid;
  if (ast.operator === '>') return left > right;
  if (ast.operator === '>=') return left >= right;
  if (ast.operator === '<') return left < right;
  return left <= right;
}

function evaluateFlowExpression(ast, response, cache, allowStructured = false) {
  if (ast.type === 'literal') return ast.value;
  if (ast.type === 'field') {
    return evaluateField(ast, response);
  }
  if (ast.type === 'jsonPath') {
    return evaluatePath(response, ast, cache, allowStructured);
  }
  if (ast.type === 'test') {
    return evaluateTest(response, ast);
  }
  if (ast.type === 'not') {
    const value = evaluateFlowExpression(ast.value, response, cache, allowStructured);
    return typeof value === 'boolean' ? !value : invalid;
  }
  if (ast.type === 'and' || ast.type === 'or') {
    return evaluateLogical(ast, response, cache, allowStructured);
  }
  if (ast.type === 'compare') {
    return evaluateComparison(ast, response, cache, allowStructured);
  }
  return invalid;
}

function evaluateFlowScalar(expression, response) {
  if (!response) return { valid: false };
  const ast = parseFlowExpression(expression);
  if (!ast) return { valid: false };
  const value = evaluateFlowExpression(ast, response, {});
  if (value === invalid || (value !== null && !['string', 'number', 'boolean'].includes(typeof value))
    || (typeof value === 'number' && !Number.isFinite(value))
    || (typeof value === 'string' && Buffer.byteLength(value) > 1024 * 1024)) return { valid: false };
  return { valid: true, value };
}

function evaluateFlowArray(expression, response) {
  if (!response) return { valid: false };
  const ast = parseFlowExpression(expression);
  if (!ast) return { valid: false };
  const value = evaluateFlowExpression(ast, response, {}, true);
  if (!Array.isArray(value) || value.length > 100 || value === invalid) return { valid: false };
  try {
    if (Buffer.byteLength(JSON.stringify(value)) > 1024 * 1024) return { valid: false };
  } catch { return { valid: false }; }
  return { valid: true, value };
}

function matchesFlowPath(condition, response) {
  if (condition?.kind !== 'jsonPathEquals' || typeof response?.body !== 'string'
    || Buffer.byteLength(response.body) > 1024 * 1024) return false;
  const tokens = parseFlowJsonPath(condition.path);
  if (!tokens) return false;
  let value;
  try { value = JSON.parse(response.body); } catch { return false; }
  for (const token of tokens) {
    if (token.index !== undefined) {
      if (!Array.isArray(value) || !Object.hasOwn(value, token.index)) return false;
      value = value[token.index];
    } else {
      if (!value || typeof value !== 'object' || !Object.hasOwn(value, token.key)) return false;
      value = value[token.key];
    }
  }
  return Object.is(value, condition.value);
}

function flowBranchMatches(condition, response) {
  if (condition?.kind === 'statusClass') {
    return response?.code != null && `${Math.floor(Number(response.code) / 100)}xx` === condition.value;
  }
  if (condition?.kind === 'expression') {
    const ast = parseFlowExpression(condition.expression);
    return !!ast && evaluateFlowExpression(ast, response, {}) === true;
  }
  return matchesFlowPath(condition, response);
}

function describeFlowCondition(condition) {
  if (condition?.kind === 'statusClass') return condition.value;
  if (condition?.kind === 'expression') return condition.expression;
  return `${condition?.path} == ${JSON.stringify(condition?.value)}`;
}

module.exports = { describeFlowCondition, evaluateFlowArray, evaluateFlowScalar, flowBranchMatches, parseFlowExpression, parseFlowJsonPath };
