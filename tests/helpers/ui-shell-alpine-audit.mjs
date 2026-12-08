/**
 * tests/helpers/ui-shell-alpine-audit.mjs
 *
 * Acorn AST + strict per-`x-data` scoped Proxy Alpine directive auditor,
 * static same-element `x-show` + string `:style` collision guard, and
 * V5 Calm Slate HTML hygiene assertions (`< 450 LOC`, zero filesystem reads).
 */

import assert from 'node:assert/strict';
import vm from 'node:vm';
import * as acorn from 'acorn';

const ALPINE_MAGICS = new Set([
  'window', 'document', 'localStorage', 'sessionStorage', 'navigator', 'location', 'history',
  'console', 'Math', 'Number', 'String', 'Boolean', 'Array', 'Object', 'Date', 'JSON', 'URL',
  'URLSearchParams', 'Intl', 'Set', 'Map', 'RegExp', 'Promise', 'Error', 'Event', 'CustomEvent',
  'Infinity', 'NaN', 'undefined', 'encodeURIComponent', 'decodeURIComponent', 'parseInt',
  'parseFloat', 'isNaN', 'isFinite', 'setTimeout', 'clearTimeout', 'requestAnimationFrame',
  '$event', '$el', '$refs', '$nextTick', '$watch', '$dispatch', '$store', '$data', '$root', '$id'
]);
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const decodeHtmlAttr = (raw) => String(raw || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

function parseTagAttributes(rawAttrs) {
  const attrs = [], re = /([@:a-zA-Z_][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (let m; (m = re.exec(rawAttrs)) !== null;) attrs.push({ name: m[1], value: decodeHtmlAttr(m[2] ?? m[3] ?? m[4] ?? '') });
  return attrs;
}

function tokenizeHtmlTags(html) {
  const tokens = [], len = html.length;
  for (let i = 0; i < len;) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;
    if (html.startsWith('<!--', lt)) { const end = html.indexOf('-->', lt + 4); i = end === -1 ? len : end + 3; continue; }
    if (html[lt + 1] === '!' || html[lt + 1] === '?') { const end = html.indexOf('>', lt + 2); i = end === -1 ? len : end + 1; continue; }
    const isClose = html[lt + 1] === '/';
    let j = isClose ? lt + 2 : lt + 1;
    const nameStart = j;
    while (j < len && /[a-zA-Z0-9:-]/.test(html[j])) j++;
    const tag = html.slice(nameStart, j).toLowerCase();
    if (!tag) { i = lt + 1; continue; }
    for (let quote = null; j < len; j++) {
      const ch = html[j];
      if (quote) { if (ch === quote) quote = null; } else if (ch === '"' || ch === "'") quote = ch; else if (ch === '>') break;
    }
    if (j >= len) break;
    const rawInside = html.slice(nameStart + tag.length, j), selfClosing = !isClose && (/\/\s*$/.test(rawInside) || VOID_TAGS.has(tag));
    i = j + 1;
    if (!isClose && (tag === 'script' || tag === 'style')) { const cm = new RegExp(`</${tag}\\s*>`, 'i').exec(html.slice(i)); i = cm ? i + cm.index + cm[0].length : len; continue; }
    tokens.push({ tag, isClose, selfClosing, attrs: isClose ? [] : parseTagAttributes(rawInside.replace(/\/\s*$/, '')) });
  }
  return tokens;
}

function collectPatternBindings(pattern, out) {
  if (!pattern || typeof pattern !== 'object') return;
  if (pattern.type === 'Identifier') { out.add(pattern.name); return; }
  if (pattern.type === 'RestElement') { collectPatternBindings(pattern.argument, out); return; }
  if (pattern.type === 'AssignmentPattern') { collectPatternBindings(pattern.left, out); return; }
  if (pattern.type === 'ArrayPattern') { for (const el of pattern.elements) collectPatternBindings(el, out); return; }
  if (pattern.type === 'ObjectPattern') { for (const p of pattern.properties) collectPatternBindings(p.type === 'RestElement' ? p.argument : p.value, out); }
}

function extractTypeofGuardedIds(node, out, whenTrue = true) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'UnaryExpression' && node.operator === '!') { extractTypeofGuardedIds(node.argument, out, !whenTrue); return; }
  if (node.type === 'LogicalExpression' && node.operator === (whenTrue ? '&&' : '||')) { extractTypeofGuardedIds(node.left, out, whenTrue); extractTypeofGuardedIds(node.right, out, whenTrue); return; }
  if (node.type !== 'BinaryExpression') return;
  const check = (u, lit) => {
    if (u?.type !== 'UnaryExpression' || u.operator !== 'typeof' || u.argument?.type !== 'Identifier' || lit?.type !== 'Literal') return;
    if (whenTrue ? ((node.operator === '!==' || node.operator === '!=') && lit.value === 'undefined') || ((node.operator === '===' || node.operator === '==') && typeof lit.value === 'string' && lit.value !== 'undefined') : ((node.operator === '===' || node.operator === '==') && lit.value === 'undefined')) out.add(u.argument.name);
  };
  check(node.left, node.right);
  check(node.right, node.left);
}

function parseAlpineAst(code, isStatement) {
  const ast = acorn.parse(isStatement ? code : `(${code})`, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: Boolean(isStatement) });
  return { ast, expr: isStatement ? (ast.body.length === 1 && ast.body[0].type === 'ExpressionStatement' ? ast.body[0].expression : null) : (ast.body[0]?.expression || null) };
}

function hasScopeProp(scopes, prop) {
  for (let i = scopes.length - 1; i >= 0; i--) { if (scopes[i] && prop in scopes[i]) return true; }
  return false;
}

function resolveScopeValue(scopes, prop) {
  for (let i = scopes.length - 1; i >= 0; i--) {
    if (scopes[i] && prop in scopes[i]) return { found: true, scope: scopes[i], value: scopes[i][prop] };
  }
  return { found: false, scope: null, value: undefined };
}

function inspectAstBindings({ ast, scopes, loopVars, inlineVars, errors, contextLabel }) {
  const visit = (node, locals) => {
    if (!node || typeof node !== 'object') return;
    switch (node.type) {
      case 'UnaryExpression':
        if (node.operator === 'typeof' && node.argument?.type === 'Identifier') return;
        visit(node.argument, locals);
        return;
      case 'LogicalExpression': {
        visit(node.left, locals);
        const guarded = (node.operator === '&&' || node.operator === '||') ? new Set(locals) : locals;
        if (node.operator === '&&' || node.operator === '||') extractTypeofGuardedIds(node.left, guarded, node.operator === '&&');
        visit(node.right, guarded);
        return;
      }
      case 'ConditionalExpression':
      case 'IfStatement': {
        visit(node.test, locals);
        const gCons = new Set(locals); extractTypeofGuardedIds(node.test, gCons, true); visit(node.consequent, gCons);
        if (node.alternate) { const gAlt = new Set(locals); extractTypeofGuardedIds(node.test, gAlt, false); visit(node.alternate, gAlt); }
        return;
      }
      case 'ArrowFunctionExpression':
      case 'FunctionExpression':
      case 'FunctionDeclaration': {
        const next = new Set(locals);
        if (node.id?.type === 'Identifier') next.add(node.id.name);
        for (const p of (node.params || [])) collectPatternBindings(p, next);
        visit(node.body, next); return;
      }
      case 'CatchClause': { const next = new Set(locals); if (node.param) collectPatternBindings(node.param, next); visit(node.body, next); return; }
      case 'VariableDeclaration':
        for (const decl of node.declarations) { if (decl.init) visit(decl.init, locals); collectPatternBindings(decl.id, locals); }
        return;
      case 'BlockStatement': { const next = new Set(locals); for (const st of node.body) visit(st, next); return; }
      case 'MemberExpression': visit(node.object, locals); if (node.computed) visit(node.property, locals); return;
      case 'Property':
      case 'MethodDefinition': if (node.computed) visit(node.key, locals); visit(node.value, locals); return;
      case 'LabeledStatement': visit(node.body, locals); return;
      case 'BreakStatement':
      case 'ContinueStatement': return;
      case 'CallExpression': {
        if (node.callee?.type === 'Identifier') {
          const name = node.callee.name;
          if (!locals.has(name) && !loopVars.has(name) && !inlineVars.has(name) && !ALPINE_MAGICS.has(name)) {
            const hit = resolveScopeValue(scopes, name);
            if (!hit.found) errors.push(`${contextLabel} -> ReferenceError: ${name} is not defined`);
            else if (typeof hit.value !== 'function') errors.push(`${contextLabel} -> TypeError: ${name} is not a function`);
          }
        } else if (node.callee?.type === 'MemberExpression' && !node.callee.computed && node.callee.object?.type === 'ThisExpression' && node.callee.property?.type === 'Identifier') {
          const prop = node.callee.property.name;
          const hit = resolveScopeValue(scopes, prop);
          if (!hit.found) errors.push(`${contextLabel} -> ReferenceError: this.${prop} is not defined`);
          else if (typeof hit.value !== 'function') errors.push(`${contextLabel} -> TypeError: this.${prop} is not a function`);
        } else {
          visit(node.callee, locals);
        }
        for (const arg of (node.arguments || [])) visit(arg, locals);
        return;
      }
      case 'Identifier':
        if (locals.has(node.name) || loopVars.has(node.name) || inlineVars.has(node.name) || ALPINE_MAGICS.has(node.name)) return;
        if (!hasScopeProp(scopes, node.name)) errors.push(`${contextLabel} -> ReferenceError: ${node.name} is not defined`);
        return;
      default:
        for (const val of Object.values(node)) {
          if (Array.isArray(val)) { for (const child of val) visit(child, locals); }
          else if (val && typeof val.type === 'string') visit(val, locals);
        }
    }
  };
  visit(ast, new Set());
}

function collectBranchSubExprs(exprNode, rawCode, out) {
  if (!exprNode || typeof exprNode !== 'object') return;
  if (exprNode.type === 'ArrowFunctionExpression' || exprNode.type === 'FunctionExpression' || exprNode.type === 'FunctionDeclaration') return;
  if (exprNode.type === 'LogicalExpression' || exprNode.type === 'ConditionalExpression') {
    let parts;
    if (exprNode.type === 'LogicalExpression') {
      const guarded = new Set();
      if (exprNode.operator === '&&' || exprNode.operator === '||') extractTypeofGuardedIds(exprNode.left, guarded, exprNode.operator === '&&');
      parts = guarded.size > 0 ? [exprNode.left] : [exprNode.left, exprNode.right];
    } else {
      const gCons = new Set(), gAlt = new Set();
      extractTypeofGuardedIds(exprNode.test, gCons, true);
      extractTypeofGuardedIds(exprNode.test, gAlt, false);
      parts = [exprNode.test, ...(gCons.size ? [] : [exprNode.consequent]), ...(gAlt.size ? [] : [exprNode.alternate])];
    }
    for (const part of parts) {
      if (part && Number.isInteger(part.start) && Number.isInteger(part.end)) out.push(rawCode.slice(part.start, part.end));
      collectBranchSubExprs(part, rawCode, out);
    }
    return;
  }
  for (const val of Object.values(exprNode)) {
    if (Array.isArray(val)) { for (const child of val) collectBranchSubExprs(child, rawCode, out); }
    else if (val && typeof val.type === 'string') collectBranchSubExprs(val, rawCode, out);
  }
}

function createStrictScopeProxy({ scopes, loopVars, inlineVars, win, doc, storage, stubCalls = false }) {
  const topScope = scopes[scopes.length - 1] || {};
  return new Proxy(topScope, {
    has(_target, prop) {
      if (typeof prop === 'symbol') return false;
      const key = String(prop);
      return hasScopeProp(scopes, key) || loopVars.has(key) || inlineVars.has(key) || ALPINE_MAGICS.has(key);
    },
    set() { return true; },
    defineProperty() { return true; },
    deleteProperty() { return true; },
    get(_target, prop) {
      if (typeof prop === 'symbol') return undefined;
      const key = String(prop);
      const hit = resolveScopeValue(scopes, key);
      if (hit.found) return typeof hit.value === 'function' ? (stubCalls ? () => undefined : hit.value.bind(hit.scope)) : hit.value;
      if (inlineVars.has(key)) return false;
      if (loopVars.has(key)) return {};
      if (key === 'window') return win;
      if (key === 'document') return doc;
      if (key === 'localStorage' || key === 'sessionStorage') return storage;
      if (key === 'navigator') return win.navigator || { clipboard: { writeText: async () => {} } };
      if (key === 'location') return win.location || { pathname: '/', search: '', href: 'http://localhost/' };
      if (key === 'history') return win.history || { pushState: () => {}, replaceState: () => {} };
      if (key === '$event') return { preventDefault: () => {}, stopPropagation: () => {}, target: { value: '', checked: false } };
      if (key === '$el' || key === '$root' || key === '$refs' || key === '$store') return {};
      if (key === '$data') return topScope;
      if (key === '$nextTick' || key === '$watch' || key === '$dispatch') return () => {};
      if (key === '$id') return (name) => String(name || 'id');
      return ALPINE_MAGICS.has(key) ? globalThis[key] : undefined;
    }
  });
}

function resolveXDataScope(expr, { appInstance, extraScopes, parentProxy }) {
  const trimmed = expr.trim();
  if (/^(?:window\.)?paeWorkspaceSwitcher\s*\(/.test(trimmed)) return extraScopes.find((s) => s && ('switchWorkspace' in s || 'activeWorkspaceId' in s)) || {};
  if (/^(?:window\.)?paeCommandPalette\s*\(/.test(trimmed)) return extraScopes.find((s) => s && ('openCmd' in s || 'cmdQuery' in s)) || {};
  if (!trimmed.startsWith('{')) return appInstance;
  const obj = {};
  try {
    const parsed = acorn.parse(`(${trimmed})`, { ecmaVersion: 'latest', sourceType: 'script' }).body[0]?.expression;
    if (parsed?.type === 'ObjectExpression') {
      for (const prop of parsed.properties) {
        if (prop.type === 'Property' && !prop.computed) {
          const k = prop.key.type === 'Identifier' ? prop.key.name : (prop.key.type === 'Literal' ? String(prop.key.value) : null);
          if (k) obj[k] = false;
        }
      }
    }
    const evaluated = new Function('scope', `with (scope) { return (${trimmed}); }`)(parentProxy);
    if (evaluated && typeof evaluated === 'object') return Object.assign(obj, evaluated);
  } catch (_) {}
  return obj;
}

function assertNoXShowStringStyleCollisions(html, label) {
  const violations = [];
  let knownAnnotationPopoverCount = 0;
  for (const tok of tokenizeHtmlTags(html)) {
    if (tok.isClose) continue;
    const xShow = tok.attrs.find((a) => a.name.toLowerCase() === 'x-show');
    const dynStyle = tok.attrs.find((a) => a.name.toLowerCase() === ':style' || a.name.toLowerCase() === 'x-bind:style');
    if (!xShow || !dynStyle) continue;
    const styleExpr = dynStyle.value.trim();
    let isObjectStyle = false;
    try { isObjectStyle = acorn.parse(`(${styleExpr})`, { ecmaVersion: 'latest', sourceType: 'script' }).body[0]?.expression?.type === 'ObjectExpression'; } catch (_) {}
    if (isObjectStyle) continue;
    // Allow ONLY the 1 known pre-Session-3 annotationPopover element in keywords
    if (xShow.value.includes('annotationPopover') && styleExpr.includes('annotationPopover') && knownAnnotationPopoverCount === 0) {
      knownAnnotationPopoverCount += 1;
      continue;
    }
    violations.push(`<${tok.tag} x-show="${xShow.value}" ${dynStyle.name}="${styleExpr}">`);
  }
  assert.deepEqual(violations, [], `[${label}] Same-element x-show + string :style collision detected`);
}

export function assertAlpineTemplateBindings({
  html, appInstance, win = {}, doc = {}, storage = { getItem: () => null, setItem: () => {} },
  extraScopes = [], inlineLocalVars = [], label = 'alpine-view'
}) {
  assert.equal(typeof html, 'string', `[${label}] SSR HTML must be a string`);
  assert.ok(appInstance && typeof appInstance === 'object', `[${label}] Alpine controller must be an object`);
  assertNoXShowStringStyleCollisions(html, label);

  const inlineVars = new Set(inlineLocalVars);
  const scopesPool = extraScopes.filter((s) => s && typeof s === 'object');
  const stack = [{ tag: '__root__', xDataScope: appInstance, loopVars: [], isGuarded: false }];
  const errors = [];
  const getActiveContext = () => {
    const xDataScopes = [];
    const loopVars = new Set();
    let isGuarded = false;
    for (const frame of stack) {
      if (frame.xDataScope && xDataScopes[xDataScopes.length - 1] !== frame.xDataScope) xDataScopes.push(frame.xDataScope);
      for (const v of frame.loopVars) loopVars.add(v);
      if (frame.isGuarded) isGuarded = true;
    }
    return { xDataScopes, loopVars, isGuarded };
  };

  for (const tok of tokenizeHtmlTags(html)) {
    if (tok.isClose) { for (let k = stack.length - 1; k >= 1; k--) { if (stack[k].tag === tok.tag) { stack.length = k; break; } } continue; }
    let pushedScope = null;
    const pushedLoopVars = [];
    let pushedGuard = tok.attrs.some((a) => a.name.toLowerCase() === 'x-if' || a.name.toLowerCase() === 'x-show');
    const xDataAttr = tok.attrs.find((a) => a.name.toLowerCase() === 'x-data');
    if (xDataAttr?.value.trim()) {
      const pCtx = getActiveContext();
      const pProxy = createStrictScopeProxy({ scopes: pCtx.xDataScopes, loopVars: pCtx.loopVars, inlineVars, win, doc, storage });
      pushedScope = resolveXDataScope(xDataAttr.value, { appInstance, extraScopes: scopesPool, parentProxy: pProxy });
    }
    const xForAttr = tok.attrs.find((a) => a.name.toLowerCase() === 'x-for');
    if (xForAttr?.value.trim()) {
      const fm = xForAttr.value.match(/^([\s\S]+?)\s+in\s+([\s\S]+)$/);
      const rhs = fm ? fm[2].trim() : xForAttr.value.trim();
      const outerCtx = getActiveContext();
      const rhsScopes = pushedScope ? [...outerCtx.xDataScopes, pushedScope] : outerCtx.xDataScopes;
      try { inspectAstBindings({ ast: parseAlpineAst(rhs, false).ast, scopes: rhsScopes, loopVars: outerCtx.loopVars, inlineVars, errors, contextLabel: `x-for="${xForAttr.value}"` }); }
      catch (err) { errors.push(`x-for="${xForAttr.value}" -> ${err.name}: ${err.message}`); }
      if (fm) for (const part of fm[1].replace(/[()[\]{}]/g, '').split(',')) { const c = part.trim(); if (c && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(c)) pushedLoopVars.push(c); }
      pushedGuard = true;
    }
    stack.push({ tag: tok.tag, xDataScope: pushedScope, loopVars: pushedLoopVars, isGuarded: pushedGuard });
    const ctx = getActiveContext();
    const evalProxy = createStrictScopeProxy({ scopes: ctx.xDataScopes, loopVars: ctx.loopVars, inlineVars, win, doc, storage, stubCalls: false });
    const callProxy = createStrictScopeProxy({ scopes: ctx.xDataScopes, loopVars: ctx.loopVars, inlineVars, win, doc, storage, stubCalls: true });

    for (const attr of tok.attrs) {
      const name = attr.name, lower = name.toLowerCase(), expr = attr.value.trim();
      if (!expr || lower === 'x-data' || lower === 'x-for' || lower.startsWith('x-transition') || /^:(?:enter|leave)/i.test(lower)) continue;
      const isValueDir = lower === 'x-if' || lower === 'x-show' || lower === 'x-text' || lower === 'x-html' || lower === 'x-model' || lower.startsWith('x-model.') || lower.startsWith(':') || lower.startsWith('x-bind:');
      const isActionDir = lower === 'x-init' || lower.startsWith('@') || lower.startsWith('x-on:');
      if (!isValueDir && !isActionDir) continue;
      let parsed;
      try { parsed = parseAlpineAst(expr, isActionDir); } catch (err) { errors.push(`${name}="${expr}" -> ${err.name}: ${err.message}`); continue; }
      inspectAstBindings({ ast: parsed.ast, scopes: ctx.xDataScopes, loopVars: ctx.loopVars, inlineVars, errors, contextLabel: `${name}="${expr}"` });

      if (isValueDir && lower !== 'x-model' && !lower.startsWith('x-model.')) {
        const usesLoopVar = Array.from(ctx.loopVars).some((v) => new RegExp(`\\b${v}\\b`).test(expr));
        const runEval = (snippet, isSub) => {
          try { new Function('scope', `with (scope) { return (${snippet}); }`)(evalProxy); }
          catch (err) {
            if (err instanceof ReferenceError || err instanceof SyntaxError) errors.push(`${name}="${expr}" -> ${err.name}: ${err.message}`);
            else if (err instanceof TypeError && !usesLoopVar && !ctx.isGuarded && !isSub) errors.push(`${name}="${expr}" -> TypeError: ${err.message}`);
          }
        };
        runEval(expr, false);
        const branchExprs = [];
        collectBranchSubExprs(parsed.expr, `(${expr})`, branchExprs);
        for (const sub of branchExprs) runEval(sub, true);
      } else if (isActionDir) {
        try { new Function('scope', `with (scope) { ${expr}; }`)(callProxy); }
        catch (err) { if (err instanceof ReferenceError || err instanceof SyntaxError) errors.push(`${name}="${expr}" -> ${err.name}: ${err.message}`); }
      }
    }
    if (tok.selfClosing) stack.pop();
  }
  assert.deepEqual(errors, [], `[${label}] Alpine AST / scoped binding errors detected`);
}

export function instantiateStudioWithShell({ shellCode, cmdCode, studioCode, factoryExpr, pathname = '/', search = '', pageData = {}, fetchImpl = null }) {
  const activeFetch = fetchImpl || (async () => new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'content-type': 'application/json' } }));
  const storageMap = new Map();
  const storage = { get length() { return storageMap.size; }, key: (i) => Array.from(storageMap.keys())[i] ?? null, getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null), setItem: (k, v) => storageMap.set(k, String(v)), removeItem: (k) => storageMap.delete(k) };
  const makeNode = (tagName = 'div') => ({
    tagName: String(tagName).toUpperCase(), className: '', id: '', textContent: '', style: {}, dataset: {},
    attributes: new Map(), children: [], listeners: new Map(),
    classList: {
      _set: new Set(), add(...c) { for (const x of c) this._set.add(x); }, remove(...c) { for (const x of c) this._set.delete(x); }, contains(c) { return this._set.has(c); },
      toggle(c, f) { if (f === true) { this._set.add(c); return true; } if (f === false) { this._set.delete(c); return false; } if (this._set.has(c)) { this._set.delete(c); return false; } this._set.add(c); return true; }
    },
    setAttribute(k, v) { this.attributes.set(k, String(v)); }, getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; },
    hasAttribute(k) { return this.attributes.has(k); }, removeAttribute(k) { this.attributes.delete(k); },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    removeChild(child) { const idx = this.children.indexOf(child); if (idx >= 0) this.children.splice(idx, 1); child.parentNode = null; return child; },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    addEventListener(ev, fn) { if (!this.listeners.has(ev)) this.listeners.set(ev, []); this.listeners.get(ev).push(fn); },
    removeEventListener(ev, fn) { const l = this.listeners.get(ev); const idx = l ? l.indexOf(fn) : -1; if (idx >= 0) l.splice(idx, 1); },
    focus() {}, click() { for (const fn of (this.listeners.get('click') || [])) fn({ preventDefault: () => {}, stopPropagation: () => {}, target: this }); }
  });
  const body = makeNode('body');
  const docListeners = new Map();
  const doc = {
    body, documentElement: makeNode('html'), createElement: (tag) => makeNode(tag),
    getElementById: (id) => { const walk = (n) => { if (n.id === id) return n; for (const c of (n.children || [])) { const hit = walk(c); if (hit) return hit; } return null; }; return walk(body); },
    querySelector: () => null, querySelectorAll: () => [],
    addEventListener: (ev, fn) => { if (!docListeners.has(ev)) docListeners.set(ev, []); docListeners.get(ev).push(fn); },
    removeEventListener: (ev, fn) => { const l = docListeners.get(ev); const idx = l ? l.indexOf(fn) : -1; if (idx >= 0) l.splice(idx, 1); },
    dispatchEvent: (ev) => { for (const fn of (docListeners.get(ev?.type) || [])) fn(ev); }
  };
  const win = {
    __PAE_PAGE_DATA__: pageData, __PAE_ACTIVE_WORKSPACE_ID__: 1, URL, URLSearchParams, Headers, document: doc, localStorage: storage, sessionStorage: storage,
    location: { origin: 'http://localhost:3000', pathname, search, href: `http://localhost:3000${pathname}${search}`, assign: () => {}, reload: () => {} },
    history: { pushState: () => {}, replaceState: () => {} }, navigator: { clipboard: { writeText: async () => {} } },
    addEventListener: () => {}, removeEventListener: () => {}, fetch: activeFetch
  };
  win.window = win;
  win.globalThis = win;
  const safeSetTimeout = (fn, ms, ...args) => { const t = setTimeout(fn, ms, ...args); if (t?.unref) t.unref(); return t; };
  const ctx = { window: win, globalThis: win, document: doc, localStorage: storage, sessionStorage: storage, URL, URLSearchParams, Headers, Response, fetch: activeFetch, setTimeout: safeSetTimeout, clearTimeout, requestAnimationFrame: (fn) => safeSetTimeout(fn, 0), AbortController, AbortSignal, console };
  vm.createContext(ctx);
  vm.runInContext(shellCode, ctx);
  vm.runInContext(cmdCode, ctx);
  vm.runInContext(studioCode, ctx);
  const appInstance = vm.runInContext(factoryExpr, ctx);
  const wsSwitcherApp = vm.runInContext('window.paeWorkspaceSwitcher()', ctx);
  const cmdPaletteApp = vm.runInContext('window.paeCommandPalette()', ctx);
  appInstance.$nextTick = () => {};
  return { win, doc, ctx, storage, appInstance, wsSwitcherApp, cmdPaletteApp };
}

export function assertPhase4BV5HtmlHygiene(views) {
  const EMOJI_RE = /\p{Extended_Pictographic}/u;
  for (const [label, html] of views) {
    assert.equal(typeof html, 'string', `[${label}] SSR view must be a string`);
    assert.ok(html.length > 100, `[${label}] SSR view must be non-empty`);
    assert.equal(/\bx-html\b/i.test(html), false, `[${label}] must contain 0 occurrences of x-html`);
    assert.equal(/\bbg-black(?:\/|\b)/.test(html), false, `[${label}] must contain 0 occurrences of bg-black`);
    assert.equal(/#000000\b/i.test(html), false, `[${label}] must contain 0 occurrences of #000000`);
    assert.equal(/['"]Inter['"]|family=Inter\b/i.test(html), false, `[${label}] must contain 0 occurrences of Inter font`);
    assert.equal(EMOJI_RE.test(html), false, `[${label}] must contain 0 raw Unicode emojis`);
    assert.equal(/\bSettings SSOT\b/.test(html), false, `[${label}] must contain 0 Settings SSOT internal jargon badges`);
    assert.equal(/\bGITHUB_TOKEN\b/.test(html), false, `[${label}] must contain 0 raw GITHUB_TOKEN env var strings`);
    assertNoXShowStringStyleCollisions(html, label);
  }
}
