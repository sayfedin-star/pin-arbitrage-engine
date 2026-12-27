/**
 * scripts/lib/dag-db-safety-sql-catch.mjs
 *
 * Shared AST utilities, SQL taint/receiver classifier, and `Promise.allSettled()`
 * fail-closed fatal-PG guard for Iron Gates G2 & G6 (`<= 418 NL`, 0 third-party deps).
 */

import { getMemberPropertyName as getPropName, resolveStaticString } from './dag-test-hygiene.mjs';

export const FN_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
export const FATAL_GUARDS = new Set(['isFatalPgSqlError', 'isRethrowablePgError']);

const SQL_METHODS = new Set(['unsafe', 'begin', 'savepoint', 'transaction', 'reserve', 'end']);
const SQL_ARG0_HELPERS = new Set(['runInTx', 'runInRetryableTx', 'runInSavepoint', 'execComposedSql', 'jsonbParam']);
const PROMISE_COMBINATORS = new Set(['all', 'allSettled', 'race', 'any', 'resolve']);
const ABORT_EXCLUSIONS = new Set(['isAbortError', 'isBudgetAbortError']);
const SQL_HANDLE_RE = /^(?:sql|tx|sp|dbSql|targetSql|activeSql|writeSql|readSql|txSql|sqlOrTx|pgClient|pgSql|reservedConn|sharedClient)$/i;
const SQL_PROP_RE = /^(?:sql|tx|dbSql|targetSql|activeSql|writeSql|readSql|txSql|sqlOrTx|pgClient|pgSql|reservedConn|sharedClient)$/i;
const ROLLBACK_RE = /^ROLLBACK(?:\s+TO\s+SAVEPOINT\s+[a-z0-9_]+)?$/i;
const TEARDOWN_TPL_RE = /^(?:ROLLBACK(?:\s+TO\s+SAVEPOINT\s+[a-z0-9_]+)?|SELECT\s+pg_advisory_unlock\s*\([^()]*\))$/i;
const cleanSqlStmt = (s) => String(s || '').trim().replace(/;+$/, '').trim();

export const lineAt = (code, off) => {
  let line = 1;
  if (typeof code === 'string' && off > 0) for (let i = 0, n = Math.min(off, code.length); i < n; i++) if (code.charCodeAt(i) === 10) line++;
  return line;
};
export const forEachChild = (node, cb) => {
  for (const k in node) {
    if (k === 'type' || k === 'loc' || k === 'start' || k === 'end') continue;
    const v = node[k];
    if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) if (v[i]?.type) cb(v[i]); } else if (v?.type) cb(v);
  }
};
export const walkAst = (node, parent, fn) => { if (node && typeof node === 'object' && fn(node, parent) !== false) forEachChild(node, (c) => walkAst(c, node, fn)); };
export const unwrapExpr = (node) => {
  let cur = node;
  while (cur && typeof cur === 'object') {
    if (cur.type === 'ChainExpression') cur = cur.expression;
    else if (cur.type === 'AwaitExpression') cur = cur.argument;
    else if (cur.type === 'SequenceExpression' && cur.expressions?.length) cur = cur.expressions[cur.expressions.length - 1];
    else break;
  }
  return cur;
};
const templateQuasis = (tpl) => (tpl?.type === 'TemplateLiteral' ? (tpl.quasis || []).map((q) => String(q?.value?.cooked ?? q?.value?.raw ?? '')).join(' __P__ ') : '');

export const isNonZeroExitExpr = (expr) => {
  const e = unwrapExpr(expr);
  if (e?.type === 'CallExpression' && unwrapExpr(e.callee)?.type === 'MemberExpression' && unwrapExpr(e.callee.object)?.name === 'process' && getPropName(e.callee) === 'exit') {
    return Boolean(e.arguments?.[0] && !(e.arguments[0].type === 'Literal' && Number(e.arguments[0].value) === 0));
  }
  return Boolean(e?.type === 'AssignmentExpression' && e.operator === '=' && e.left?.type === 'MemberExpression' && unwrapExpr(e.left.object)?.name === 'process' && getPropName(e.left) === 'exitCode' && e.right && !(e.right.type === 'Literal' && Number(e.right.value) === 0));
};
export const stmtFails = (st) => (!st ? false
  : st.type === 'ThrowStatement' ? true
  : st.type === 'ExpressionStatement' ? isNonZeroExitExpr(st.expression)
  : st.type === 'BlockStatement' ? stmtsFail(st.body || [])
  : st.type === 'IfStatement' ? Boolean(st.alternate && stmtFails(st.consequent) && stmtFails(st.alternate))
  : st.type === 'TryStatement' ? Boolean((st.finalizer && stmtFails(st.finalizer)) || (stmtFails(st.block) && (!st.handler || stmtFails(st.handler.body))))
  : false);
export function stmtsFail(stmts) { for (const s of stmts) { if (stmtFails(s)) return true; if (s.type === 'ReturnStatement') return false; } return false; }

export const extractReturnedExpr = (fn) => {
  if (!fn || !FN_TYPES.has(fn.type) || !fn.body) return null;
  if (fn.body.type !== 'BlockStatement') return unwrapExpr(fn.body);
  const stmts = fn.body.body || [];
  return stmts.length === 1 && stmts[0].type === 'ReturnStatement' ? unwrapExpr(stmts[0].argument) : null;
};

const isSqlHandleExpr = (expr, handles) => {
  const n = unwrapExpr(expr);
  if (!n) return false;
  if (n.type === 'Identifier') return SQL_HANDLE_RE.test(n.name) || handles.has(n.name);
  if (n.type !== 'MemberExpression') return false;
  const prop = getPropName(n);
  return prop === 'noRetry' ? isSqlHandleExpr(n.object, handles) : SQL_PROP_RE.test(prop);
};

const exprHasSqlRef = (node, sets) => {
  let found = false;
  walkAst(node, null, (n, p) => {
    if (found) return false;
    if (n.type === 'UnaryExpression' && n.operator === 'typeof') return false;
    if (n.type === 'TaggedTemplateExpression' && isSqlHandleExpr(n.tag, sets.handles)) { found = true; return false; }
    if (n.type === 'MemberExpression' && !n.computed && isSqlHandleExpr(n, sets.handles)) { found = true; return false; }
    if (n.type === 'Identifier' && (
      SQL_HANDLE_RE.test(n.name) || sets.handles.has(n.name) || sets.thunks.has(n.name) ||
      sets.sqlObjects.has(n.name) || sets.promises.has(n.name) || sets.arrays.has(n.name)
    )) {
      if ((p?.type === 'MemberExpression' && !p.computed && p.property === n) || (p?.type === 'Property' && !p.computed && p.key === n)) return;
      found = true; return false;
    }
  });
  return found;
};

export function classifyCatchReceiver(rawRecv, sets) {
  let cur = unwrapExpr(rawRecv);
  while (cur?.type === 'CallExpression') {
    const c = unwrapExpr(cur.callee);
    const prop = c?.type === 'MemberExpression' ? getPropName(c) : '';
    if (prop === 'then' || prop === 'finally') { cur = unwrapExpr(c.object); continue; }
    if (prop === 'resolve' && unwrapExpr(c.object)?.name === 'Promise' && cur.arguments?.[0]) { cur = unwrapExpr(cur.arguments[0]); continue; }
    break;
  }
  if (!cur) return 'non_sql';
  if (cur.type === 'ConditionalExpression') return (classifyCatchReceiver(cur.consequent, sets) === 'sql' || classifyCatchReceiver(cur.alternate, sets) === 'sql') ? 'sql' : 'non_sql';
  if (cur.type === 'LogicalExpression') return (classifyCatchReceiver(cur.left, sets) === 'sql' || classifyCatchReceiver(cur.right, sets) === 'sql') ? 'sql' : 'non_sql';
  if (cur.type === 'CallExpression') {
    const c = unwrapExpr(cur.callee);
    if (c?.type === 'MemberExpression') {
      const prop = getPropName(c);
      if ((prop === 'end' || prop === 'release') && isSqlHandleExpr(c.object, sets.handles)) return 'teardown';
      if (prop === 'unsafe' && isSqlHandleExpr(c.object, sets.handles)) {
        const a0 = unwrapExpr(cur.arguments?.[0]);
        return ROLLBACK_RE.test(cleanSqlStmt(a0?.type === 'TemplateLiteral' ? templateQuasis(a0) : resolveStaticString(a0))) ? 'teardown' : 'sql';
      }
      if (SQL_METHODS.has(prop) && isSqlHandleExpr(c.object, sets.handles)) return 'sql';
      if (unwrapExpr(c.object)?.name === 'Promise' && PROMISE_COMBINATORS.has(prop) && (cur.arguments || []).some((a) => exprHasSqlRef(a, sets))) return 'sql';
    }
    if (isSqlHandleExpr(c, sets.handles) || (FN_TYPES.has(c?.type) && exprHasSqlRef(c.body, sets))) return 'sql';
    return (cur.arguments || []).some((a) => exprHasSqlRef(a, sets)) ? 'sql' : 'non_sql';
  }
  if (cur.type === 'TaggedTemplateExpression' && isSqlHandleExpr(cur.tag, sets.handles)) return TEARDOWN_TPL_RE.test(cleanSqlStmt(templateQuasis(cur.quasi))) ? 'teardown' : 'sql';
  return cur.type === 'Identifier' && sets.promises.has(cur.name) ? 'sql' : 'non_sql';
}

export function collectSqlTaintSets(ast) {
  const sets = { handles: new Set(), sqlObjects: new Set(), thunks: new Set(), promises: new Set(), arrays: new Set() };
  walkAst(ast, null, (n) => {
    if (n.type === 'CallExpression' && SQL_ARG0_HELPERS.has(n.callee?.name) && n.arguments?.[0]?.type === 'Identifier') sets.handles.add(n.arguments[0].name);
    else if (n.type === 'TaggedTemplateExpression' && n.tag?.type === 'Identifier' && n.tag.name !== 'fragSqlAdapter') sets.handles.add(n.tag.name);
    else if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier' && n.init) {
      const init = unwrapExpr(n.init);
      const fn = init?.type === 'CallExpression' ? (unwrapExpr(init.callee)?.name || getPropName(unwrapExpr(init.callee))) : '';
      if (fn === 'getSqlClient' || fn === 'createSqlClient' || fn === 'attachTransactionBridge' || fn === 'reserve' || isSqlHandleExpr(init, sets.handles)) sets.handles.add(n.id.name);
    }
  });
  for (let pass = 0; pass < 4; pass++) {
    const before = sets.sqlObjects.size + sets.thunks.size + sets.promises.size + sets.arrays.size;
    walkAst(ast, null, (n) => {
      if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier' && n.init && n.init.type !== 'AwaitExpression') {
        const raw = n.init.type === 'ChainExpression' ? n.init.expression : n.init;
        if (!raw || raw.type === 'AwaitExpression') return;
        if (FN_TYPES.has(raw.type) && exprHasSqlRef(raw.body, sets)) sets.thunks.add(n.id.name);
        else if (raw.type === 'ConditionalExpression' && ((FN_TYPES.has(raw.consequent?.type) && exprHasSqlRef(raw.consequent.body, sets)) || (FN_TYPES.has(raw.alternate?.type) && exprHasSqlRef(raw.alternate.body, sets)))) sets.thunks.add(n.id.name);
        else if (raw.type === 'ObjectExpression' && exprHasSqlRef(raw, sets)) sets.sqlObjects.add(n.id.name);
        else if (raw.type === 'ArrayExpression' && exprHasSqlRef(raw, sets)) sets.arrays.add(n.id.name);
        else if (raw.type === 'CallExpression' && raw.callee?.type === 'MemberExpression' && ['map', 'flatMap', 'concat'].includes(getPropName(raw.callee)) && exprHasSqlRef(raw, sets)) sets.arrays.add(n.id.name);
        else if (!FN_TYPES.has(raw.type) && classifyCatchReceiver(raw, sets) === 'sql') sets.promises.add(n.id.name);
      } else if (n.type === 'CallExpression' && n.callee?.type === 'MemberExpression' && ['push', 'unshift'].includes(getPropName(n.callee)) && unwrapExpr(n.callee.object)?.type === 'Identifier' && (n.arguments || []).some((a) => exprHasSqlRef(a, sets))) {
        sets.arrays.add(unwrapExpr(n.callee.object).name);
      }
    });
    if (sets.sqlObjects.size + sets.thunks.size + sets.promises.size + sets.arrays.size === before) break;
  }
  return sets;
}

const isMemberOn = (expr, varName, prop) => { const n = unwrapExpr(expr); return Boolean(n?.type === 'MemberExpression' && unwrapExpr(n.object)?.type === 'Identifier' && unwrapExpr(n.object).name === varName && getPropName(n) === prop); };
const isStatusEq = (expr, varName, op, str) => { const n = unwrapExpr(expr); return Boolean(n?.type === 'BinaryExpression' && n.operator === op && ((isMemberOn(n.left, varName, 'status') && resolveStaticString(n.right) === str) || (isMemberOn(n.right, varName, 'status') && resolveStaticString(n.left) === str))); };
const isRejectedTest = (expr, varName) => isStatusEq(expr, varName, '===', 'rejected') || isStatusEq(expr, varName, '==', 'rejected') || isStatusEq(expr, varName, '!==', 'fulfilled') || isStatusEq(expr, varName, '!=', 'fulfilled');
const isNotRejectedTest = (expr, varName) => isStatusEq(expr, varName, '!==', 'rejected') || isStatusEq(expr, varName, '!=', 'rejected') || isStatusEq(expr, varName, '===', 'fulfilled') || isStatusEq(expr, varName, '==', 'fulfilled');
const isReasonMatch = (expr, varName, alias) => { const n = unwrapExpr(expr); return Boolean(isMemberOn(n, varName, 'reason') || (alias && n?.type === 'Identifier' && n.name === alias)); };
const isUncondFatalMatch = (node, matchFn) => { const n = unwrapExpr(node); return Boolean(n && ((n.type === 'CallExpression' && FATAL_GUARDS.has(n.callee?.name) && matchFn(n.arguments?.[0])) || (n.type === 'LogicalExpression' && n.operator === '||' && (isUncondFatalMatch(n.left, matchFn) || isUncondFatalMatch(n.right, matchFn))))); };
const isRejectedFatalCond = (expr, varName, alias) => {
  const n = unwrapExpr(expr);
  if (!n) return false;
  const m = (a) => isReasonMatch(a, varName, alias);
  return isUncondFatalMatch(n, m) || (n.type === 'LogicalExpression' && n.operator === '&&' && ((isRejectedTest(n.left, varName) && isUncondFatalMatch(n.right, m)) || (isRejectedTest(n.right, varName) && isUncondFatalMatch(n.left, m))));
};
const isNonAbortPred = (expr, errName) => {
  const n = unwrapExpr(expr);
  if (!n) return false;
  if (n.type === 'UnaryExpression' && n.operator === '!') {
    const c = unwrapExpr(n.argument);
    return Boolean(c?.type === 'CallExpression' && ABORT_EXCLUSIONS.has(c.callee?.name) && unwrapExpr(c.arguments?.[0])?.name === errName);
  }
  return n.type === 'LogicalExpression' && n.operator === '&&' && isNonAbortPred(n.left, errName) && isNonAbortPred(n.right, errName);
};

function isSettledItemGuarded(varName, scopeNode, afterPos, { alreadyRejected = false } = {}) {
  if (!varName || !scopeNode) return false;
  let alias = null;
  let guarded = false;
  const checkIf = (st, pastCont) => (
    (isRejectedFatalCond(st.test, varName, alias) && stmtFails(st.consequent)) ||
    (isRejectedTest(st.test, varName) && (stmtFails(st.consequent) || isSettledItemGuarded(varName, st.consequent, st.consequent.start, { alreadyRejected: true }))) ||
    (pastCont && isUncondFatalMatch(st.test, (a) => isReasonMatch(a, varName, alias)) && stmtFails(st.consequent))
  );
  const checkStmts = (stmts) => {
    let pastCont = alreadyRejected;
    for (const st of stmts) {
      if (st.end < afterPos) continue;
      if (st.type === 'VariableDeclaration') { for (const d of (st.declarations || [])) if (d.id?.type === 'Identifier' && isMemberOn(d.init, varName, 'reason')) alias = d.id.name; }
      else if (st.type === 'IfStatement') {
        if (isNotRejectedTest(st.test, varName) && (st.consequent?.type === 'ContinueStatement' || (st.consequent?.type === 'BlockStatement' && st.consequent.body?.some((x) => x.type === 'ContinueStatement')))) { pastCont = true; continue; }
        if (checkIf(st, pastCont)) { guarded = true; return; }
      } else if (pastCont && stmtFails(st)) { guarded = true; return; }
    }
  };
  if (scopeNode.type === 'BlockStatement') checkStmts(scopeNode.body || []);
  walkAst(scopeNode, null, (n) => {
    if (guarded || (n !== scopeNode && FN_TYPES.has(n.type))) return false;
    if (n.start < afterPos) return;
    if (n.type === 'BlockStatement') checkStmts(n.body || []);
    else if (n.type === 'ForOfStatement' && n.right?.type === 'ArrayExpression' && (n.right.elements || []).some((e) => unwrapExpr(e)?.type === 'Identifier' && unwrapExpr(e).name === varName)) {
      const it = n.left?.type === 'VariableDeclaration' ? n.left.declarations?.[0]?.id?.name : n.left?.name;
      if (it && isSettledItemGuarded(it, n.body, n.body.start)) { guarded = true; return false; }
    } else if (n.type === 'IfStatement' && checkIf(n, alreadyRejected)) { guarded = true; return false; }
  });
  return guarded;
}

const hasTruthyIfThrow = (scopeNode, varName, afterPos) => {
  let ok = false;
  walkAst(scopeNode, null, (n) => {
    if (ok || (n !== scopeNode && FN_TYPES.has(n.type))) return false;
    if (n.start < afterPos || n.type !== 'IfStatement' || !stmtFails(n.consequent)) return;
    const t = unwrapExpr(n.test);
    if ((t?.type === 'Identifier' && t.name === varName) || isMemberOn(t, varName, 'reason')) { ok = true; return false; }
  });
  return ok;
};

function isErrorListGuarded(errListVar, scopeNode, afterPos) {
  let guarded = false;
  walkAst(scopeNode, null, (n) => {
    if (guarded || (n !== scopeNode && FN_TYPES.has(n.type))) return false;
    if (n.start < afterPos) return;
    if (n.type === 'ForOfStatement' && unwrapExpr(n.right)?.name === errListVar) {
      const it = n.left?.type === 'VariableDeclaration' ? n.left.declarations?.[0]?.id?.name : n.left?.name;
      if (it && stmtFails(n.body)) { guarded = true; return false; }
      if (it) walkAst(n.body, null, (s) => { if (s.type === 'IfStatement' && (isUncondFatalMatch(s.test, (a) => unwrapExpr(a)?.name === it) || isNonAbortPred(s.test, it)) && stmtFails(s.consequent)) { guarded = true; return false; } });
    } else if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier' && n.init?.type === 'CallExpression' && n.init.callee?.type === 'MemberExpression' && unwrapExpr(n.init.callee.object)?.name === errListVar && getPropName(n.init.callee) === 'find') {
      const cb = unwrapExpr(n.init.arguments?.[0]);
      const p = cb?.params?.[0]?.type === 'Identifier' ? cb.params[0].name : null;
      const pred = p ? extractReturnedExpr(cb) : null;
      if (pred && (isUncondFatalMatch(pred, (a) => unwrapExpr(a)?.name === p) || isNonAbortPred(pred, p)) && hasTruthyIfThrow(scopeNode, n.id.name, n.end)) { guarded = true; return false; }
    } else if (n.type === 'IfStatement' && stmtFails(n.consequent)) {
      const t = unwrapExpr(n.test);
      if (t?.type === 'BinaryExpression' && (t.operator === '>' || t.operator === '>=') && isMemberOn(t.left, errListVar, 'length')) { guarded = true; return false; }
    }
  });
  return guarded;
}

function isSettledArrayGuarded(arrName, scopeNode, afterPos, seen = new Set()) {
  if (!arrName || !scopeNode || seen.has(arrName)) return false;
  seen.add(arrName);
  let guarded = false;
  walkAst(scopeNode, null, (n) => {
    if (guarded || (n !== scopeNode && FN_TYPES.has(n.type))) return false;
    if (n.start < afterPos) return;
    if (n.type === 'ForOfStatement' && unwrapExpr(n.right)?.name === arrName) {
      const it = n.left?.type === 'VariableDeclaration' ? n.left.declarations?.[0]?.id?.name : n.left?.name;
      if (it && isSettledItemGuarded(it, n.body, n.body.start)) { guarded = true; return false; }
    } else if (n.type === 'ForStatement') {
      walkAst(n.body, null, (s) => {
        if (guarded || (s !== n.body && FN_TYPES.has(s.type))) return false;
        if (s.type === 'VariableDeclarator' && s.id?.type === 'Identifier' && s.init?.type === 'MemberExpression' && s.init.computed && unwrapExpr(s.init.object)?.name === arrName && isSettledItemGuarded(s.id.name, n.body, s.end)) { guarded = true; return false; }
      });
    } else if (n.type === 'CallExpression' && n.callee?.type === 'MemberExpression' && unwrapExpr(n.callee.object)?.name === arrName && getPropName(n.callee) === 'forEach') {
      const cb = unwrapExpr(n.arguments?.[0]);
      const p = cb?.params?.[0]?.type === 'Identifier' ? cb.params[0].name : null;
      if (p && isSettledItemGuarded(p, cb.body, cb.body.start)) { guarded = true; return false; }
    } else if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier' && n.init) {
      const init = unwrapExpr(n.init);
      if (init?.type === 'Identifier' && init.name === arrName && isSettledArrayGuarded(n.id.name, scopeNode, n.end, seen)) { guarded = true; return false; }
      if (init?.type === 'CallExpression' && init.callee?.type === 'MemberExpression') {
        const prop = getPropName(init.callee);
        if (unwrapExpr(init.callee.object)?.name === arrName && prop === 'find') {
          const cb = unwrapExpr(init.arguments?.[0]);
          const p = cb?.params?.[0]?.type === 'Identifier' ? cb.params[0].name : null;
          const pred = p ? extractReturnedExpr(cb) : null;
          if (pred && (isRejectedFatalCond(pred, p, null) || isRejectedTest(pred, p)) && hasTruthyIfThrow(scopeNode, n.id.name, n.end)) { guarded = true; return false; }
        }
        if (prop === 'map') {
          const flt = unwrapExpr(init.callee.object);
          if (flt?.type === 'CallExpression' && flt.callee?.type === 'MemberExpression' && unwrapExpr(flt.callee.object)?.name === arrName && getPropName(flt.callee) === 'filter') {
            const fcb = unwrapExpr(flt.arguments?.[0]);
            const fp = fcb?.params?.[0]?.type === 'Identifier' ? fcb.params[0].name : null;
            const mcb = unwrapExpr(init.arguments?.[0]);
            const mp = mcb?.params?.[0]?.type === 'Identifier' ? mcb.params[0].name : null;
            if (fp && mp && isRejectedTest(extractReturnedExpr(fcb), fp) && isMemberOn(extractReturnedExpr(mcb), mp, 'reason') && isErrorListGuarded(n.id.name, scopeNode, n.end)) { guarded = true; return false; }
          }
        }
      }
    }
  });
  return guarded;
}

function resolveAllSettledBinding(node, ancestors, arg0, sets, enclosing) {
  const [p4, p3, p2, p1] = [ancestors[ancestors.length - 4], ancestors[ancestors.length - 3], ancestors[ancestors.length - 2], ancestors[ancestors.length - 1]];
  if (p1?.type === 'MemberExpression' && getPropName(p1) === 'then' && p2?.type === 'CallExpression' && p2.callee === p1) {
    const cb = unwrapExpr(p2.arguments?.[0]);
    return FN_TYPES.has(cb?.type) && cb.params?.[0]?.type === 'Identifier' ? { kind: 'arrayVar', name: cb.params[0].name, scopeNode: cb.body, afterPos: cb.body.start } : { kind: 'unbound' };
  }
  if (p1?.type === 'AwaitExpression' && (p2?.type === 'VariableDeclarator' || p2?.type === 'AssignmentExpression')) {
    const lhs = p2.type === 'VariableDeclarator' ? p2.id : p2.left;
    if (lhs?.type === 'Identifier') return { kind: 'arrayVar', name: lhs.name, scopeNode: enclosing, afterPos: p2.end };
    if (lhs?.type === 'ArrayPattern') {
      const itemVars = [];
      let restVar = null;
      const els = lhs.elements || [];
      if (arg0?.type === 'ArrayExpression') {
        for (let i = 0; i < (arg0.elements || []).length; i++) {
          const srcEl = arg0.elements[i];
          if (!srcEl || !exprHasSqlRef(srcEl, sets) || classifyCatchReceiver(srcEl, sets) === 'teardown') continue;
          const pat = els[i];
          if (pat?.type === 'Identifier') itemVars.push(pat.name);
          else {
            const rest = els.find((e, j) => j <= i && e?.type === 'RestElement' && e.argument?.type === 'Identifier');
            if (rest) restVar = rest.argument.name; else return { kind: 'unbound' };
          }
        }
      } else {
        for (const pat of els) {
          if (pat?.type === 'Identifier') itemVars.push(pat.name);
          else if (pat?.type === 'RestElement' && pat.argument?.type === 'Identifier') restVar = pat.argument.name;
          else return { kind: 'unbound' };
        }
        if (itemVars.length === 0 && !restVar) return { kind: 'unbound' };
      }
      return { kind: 'destructured', itemVars, restVar, scopeNode: enclosing, afterPos: p2.end };
    }
  }
  if (p1?.type === 'ArrayExpression' && p2?.type === 'CallExpression' && p2.callee?.type === 'MemberExpression' && unwrapExpr(p2.callee.object)?.name === 'Promise' && getPropName(p2.callee) === 'all' && p3?.type === 'AwaitExpression' && (p4?.type === 'VariableDeclarator' || p4?.type === 'AssignmentExpression')) {
    const idx = (p1.elements || []).indexOf(node);
    const lhs = p4.type === 'VariableDeclarator' ? p4.id : p4.left;
    if (idx >= 0 && lhs?.type === 'ArrayPattern' && lhs.elements?.[idx]?.type === 'Identifier') return { kind: 'arrayVar', name: lhs.elements[idx].name, scopeNode: enclosing, afterPos: p4.end };
  }
  return { kind: 'unbound' };
}

export function isSqlAllSettledGuarded(node, ancestors, sets, enclosing) {
  const arg0 = node.arguments?.[0];
  const isSqlArg = arg0 && (arg0.type === 'ArrayExpression'
    ? (arg0.elements || []).some((el) => el && exprHasSqlRef(el, sets) && classifyCatchReceiver(el, sets) !== 'teardown')
    : exprHasSqlRef(arg0, sets));
  if (!isSqlArg) return true;
  const b = resolveAllSettledBinding(node, ancestors, arg0, sets, enclosing);
  if (b.kind === 'arrayVar') return isSettledArrayGuarded(b.name, b.scopeNode, b.afterPos);
  return b.kind === 'destructured' && b.itemVars.every((v) => isSettledItemGuarded(v, b.scopeNode, b.afterPos)) && (!b.restVar || isSettledArrayGuarded(b.restVar, b.scopeNode, b.afterPos));
}
