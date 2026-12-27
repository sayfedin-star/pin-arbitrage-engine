/**
 * scripts/lib/dag-db-safety-hygiene.mjs
 *
 * Iron Gates G2 & G6 (`<= 418 NL`, 0 third-party deps, 0 comment suppressions):
 *   - Gate G2: AST outer-`sql` tx leak guard (`.begin`, `.savepoint`, `.transaction`,
 *     `runInTx`, `runInRetryableTx`, `runInSavepoint`, `attachTransactionBridge`, nested closures,
 *     any param name, `jsonbParam`/`execComposedSql` arg passes; ignores non-calling `typeof`).
 *   - Gate G6: Zero-heuristic AST guard requiring fail-closed fatal-PG propagation on
 *     non-teardown SQL `.catch()`, 2-arg `.then(onFulfilled, onRejected)`, and SQL `Promise.allSettled()`.
 */

import path from 'node:path';
import { getMemberPropertyName as getPropName } from './dag-test-hygiene.mjs';
import {
  FN_TYPES,
  FATAL_GUARDS,
  lineAt,
  forEachChild,
  walkAst,
  unwrapExpr,
  isNonZeroExitExpr,
  stmtFails,
  stmtsFail,
  extractReturnedExpr,
  classifyCatchReceiver,
  collectSqlTaintSets,
  isSqlAllSettledGuarded
} from './dag-db-safety-sql-catch.mjs';

const TX_METHODS = new Set(['begin', 'savepoint', 'transaction']);
const TX_HELPERS = new Set(['runInTx', 'runInRetryableTx']);

function collectPatternNames(p, out = new Set()) {
  if (!p || typeof p !== 'object') return out;
  if (p.type === 'Identifier') out.add(p.name);
  else if (p.type === 'AssignmentPattern') collectPatternNames(p.left, out);
  else if (p.type === 'RestElement') collectPatternNames(p.argument, out);
  else if (p.type === 'ArrayPattern') for (const e of (p.elements || [])) collectPatternNames(e, out);
  else if (p.type === 'ObjectPattern') for (const pr of (p.properties || [])) collectPatternNames(pr.type === 'RestElement' ? pr.argument : pr.value, out);
  return out;
}

function extractHandlePath(expr) {
  const n = unwrapExpr(expr);
  if (!n) return null;
  if (n.type === 'Identifier') return n.name;
  if (n.type === 'CallExpression') {
    const c = unwrapExpr(n.callee);
    return (c?.type === 'Identifier' ? c.name : getPropName(c)) === 'attachTransactionBridge' ? extractHandlePath(n.arguments?.[0]) : null;
  }
  if (n.type === 'MemberExpression') {
    const prop = getPropName(n);
    const base = prop ? extractHandlePath(n.object) : null;
    return base ? (prop === 'noRetry' ? base : `${base}.${prop}`) : null;
  }
  return null;
}

const matchesForbidden = (p, set) => { if (!p) return null; for (const f of set) if (p === f || p.startsWith(`${f}.`)) return f; return null; };
const dropShadowed = (set, locals) => (!locals?.size ? set : new Set([...set].filter((p) => !locals.has(p.split('.')[0]))));
const expandAliases = (seed, edges) => { const out = new Set([seed]); for (const cur of out) for (const nb of (edges.get(cur) || [])) out.add(nb); return out; };

const collectScopeAliasesAndFns = (ast) => {
  const aliasEdges = new Map();
  const localFns = new Map();
  const link = (a, b) => { if (!a || !b || a === b) return; (aliasEdges.get(a) || aliasEdges.set(a, new Set()).get(a)).add(b); (aliasEdges.get(b) || aliasEdges.set(b, new Set()).get(b)).add(a); };
  walkAst(ast, null, (n) => {
    if (n.type === 'FunctionDeclaration' && n.id?.name) localFns.set(n.id.name, n);
    else if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier' && n.init) {
      const init = unwrapExpr(n.init);
      if (init?.type === 'ArrowFunctionExpression' || init?.type === 'FunctionExpression') localFns.set(n.id.name, init);
      else if (init?.type === 'LogicalExpression' && init.operator === '||') { link(n.id.name, extractHandlePath(init.left)); link(n.id.name, extractHandlePath(init.right)); }
      else link(n.id.name, extractHandlePath(init));
    }
  });
  return { aliasEdges, localFns };
};

function extractTxCallSpec(call, localFns) {
  const c = unwrapExpr(call.callee);
  const args = call.arguments || [];
  const toCb = (a) => {
    const n = unwrapExpr(a);
    return !n ? null : (n.type === 'ArrowFunctionExpression' || n.type === 'FunctionExpression' ? n : (n.type === 'Identifier' && localFns?.has(n.name) ? localFns.get(n.name) : null));
  };
  if (c?.type === 'MemberExpression' && TX_METHODS.has(getPropName(c))) {
    const outerPath = extractHandlePath(c.object);
    if (!outerPath) return null;
    if (getPropName(c) === 'transaction' && args[0]?.type === 'ArrayExpression') {
      const cbs = args[0].elements.map(toCb).filter(Boolean);
      return cbs.length ? { outerPath, callbacks: cbs } : null;
    }
    const cb = [...args].reverse().map(toCb).find(Boolean);
    return cb ? { outerPath, callbacks: [cb] } : null;
  }
  if (c?.type === 'Identifier' && (TX_HELPERS.has(c.name) || c.name === 'runInSavepoint')) {
    const outerPath = extractHandlePath(args[0]);
    const cb = toCb(c.name === 'runInSavepoint' ? args[2] : args[1]);
    return outerPath && cb ? { outerPath, callbacks: [cb] } : null;
  }
  return null;
}

function findForbiddenArgLeak(expr, forbidden) {
  if (!expr || typeof expr !== 'object' || (expr.type === 'UnaryExpression' && expr.operator === 'typeof') || FN_TYPES.has(expr.type)) return null;
  const p = extractHandlePath(expr);
  const hit = matchesForbidden(p, forbidden);
  if (hit && (!p.includes('.') || p === hit || forbidden.has(p))) return hit;
  if (expr.type === 'ObjectExpression') { for (const pr of (expr.properties || [])) { const h = findForbiddenArgLeak(pr.type === 'SpreadElement' ? pr.argument : pr.value, forbidden); if (h) return h; } }
  else if (expr.type === 'ArrayExpression') { for (const el of (expr.elements || [])) { const h = findForbiddenArgLeak(el, forbidden); if (h) return h; } }
  else if (expr.type === 'SpreadElement' || expr.type === 'AwaitExpression') return findForbiddenArgLeak(expr.argument, forbidden);
  else if (expr.type === 'ConditionalExpression') return findForbiddenArgLeak(expr.consequent, forbidden) || findForbiddenArgLeak(expr.alternate, forbidden);
  else if (expr.type === 'LogicalExpression') return findForbiddenArgLeak(expr.left, forbidden) || findForbiddenArgLeak(expr.right, forbidden);
  else if (expr.type === 'ChainExpression') return findForbiddenArgLeak(expr.expression, forbidden);
  return null;
}

function inspectTxCallbackBody(fnNode, initForbidden, aliasEdges, localFns, rel, code, violations, visited) {
  const params = new Set();
  for (const p of (fnNode.params || [])) collectPatternNames(p, params);
  const startForbidden = dropShadowed(initForbidden, params);
  if (!startForbidden.size) return;
  const visit = (node, forbidden) => {
    if (!node || typeof node !== 'object' || !forbidden.size || (node.type === 'UnaryExpression' && node.operator === 'typeof')) return;
    let active = forbidden;
    if (node !== fnNode && FN_TYPES.has(node.type)) {
      const locals = new Set(node.id?.name ? [node.id.name] : []);
      for (const p of (node.params || [])) collectPatternNames(p, locals);
      active = dropShadowed(forbidden, locals);
    } else if (node.type === 'CatchClause' && node.param) {
      active = dropShadowed(forbidden, collectPatternNames(node.param));
    } else if (node.type === 'BlockStatement') {
      const blockLocals = new Set();
      const added = new Set();
      for (const st of (node.body || [])) {
        if (st.type === 'VariableDeclaration') {
          for (const d of (st.declarations || [])) {
            const ip = d.init ? extractHandlePath(d.init) : null;
            if (d.id?.type === 'Identifier' && ip && matchesForbidden(ip, forbidden)) added.add(d.id.name);
            else collectPatternNames(d.id, blockLocals);
          }
        } else if (st.type === 'FunctionDeclaration' && st.id?.name) blockLocals.add(st.id.name);
      }
      active = dropShadowed(forbidden, blockLocals);
      if (added.size) active = new Set([...active, ...added]);
    }
    if (node.type === 'TaggedTemplateExpression') {
      const hit = matchesForbidden(extractHandlePath(node.tag), active);
      if (hit) violations.push(`${rel}:${lineAt(code, node.start)} (G2 tx leak: outer "${hit}" tagged template inside transaction)`);
    } else if (node.type === 'CallExpression' || node.type === 'NewExpression') {
      const cHit = matchesForbidden(extractHandlePath(node.callee), active);
      if (cHit) violations.push(`${rel}:${lineAt(code, node.start)} (G2 tx leak: outer "${cHit}" call inside transaction)`);
      for (const arg of (node.arguments || [])) {
        const aHit = findForbiddenArgLeak(arg, active);
        if (aHit) violations.push(`${rel}:${lineAt(code, arg.start)} (G2 tx leak: outer "${aHit}" passed as argument inside transaction)`);
      }
      const nested = node.type === 'CallExpression' ? extractTxCallSpec(node, localFns) : null;
      if (nested) {
        const nf = new Set([...active, ...expandAliases(nested.outerPath, aliasEdges)]);
        for (const cb of nested.callbacks) {
          const k = `${cb.start}:${[...nf].sort().join(',')}`;
          if (!visited.has(k)) { visited.add(k); inspectTxCallbackBody(cb, nf, aliasEdges, localFns, rel, code, violations, visited); }
        }
      }
    }
    forEachChild(node, (c) => visit(c, active));
  };
  visit(fnNode.body, startForbidden);
}

function inspectFileTxLeakHygiene(ast, code, rel) {
  if (!ast || typeof ast !== 'object') return [];
  const { aliasEdges, localFns } = collectScopeAliasesAndFns(ast);
  const violations = [];
  const visited = new Set();
  walkAst(ast, null, (n) => {
    const spec = n.type === 'CallExpression' ? extractTxCallSpec(n, localFns) : null;
    if (!spec) return;
    const forbidden = expandAliases(spec.outerPath, aliasEdges);
    for (const cb of spec.callbacks) {
      const k = `${cb.start}:${[...forbidden].sort().join(',')}`;
      if (!visited.has(k)) { visited.add(k); inspectTxCallbackBody(cb, forbidden, aliasEdges, localFns, rel, code, violations, visited); }
    }
  });
  return [...new Set(violations)];
}

const isFatalCall = (node, errName) => { const n = unwrapExpr(node); return Boolean(n?.type === 'CallExpression' && FATAL_GUARDS.has(n.callee?.name) && n.arguments?.[0]?.name === errName); };
const isUncondFatalTest = (node, errName) => { const n = unwrapExpr(node); return Boolean(n && (isFatalCall(n, errName) || (n.type === 'LogicalExpression' && n.operator === '||' && (isUncondFatalTest(n.left, errName) || isUncondFatalTest(n.right, errName))))); };
const isDeferredFatalTest = (node, errName, targetVar) => {
  const n = unwrapExpr(node);
  if (!n) return false;
  if (isUncondFatalTest(n, errName)) return true;
  const isNotT = (x) => { const u = unwrapExpr(x); return u?.type === 'UnaryExpression' && u.operator === '!' && unwrapExpr(u.argument)?.name === targetVar; };
  return n.type === 'LogicalExpression' && n.operator === '&&' && ((isUncondFatalTest(n.left, errName) && isNotT(n.right)) || (isUncondFatalTest(n.right, errName) && isNotT(n.left)));
};
const extractDeferredAssign = (st, errName) => {
  if (!st) return null;
  if (st.type === 'BlockStatement') { for (const s of (st.body || [])) { const v = extractDeferredAssign(s, errName); if (v) return v; } return null; }
  const e = st.type === 'ExpressionStatement' ? st.expression : null;
  return e?.type === 'AssignmentExpression' && e.operator === '=' && e.left?.type === 'Identifier' && e.right?.name === errName ? e.left.name : null;
};
const hasLaterThrow = (enc, v, pos) => { let ok = false; if (enc && v) walkAst(enc, null, (n) => { if (ok) return false; if (n.type === 'ThrowStatement' && n.start > pos && n.argument?.name === v) { ok = true; return false; } }); return ok; };
const hasEarlyReturn = (st) => { let out = false; walkAst(st, null, (n) => { if (FN_TYPES.has(n.type)) return false; if (n.type === 'ReturnStatement') { out = true; return false; } }); return out; };

function isFnFailClosed(fn, enclosing, catchEnd) {
  if (!fn || !FN_TYPES.has(fn.type) || !fn.body) return false;
  const errName = fn.params?.[0]?.type === 'Identifier' ? fn.params[0].name : null;
  if (fn.body.type !== 'BlockStatement') return isNonZeroExitExpr(fn.body);
  const stmts = fn.body.body || [];
  if (stmtsFail(stmts)) return true;
  if (!errName) return false;
  for (let i = 0; i < stmts.length; i++) {
    const st = stmts[i];
    if (st.type === 'ReturnStatement') return false;
    const directAssign = extractDeferredAssign(st, errName);
    if (directAssign && hasLaterThrow(enclosing, directAssign, catchEnd)) return true;
    if (st.type === 'IfStatement') {
      if (isUncondFatalTest(st.test, errName) && stmtFails(st.consequent)) return true;
      const v = extractDeferredAssign(st.consequent, errName);
      if (v && isDeferredFatalTest(st.test, errName, v) && hasLaterThrow(enclosing, v, catchEnd)) return true;
      const neg = unwrapExpr(st.test);
      if (neg?.type === 'UnaryExpression' && neg.operator === '!' && isFatalCall(neg.argument, errName) && hasEarlyReturn(st.consequent) && stmtsFail(stmts.slice(i + 1))) return true;
      if (hasEarlyReturn(st)) return false;
    }
  }
  return false;
}

function resolveFnDef(name, ast, filePath, parsedByFile) {
  let local = null;
  walkAst(ast, null, (n) => {
    if (local) return false;
    if ((n.type === 'FunctionDeclaration' && n.id?.name === name) || (n.type === 'VariableDeclarator' && n.id?.name === name && FN_TYPES.has(n.init?.type))) {
      local = n.type === 'FunctionDeclaration' ? n : n.init;
      return false;
    }
  });
  if (local || !filePath || !parsedByFile) return local;
  const dir = path.dirname(filePath);
  for (const st of (ast?.body || [])) {
    if (st.type !== 'ImportDeclaration' || !st.source?.value?.startsWith('.')) continue;
    for (const sp of (st.specifiers || [])) {
      if (sp.type !== 'ImportSpecifier' || sp.local?.name !== name) continue;
      const tgtAst = parsedByFile.get(path.resolve(dir, st.source.value))?.ast;
      if (!tgtAst) continue;
      const expName = sp.imported.name;
      const locals = new Map();
      for (const s of (tgtAst.body || [])) {
        if (s.type === 'FunctionDeclaration' && s.id?.name) locals.set(s.id.name, s);
        else if (s.type === 'VariableDeclaration') { for (const d of (s.declarations || [])) if (d.id?.name && FN_TYPES.has(d.init?.type)) locals.set(d.id.name, d.init); }
        else if (s.type === 'ExportNamedDeclaration' && !s.source) {
          if (s.declaration?.type === 'FunctionDeclaration' && s.declaration.id?.name === expName) return s.declaration;
          if (s.declaration?.type === 'VariableDeclaration') { for (const d of (s.declaration.declarations || [])) if (d.id?.name === expName && FN_TYPES.has(d.init?.type)) return d.init; }
          for (const es of (s.specifiers || [])) if (es.exported?.name === expName && locals.has(es.local?.name)) return locals.get(es.local.name);
        }
      }
    }
  }
  return null;
}

const isFactoryFailClosed = (fn) => {
  if (!fn || !FN_TYPES.has(fn.type)) return false;
  if (fn.body?.type !== 'BlockStatement') return isFnFailClosed(unwrapExpr(fn.body), null, 0);
  const rets = [];
  walkAst(fn.body, null, (n) => { if (n !== fn && FN_TYPES.has(n.type)) return false; if (n.type === 'ReturnStatement') rets.push(n.argument); });
  return rets.length > 0 && rets.every((r) => isFnFailClosed(unwrapExpr(r), null, 0));
};

function isDeferredErrorEnvelopeGuarded(fn, parent, enclosing, callEnd) {
  if (!fn || !FN_TYPES.has(fn.type) || !enclosing) return false;
  const errName = fn.params?.[0]?.type === 'Identifier' ? fn.params[0].name : null;
  const ret = errName ? extractReturnedExpr(fn) : null;
  if (!ret || ret.type !== 'ObjectExpression') return false;
  const preservesErr = (ret.properties || []).some((pr) => pr.type === 'Property' && unwrapExpr(pr.value)?.type === 'Identifier' && unwrapExpr(pr.value).name === errName);
  const envVar = parent?.type === 'VariableDeclarator' && parent.id?.type === 'Identifier' ? parent.id.name : null;
  if (!preservesErr || !envVar) return false;
  let envUsed = false;
  let fatalThrown = false;
  const okFlag = (x) => {
    const u = unwrapExpr(x);
    if (!u || u.type === 'BinaryExpression') return false;
    if (u.type === 'LogicalExpression' && u.operator === '&&') return okFlag(u.left) && okFlag(u.right);
    return u.type === 'Identifier' || u.type === 'MemberExpression' || (u.type === 'UnaryExpression' && u.operator === '!' && (unwrapExpr(u.argument)?.type === 'Identifier' || unwrapExpr(u.argument)?.type === 'MemberExpression'));
  };
  const isUnnarrowedEnvelopeFatal = (test) => {
    const t = unwrapExpr(test);
    if (!t) return false;
    if (t.type === 'CallExpression' && FATAL_GUARDS.has(t.callee?.name)) return true;
    if (t.type === 'LogicalExpression' && t.operator === '||') return isUnnarrowedEnvelopeFatal(t.left) || isUnnarrowedEnvelopeFatal(t.right);
    return t.type === 'LogicalExpression' && t.operator === '&&' && ((isUnnarrowedEnvelopeFatal(t.left) && (okFlag(t.right) || isUnnarrowedEnvelopeFatal(t.right))) || (isUnnarrowedEnvelopeFatal(t.right) && okFlag(t.left)));
  };
  walkAst(enclosing, null, (n, p) => {
    if (n !== enclosing && FN_TYPES.has(n.type)) return false;
    if (n.start <= callEnd) return;
    if (n.type === 'Identifier' && n.name === envVar && !(p?.type === 'MemberExpression' && !p.computed && p.property === n)) envUsed = true;
    if (n.type === 'IfStatement' && isUnnarrowedEnvelopeFatal(n.test) && stmtFails(n.consequent)) fatalThrown = true;
  });
  return envUsed && fatalThrown;
}

function inspectFileSilentSqlCatchHygiene(ast, code, rel, parsedByFile = null, filePath = null) {
  if (!ast || typeof ast !== 'object') return [];
  const violations = [];
  const sets = collectSqlTaintSets(ast);
  const checkHandler = (h, enclosing, callEnd) => (
    FN_TYPES.has(h?.type) ? isFnFailClosed(h, enclosing, callEnd)
      : (h?.type === 'Identifier' ? isFnFailClosed(resolveFnDef(h.name, ast, filePath, parsedByFile), null, 0)
      : (h?.type === 'CallExpression' && h.callee?.type === 'Identifier' ? isFactoryFailClosed(resolveFnDef(h.callee.name, ast, filePath, parsedByFile)) : false))
  );
  const walkScoped = (node, enclosing, ancestors) => {
    if (!node || typeof node !== 'object') return;
    const nextEnc = FN_TYPES.has(node.type) ? node : enclosing;
    if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression') {
      const prop = getPropName(node.callee);
      if (prop === 'catch' && classifyCatchReceiver(node.callee.object, sets) === 'sql') {
        if (!checkHandler(unwrapExpr(node.arguments?.[0]), enclosing, node.end)) {
          violations.push(`${rel}:${lineAt(code, node.start)} (G6 silent SQL .catch(): must throw/exit non-zero or guard with isFatalPgSqlError/isRethrowablePgError + throw)`);
        }
      } else if (prop === 'then' && (node.arguments?.length || 0) >= 2 && classifyCatchReceiver(node.callee.object, sets) === 'sql') {
        const h = unwrapExpr(node.arguments[1]);
        const isNoopNull = !h || (h.type === 'Literal' && h.value === null) || (h.type === 'Identifier' && h.name === 'undefined');
        if (!isNoopNull && !checkHandler(h, enclosing, node.end) && !isDeferredErrorEnvelopeGuarded(h, ancestors[ancestors.length - 1], enclosing, node.end)) {
          violations.push(`${rel}:${lineAt(code, node.start)} (G6 silent SQL .then(onFulfilled, onRejected): rejection handler must throw/exit non-zero or guard with isFatalPgSqlError/isRethrowablePgError + throw)`);
        }
      } else if (prop === 'allSettled' && unwrapExpr(node.callee.object)?.name === 'Promise' && !isSqlAllSettledGuarded(node, ancestors, sets, enclosing)) {
        violations.push(`${rel}:${lineAt(code, node.start)} (G6 unguarded SQL Promise.allSettled(): must rethrow fatal PG rejections via isFatalPgSqlError/isRethrowablePgError)`);
      }
    }
    ancestors.push(node);
    forEachChild(node, (c) => walkScoped(c, nextEnc, ancestors));
    ancestors.pop();
  };
  walkScoped(ast, ast, []);
  return [...new Set(violations)];
}

export const inspectTxLeakHygieneForTest = (ast, code = '', rel = '<memory>') => inspectFileTxLeakHygiene(ast, code, rel);
export const inspectSilentSqlCatchHygieneForTest = (ast, code = '', rel = '<memory>', parsedByFile = null, filePath = null) => inspectFileSilentSqlCatchHygiene(ast, code, rel, parsedByFile, filePath);
export function inspectRepoDbSafetyHygiene(absRoot, runtimeFiles, parsedByFile) {
  const txLeakViolations = [];
  const silentCatchViolations = [];
  for (const filePath of runtimeFiles) {
    const rel = path.relative(absRoot, filePath).replace(/\\/g, '/');
    if (rel.startsWith('scripts/migrations/')) continue;
    const parsed = parsedByFile.get(filePath);
    if (!parsed?.ast) continue;
    txLeakViolations.push(...inspectFileTxLeakHygiene(parsed.ast, parsed.code || '', rel));
    silentCatchViolations.push(...inspectFileSilentSqlCatchHygiene(parsed.ast, parsed.code || '', rel, parsedByFile, filePath));
  }
  return { txLeakViolations, silentCatchViolations };
}
