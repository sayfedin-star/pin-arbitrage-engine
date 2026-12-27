/**
 * scripts/lib/dag-retired-sql-context.mjs
 *
 * Lexical scope tree, 4-pass fixpoint SQL-handle/fragment-callee resolver, and
 * bounded partial static-string candidate evaluator for Iron Gate G5 (`<= 418 NL`,
 * 0 third-party deps).
 */

const SQL_GUARDS_IMPORT_RE = /(?:^|\/)sql-guards\.mjs$/;
const SQL_FRAGMENTS_IMPORT_RE = /(?:^|\/)sql-fragments\.mjs$/;
const SQL_TAG_NAME_RE = /(?:^|_)(?:sql|tx|db)(?:$|_|[0-9])|(?:Sql|Tx|Db)(?:$|[0-9_])|^(?:sql|tx|db)(?:$|[A-Z0-9_])/;
const SQL_GUARDS_RAW_EXPORTS = new Set(['makeRawSqlFragment', 'shardModSql', 'assertSafeSqlColumn', 'resolveOptionalColumnExpr']);
const SQL_FRAGMENTS_RAW_EXPORTS = new Set(['execComposedSql', 'sqlFrag', 'fragSqlAdapter']);
const SQL_FRAGMENTS_TAG_EXPORTS = new Set(['sqlFrag', 'fragSqlAdapter']);
const DEFAULT_RAW_SQL_CALLEES = new Set([...SQL_GUARDS_RAW_EXPORTS, ...SQL_FRAGMENTS_RAW_EXPORTS]);
const SQL_CLIENT_FACTORIES = new Set(['getSqlClient', 'createSqlClient', 'attachTransactionBridge']);
const TX_CB_HELPERS = new Set(['runInTx', 'runInRetryableTx', 'runInSavepoint']);
const TX_CB_METHODS = new Set(['begin', 'savepoint', 'transaction']);
const FN_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const SCOPE_TYPES = new Set([
  'Program', 'FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression',
  'BlockStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'SwitchStatement', 'CatchClause'
]);
const MAX_CANDIDATES = 4;
const MAX_STR_LEN = 16384;
const DYN_TOKEN = ' __PAE_DYN__ ';

function unwrapChain(node) {
  let cur = node;
  while (cur && typeof cur === 'object') {
    if (cur.type === 'ChainExpression') cur = cur.expression;
    else if (cur.type === 'AwaitExpression') cur = cur.argument;
    else if (cur.type === 'SequenceExpression' && cur.expressions?.length > 0) cur = cur.expressions[cur.expressions.length - 1];
    else break;
  }
  return cur;
}

const getImportedName = (s) => (s?.imported?.type === 'Identifier' ? s.imported.name : (s?.imported?.type === 'Literal' ? String(s.imported.value ?? '') : ''));

function collectPatternNames(pat, out = []) {
  if (!pat || typeof pat !== 'object') return out;
  if (pat.type === 'Identifier') out.push(pat.name);
  else if (pat.type === 'AssignmentPattern') collectPatternNames(pat.left, out);
  else if (pat.type === 'RestElement') collectPatternNames(pat.argument, out);
  else if (pat.type === 'ArrayPattern') for (const el of (pat.elements || [])) collectPatternNames(el, out);
  else if (pat.type === 'ObjectPattern') for (const pr of (pat.properties || [])) collectPatternNames(pr.type === 'RestElement' ? pr.argument : pr.value, out);
  return out;
}

function createScope(node, parent, fnScope) {
  const self = {
    node, parent, fnScope: fnScope || null,
    shadowed: new Set(), ambiguous: new Set(),
    stringVars: new Map(), arrayVars: new Map(), localFns: new Map(),
    rawSqlCalleeVars: new Set(), sqlTagVars: new Set(), sqlNsVars: new Set(), buildSqlOrFragVars: new Set(),
    lookupMap(k, name) {
      for (let c = self; c; c = c.parent) {
        if (c.ambiguous.has(name)) return null;
        if (c[k].has(name)) return c[k].get(name);
        if (c.shadowed.has(name)) return null;
      }
      return null;
    },
    lookupFlag(k, name, fb) {
      for (let c = self; c; c = c.parent) {
        if (c.ambiguous.has(name)) return false;
        if (c[k].has(name)) return true;
        if (c.shadowed.has(name)) return false;
      }
      return fb;
    },
    lookupStrings: (n) => self.lookupMap('stringVars', n),
    lookupArrays: (n) => self.lookupMap('arrayVars', n),
    isRawSqlCallee: (n) => self.lookupFlag('rawSqlCalleeVars', n, DEFAULT_RAW_SQL_CALLEES.has(n)),
    isSqlNamespace: (n) => self.lookupFlag('sqlNsVars', n, false),
    isBuildSqlOrFrag: (n) => self.lookupFlag('buildSqlOrFragVars', n, n === 'buildSqlOrFrag'),
    isSqlTag(n) {
      for (let c = self; c; c = c.parent) {
        if (c.sqlTagVars.has(n)) return true;
        if (c.shadowed.has(n)) return SQL_TAG_NAME_RE.test(n);
      }
      return SQL_TAG_NAME_RE.test(n);
    },
    lookupLocalFn(n) {
      for (let c = self; c; c = c.parent) {
        if (c.localFns.has(n)) return c.localFns.get(n);
        if (c.shadowed.has(n)) return null;
      }
      return null;
    }
  };
  if (!self.fnScope) self.fnScope = self;
  return self;
}

const addUniqueCapped = (out, val) => {
  if (typeof val === 'string' && val.length <= MAX_STR_LEN && out.length < MAX_CANDIDATES && !out.includes(val)) out.push(val);
};

function combineLists(aList, bList) {
  const out = [];
  for (let i = 0; i < aList.length; i++) {
    for (let j = 0; j < bList.length; j++) {
      addUniqueCapped(out, `${aList[i]}${bList[j]}`);
      if (out.length >= MAX_CANDIDATES) return out;
    }
  }
  return out;
}

export function isStringRawTag(tagNode, scope) {
  const t = unwrapChain(tagNode);
  const obj = t?.type === 'MemberExpression' ? unwrapChain(t.object) : null;
  return Boolean(obj?.type === 'Identifier' && obj.name === 'String' && getMemberPropName(t, scope) === 'raw');
}

export function getMemberPropName(memberNode, scope) {
  const n = unwrapChain(memberNode);
  if (!n || n.type !== 'MemberExpression') return '';
  if (!n.computed && n.property?.type === 'Identifier') return n.property.name;
  if (!n.computed) return '';
  const cands = resolveStaticCandidates(n.property, scope, { allowPartial: false, depth: 0 });
  return cands?.length === 1 ? cands[0] : '';
}

function getObjectPatternPropKey(prop, scope) {
  if (!prop || prop.type !== 'Property') return '';
  if (!prop.computed && prop.key?.type === 'Identifier') return prop.key.name;
  const cands = resolveStaticCandidates(prop.key, scope, { allowPartial: false, depth: 0 });
  return cands?.length === 1 ? cands[0] : '';
}

export function resolveStaticCandidates(node, scope, { allowPartial = false, depth = 0 } = {}) {
  const n = unwrapChain(node);
  if (!n || typeof n !== 'object' || depth > 10) return null;
  if (n.type === 'Literal' && typeof n.value === 'string') return n.value.length <= MAX_STR_LEN ? [n.value] : null;
  if (n.type === 'Identifier') return scope?.lookupStrings(n.name) || null;
  if (n.type === 'TaggedTemplateExpression' && isStringRawTag(n.tag, scope)) {
    return resolveStaticCandidates(n.quasi, scope, { allowPartial, depth: depth + 1 });
  }
  if (n.type === 'ConditionalExpression' || n.type === 'LogicalExpression') {
    const out = [];
    for (const side of (n.type === 'ConditionalExpression' ? [n.consequent, n.alternate] : [n.left, n.right])) {
      const sub = resolveStaticCandidates(side, scope, { allowPartial, depth: depth + 1 });
      if (sub) for (const s of sub) addUniqueCapped(out, s);
    }
    return out.length > 0 ? out : null;
  }
  if (n.type === 'TemplateLiteral' && Array.isArray(n.quasis)) {
    let acc = [''];
    let hasStatic = false;
    for (let i = 0; i < n.quasis.length; i++) {
      const q = String(n.quasis[i]?.value?.cooked ?? n.quasis[i]?.value?.raw ?? '');
      if (q.length > 0) hasStatic = true;
      acc = combineLists(acc, [q]);
      if (i < (n.expressions?.length || 0)) {
        const sub = resolveStaticCandidates(n.expressions[i], scope, { allowPartial, depth: depth + 1 });
        if (sub?.length) { hasStatic = true; acc = combineLists(acc, sub); }
        else if (allowPartial) acc = combineLists(acc, [DYN_TOKEN]);
        else return null;
      }
      if (acc.length === 0) return null;
    }
    return hasStatic ? acc : null;
  }
  if (n.type === 'BinaryExpression' && n.operator === '+') {
    const l = resolveStaticCandidates(n.left, scope, { allowPartial, depth: depth + 1 });
    const r = resolveStaticCandidates(n.right, scope, { allowPartial, depth: depth + 1 });
    if (l && r) return combineLists(l, r);
    if (!allowPartial || (!l && !r)) return null;
    return l ? combineLists(l, [DYN_TOKEN]) : combineLists([DYN_TOKEN], r);
  }
  if (n.type === 'CallExpression' && n.callee?.type === 'MemberExpression') {
    const prop = getMemberPropName(n.callee, scope);
    if (prop === 'join') {
      const obj = unwrapChain(n.callee.object);
      const sepCands = n.arguments?.length > 0 ? resolveStaticCandidates(n.arguments[0], scope, { allowPartial: false, depth: depth + 1 }) : [','];
      if (!sepCands?.length) return null;
      const sep = sepCands[0];
      if (obj?.type === 'ArrayExpression') {
        const parts = [];
        let anyStatic = false;
        for (const el of (obj.elements || [])) {
          const c = resolveStaticCandidates(el, scope, { allowPartial, depth: depth + 1 });
          if (c?.length) { anyStatic = true; parts.push(c[0]); }
          else if (allowPartial) parts.push(DYN_TOKEN);
          else return null;
        }
        return anyStatic ? [parts.join(sep)].filter((s) => s.length <= MAX_STR_LEN) : null;
      }
      if (obj?.type === 'Identifier') {
        const arr = scope?.lookupArrays(obj.name);
        return arr?.length ? [arr.join(sep)].filter((s) => s.length <= MAX_STR_LEN) : null;
      }
    }
    if (prop === 'concat') {
      let acc = resolveStaticCandidates(n.callee.object, scope, { allowPartial, depth: depth + 1 });
      let anyStatic = Boolean(acc?.length);
      if (!acc) acc = allowPartial ? [DYN_TOKEN] : null;
      if (!acc) return null;
      for (const arg of (n.arguments || [])) {
        const sub = resolveStaticCandidates(arg, scope, { allowPartial, depth: depth + 1 });
        if (sub?.length) { anyStatic = true; acc = combineLists(acc, sub); }
        else if (allowPartial) acc = combineLists(acc, [DYN_TOKEN]);
        else return null;
      }
      return anyStatic && acc.length > 0 ? acc : null;
    }
  }
  return null;
}

export function isSqlTagExpr(node, scope) {
  const n = unwrapChain(node);
  if (!n || typeof n !== 'object') return false;
  if (n.type === 'Identifier') return Boolean(scope?.isSqlTag(n.name));
  if (n.type === 'MemberExpression') {
    const prop = getMemberPropName(n, scope);
    if (!prop) return false;
    if (prop === 'noRetry') return isSqlTagExpr(n.object, scope);
    const obj = unwrapChain(n.object);
    if (SQL_FRAGMENTS_TAG_EXPORTS.has(prop) && obj?.type === 'Identifier' && scope?.isSqlNamespace(obj.name)) return true;
    return SQL_TAG_NAME_RE.test(prop);
  }
  if (n.type === 'CallExpression') {
    const c = unwrapChain(n.callee);
    if (c?.type === 'Identifier' && SQL_CLIENT_FACTORIES.has(c.name)) return true;
    if (c?.type === 'MemberExpression') {
      const prop = getMemberPropName(c, scope);
      if (prop === 'bind' || prop === 'reserve') return isSqlTagExpr(c.object, scope);
    }
    return isSqlTagExpr(c, scope);
  }
  return false;
}

export function isSqlFragmentCalleeExpr(callee, scope) {
  const c = unwrapChain(callee);
  if (!c || typeof c !== 'object') return false;
  if (isSqlTagExpr(c, scope)) return true;
  if (c.type === 'Identifier') return Boolean(scope?.isRawSqlCallee(c.name));
  if (c.type === 'MemberExpression') {
    const prop = getMemberPropName(c, scope);
    if (prop === 'unsafe') return true;
    if (DEFAULT_RAW_SQL_CALLEES.has(prop)) {
      const obj = unwrapChain(c.object);
      return Boolean(obj?.type === 'Identifier' && scope?.isSqlNamespace(obj.name));
    }
    if (prop === 'call' || prop === 'apply') return isSqlFragmentCalleeExpr(c.object, scope);
  }
  if (c.type === 'CallExpression' && c.callee?.type === 'MemberExpression') {
    const prop = getMemberPropName(c.callee, scope);
    if (prop === 'bind') return isSqlFragmentCalleeExpr(c.callee.object, scope);
    const obj = unwrapChain(c.callee.object);
    if (obj?.type === 'Identifier' && obj.name === 'Reflect' && prop === 'get') {
      const key = resolveStaticCandidates(c.arguments?.[1], scope, { allowPartial: false })?.[0] || '';
      if (key === 'unsafe') return true;
      const tgt = unwrapChain(c.arguments?.[0]);
      if (DEFAULT_RAW_SQL_CALLEES.has(key)) return Boolean(tgt?.type === 'Identifier' && scope?.isSqlNamespace(tgt.name));
    }
  }
  return false;
}

export function isReflectApplySqlCall(callNode, scope) {
  const c = unwrapChain(callNode?.callee);
  const obj = c?.type === 'MemberExpression' ? unwrapChain(c.object) : null;
  return Boolean(obj?.type === 'Identifier' && obj.name === 'Reflect' && getMemberPropName(c, scope) === 'apply' && isSqlFragmentCalleeExpr(callNode.arguments?.[0], scope));
}

const resolveCallbackFn = (argNode, scope) => {
  const n = unwrapChain(argNode);
  if (!n) return null;
  if (n.type === 'ArrowFunctionExpression' || n.type === 'FunctionExpression') return n;
  return n.type === 'Identifier' ? (scope?.lookupLocalFn(n.name) || null) : null;
};

export function buildLexicalSqlContext(ast) {
  const rootScope = createScope(ast, null, null);
  const scopeByNode = new WeakMap([[ast, rootScope]]);
  const declEntries = [];
  const callEntries = [];

  for (const stmt of (ast.body || [])) {
    if (stmt?.type !== 'ImportDeclaration') continue;
    const src = String(stmt.source?.value || '').replace(/\\/g, '/');
    const isGuards = SQL_GUARDS_IMPORT_RE.test(src);
    const isFrags = SQL_FRAGMENTS_IMPORT_RE.test(src);
    for (const spec of (stmt.specifiers || [])) {
      const local = spec.local?.name;
      if (!local) continue;
      rootScope.shadowed.add(local);
      if (spec.type === 'ImportNamespaceSpecifier' && (isGuards || isFrags)) rootScope.sqlNsVars.add(local);
      else if (spec.type === 'ImportSpecifier') {
        const imp = getImportedName(spec);
        if (isGuards && SQL_GUARDS_RAW_EXPORTS.has(imp)) rootScope.rawSqlCalleeVars.add(local);
        if (isFrags && SQL_FRAGMENTS_RAW_EXPORTS.has(imp)) rootScope.rawSqlCalleeVars.add(local);
        if (isFrags && SQL_FRAGMENTS_TAG_EXPORTS.has(imp)) rootScope.sqlTagVars.add(local);
        if (isFrags && imp === 'buildSqlOrFrag') rootScope.buildSqlOrFragVars.add(local);
      }
    }
  }

  const markAmbiguous = (name, scope) => {
    for (let c = scope; c; c = c.parent) if (c.shadowed.has(name) || !c.parent) { c.ambiguous.add(name); return; }
  };

  const buildScopes = (node, curScope) => {
    if (!node || typeof node !== 'object') return;
    let nextScope = curScope;
    if (node !== ast && SCOPE_TYPES.has(node.type)) {
      nextScope = createScope(node, curScope, FN_TYPES.has(node.type) ? null : curScope.fnScope);
      scopeByNode.set(node, nextScope);
      if (FN_TYPES.has(node.type)) {
        if (node.type === 'FunctionDeclaration' && node.id?.name) { curScope.shadowed.add(node.id.name); curScope.localFns.set(node.id.name, node); }
        for (const p of (node.params || [])) for (const name of collectPatternNames(p)) nextScope.shadowed.add(name);
      } else if (node.type === 'CatchClause' && node.param) {
        for (const name of collectPatternNames(node.param)) nextScope.shadowed.add(name);
      }
    }
    if (node.type === 'VariableDeclaration') {
      const target = node.kind === 'var' ? nextScope.fnScope : nextScope;
      for (const d of (node.declarations || [])) {
        for (const name of collectPatternNames(d.id)) {
          if (target.shadowed.has(name)) target.ambiguous.add(name);
          target.shadowed.add(name);
        }
        if (d.id?.type === 'Identifier' && d.init && FN_TYPES.has(unwrapChain(d.init)?.type)) target.localFns.set(d.id.name, unwrapChain(d.init));
        if (d.init) declEntries.push({ id: d.id, init: d.init, scope: target });
      }
    } else if (node.type === 'AssignmentExpression') {
      for (const name of collectPatternNames(node.left)) markAmbiguous(name, nextScope);
    } else if (node.type === 'UpdateExpression' && node.argument?.type === 'Identifier') {
      markAmbiguous(node.argument.name, nextScope);
    } else if (node.type === 'CallExpression') {
      callEntries.push({ node, scope: nextScope });
    }
    for (const key in node) {
      if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) { for (let i = 0; i < val.length; i++) if (val[i]?.type) buildScopes(val[i], nextScope); }
      else if (val?.type) buildScopes(val, nextScope);
    }
  };
  buildScopes(ast, rootScope);

  const addBag = (bag, name) => (!bag.has(name) ? (bag.add(name), 1) : 0);
  const tagCb = (cbArg, scope, idx, key) => {
    const fn = resolveCallbackFn(cbArg, scope);
    const sc = fn ? scopeByNode.get(fn) : null;
    return sc && fn.params?.[idx]?.type === 'Identifier' ? addBag(sc[key], fn.params[idx].name) : 0;
  };

  for (let pass = 0; pass < 4; pass++) {
    let changed = 0;
    for (let i = 0; i < callEntries.length; i++) {
      const { node, scope } = callEntries[i];
      const c = unwrapChain(node.callee);
      const args = node.arguments || [];
      const isBsof = (c?.type === 'Identifier' && scope.isBuildSqlOrFrag(c.name)) ||
        (c?.type === 'MemberExpression' && getMemberPropName(c, scope) === 'buildSqlOrFrag' &&
          unwrapChain(c.object)?.type === 'Identifier' && scope.isSqlNamespace(unwrapChain(c.object).name));
      if (isBsof && args[1]) { changed += tagCb(args[1], scope, 0, 'sqlTagVars') + tagCb(args[1], scope, 1, 'rawSqlCalleeVars'); continue; }
      if (c?.type === 'Identifier' && TX_CB_HELPERS.has(c.name)) {
        changed += tagCb(c.name === 'runInSavepoint' ? args[2] : args[1], scope, 0, 'sqlTagVars');
      } else if (c?.type === 'MemberExpression' && TX_CB_METHODS.has(getMemberPropName(c, scope)) && isSqlTagExpr(c.object, scope)) {
        if (getMemberPropName(c, scope) === 'transaction' && args[0]?.type === 'ArrayExpression') {
          for (const el of (args[0].elements || [])) changed += tagCb(el, scope, 0, 'sqlTagVars');
        } else {
          for (let j = args.length - 1; j >= 0; j--) if (resolveCallbackFn(args[j], scope)) { changed += tagCb(args[j], scope, 0, 'sqlTagVars'); break; }
        }
      }
    }
    for (let i = 0; i < declEntries.length; i++) {
      const { id, init, scope } = declEntries[i];
      const rhs = unwrapChain(init);
      if (!rhs) continue;
      if (id?.type === 'Identifier' && !scope.ambiguous.has(id.name)) {
        const name = id.name;
        if (rhs.type === 'Identifier' && scope.isSqlNamespace(rhs.name)) changed += addBag(scope.sqlNsVars, name);
        if (isSqlTagExpr(rhs, scope)) changed += addBag(scope.sqlTagVars, name);
        if (isSqlFragmentCalleeExpr(rhs, scope)) changed += addBag(scope.rawSqlCalleeVars, name);
        if (rhs.type === 'ArrayExpression' && !scope.arrayVars.has(name)) {
          const elems = (rhs.elements || []).map((el) => resolveStaticCandidates(el, scope, { allowPartial: true })?.[0] ?? null);
          if (elems.length > 0 && elems.every((s) => s !== null)) { scope.arrayVars.set(name, elems); changed++; }
        } else if (!scope.stringVars.has(name)) {
          const cands = resolveStaticCandidates(rhs, scope, { allowPartial: true });
          if (cands?.length) { scope.stringVars.set(name, cands); changed++; }
        }
      } else if (id?.type === 'ObjectPattern') {
        const isNs = rhs.type === 'Identifier' && scope.isSqlNamespace(rhs.name);
        for (const prop of (id.properties || [])) {
          if (prop.type !== 'Property') continue;
          const key = getObjectPatternPropKey(prop, scope);
          const tgt = prop.value?.type === 'AssignmentPattern' ? prop.value.left : prop.value;
          if (tgt?.type !== 'Identifier' || scope.ambiguous.has(tgt.name)) continue;
          if (key === 'unsafe' || (isNs && DEFAULT_RAW_SQL_CALLEES.has(key))) changed += addBag(scope.rawSqlCalleeVars, tgt.name);
          if (isNs && SQL_FRAGMENTS_TAG_EXPORTS.has(key)) changed += addBag(scope.sqlTagVars, tgt.name);
          if (isNs && key === 'buildSqlOrFrag') changed += addBag(scope.buildSqlOrFragVars, tgt.name);
        }
      }
    }
    if (changed === 0) break;
  }
  return { rootScope, scopeByNode };
}
