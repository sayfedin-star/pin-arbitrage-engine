/**
 * scripts/lib/ui-alpine-static-check.mjs
 *
 * Offline Alpine.js Binding, Handler, Mixin Duplicate-Key, `x-show`+`:style` Collision,
 * and Hard DOM-XSS Static Auditor (`R2-GT-P1-04` & `R2-GT-P1-05`, `<= 418 NL`).
 *
 * Cross-track compatible: dynamically evaluates `'catalogs'` first if registered in
 * `clientAssets` so both 10-asset (`wave4/track-b`) and 11-asset (merged Track A+B) run cleanly.
 */

import vm from 'node:vm';
import * as acorn from 'acorn';
import { inspectRuntimeDomXssHygiene } from './dag-ast-hygiene.mjs';

const ALPINE_MAGICS_AND_GLOBALS = new Set([
  'window', 'document', 'localStorage', 'sessionStorage', 'navigator', 'location', 'history',
  'console', 'Math', 'Number', 'String', 'Boolean', 'Array', 'Object', 'Date', 'JSON', 'URL',
  'URLSearchParams', 'Intl', 'Set', 'Map', 'RegExp', 'Promise', 'Error', 'Event', 'CustomEvent',
  'Infinity', 'NaN', 'undefined', 'encodeURIComponent', 'decodeURIComponent', 'parseInt',
  'parseFloat', 'isNaN', 'isFinite', 'setTimeout', 'clearTimeout', 'requestAnimationFrame',
  '$event', '$el', '$refs', '$nextTick', '$watch', '$dispatch', '$store', '$data', '$root', '$id'
]);
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'
]);

const decodeHtmlAttr = (raw) =>
  String(raw || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

function parseTagAttributes(rawAttrs) {
  const attrs = [];
  const re = /([@:a-zA-Z_][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (let m; (m = re.exec(rawAttrs)) !== null;) {
    attrs.push({ name: m[1], value: decodeHtmlAttr(m[2] ?? m[3] ?? m[4] ?? '') });
  }
  return attrs;
}

function tokenizeHtmlTags(html) {
  const tokens = [];
  const len = html.length;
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
      if (quote) { if (ch === quote) quote = null; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '>') break;
    }
    if (j >= len) break;
    const rawInside = html.slice(nameStart + tag.length, j);
    const selfClosing = !isClose && (/\/\s*$/.test(rawInside) || VOID_TAGS.has(tag));
    i = j + 1;
    if (!isClose && (tag === 'script' || tag === 'style')) {
      const cm = new RegExp(`</${tag}\\s*>`, 'i').exec(html.slice(i));
      i = cm ? i + cm.index + cm[0].length : len;
      continue;
    }
    tokens.push({ tag, isClose, selfClosing, attrs: isClose ? [] : parseTagAttributes(rawInside.replace(/\/\s*$/, '')) });
  }
  return tokens;
}

function findDuplicateObjectKeysInAst(ast, label) {
  const dupes = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'ObjectExpression') {
      const seen = new Map();
      for (const prop of (node.properties || [])) {
        if (prop.type !== 'Property' || prop.computed) continue;
        const k = prop.key?.type === 'Identifier'
          ? prop.key.name
          : (prop.key?.type === 'Literal' ? String(prop.key.value) : null);
        if (k === null) continue;
        const prev = seen.get(k);
        if (prev && !(prev === 'get' && prop.kind === 'set') && !(prev === 'set' && prop.kind === 'get')) {
          dupes.push(`${label}:${prop.loc?.start?.line ?? 0} (duplicate object/mixin key "${k}")`);
        }
        seen.set(k, prop.kind);
      }
    }
    for (const key in node) {
      if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) { for (let i = 0; i < val.length; i++) { const child = val[i]; if (child && typeof child === 'object' && child.type) walk(child); } }
      else if (val && typeof val === 'object' && val.type) walk(val);
    }
  };
  walk(ast);
  return dupes;
}

/**
 * Inspects a classic JS script (shell module, extracted client asset, or inline `<script>`)
 * for duplicate object/mixin keys AND forbidden DOM XSS sinks (`R2-GT-P1-04` + `R2-GT-P1-05`).
 */
export function inspectClientJsDuplicateKeysAndXss(code, filename) {
  const ast = acorn.parse(String(code || ''), { ecmaVersion: 'latest', sourceType: 'script', locations: true });
  return [
    ...findDuplicateObjectKeysInAst(ast, filename),
    ...inspectRuntimeDomXssHygiene(ast, filename, { checkHtmlAttr: true })
  ];
}

function collectPatternBindings(pattern, out) {
  if (!pattern || typeof pattern !== 'object') return;
  if (pattern.type === 'Identifier') { out.add(pattern.name); return; }
  if (pattern.type === 'RestElement') { collectPatternBindings(pattern.argument, out); return; }
  if (pattern.type === 'AssignmentPattern') { collectPatternBindings(pattern.left, out); return; }
  if (pattern.type === 'ArrayPattern') { for (const el of pattern.elements) collectPatternBindings(el, out); return; }
  if (pattern.type === 'ObjectPattern') {
    for (const p of pattern.properties) collectPatternBindings(p.type === 'RestElement' ? p.argument : p.value, out);
  }
}

function extractTypeofGuardedIds(node, out, whenTrue = true) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'UnaryExpression' && node.operator === '!') { extractTypeofGuardedIds(node.argument, out, !whenTrue); return; }
  if (node.type === 'LogicalExpression' && node.operator === (whenTrue ? '&&' : '||')) {
    extractTypeofGuardedIds(node.left, out, whenTrue);
    extractTypeofGuardedIds(node.right, out, whenTrue);
    return;
  }
  if (node.type !== 'BinaryExpression') return;
  const check = (u, lit) => {
    if (u?.type !== 'UnaryExpression' || u.operator !== 'typeof' || u.argument?.type !== 'Identifier' || lit?.type !== 'Literal') return;
    const isDef = whenTrue
      ? (((node.operator === '!==' || node.operator === '!=') && lit.value === 'undefined') || ((node.operator === '===' || node.operator === '==') && typeof lit.value === 'string' && lit.value !== 'undefined'))
      : ((node.operator === '===' || node.operator === '==') && lit.value === 'undefined');
    if (isDef) out.add(u.argument.name);
  };
  check(node.left, node.right);
  check(node.right, node.left);
}

function parseAlpineAst(code, isStatement) {
  const ast = acorn.parse(isStatement ? code : `(${code})`, {
    ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: Boolean(isStatement), locations: true
  });
  return { ast, expr: isStatement ? null : (ast.body[0]?.expression || null) };
}

function resolveScopeValue(scopes, prop, vmCtx = null) {
  for (let i = scopes.length - 1; i >= 0; i--) {
    if (scopes[i] && prop in scopes[i]) return { found: true, value: scopes[i][prop] };
  }
  if (vmCtx && Object.prototype.hasOwnProperty.call(vmCtx, prop)) return { found: true, value: vmCtx[prop] };
  return { found: false, value: undefined };
}

function inspectDirectiveAst({ ast, scopes, loopVars, vmCtx = null, errors, contextLabel }) {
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
        visit(node.body, next);
        return;
      }
      case 'CatchClause': { const next = new Set(locals); if (node.param) collectPatternBindings(node.param, next); visit(node.body, next); return; }
      case 'VariableDeclaration':
        for (const decl of node.declarations) { if (decl.init) visit(decl.init, locals); collectPatternBindings(decl.id, locals); }
        return;
      case 'BlockStatement': { const next = new Set(locals); for (const st of node.body) visit(st, next); return; }
      case 'MemberExpression':
        if (!node.computed && node.object?.type === 'ThisExpression' && node.property?.type === 'Identifier') {
          const p = node.property.name;
          if (!ALPINE_MAGICS_AND_GLOBALS.has(p) && !resolveScopeValue(scopes, p, vmCtx).found) {
            errors.push(`${contextLabel} -> ReferenceError: this.${p} is not defined`);
          }
          return;
        }
        visit(node.object, locals);
        if (node.computed) visit(node.property, locals);
        return;
      case 'Property':
      case 'MethodDefinition': if (node.computed) visit(node.key, locals); visit(node.value, locals); return;
      case 'LabeledStatement': visit(node.body, locals); return;
      case 'BreakStatement':
      case 'ContinueStatement': return;
      case 'CallExpression': {
        if (node.callee?.type === 'Identifier') {
          const name = node.callee.name;
          if (!locals.has(name) && !loopVars.has(name) && !ALPINE_MAGICS_AND_GLOBALS.has(name)) {
            const hit = resolveScopeValue(scopes, name, vmCtx);
            if (!hit.found) errors.push(`${contextLabel} -> ReferenceError: ${name} is not defined`);
            else if (typeof hit.value !== 'function') errors.push(`${contextLabel} -> TypeError: ${name} is not a function`);
          }
        } else if (node.callee?.type === 'MemberExpression' && !node.callee.computed && node.callee.object?.type === 'ThisExpression' && node.callee.property?.type === 'Identifier') {
          const prop = node.callee.property.name;
          const hit = resolveScopeValue(scopes, prop, vmCtx);
          if (!hit.found) errors.push(`${contextLabel} -> ReferenceError: this.${prop} is not defined`);
          else if (typeof hit.value !== 'function') errors.push(`${contextLabel} -> TypeError: this.${prop} is not a function`);
        } else {
          visit(node.callee, locals);
        }
        for (const arg of (node.arguments || [])) visit(arg, locals);
        return;
      }
      case 'Identifier':
        if (locals.has(node.name) || loopVars.has(node.name) || ALPINE_MAGICS_AND_GLOBALS.has(node.name)) return;
        if (!resolveScopeValue(scopes, node.name, vmCtx).found) errors.push(`${contextLabel} -> ReferenceError: ${node.name} is not defined`);
        return;
      default:
        for (const key in node) {
          if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') continue;
          const val = node[key];
          if (Array.isArray(val)) { for (let i = 0; i < val.length; i++) { const child = val[i]; if (child && typeof child === 'object' && child.type) visit(child, locals); } }
          else if (val && typeof val === 'object' && val.type) visit(val, locals);
        }
    }
  };
  visit(ast, new Set());
}

function createMinimalVmContext({ shellScript, assetScripts, referencedAssetNames, inlineBootScripts }) {
  const sm = new Map();
  const storage = { get length() { return sm.size; }, key: (i) => Array.from(sm.keys())[i] ?? null, getItem: (k) => (sm.has(k) ? sm.get(k) : null), setItem: (k, v) => sm.set(k, String(v)), removeItem: (k) => sm.delete(k) };
  const makeNode = (tagName = 'div') => ({
    tagName: String(tagName).toUpperCase(), className: '', id: '', textContent: '', style: {}, dataset: {}, attributes: new Map(), children: [],
    classList: { _s: new Set(), add(...c) { c.forEach((x) => this._s.add(x)); }, remove(...c) { c.forEach((x) => this._s.delete(x)); }, contains(c) { return this._s.has(c); }, toggle(c, f) { if (f === true) { this._s.add(c); return true; } if (f === false) { this._s.delete(c); return false; } if (this._s.has(c)) { this._s.delete(c); return false; } this._s.add(c); return true; } },
    setAttribute(k, v) { this.attributes.set(k, String(v)); }, getAttribute(k) { return this.attributes.get(k) ?? null; }, hasAttribute(k) { return this.attributes.has(k); }, removeAttribute(k) { this.attributes.delete(k); },
    appendChild(c) { this.children.push(c); return c; }, removeChild(c) { return c; }, remove() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, focus() {}, click() {}
  });
  const doc = { body: makeNode('body'), documentElement: makeNode('html'), createElement: (t) => makeNode(t), getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
  const noopFetch = async () => new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  const safeSetTimeout = (fn, ms, ...args) => { const t = setTimeout(fn, ms, ...args); if (t?.unref) t.unref(); return t; };
  const win = {
    __PAE_PAGE_DATA__: {}, __PAE_ACTIVE_WORKSPACE_ID__: 1, URL, URLSearchParams, Headers, Response, Event, CustomEvent,
    document: doc, localStorage: storage, sessionStorage: storage, fetch: noopFetch,
    setTimeout: safeSetTimeout, clearTimeout, requestAnimationFrame: (fn) => safeSetTimeout(fn, 0),
    AbortController, AbortSignal, console,
    location: { origin: 'http://localhost:3000', pathname: '/', search: '', href: 'http://localhost:3000/', assign() {}, reload() {} },
    history: { pushState() {}, replaceState() {} }, navigator: { clipboard: { writeText: async () => {} } },
    addEventListener() {}, removeEventListener() {}, dispatchEvent() {}
  };
  win.window = win;
  win.globalThis = win;
  vm.createContext(win);
  shellScript.runInContext(win);
  const evaluated = new Set();
  const evalAsset = (name) => {
    if (evaluated.has(name)) return;
    const script = assetScripts.get(name);
    if (!script) return;
    evaluated.add(name);
    script.runInContext(win);
  };
  // Cross-track compatibility: evaluate 'catalogs' first whenever present (Track A+B merged 11-asset layout)
  if (assetScripts.has('catalogs')) evalAsset('catalogs');
  evalAsset('command-palette');
  for (const scriptCode of inlineBootScripts) {
    if (scriptCode.includes('__PAE_PAGE_DATA__') || scriptCode.includes('__PAE_SSR_BOOTSTRAP__')) {
      vm.runInContext(scriptCode, win, { filename: 'inline-bootstrap.js' });
    }
  }
  for (const name of referencedAssetNames) evalAsset(name);
  return win;
}

function resolveXDataInScope(expr, { vmCtx, parentScopes, errors, label }) {
  const trimmed = expr.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{')) {
    let parsed;
    try { parsed = parseAlpineAst(trimmed, false); }
    catch (err) { errors.push(`[${label}] x-data="${trimmed}" -> SyntaxError: ${err.message}`); return {}; }
    errors.push(...findDuplicateObjectKeysInAst(parsed.ast, `${label}:x-data`));
    errors.push(...inspectRuntimeDomXssHygiene(parsed.ast, `${label}:x-data`, { checkHtmlAttr: false }));
    const obj = {};
    if (parsed.expr?.type === 'ObjectExpression') {
      for (const prop of parsed.expr.properties) {
        if (prop.type === 'Property' && !prop.computed) {
          const k = prop.key?.type === 'Identifier' ? prop.key.name : (prop.key?.type === 'Literal' ? String(prop.key.value) : null);
          if (k) obj[k] = (prop.method || prop.value?.type === 'FunctionExpression' || prop.value?.type === 'ArrowFunctionExpression') ? (() => {}) : false;
        }
      }
    }
    return obj;
  }
  if (!vmCtx) return parentScopes[parentScopes.length - 1] || {};
  try {
    const val = vm.runInContext(`(${trimmed})`, vmCtx, { filename: `${label}-xdata.js` });
    if (!val || typeof val !== 'object') { errors.push(`[${label}] x-data="${trimmed}" did not return an object`); return {}; }
    return val;
  } catch (err) {
    errors.push(`[${label}] x-data="${trimmed}" -> ${err.name}: ${err.message}`);
    return {};
  }
}

export function auditAlpineTemplateHtml({ html, appInstance = null, vmCtx = null, extraScopes = [], label = 'alpine-view' }) {
  const errors = [];
  const baseScopes = [...(appInstance && typeof appInstance === 'object' ? [appInstance] : []), ...extraScopes.filter((s) => s && typeof s === 'object')];
  const stack = [{ tag: '__root__', xDataScope: appInstance, loopVars: [] }];
  const getActiveContext = () => {
    const xDataScopes = [];
    const loopVars = new Set();
    for (const frame of stack) {
      if (frame.xDataScope && xDataScopes[xDataScopes.length - 1] !== frame.xDataScope) xDataScopes.push(frame.xDataScope);
      for (const v of frame.loopVars) loopVars.add(v);
    }
    if (xDataScopes.length === 0 && baseScopes.length > 0) xDataScopes.push(...baseScopes);
    return { xDataScopes, loopVars };
  };

  const baseDir = (lower) => lower.split('.')[0];
  for (const tok of tokenizeHtmlTags(String(html || ''))) {
    if (tok.isClose) { for (let k = stack.length - 1; k >= 1; k--) { if (stack[k].tag === tok.tag) { stack.length = k; break; } } continue; }
    if (tok.attrs.some((a) => baseDir(a.name.toLowerCase()) === 'x-html')) errors.push(`[${label}] <${tok.tag} x-html="..."> forbidden raw HTML injection directive`);
    const xShowAttr = tok.attrs.find((a) => baseDir(a.name.toLowerCase()) === 'x-show');
    const dynStyleAttr = tok.attrs.find((a) => { const b = baseDir(a.name.toLowerCase()); return b === ':style' || b === 'x-bind:style'; });
    if (xShowAttr && dynStyleAttr) {
      const styleExpr = dynStyleAttr.value.trim();
      let isObjectStyle = false;
      try { isObjectStyle = acorn.parse(`(${styleExpr})`, { ecmaVersion: 'latest', sourceType: 'script' }).body[0]?.expression?.type === 'ObjectExpression'; } catch (_) {}
      if (!isObjectStyle) errors.push(`[${label}] <${tok.tag} ${xShowAttr.name}="${xShowAttr.value}" ${dynStyleAttr.name}="${styleExpr}"> x-show + string :style collision`);
    }

    let pushedScope = null;
    const pushedLoopVars = [];
    const xDataAttr = tok.attrs.find((a) => baseDir(a.name.toLowerCase()) === 'x-data');
    if (xDataAttr?.value.trim()) {
      pushedScope = resolveXDataInScope(xDataAttr.value, { vmCtx, parentScopes: getActiveContext().xDataScopes, errors, label });
    }
    const xForAttr = tok.attrs.find((a) => baseDir(a.name.toLowerCase()) === 'x-for');
    if (xForAttr?.value.trim()) {
      const fm = xForAttr.value.match(/^([\s\S]+?)\s+in\s+([\s\S]+)$/);
      const rhs = fm ? fm[2].trim() : xForAttr.value.trim();
      const outerCtx = getActiveContext();
      const rhsScopes = pushedScope ? [...outerCtx.xDataScopes, pushedScope] : outerCtx.xDataScopes;
      try {
        const parsedFor = parseAlpineAst(rhs, false);
        errors.push(...inspectRuntimeDomXssHygiene(parsedFor.ast, `${label}:x-for`, { checkHtmlAttr: false }));
        inspectDirectiveAst({ ast: parsedFor.ast, scopes: rhsScopes, loopVars: outerCtx.loopVars, vmCtx, errors, contextLabel: `[${label}] x-for="${xForAttr.value}"` });
      } catch (err) { errors.push(`[${label}] x-for="${xForAttr.value}" -> ${err.name}: ${err.message}`); }
      if (fm) for (const part of fm[1].replace(/[()[\]{}]/g, '').split(',')) { const c = part.trim(); if (c && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(c)) pushedLoopVars.push(c); }
    }

    stack.push({ tag: tok.tag, xDataScope: pushedScope, loopVars: pushedLoopVars });
    const ctx = getActiveContext();
    for (const attr of tok.attrs) {
      const name = attr.name;
      const lower = name.toLowerCase();
      const base = baseDir(lower);
      const expr = attr.value.trim();
      if (!expr || base === 'x-data' || base === 'x-for' || base === 'x-html' || base === 'x-transition' || /^:(?:enter|leave)/i.test(lower)) continue;
      const isValueDir = base === 'x-if' || base === 'x-show' || base === 'x-text' || base === 'x-model' || lower.startsWith(':') || lower.startsWith('x-bind:');
      const isActionDir = base === 'x-init' || base === 'x-effect' || lower.startsWith('@') || lower.startsWith('x-on:');
      if (!isValueDir && !isActionDir) continue;
      let parsed;
      try { parsed = parseAlpineAst(expr, isActionDir); }
      catch (err) { errors.push(`[${label}] ${name}="${expr}" -> ${err.name}: ${err.message}`); continue; }
      errors.push(...inspectRuntimeDomXssHygiene(parsed.ast, `${label}:${name}`, { checkHtmlAttr: false }));
      inspectDirectiveAst({ ast: parsed.ast, scopes: ctx.xDataScopes, loopVars: ctx.loopVars, vmCtx, errors, contextLabel: `[${label}] ${name}="${expr}"` });
    }
    if (tok.selfClosing) stack.pop();
  }
  return { ok: errors.length === 0, errors };
}

export function verifyAllStudioAlpineTemplates(ssrPages, { shellCode, clientAssets }) {
  const shellScript = new vm.Script(shellCode, { filename: 'pae-shell.js' });
  const assetScripts = new Map(clientAssets.map((a) => [a.name, new vm.Script(a.code, { filename: `assets/js/${a.name}.js` })]));
  const allErrors = [];
  for (const [label, html] of ssrPages) {
    const referencedAssetNames = [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']\/assets\/js\/([a-z0-9-]+)\.js(?:\?[^"']*)?["'][^>]*>/gi)].map((m) => m[1]);
    const inlineBootScripts = (html.match(/<script\b[\s\S]*?<\/script>/gi) || [])
      .filter((t) => !/\bsrc\s*=/i.test(t.match(/^<script\b([^>]*)>/i)?.[1] || ''))
      .map((t) => t.replace(/^<script\b[^>]*>/i, '').replace(/<\/script>$/i, ''));
    const vmCtx = /\bx-data\s*=/i.test(html)
      ? createMinimalVmContext({ shellScript, assetScripts, referencedAssetNames, inlineBootScripts })
      : null;
    const res = auditAlpineTemplateHtml({ html, vmCtx, label });
    if (!res.ok) allErrors.push(...res.errors);
  }
  if (allErrors.length > 0) {
    throw new Error(`Alpine static binding & XSS audit failed (${allErrors.length} issues):\n  - ${allErrors.slice(0, 25).join('\n  - ')}`);
  }
  return ssrPages.length;
}
