/**
 * scripts/lib/dag-jsonb-hygiene.mjs
 *
 * AST inspector for raw interpolated `::json` / `::jsonb` / `CAST(... AS jsonb)` casts
 * (including multi-interpolation `CASE ... END::jsonb` and `COALESCE`/`NULLIF`/`CAST` wrappers)
 * and legacy `(#>> '{}')::jsonb` double-encoding unwraps across runtime `.mjs` files.
 */

function containsJsonStringifyCall(node) {
  if (!node || typeof node !== 'object') return false;
  if (
    node.type === 'CallExpression' &&
    node.callee?.type === 'MemberExpression' &&
    !node.callee.computed &&
    node.callee.object?.type === 'Identifier' &&
    node.callee.object.name === 'JSON' &&
    node.callee.property?.type === 'Identifier' &&
    node.callee.property.name === 'stringify'
  ) {
    return true;
  }
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const child of val) {
        if (child && typeof child === 'object' && child.type && containsJsonStringifyCall(child)) return true;
      }
    } else if (val && typeof val === 'object' && val.type && containsJsonStringifyCall(val)) {
      return true;
    }
  }
  return false;
}

const JSONB_TYPE_SRC = '(?:"?pg_catalog"?\\s*\\.\\s*)?(?:"jsonb?"|jsonb?\\b)';
const INTERMEDIATE_CAST_SRC = '(?:::\\s*(?:"?[a-z_][a-z0-9_"]*"?\\s*\\.\\s*)?"?[a-z_][a-z0-9_"]*"?(?:\\s*\\[\\s*\\])?\\s*\\)*\\s*)*';
const DIRECT_JSONB_CAST_RE = new RegExp(`^\\s*\\)*\\s*${INTERMEDIATE_CAST_SRC}::\\s*${JSONB_TYPE_SRC}`, 'i');
const CAST_AS_JSONB_RE = new RegExp(`^\\s*\\)*\\s*${INTERMEDIATE_CAST_SRC}\\s+AS\\s+${JSONB_TYPE_SRC}`, 'i');
const AFTER_CLOSE_JSONB_RE = new RegExp(`^\\s*\\)*\\s*${INTERMEDIATE_CAST_SRC}(?:::\\s*|\\s+AS\\s+)${JSONB_TYPE_SRC}`, 'i');
const BEFORE_CLOSE_AS_JSONB_RE = new RegExp(`\\s+AS\\s+${JSONB_TYPE_SRC}\\s*$`, 'i');
const FUNC_JSONB_TAIL_RE = new RegExp(`^\\s*(?:\\)*\\s*(?:::\\s*[a-z_"]+)*)?,\\s*(?:'[^']*'|[^)]+)\\)\\s*(?:::\\s*|AS\\s+)${JSONB_TYPE_SRC}`, 'i');
const STRINGIFY_JSONB_TAIL_RE = new RegExp(`^\\s*['")]*\\s*(?:::\\s*|AS\\s+)${JSONB_TYPE_SRC}`, 'i');
const DOUBLE_DECODE_JSONB_RE = new RegExp(`(?:#>>\\s*'\\{\\}'[\\s)]*::\\s*${JSONB_TYPE_SRC}|\\bCAST\\s*\\([^;]{0,120}#>>\\s*'\\{\\}'[\\s)]*\\bAS\\s+${JSONB_TYPE_SRC})`, 'gi');
const CASE_TOKEN_RE = /\b(CASE|END)\b/gi;
const CAST_OPEN_BEFORE_PAREN_RE = /\bCAST\s*$/i;

function normalizeSqlForCastScan(sql) {
  const s = String(sql || '');
  let out = '';
  let i = 0;
  while (i < s.length) {
    if (s[i] === "'") {
      out += "''";
      i++;
      while (i < s.length) {
        if (s[i] === "'" && s[i + 1] === "'") { i += 2; continue; }
        if (s[i] === "'") { i++; break; }
        i++;
      }
    } else if (s[i] === '-' && s[i + 1] === '-') {
      out += ' ';
      i += 2;
      while (i < s.length && s[i] !== '\n') i++;
    } else if (s[i] === '/' && s[i + 1] === '*') {
      out += ' ';
      let depth = 1;
      i += 2;
      while (i < s.length && depth > 0) {
        if (s[i] === '/' && s[i + 1] === '*') { depth++; i += 2; }
        else if (s[i] === '*' && s[i + 1] === '/') { depth--; i += 2; }
        else i++;
      }
    } else {
      out += s[i++];
    }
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
    const ch = prefix[idx];
    if (ch === '(') {
      openStack.push({ isCast: CAST_OPEN_BEFORE_PAREN_RE.test(prefix.slice(0, idx)) });
    } else if (ch === ')' && openStack.length > 0) {
      openStack.pop();
    }
  }
  if (openStack.length === 0) return false;
  let extraDepth = 0;
  for (let idx = 0; idx < suffix.length && openStack.length > 0; idx++) {
    const ch = suffix[idx];
    if (ch === '(') {
      extraDepth++;
    } else if (ch === ')') {
      if (extraDepth > 0) {
        extraDepth--;
      } else {
        const entry = openStack.pop();
        if (AFTER_CLOSE_JSONB_RE.test(suffix.slice(idx + 1)) || (entry.isCast && BEFORE_CLOSE_AS_JSONB_RE.test(suffix.slice(0, idx)))) {
          return true;
        }
      }
    }
  }
  return false;
}

export function inspectRuntimeRawJsonbHygiene(ast, code, rel) {
  const violations = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'TemplateLiteral' && Array.isArray(node.expressions) && Array.isArray(node.quasis)) {
      for (let i = 0; i < node.expressions.length; i++) {
        const prevQuasi = normalizeSqlForCastScan(node.quasis[i]?.value?.raw || '');
        const nextQuasi = normalizeSqlForCastScan(node.quasis[i + 1]?.value?.raw || '');
        const prefixSql = node.quasis.slice(0, i + 1).map((q) => String(q?.value?.raw || '')).join(' __PAE_PARAM__ ');
        const suffixSql = node.quasis.slice(i + 1).map((q) => String(q?.value?.raw || '')).join(' __PAE_PARAM__ ');
        const expr = node.expressions[i];
        const hasDirectCast = DIRECT_JSONB_CAST_RE.test(nextQuasi);
        const hasCastFunc = /\bCAST\s*\(\s*\(*\s*$/i.test(prevQuasi) && CAST_AS_JSONB_RE.test(nextQuasi);
        const hasCoalesceCast = /\b(?:COALESCE|NULLIF)\s*\(\s*\(*\s*$/i.test(prevQuasi) && FUNC_JSONB_TAIL_RE.test(nextQuasi);
        const hasCaseCast = hasUnclosedCaseEndingInJsonb(prefixSql, suffixSql);
        const hasWrappedFuncCast = !hasDirectCast && !hasCastFunc && !hasCoalesceCast && hasWrappedFuncCastJsonb(prefixSql, suffixSql);
        const hasStringifyCast = !hasDirectCast && !hasCastFunc && !hasCoalesceCast && !hasCaseCast && !hasWrappedFuncCast && STRINGIFY_JSONB_TAIL_RE.test(nextQuasi) && containsJsonStringifyCall(expr);
        if (hasDirectCast || hasCastFunc || hasCoalesceCast || hasCaseCast || hasWrappedFuncCast || hasStringifyCast) {
          const line = expr?.loc?.start?.line ?? node.quasis[i + 1]?.loc?.start?.line ?? node.loc?.start?.line ?? 0;
          violations.push(`${rel}:${line} (interpolated ::json/::jsonb/CAST cast — use jsonbParam(sql, val))`);
        }
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (const child of val) { if (child && typeof child === 'object' && child.type) walk(child); }
      } else if (val && typeof val === 'object' && val.type) walk(val);
    }
  };
  walk(ast);
  DOUBLE_DECODE_JSONB_RE.lastIndex = 0;
  let match;
  while ((match = DOUBLE_DECODE_JSONB_RE.exec(String(code || ''))) !== null) {
    const line = String(code).slice(0, match.index).split('\n').length;
    violations.push(`${rel}:${line} (legacy (#>> '{}')::jsonb double-encoding unwrap)`);
  }
  return violations;
}
