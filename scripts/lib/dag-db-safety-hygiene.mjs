/**
 * scripts/lib/dag-db-safety-hygiene.mjs
 *
 * Iron Gates G2 & G6 (`<= 418 NL`, 0 third-party deps, 0 comment suppressions):
 *   - Gate G2: AST outer-`sql` tx leak guard (`.begin`, `.savepoint`, `.transaction`,
 *     `runInTx`, `runInRetryableTx`, `runInSavepoint`, `attachTransactionBridge`, nested closures,
 *     any param name, `jsonbParam`/`execComposedSql` arg passes; ignores non-calling `typeof`).
 *   - Gate G6: Zero-heuristic AST guard requiring every non-teardown `.catch()` on direct
 *     `sql`/`tx` or SQL-taking helpers to unconditionally throw / exit non-zero OR locally
 *     invoke `isFatalPgSqlError`/`isRethrowablePgError` + `throw` (or deferred enclosing
 *     `throw` / cross-file AST-verified fail-closed helper factory).
 */

import path from 'node:path';
import { getMemberPropertyName as getPropName, resolveStaticString } from './dag-test-hygiene.mjs';

const TX_METHODS = new Set(['begin', 'savepoint', 'transaction']);
const TX_HELPERS = new Set(['runInTx', 'runInRetryableTx']);
const SQL_METHODS = new Set(['unsafe', 'begin', 'savepoint', 'transaction', 'reserve', 'end']);
const SQL_ARG0_HELPERS = new Set(['runInTx', 'runInRetryableTx', 'runInSavepoint', 'execComposedSql', 'jsonbParam']);
const PROMISE_COMBINATORS = new Set(['all', 'allSettled', 'race', 'any', 'resolve']);
const FATAL_GUARDS = new Set(['isFatalPgSqlError', 'isRethrowablePgError']);
const FN_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const SQL_HANDLE_RE = /^(?:sql|tx|sp|dbSql|targetSql|activeSql|writeSql|readSql|txSql|sqlOrTx|pgClient|pgSql|reservedConn|sharedClient)$/i;
const ROLLBACK_RE = /^ROLLBACK(?:\s+TO\s+SAVEPOINT\s+[a-z0-9_]+)?$/i;
const TEARDOWN_TPL_RE = /^(?:ROLLBACK(?:\s+TO\s+SAVEPOINT\s+[a-z0-9_]+)?|SELECT\s+pg_advisory_unlock\s*\([^()]*\))$/i;
const cleanSqlStmt = (s) => String(s || '').trim().replace(/;+$/, '').trim();

const lineAt = (code, off) => {
  let line = 1;
  if (typeof code === 'string' && off > 0) for (let i = 0, n = Math.min(off, code.length); i < n; i++) if (code.charCodeAt(i) === 10) line++;
  return line;
};
const forEachChild = (node, cb) => {
  for (const k in node) {
    if (k === 'type' || k === 'loc' || k === 'start' || k === 'end') continue;
    const v = node[k];
    if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) if (v[i]?.type) cb(v[i]); } else if (v?.type) cb(v);
  }
};
const walkAst = (node, parent, fn) => { if (node && typeof node === 'object' && fn(node, parent) !== false) forEachChild(node, (c) => walkAst(c, node, fn)); };
const unwrapExpr = (node) => {
  let cur = node;
  while (cur && typeof cur === 'object') {
    if (cur.type === 'ChainExpression') cur = cur.expression;
    else if (cur.type === 'AwaitExpression') cur = cur.argument;
    else if (cur.type === 'SequenceExpression' && cur.expressions?.length) cur = cur.expressions[cur.expressions.length - 1];
    else break;
  }
  return cur;
};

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
const templateQuasis = (tpl) => (tpl?.type === 'TemplateLiteral' ? (tpl.quasis || []).map((q) => String(q?.value?.cooked ?? q?.value?.raw ?? '')).join(' __P__ ') : '');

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

const isSqlHandleExpr = (expr, handles) => {
  const n = unwrapExpr(expr);
  if (!n) return false;
  if (n.type === 'Identifier') return SQL_HANDLE_RE.test(n.name) || handles.has(n.name);
  return n.type === 'MemberExpression' && (getPropName(n) === 'noRetry' ? isSqlHandleExpr(n.object, handles) : SQL_HANDLE_RE.test(getPropName(n)));
};
const exprHasSqlHandleOrThunk = (node, handles, thunks) => {
  let found = false;
  walkAst(node, null, (n, p) => {
    if (found) return false;
    if (n.type === 'TaggedTemplateExpression' && isSqlHandleExpr(n.tag, handles)) { found = true; return false; }
    if (n.type === 'Identifier' && (SQL_HANDLE_RE.test(n.name) || handles.has(n.name) || thunks.has(n.name))) {
      if ((p?.type === 'MemberExpression' && !p.computed && p.property === n) || (p?.type === 'Property' && !p.computed && p.key === n)) return;
      found = true; return false;
    }
  });
  return found;
};

function classifyCatchReceiver(rawRecv, handles, promises, thunks) {
  let cur = unwrapExpr(rawRecv);
  while (cur?.type === 'CallExpression') {
    const c = unwrapExpr(cur.callee);
    const prop = c?.type === 'MemberExpression' ? getPropName(c) : '';
    if (prop === 'then' || prop === 'finally') { cur = unwrapExpr(c.object); continue; }
    if (prop === 'resolve' && unwrapExpr(c.object)?.name === 'Promise' && cur.arguments?.[0]) { cur = unwrapExpr(cur.arguments[0]); continue; }
    break;
  }
  if (!cur) return 'non_sql';
  if (cur.type === 'CallExpression') {
    const c = unwrapExpr(cur.callee);
    if (c?.type === 'MemberExpression') {
      const prop = getPropName(c);
      if ((prop === 'end' || prop === 'release') && isSqlHandleExpr(c.object, handles)) return 'teardown';
      if (prop === 'unsafe' && isSqlHandleExpr(c.object, handles)) {
        const a0 = unwrapExpr(cur.arguments?.[0]);
        return ROLLBACK_RE.test(cleanSqlStmt(a0?.type === 'TemplateLiteral' ? templateQuasis(a0) : resolveStaticString(a0))) ? 'teardown' : 'sql';
      }
      if (SQL_METHODS.has(prop) && isSqlHandleExpr(c.object, handles)) return 'sql';
      if (unwrapExpr(c.object)?.name === 'Promise' && PROMISE_COMBINATORS.has(prop) &&
          (cur.arguments || []).some((a) => exprHasSqlHandleOrThunk(a, handles, promises) || exprHasSqlHandleOrThunk(a, handles, thunks))) return 'sql';
    }
    if (isSqlHandleExpr(c, handles) || (FN_TYPES.has(c?.type) && exprHasSqlHandleOrThunk(c.body, handles, thunks))) return 'sql';
    return (cur.arguments || []).some((a) => exprHasSqlHandleOrThunk(a, handles, thunks)) ? 'sql' : 'non_sql';
  }
  if (cur.type === 'TaggedTemplateExpression' && isSqlHandleExpr(cur.tag, handles)) return TEARDOWN_TPL_RE.test(cleanSqlStmt(templateQuasis(cur.quasi))) ? 'teardown' : 'sql';
  return cur.type === 'Identifier' && promises.has(cur.name) ? 'sql' : 'non_sql';
}

const isNonZeroExitExpr = (expr) => {
  const e = unwrapExpr(expr);
  if (e?.type === 'CallExpression' && unwrapExpr(e.callee)?.type === 'MemberExpression' && unwrapExpr(e.callee.object)?.name === 'process' && getPropName(e.callee) === 'exit') {
    return Boolean(e.arguments?.[0] && !(e.arguments[0].type === 'Literal' && Number(e.arguments[0].value) === 0));
  }
  return Boolean(e?.type === 'AssignmentExpression' && e.operator === '=' && e.left?.type === 'MemberExpression' && unwrapExpr(e.left.object)?.name === 'process' && getPropName(e.left) === 'exitCode' && e.right && !(e.right.type === 'Literal' && Number(e.right.value) === 0));
};
const stmtFails = (st) => (!st ? false
  : st.type === 'ThrowStatement' ? true
  : st.type === 'ExpressionStatement' ? isNonZeroExitExpr(st.expression)
  : st.type === 'BlockStatement' ? stmtsFail(st.body || [])
  : st.type === 'IfStatement' ? Boolean(st.alternate && stmtFails(st.consequent) && stmtFails(st.alternate))
  : st.type === 'TryStatement' ? Boolean((st.finalizer && stmtFails(st.finalizer)) || (stmtFails(st.block) && (!st.handler || stmtFails(st.handler.body))))
  : false);
function stmtsFail(stmts) { for (const s of stmts) { if (stmtFails(s)) return true; if (s.type === 'ReturnStatement') return false; } return false; }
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
function inspectFileSilentSqlCatchHygiene(ast, code, rel, parsedByFile = null, filePath = null) {
  if (!ast || typeof ast !== 'object') return [];
  const violations = [];
  const handles = new Set();
  const promises = new Set();
  const thunks = new Set();
  walkAst(ast, null, (n) => {
    if (n.type === 'CallExpression' && SQL_ARG0_HELPERS.has(n.callee?.name) && n.arguments?.[0]?.type === 'Identifier') handles.add(n.arguments[0].name);
    else if (n.type === 'TaggedTemplateExpression' && n.tag?.type === 'Identifier' && n.tag.name !== 'fragSqlAdapter') handles.add(n.tag.name);
    else if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier' && n.init) {
      const init = unwrapExpr(n.init);
      const fn = init?.type === 'CallExpression' ? (unwrapExpr(init.callee)?.name || getPropName(unwrapExpr(init.callee))) : '';
      if (fn === 'getSqlClient' || fn === 'createSqlClient' || fn === 'attachTransactionBridge' || fn === 'reserve' || isSqlHandleExpr(init, handles)) handles.add(n.id.name);
      if (FN_TYPES.has(init?.type) && exprHasSqlHandleOrThunk(init.body, handles, thunks)) thunks.add(n.id.name);
      else if (init?.type === 'ConditionalExpression' && ((FN_TYPES.has(init.consequent?.type) && exprHasSqlHandleOrThunk(init.consequent.body, handles, thunks)) || (FN_TYPES.has(init.alternate?.type) && exprHasSqlHandleOrThunk(init.alternate.body, handles, thunks)))) thunks.add(n.id.name);
    }
  });
  walkAst(ast, null, (n) => {
    if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier' && n.init && n.init.type !== 'AwaitExpression') {
      const raw = n.init.type === 'ChainExpression' ? n.init.expression : n.init;
      if (raw?.type !== 'AwaitExpression' && !FN_TYPES.has(raw?.type) && classifyCatchReceiver(raw, handles, promises, thunks) === 'sql') promises.add(n.id.name);
    }
  });
  const walkScoped = (node, enclosing) => {
    if (!node || typeof node !== 'object') return;
    const nextEnc = FN_TYPES.has(node.type) ? node : enclosing;
    if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression' && getPropName(node.callee) === 'catch' &&
        classifyCatchReceiver(node.callee.object, handles, promises, thunks) === 'sql') {
      const h = unwrapExpr(node.arguments?.[0]);
      const ok = FN_TYPES.has(h?.type) ? isFnFailClosed(h, enclosing, node.end)
        : (h?.type === 'Identifier' ? isFnFailClosed(resolveFnDef(h.name, ast, filePath, parsedByFile), null, 0)
        : (h?.type === 'CallExpression' && h.callee?.type === 'Identifier' ? isFactoryFailClosed(resolveFnDef(h.callee.name, ast, filePath, parsedByFile)) : false));
      if (!ok) violations.push(`${rel}:${lineAt(code, node.start)} (G6 silent SQL .catch(): must throw/exit non-zero or guard with isFatalPgSqlError/isRethrowablePgError + throw)`);
    }
    forEachChild(node, (c) => walkScoped(c, nextEnc));
  };
  walkScoped(ast, ast);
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
