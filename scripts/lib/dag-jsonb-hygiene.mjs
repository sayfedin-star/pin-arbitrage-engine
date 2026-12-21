/**
 * scripts/lib/dag-jsonb-hygiene.mjs
 *
 * AST inspector enforcing R2-GT-P1-03 across runtime `.mjs` files:
 *   1. Raw interpolated `${...}::json` / `::jsonb` / `CAST(... AS jsonb)` / `COALESCE`/`CASE` casts.
 *   2. Positional `$1::jsonb` / `CAST($1 AS jsonb)` inside `sql.unsafe(...)` queries.
 *   3. String concatenation `+ '::jsonb'` / `+ ' AS jsonb'` dynamic SQL casts.
 *   4. Double-encoded `jsonbParam(sql, JSON.stringify(...))` / `sql.json(JSON.stringify(...))` calls.
 *   5. Legacy `(#>> '{}')::jsonb` double-encoding unwraps.
 */

const JSONB_TYPE_SRC = '(?:"?pg_catalog"?\\s*\\.\\s*)?(?:"jsonb?"|jsonb?\\b)';
const IDENT_PART_SRC = '(?:"[a-z_][a-z0-9_]*"|[a-z_][a-z0-9_]*)';
const INTERMEDIATE_CAST_SRC = `(?:::\\s*(?:${IDENT_PART_SRC}\\s*\\.\\s*)?${IDENT_PART_SRC}(?:\\s*\\[\\s*\\])?[\\s)]*)*`;
const DIRECT_JSONB_CAST_RE = new RegExp(`^[\\s)]*${INTERMEDIATE_CAST_SRC}::\\s*${JSONB_TYPE_SRC}`, 'i');
const CAST_AS_JSONB_RE = new RegExp(`^(?:[\\s)]+AS|[\\s)]*(?:::\\s*(?:${IDENT_PART_SRC}\\s*\\.\\s*)?${IDENT_PART_SRC}(?:\\s*\\[\\s*\\])?[\\s)]*)+\\bAS)\\s+${JSONB_TYPE_SRC}`, 'i');
const AFTER_CLOSE_JSONB_RE = new RegExp(`^(?:[\\s)]*${INTERMEDIATE_CAST_SRC}::\\s*|[\\s)]+AS\\s+|[\\s)]*(?:::\\s*(?:${IDENT_PART_SRC}\\s*\\.\\s*)?${IDENT_PART_SRC}(?:\\s*\\[\\s*\\])?[\\s)]*)+\\bAS\\s+)${JSONB_TYPE_SRC}`, 'i');
const BEFORE_CLOSE_AS_JSONB_RE = new RegExp(`\\s+AS\\s+${JSONB_TYPE_SRC}\\s*$`, 'i');
const FUNC_JSONB_TAIL_RE = new RegExp(`^[\\s)]*(?:::\\s*[a-z_"]+[\\s)]*)*,\\s*(?:'[^']*'|[^\\s)][^)]*)\\)\\s*(?:::\\s*|AS\\s+)${JSONB_TYPE_SRC}`, 'i');
const STRINGIFY_JSONB_TAIL_RE = new RegExp(`^[\\s'")]*(?:::\\s*|AS\\s+)${JSONB_TYPE_SRC}`, 'i');
const DOUBLE_DECODE_JSONB_RE = new RegExp(`(?:#>>\\s*'\\{\\}'[\\s)]*::\\s*${JSONB_TYPE_SRC}|\\bCAST\\s*\\([^;]{0,120}#>>\\s*'\\{\\}'[\\s)]*\\bAS\\s+${JSONB_TYPE_SRC})`, 'gi');
const CASE_TOKEN_RE = /\b(CASE|END)\b/gi;
const CAST_OPEN_BEFORE_PAREN_RE = /\bCAST\s*$/i;
const POSITIONAL_PARAM_RE = /\$\d+\b/g;

function getMemberName(memberNode, stringVars = null) {
  if (!memberNode || memberNode.type !== 'MemberExpression') return '';
  if (!memberNode.computed && memberNode.property?.type === 'Identifier') return memberNode.property.name;
  if (memberNode.computed) {
    if (memberNode.property?.type === 'Literal' && typeof memberNode.property.value === 'string') return memberNode.property.value;
    if (memberNode.property?.type === 'TemplateLiteral' && memberNode.property.expressions?.length === 0) {
      return String(memberNode.property.quasis?.[0]?.value?.cooked ?? '');
    }
    return resolveStaticStringExpr(memberNode.property, stringVars || new Map()) || '';
  }
  return '';
}

function isJsonStringifyFnRef(node, stringVars = null, stringifyFnAliases = null) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'Identifier' && stringifyFnAliases?.has(node.name)) return true;
  if (node.type === 'MemberExpression') {
    const obj = node.object;
    return obj?.type === 'Identifier' && obj.name === 'JSON' && getMemberName(node, stringVars) === 'stringify';
  }
  if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression' && getMemberName(node.callee, stringVars) === 'bind') {
    return isJsonStringifyFnRef(node.callee.object, stringVars, stringifyFnAliases);
  }
  return false;
}

function isJsonStringifyCallNode(node, stringVars = null, stringifyFnAliases = null) {
  if (!node || node.type !== 'CallExpression') return false;
  if (isJsonStringifyFnRef(node.callee, stringVars, stringifyFnAliases)) return true;
  if (node.callee?.type === 'MemberExpression') {
    const fnName = getMemberName(node.callee, stringVars);
    if ((fnName === 'call' || fnName === 'apply') && isJsonStringifyFnRef(node.callee.object, stringVars, stringifyFnAliases)) return true;
  }
  return false;
}

function isStringifiedValueExpr(node, stringifyVars, stringVars, stringifyFnAliases) {
  if (!node || typeof node !== 'object') return false;
  if (isJsonStringifyCallNode(node, stringVars, stringifyFnAliases)) return true;
  if (node.type === 'Identifier' && stringifyVars?.has(node.name)) return true;
  if (node.type === 'LogicalExpression') {
    return isStringifiedValueExpr(node.left, stringifyVars, stringVars, stringifyFnAliases) ||
      isStringifiedValueExpr(node.right, stringifyVars, stringVars, stringifyFnAliases);
  }
  if (node.type === 'ConditionalExpression') {
    return isStringifiedValueExpr(node.consequent, stringifyVars, stringVars, stringifyFnAliases) ||
      isStringifiedValueExpr(node.alternate, stringifyVars, stringVars, stringifyFnAliases);
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    return isStringifiedValueExpr(node.left, stringifyVars, stringVars, stringifyFnAliases) ||
      isStringifiedValueExpr(node.right, stringifyVars, stringVars, stringifyFnAliases);
  }
  return false;
}

function containsJsonStringifyCall(node, stringifyVars = null, stringVars = null, stringifyFnAliases = null) {
  if (!node || typeof node !== 'object') return false;
  if (isJsonStringifyCallNode(node, stringVars, stringifyFnAliases)) return true;
  if (node.type === 'Identifier' && stringifyVars?.has(node.name)) return true;
  for (const key in node) {
    if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) {
        const child = val[i];
        if (child && typeof child === 'object' && child.type && containsJsonStringifyCall(child, stringifyVars, stringVars, stringifyFnAliases)) return true;
      }
    } else if (val && typeof val === 'object' && val.type && containsJsonStringifyCall(val, stringifyVars, stringVars, stringifyFnAliases)) {
      return true;
    }
  }
  return false;
}

function normalizeSqlForCastScan(sql) {
  const s = String(sql || '');
  let out = '';
  for (let i = 0; i < s.length;) {
    if (s[i] === "'") {
      out += "''"; i++;
      while (i < s.length) { if (s[i] === "'" && s[i + 1] === "'") i += 2; else if (s[i] === "'") { i++; break; } else i++; }
    } else if (s[i] === '-' && s[i + 1] === '-') {
      out += ' '; i += 2; while (i < s.length && s[i] !== '\n') i++;
    } else if (s[i] === '/' && s[i + 1] === '*') {
      out += ' '; let depth = 1; i += 2;
      while (i < s.length && depth > 0) { if (s[i] === '/' && s[i + 1] === '*') { depth++; i += 2; } else if (s[i] === '*' && s[i + 1] === '/') { depth--; i += 2; } else i++; }
    } else out += s[i++];
  }
  return out;
}

function hasUnclosedCaseEndingInJsonb(prefixRaw, suffixRaw) {
  const prefix = normalizeSqlForCastScan(prefixRaw);
  const suffix = normalizeSqlForCastScan(suffixRaw);
  let depth = 0;
  CASE_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = CASE_TOKEN_RE.exec(prefix)) !== null) {
    if (m[1].toUpperCase() === 'CASE') depth++;
    else if (depth > 0) depth--;
  }
  if (depth <= 0) return false;
  let cur = depth;
  CASE_TOKEN_RE.lastIndex = 0;
  while ((m = CASE_TOKEN_RE.exec(suffix)) !== null) {
    if (m[1].toUpperCase() === 'CASE') {
      cur++;
    } else {
      cur--;
      if (cur < depth) {
        const afterEnd = suffix.slice(m.index + m[0].length);
        if (AFTER_CLOSE_JSONB_RE.test(afterEnd)) return true;
        depth = cur;
        if (depth <= 0) break;
      }
    }
  }
  return false;
}

function hasWrappedFuncCastJsonb(prefixRaw, suffixRaw) {
  const prefix = normalizeSqlForCastScan(prefixRaw);
  const suffix = normalizeSqlForCastScan(suffixRaw);
  const openStack = [];
  for (let idx = 0; idx < prefix.length; idx++) {
    if (prefix[idx] === '(') openStack.push({ isCast: CAST_OPEN_BEFORE_PAREN_RE.test(prefix.slice(0, idx)) });
    else if (prefix[idx] === ')' && openStack.length > 0) openStack.pop();
  }
  if (openStack.length === 0) return false;
  let extraDepth = 0;
  for (let idx = 0; idx < suffix.length && openStack.length > 0; idx++) {
    if (suffix[idx] === '(') extraDepth++;
    else if (suffix[idx] === ')') {
      if (extraDepth > 0) extraDepth--;
      else {
        const entry = openStack.pop();
        if (AFTER_CLOSE_JSONB_RE.test(suffix.slice(idx + 1)) || (entry.isCast && BEFORE_CLOSE_AS_JSONB_RE.test(suffix.slice(0, idx)))) return true;
      }
    }
  }
  return false;
}

function hasJsonbCastAroundSlot(prevRaw, nextRaw, prefixSql, suffixSql, expr = null, stringifyVars = null, stringVars = null, stringifyFnAliases = null) {
  const prevNorm = normalizeSqlForCastScan(prevRaw);
  const nextNorm = normalizeSqlForCastScan(nextRaw);
  const hasDirectCast = DIRECT_JSONB_CAST_RE.test(nextNorm);
  if (hasDirectCast) return true;
  const hasCastFunc = /\bCAST\s*\([\s(]*$/i.test(prevNorm) && CAST_AS_JSONB_RE.test(nextNorm);
  if (hasCastFunc) return true;
  const hasCoalesceCast = /\b(?:COALESCE|NULLIF)\s*\([\s(]*$/i.test(prevNorm) && FUNC_JSONB_TAIL_RE.test(nextNorm);
  if (hasCoalesceCast) return true;
  if (/\bCASE\b/i.test(prefixSql) && /json/i.test(suffixSql) && hasUnclosedCaseEndingInJsonb(prefixSql, suffixSql)) return true;
  if (prefixSql.includes('(') && suffixSql.includes(')') && /json/i.test(suffixSql) && hasWrappedFuncCastJsonb(prefixSql, suffixSql)) return true;
  return Boolean(expr && STRINGIFY_JSONB_TAIL_RE.test(nextNorm) && containsJsonStringifyCall(expr, stringifyVars, stringVars, stringifyFnAliases));
}

function resolveStaticStringExpr(node, stringVars, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'Identifier' && stringVars.has(node.name)) return stringVars.get(node.name);
  if (node.type === 'TemplateLiteral' && Array.isArray(node.quasis)) {
    let out = '';
    for (let i = 0; i < node.quasis.length; i++) {
      out += String(node.quasis[i]?.value?.cooked ?? node.quasis[i]?.value?.raw ?? '');
      if (i < (node.expressions?.length || 0)) {
        const sub = resolveStaticStringExpr(node.expressions[i], stringVars, depth + 1);
        out += sub !== null ? sub : ' __PAE_PARAM__ ';
      }
    }
    return out;
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const l = resolveStaticStringExpr(node.left, stringVars, depth + 1);
    const r = resolveStaticStringExpr(node.right, stringVars, depth + 1);
    if (l !== null || r !== null) return `${l ?? ' __PAE_PARAM__ '}${r ?? ' __PAE_PARAM__ '}`;
    return null;
  }
  if (
    node.type === 'CallExpression' &&
    node.callee?.type === 'MemberExpression' &&
    getMemberName(node.callee) === 'join' &&
    node.callee.object?.type === 'ArrayExpression'
  ) {
    const sep = resolveStaticStringExpr(node.arguments?.[0], stringVars, depth + 1) ?? ',';
    const items = node.callee.object.elements
      .map((el) => resolveStaticStringExpr(el, stringVars, depth + 1))
      .filter((s) => typeof s === 'string');
    if (items.length > 0) return items.join(sep);
  }
  return null;
}

function flattenPlusChain(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    flattenPlusChain(node.left, out);
    flattenPlusChain(node.right, out);
  } else {
    out.push(node);
  }
  return out;
}

function inspectPositionalUnsafeSql(sqlText, rel, line) {
  const violations = [];
  const norm = normalizeSqlForCastScan(sqlText);
  POSITIONAL_PARAM_RE.lastIndex = 0;
  let m;
  while ((m = POSITIONAL_PARAM_RE.exec(norm)) !== null) {
    const prefix = norm.slice(0, m.index);
    const suffix = norm.slice(m.index + m[0].length);
    if (hasJsonbCastAroundSlot(prefix, suffix, prefix, suffix)) {
      violations.push(`${rel}:${line} (sql.unsafe positional ${m[0]}::jsonb / CAST(${m[0]} AS jsonb) — use jsonbParam(sql, val))`);
      break;
    }
  }
  return violations;
}

function collectAstLocalHelpers(ast, src) {
  const stringVars = new Map();
  const stringifyVars = new Set();
  const stringifyFnAliases = new Set();
  const needStringVars = /\.unsafe\b|\bunsafe['"]\s*\]|\+['"`\s]*[\w):]*json|\bJSON\s*\[/i.test(src);
  const needStringifyVars = /\bJSON\b/.test(src);
  if (!needStringVars && !needStringifyVars) return { stringVars, stringifyVars, stringifyFnAliases };
  const bindings = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'VariableDeclarator' && node.init) {
      if (node.id?.type === 'Identifier') bindings.push([node.id.name, node.init]);
      else if (node.id?.type === 'ObjectPattern' && node.init.type === 'Identifier' && node.init.name === 'JSON') {
        for (const p of (node.id.properties || [])) {
          if (p.type !== 'Property') continue;
          const k = (!p.computed && p.key?.type === 'Identifier') ? p.key.name : (resolveStaticStringExpr(p.key, stringVars) || '');
          const tgt = p.value?.type === 'AssignmentPattern' ? p.value.left : p.value;
          if (k === 'stringify' && tgt?.type === 'Identifier') stringifyFnAliases.add(tgt.name);
        }
      }
    } else if (node.type === 'AssignmentExpression' && node.operator === '=' && node.left?.type === 'Identifier') {
      bindings.push([node.left.name, node.right]);
    }
    for (const key in node) {
      if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) { const child = val[i]; if (child && typeof child === 'object' && child.type) walk(child); }
      } else if (val && typeof val === 'object' && val.type) walk(val);
    }
  };
  walk(ast);
  for (let pass = 0; pass < 4; pass++) {
    const before = stringVars.size + stringifyVars.size + stringifyFnAliases.size;
    for (let i = 0; i < bindings.length; i++) {
      const [name, rhs] = bindings[i];
      if (needStringVars) {
        const str = resolveStaticStringExpr(rhs, stringVars);
        if (str !== null && /json|\$\d|stringify/i.test(str)) stringVars.set(name, str);
      }
      if (needStringifyVars) {
        if (isJsonStringifyFnRef(rhs, stringVars, stringifyFnAliases)) stringifyFnAliases.add(name);
        if (isStringifiedValueExpr(rhs, stringifyVars, stringVars, stringifyFnAliases)) stringifyVars.add(name);
      }
    }
    if (stringVars.size + stringifyVars.size + stringifyFnAliases.size === before) break;
  }
  return { stringVars, stringifyVars, stringifyFnAliases };
}

function lineAt(code, node) {
  if (node?.loc?.start?.line) return node.loc.start.line;
  const off = node?.start;
  if (!Number.isInteger(off) || off <= 0 || !code) return 0;
  let line = 1;
  for (let i = 0; i < off && i < code.length; i++) {
    if (code.charCodeAt(i) === 10) line++;
  }
  return line;
}

export function inspectRuntimeRawJsonbHygiene(ast, code, rel) {
  const src = String(code || '');
  const hasJsonWord = /json/i.test(src);
  const hasJsonbCastHint = hasJsonWord && (src.includes('::') || /\bAS\b/i.test(src));
  const hasUnsafeHint = hasJsonWord && /\bunsafe\b/.test(src);
  const hasDoubleEncodeHint = /\bJSON\b/.test(src) && (src.includes('jsonbParam') || /(?:\.\s*json|['"`]json['"`])\s*(?:\(|\])/.test(src));
  const hasDoubleDecodeHint = src.includes('#>>');
  if (!hasJsonbCastHint && !hasUnsafeHint && !hasDoubleEncodeHint && !hasDoubleDecodeHint) return [];
  const violations = [];
  const { stringVars, stringifyVars, stringifyFnAliases } = collectAstLocalHelpers(ast, src);

  const walk = (node, parent) => {
    if (!node || typeof node !== 'object') return;

    if (
      node.type === 'TemplateLiteral' &&
      Array.isArray(node.expressions) &&
      node.expressions.length > 0 &&
      Array.isArray(node.quasis) &&
      node.quasis.some((q) => /json/i.test(String(q?.value?.raw || '')))
    ) {
      for (let i = 0; i < node.expressions.length; i++) {
        const prevQuasi = String(node.quasis[i]?.value?.raw || '');
        const nextQuasi = String(node.quasis[i + 1]?.value?.raw || '');
        const prefixSql = node.quasis.slice(0, i + 1).map((q) => String(q?.value?.raw || '')).join(' __PAE_PARAM__ ');
        const suffixSql = node.quasis.slice(i + 1).map((q) => String(q?.value?.raw || '')).join(' __PAE_PARAM__ ');
        const expr = node.expressions[i];
        if (hasJsonbCastAroundSlot(prevQuasi, nextQuasi, prefixSql, suffixSql, expr, stringifyVars, stringVars, stringifyFnAliases)) {
          const line = lineAt(src, expr) || lineAt(src, node.quasis[i + 1]) || lineAt(src, node);
          violations.push(`${rel}:${line} (interpolated ::json/::jsonb/CAST cast — use jsonbParam(sql, val))`);
        }
      }
    } else if (node.type === 'BinaryExpression' && node.operator === '+' && !(parent?.type === 'BinaryExpression' && parent.operator === '+')) {
      const parts = flattenPlusChain(node);
      for (let i = 0; i < parts.length - 1; i++) {
        const leftPart = parts[i];
        const rightStr = resolveStaticStringExpr(parts[i + 1], stringVars);
        if (!rightStr || !/json/i.test(rightStr)) continue;
        const leftIsPureLiteral = leftPart.type === 'Literal' && typeof leftPart.value === 'string';
        const leftStr = leftIsPureLiteral ? leftPart.value : (resolveStaticStringExpr(leftPart, stringVars) || '');
        const leftEndsWithSqlLiteral = leftIsPureLiteral && /'(?:[^']|'')*'\s*$/.test(leftStr) && !/\$\d+\s*$/.test(leftStr);
        if (leftEndsWithSqlLiteral) continue;
        const prevStr = parts.slice(0, i + 1).map((p) => (p.type === 'Literal' && typeof p.value === 'string' ? p.value : ' __PAE_PARAM__ ')).join('');
        const nextStr = parts.slice(i + 1).map((p) => (resolveStaticStringExpr(p, stringVars) ?? ' __PAE_PARAM__ ')).join('');
        if (hasJsonbCastAroundSlot(prevStr, rightStr, prevStr, nextStr, leftPart, stringifyVars, stringVars, stringifyFnAliases)) {
          const line = lineAt(src, parts[i + 1]) || lineAt(src, node);
          violations.push(`${rel}:${line} (string-concatenated + '::jsonb' / CAST cast — use jsonbParam(sql, val))`);
          break;
        }
      }
    } else if (node.type === 'CallExpression') {
      const callee = node.callee;
      const line = lineAt(src, node);
      const isJsonbParamCall =
        (callee?.type === 'Identifier' && callee.name === 'jsonbParam') ||
        (callee?.type === 'MemberExpression' && getMemberName(callee, stringVars) === 'jsonbParam');
      if (isJsonbParamCall && node.arguments?.length >= 2 && containsJsonStringifyCall(node.arguments[1], stringifyVars, stringVars, stringifyFnAliases)) {
        violations.push(`${rel}:${line} (double-encoded jsonbParam(..., JSON.stringify(...)) — pass raw JS value)`);
      }
      if (callee?.type === 'MemberExpression') {
        const prop = getMemberName(callee, stringVars);
        if (prop === 'json' && node.arguments?.length === 1 && containsJsonStringifyCall(node.arguments[0], stringifyVars, stringVars, stringifyFnAliases)) {
          violations.push(`${rel}:${line} (double-encoded .json(JSON.stringify(...)) — pass raw JS value)`);
        } else if (prop === 'unsafe' && node.arguments?.length >= 1) {
          const unsafeSql = resolveStaticStringExpr(node.arguments[0], stringVars);
          if (unsafeSql) {
            violations.push(...inspectPositionalUnsafeSql(unsafeSql, rel, line));
          }
        }
      }
    }

    for (const key in node) {
      if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) { const child = val[i]; if (child && typeof child === 'object' && child.type) walk(child, node); }
      } else if (val && typeof val === 'object' && val.type) walk(val, node);
    }
  };
  walk(ast, null);

  DOUBLE_DECODE_JSONB_RE.lastIndex = 0;
  let match;
  while ((match = DOUBLE_DECODE_JSONB_RE.exec(String(code || ''))) !== null) {
    const line = String(code).slice(0, match.index).split('\n').length;
    violations.push(`${rel}:${line} (legacy (#>> '{}')::jsonb double-encoding unwrap)`);
  }
  return [...new Set(violations)];
}
