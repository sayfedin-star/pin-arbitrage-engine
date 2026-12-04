/**
 * tests/helpers/ui-shell-alpine-audit.mjs
 *
 * Shared Alpine VM Proxy directive evaluator and V5 Calm Slate HTML hygiene
 * assertions for `tests/09-pulse-radar-ui-shells.test.mjs`.
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';
import vm from 'node:vm';

const ALPINE_MAGICS = new Set([
  'window', 'document', 'localStorage', 'sessionStorage', 'navigator',
  'location', 'history', 'console', 'Math', 'Number', 'String', 'Boolean',
  'Array', 'Object', 'Date', 'JSON', 'URL', 'URLSearchParams', 'Intl',
  'encodeURIComponent', 'decodeURIComponent', 'parseInt', 'parseFloat', 'isNaN', 'isFinite',
  '$event', '$el', '$refs', '$nextTick', '$watch', '$dispatch', '$store', '$data', '$root', '$id'
]);

function decodeHtmlAttr(raw) {
  return String(raw || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function collectLoopVariables(html) {
  const vars = new Set();
  for (const fm of html.matchAll(/\bx-for="([^"]+)"/gi)) {
    const lhs = decodeHtmlAttr(fm[1]).split(/\s+in\s+/)[0].replace(/[()]/g, '');
    for (const part of lhs.split(',')) {
      const clean = part.trim();
      if (clean && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(clean)) {
        vars.add(clean);
      }
    }
  }
  return vars;
}

function collectInlineXDataKeys(html) {
  const keys = new Set();
  for (const dm of html.matchAll(/\bx-data="\s*\{([^"]*)\}\s*"/gi)) {
    const body = decodeHtmlAttr(dm[1]);
    for (const km of body.matchAll(/(?:^|[{,])\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*:/g)) {
      keys.add(km[1]);
    }
  }
  return keys;
}

/**
 * Evaluates all Alpine mount directives (`x-if`, `x-show`, `x-text`, `x-html`, `:<attr>`)
 * and `@keydown.escape*` handlers in an SSR HTML string against a live VM-instantiated
 * Alpine controller, asserting strictly `0` `ReferenceError`s.
 */
export function assertAlpineTemplateBindings({
  html,
  appInstance,
  win = {},
  doc = {},
  storage = { getItem: () => null, setItem: () => {} },
  extraScopes = [],
  inlineLocalVars = [],
  label = 'alpine-view'
}) {
  assert.equal(typeof html, 'string', `[${label}] SSR HTML must be a string`);
  assert.ok(appInstance && typeof appInstance === 'object', `[${label}] Alpine controller must be an object`);

  const loopVars = collectLoopVariables(html);
  const inlineVars = new Set([...inlineLocalVars, ...collectInlineXDataKeys(html)]);
  const scopes = extraScopes.filter((s) => s && typeof s === 'object');

  const evalScope = new Proxy(appInstance, {
    has(target, prop) {
      if (prop in target) return true;
      for (const sc of scopes) {
        if (prop in sc) return true;
      }
      if (prop in win || prop in globalThis) return true;
      const key = String(prop);
      if (inlineVars.has(key) || loopVars.has(key) || ALPINE_MAGICS.has(key)) return true;
      return false;
    },
    get(target, prop) {
      if (prop in target) return target[prop];
      for (const sc of scopes) {
        if (prop in sc) {
          const val = sc[prop];
          return typeof val === 'function' ? val.bind(sc) : val;
        }
      }
      if (prop in win) return win[prop];
      const key = String(prop);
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
      if (key === '$data') return target;
      if (key === '$nextTick' || key === '$watch' || key === '$dispatch') return () => {};
      if (key === '$id') return (name) => String(name || 'id');
      return globalThis[prop];
    }
  });

  const mountRefErrors = [];
  for (const m of html.matchAll(/(?<![a-z0-9-])(x-if|x-show|x-text|x-html|:[a-z0-9_-]+)="([^"]+)"/gi)) {
    const attr = m[1];
    const expr = decodeHtmlAttr(m[2]).trim();
    if (!expr || expr.includes('=>') || expr.includes('function') || /^:(?:enter|leave)/i.test(attr)) continue;
    try {
      new Function('scope', `with (scope) { return (${expr}); }`)(evalScope);
    } catch (err) {
      if (err instanceof ReferenceError || err instanceof SyntaxError) {
        mountRefErrors.push(`${attr}="${expr}" -> ${err.name}: ${err.message}`);
      }
    }
  }
  assert.deepEqual(mountRefErrors, [], `[${label}] Orphaned or syntactically broken Alpine mount bindings detected`);

  const escapeRefErrors = [];
  for (const m of html.matchAll(/@keydown\.escape(?:\.[a-z]+)*="([^"]+)"/gi)) {
    const expr = decodeHtmlAttr(m[1]).trim();
    if (!expr) continue;
    try {
      new Function('scope', `with (scope) { ${expr}; }`)(evalScope);
    } catch (err) {
      if (err instanceof ReferenceError || err instanceof SyntaxError) {
        escapeRefErrors.push(`@keydown.escape="${expr}" -> ${err.name}: ${err.message}`);
      }
    }
  }
  assert.deepEqual(escapeRefErrors, [], `[${label}] Orphaned Alpine @keydown.escape bindings detected`);

  const handlerRefErrors = [];
  const callProxy = new Proxy(appInstance, {
    has(target, prop) {
      return evalScope !== null && prop in evalScope;
    },
    get(target, prop) {
      const val = evalScope[prop];
      if (typeof val === 'function') return () => undefined;
      return val;
    }
  });
  for (const m of html.matchAll(/@(click|change|submit|input)(?:\.[a-z0-9-]+)*="([^"]+)"/gi)) {
    const evName = m[1];
    const expr = decodeHtmlAttr(m[2]).trim();
    if (!expr || expr.includes('=>') || expr.includes('function')) continue;
    try {
      new Function('scope', `with (scope) { ${expr}; }`)(callProxy);
    } catch (err) {
      if (err instanceof ReferenceError) {
        handlerRefErrors.push(`@${evName}="${expr}" -> ${err.message}`);
      }
    }
  }
  assert.deepEqual(handlerRefErrors, [], `[${label}] Orphaned Alpine event handler bindings detected`);
}

/**
 * Instantiates a studio bundle alongside `PAE_SHELL_TEXT` and `command-palette` in a fresh
 * `node:vm` context so Alpine directive audits can resolve shared sidebar/palette bindings too.
 */
export function instantiateStudioWithShell({
  shellCode,
  cmdCode,
  studioCode,
  factoryExpr,
  pathname = '/',
  search = '',
  pageData = {},
  fetchImpl = null
}) {
  const defaultFetch = async () => new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
  const activeFetch = fetchImpl || defaultFetch;
  const storageMap = new Map();
  const storage = {
    get length() { return storageMap.size; },
    key: (i) => Array.from(storageMap.keys())[i] ?? null,
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k)
  };
  const makeNode = (tagName = 'div') => {
    const el = {
      tagName: String(tagName).toUpperCase(),
      className: '',
      id: '',
      textContent: '',
      style: {},
      dataset: {},
      attributes: new Map(),
      children: [],
      listeners: new Map(),
      classList: {
        _set: new Set(),
        add(...cls) { for (const c of cls) this._set.add(c); },
        remove(...cls) { for (const c of cls) this._set.delete(c); },
        contains(c) { return this._set.has(c); },
        toggle(c, force) {
          if (force === true) { this._set.add(c); return true; }
          if (force === false) { this._set.delete(c); return false; }
          if (this._set.has(c)) { this._set.delete(c); return false; }
          this._set.add(c); return true;
        }
      },
      setAttribute(k, v) { this.attributes.set(k, String(v)); },
      getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; },
      hasAttribute(k) { return this.attributes.has(k); },
      removeAttribute(k) { this.attributes.delete(k); },
      appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        child.parentNode = null;
        return child;
      },
      remove() {
        if (this.parentNode) this.parentNode.removeChild(this);
      },
      addEventListener(ev, fn) {
        if (!this.listeners.has(ev)) this.listeners.set(ev, []);
        this.listeners.get(ev).push(fn);
      },
      removeEventListener(ev, fn) {
        const list = this.listeners.get(ev);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      focus() {},
      click() {
        for (const fn of (this.listeners.get('click') || [])) fn({ preventDefault: () => {}, stopPropagation: () => {}, target: this });
      }
    };
    return el;
  };
  const body = makeNode('body');
  const docListeners = new Map();
  const doc = {
    body,
    documentElement: makeNode('html'),
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => {
      const walk = (node) => {
        if (node.id === id) return node;
        for (const child of (node.children || [])) {
          const hit = walk(child);
          if (hit) return hit;
        }
        return null;
      };
      return walk(body);
    },
    querySelector: () => null,
    addEventListener: (ev, fn) => {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    removeEventListener: (ev, fn) => {
      const list = docListeners.get(ev);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent: (ev) => {
      for (const fn of (docListeners.get(ev?.type) || [])) fn(ev);
    }
  };

  const win = {
    __PAE_PAGE_DATA__: pageData,
    __PAE_ACTIVE_WORKSPACE_ID__: 1,
    URL,
    URLSearchParams,
    Headers,
    document: doc,
    localStorage: storage,
    sessionStorage: storage,
    location: {
      origin: 'http://localhost:3000',
      pathname,
      search,
      href: `http://localhost:3000${pathname}${search}`,
      assign: () => {},
      reload: () => {}
    },
    history: { pushState: () => {}, replaceState: () => {} },
    navigator: { clipboard: { writeText: async () => {} } },
    addEventListener: () => {},
    removeEventListener: () => {},
    fetch: activeFetch
  };
  win.window = win;
  win.globalThis = win;

  const safeSetTimeout = (fn, ms, ...args) => {
    const t = setTimeout(fn, ms, ...args);
    if (t && typeof t.unref === 'function') t.unref();
    return t;
  };
  const ctx = {
    window: win,
    globalThis: win,
    document: doc,
    localStorage: storage,
    sessionStorage: storage,
    URL,
    URLSearchParams,
    Headers,
    Response,
    fetch: activeFetch,
    setTimeout: safeSetTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => safeSetTimeout(fn, 0),
    AbortController,
    AbortSignal,
    console
  };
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

/**
 * Asserts strict V5 Calm Slate HTML hygiene across Phase 4B SSR views:
 * `0` `x-html`, `0` `bg-black/`, and `0` `'Inter'` font references.
 */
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
  }
}
