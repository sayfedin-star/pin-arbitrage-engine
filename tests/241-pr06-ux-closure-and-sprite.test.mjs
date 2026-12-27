/**
 * tests/241-pr06-ux-closure-and-sprite.test.mjs
 *
 * PR-06 Behavioral & Contract Regression Suite (< 490 NL, 0 node:fs, 0 public IPv4):
 * - 241.1: Authenticated Sign-Out control (`app-sidebar.mjs` + `PAE.logout()` + live Fastify auth/CSRF)
 * - 241.2: Static `line-clamp-1..6` map + compiled Tailwind coverage + `/login` V6 & promoted opt-in copy
 * - 241.3: `/keywords/:slug` lazy keyword-list load on boot + `switchToDashboard()` & `popstate` hydration
 * - 241.4: Dead frontend purge (6 methods, 2 unlistened events), `pae-nav` slugifier unification & SVG sprite
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { requestContextStorage } from '../src/http/security-and-response.mjs';
import { resolveAndAttachSsrBootstrap } from '../src/routes/ssr-bootstrap.mjs';
import { renderAppSidebar } from '../src/ui/app-sidebar.mjs';
import { renderExpandableTextClamp } from '../src/ui/shared/ssr-primitives.mjs';
import { getLoginPageHtml } from '../src/ui/login/index.mjs';
import { renderSerpStudioPromotedTab } from '../src/ui/keywords/serp-studio-promoted-tab.mjs';
import { getRadarPageHtml } from '../src/ui/radar/index.mjs';
import { PAE_SHELL_TEXT, getVendorAsset } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset, serializeSafeJsonForInlineScript } from '../src/ui/client-assets.mjs';
import {
  extractCompiledClassSelectors,
  verifyVendorIconSprite
} from '../scripts/build-ui-css.mjs';
import { createMockSql, makeTestApp } from './helpers/mock-harness.mjs';
import { assertRigAlpineBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const okJson = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' }
});

const CMD_CODE = getClientJsAsset('command-palette').code;
const KW_CODE = getClientJsAsset('keywords').code;
const NEWBORN_CODE = `${getClientJsAsset('catalogs').code}\n${getClientJsAsset('newborn').code}`;

function normalizeHeaders(h) {
  if (!h) return {};
  if (Array.isArray(h)) return Object.fromEntries(h.map(([k, v]) => [String(k).toLowerCase(), String(v)]));
  if (typeof h.entries === 'function') return Object.fromEntries(Array.from(h.entries(), ([k, v]) => [String(k).toLowerCase(), String(v)]));
  return Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), String(v)]));
}

function bootShellVm({ fetchImpl, csrfToken = 'csrf-logout-test-1', pathname = '/radar', search = '' } = {}) {
  const dispatched = [];
  const toasts = [];
  const assignedUrls = [];
  const prefetchedLinks = [];
  const head = {
    appendChild: (el) => { el.parentNode = head; prefetchedLinks.push(el); },
    removeChild: (el) => { const idx = prefetchedLinks.indexOf(el); if (idx !== -1) prefetchedLinks.splice(idx, 1); }
  };
  const doc = {
    body: { hasAttribute: () => false, removeAttribute: () => {}, appendChild: () => {} },
    head,
    documentElement: { classList: { contains: () => false, add: () => {}, remove: () => {} } },
    addEventListener: () => {},
    querySelectorAll: (sel) => (sel === 'link[data-pae-prefetch]' ? [...prefetchedLinks] : []),
    getElementById: () => null,
    querySelector: (sel) => (sel === 'meta[name="csrf-token"]' ? { getAttribute: () => csrfToken, content: csrfToken } : null),
    createElement: () => ({ setAttribute: () => {}, appendChild: () => {}, addEventListener: () => {}, style: {}, className: '' })
  };
  const storageMap = new Map();
  const storage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)); },
    removeItem: (k) => { storageMap.delete(k); }
  };
  const win = {
    URL, URLSearchParams, Headers, Response, CustomEvent, AbortController, AbortSignal,
    __PAE_ACTIVE_WORKSPACE_ID__: 1,
    __PAE_SSR_BOOTSTRAP__: { v: 1, workspace_id: 1, slices: { folders: { folders: [{ id: 1 }] } } },
    document: doc,
    localStorage: storage,
    addEventListener: () => {},
    location: {
      origin: 'http://localhost:3000',
      pathname,
      search,
      href: `http://localhost:3000${pathname}${search}`,
      assign: (u) => { assignedUrls.push(String(u)); }
    },
    dispatchEvent: (ev) => { dispatched.push(ev); return true; },
    fetch: fetchImpl || (async () => okJson({ success: true }))
  };
  win.window = win;
  win.globalThis = win;
  const ctx = {
    window: win, globalThis: win, document: doc, localStorage: storage,
    URL, URLSearchParams, Headers, Response, CustomEvent, AbortController, AbortSignal,
    fetch: win.fetch, setTimeout, clearTimeout, queueMicrotask
  };
  vm.createContext(ctx);
  vm.runInContext(PAE_SHELL_TEXT, ctx);
  win.PAE.toast = (msg, type) => { toasts.push({ msg, type }); };
  return {
    win, doc, dispatched, toasts,
    seedPrefetchLink: () => { head.appendChild({ rel: 'prefetch', href: '/discover' }); },
    getAssignedUrl: () => (assignedUrls.length > 0 ? assignedUrls.at(-1) : null),
    getAssignedUrls: () => [...assignedUrls],
    resetAssignedUrl: () => { assignedUrls.length = 0; }
  };
}

function bootKeywordsRig({ pathname = '/keywords/sourdough-bread', initialSlug = '', fetchImpl }) {
  const listeners = new Map();
  const pushedUrls = [];
  const rig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: CMD_CODE,
    studioCode: KW_CODE,
    factoryExpr: 'keywordStudio()',
    pathname,
    fetchImpl
  });
  rig.win.addEventListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, []);
    listeners.get(type).push(fn);
  };
  rig.win.history.pushState = (_state, _title, url) => {
    pushedUrls.push(String(url));
    rig.win.location.pathname = String(url).split('?')[0];
  };
  if (initialSlug) rig.win.__INITIAL_KEYWORD_SLUG__ = initialSlug;
  const emitPopstate = (nextPath) => {
    rig.win.location.pathname = nextPath;
    for (const fn of (listeners.get('popstate') || [])) fn({ type: 'popstate' });
  };
  return { ...rig, pushedUrls, emitPopstate };
}

describe('241.1 — Authenticated Sign-Out Control & window.PAE.logout()', () => {
  it('gates sidebar Sign Out strictly on session csrfToken and passes Alpine binding audit when rendered', () => {
    const noCtxHtml = renderAppSidebar({ activeNav: 'radar' });
    assert.equal(noCtxHtml.includes('Sign Out'), false, 'Outside request context must omit Sign Out');
    assert.equal(noCtxHtml.includes('#icon-log-out'), false);
    assert.equal(noCtxHtml.includes('PAE.logout'), false);

    const bypassHtml = requestContextStorage.run({ workspaceId: 1, csrfToken: '' }, () => renderAppSidebar({ activeNav: 'radar' }));
    assert.equal(bypassHtml.includes('Sign Out'), false, 'dev_bypass (empty csrfToken) must omit Sign Out');
    assert.equal(bypassHtml.includes('#icon-log-out'), false);

    const authHtml = requestContextStorage.run({ workspaceId: 1, csrfToken: 'tok-live-csrf' }, () => renderAppSidebar({ activeNav: 'radar' }));
    assert.ok(authHtml.includes('aria-label="Sign Out"'), 'Session CSRF must render Sign Out button');
    assert.ok(authHtml.includes('#icon-log-out'), 'Sign Out button must use log-out SVG sprite icon');
    assert.ok(authHtml.includes('PAE.logout()'), 'Sign Out button must invoke window.PAE.logout()');
    assert.ok(authHtml.includes('isMobileMenuOpen || !isSidebarCollapsed'), 'Sign Out label must support expanded, collapsed & mobile drawer');

    const radarHtmlAuth = requestContextStorage.run({ workspaceId: 1, csrfToken: 'tok-live-csrf' }, () => getRadarPageHtml());
    const radarRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: CMD_CODE, studioCode: getClientJsAsset('radar').code,
      factoryExpr: 'window.radarApp()', pathname: '/radar'
    });
    assertRigAlpineBindings(radarRig, radarHtmlAuth, 'radar-with-session-logout');
  });

  it('executes POST /api/auth/logout with x-csrf-token via PAE.requestJson, handles errors without redirect, and clears session cookie end-to-end', async () => {
    const calls = [];
    let nextStatus = 200;
    const vmEnv = bootShellVm({
      csrfToken: 'csrf-token-987',
      fetchImpl: async (url, opts = {}) => {
        calls.push({
          url: String(url),
          method: String(opts.method || 'GET').toUpperCase(),
          credentials: opts.credentials,
          headers: normalizeHeaders(opts.headers),
          body: opts.body
        });
        if (nextStatus === 403) return okJson({ success: false, error: 'CSRF_REJECTED', message: 'Invalid CSRF token' }, 403);
        return okJson({ success: true }, 200);
      }
    });

    assert.equal(typeof vmEnv.win.PAE.logout, 'function');
    nextStatus = 403;
    const failed = await vmEnv.win.PAE.logout();
    assert.equal(failed, false);
    assert.equal(vmEnv.getAssignedUrl(), null, 'Failed logout must not redirect to /login');
    assert.equal(vmEnv.toasts.some((t) => t.type === 'error' && t.msg.includes('Invalid CSRF token')), true);

    nextStatus = 200;
    const ok = await vmEnv.win.PAE.logout();
    assert.equal(ok, true);
    const lastCall = calls.at(-1);
    assert.equal(lastCall.url, '/api/auth/logout');
    assert.equal(lastCall.method, 'POST');
    assert.equal(lastCall.credentials, 'same-origin');
    assert.equal(lastCall.headers['x-csrf-token'], 'csrf-token-987');
    assert.equal(lastCall.headers['content-type'], 'application/json');
    assert.equal(lastCall.body, '{}');
    assert.equal(vmEnv.win.PAE.getBootstrapSlice('folders'), null, 'Logout must invalidate SSR bootstrap');
    assert.equal(vmEnv.getAssignedUrl(), '/login', 'Successful logout must redirect cleanly to /login');

    // End-to-end Fastify auth-gate: dev_bypass omits Sign Out; authenticated session shows it and enforces CSRF on logout
    const bypassApp = makeTestApp({
      sql: createMockSql(() => []),
      env: { NODE_ENV: 'test', API_SECRET_KEY: '', SHIELD_PIN: '' }
    });
    try {
      const res = await bypassApp.inject({ method: 'GET', url: '/radar' });
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.includes('aria-label="Sign Out"'), false, 'dev_bypass SSR page must omit Sign Out');
    } finally {
      await bypassApp.close();
    }

    const authApp = makeTestApp({
      sql: createMockSql(() => []),
      env: { NODE_ENV: 'test', API_SECRET_KEY: 'machine-secret-pr06', SHIELD_PIN: '424242' }
    });
    try {
      const loginRes = await authApp.inject({
        method: 'POST', url: '/api/auth/login',
        headers: { 'content-type': 'application/json' },
        payload: { pin: '424242', next: '/radar' }
      });
      assert.equal(loginRes.statusCode, 200);
      const { csrf_token: csrfToken } = loginRes.json();
      const sessionCookie = String(loginRes.headers['set-cookie'] || '').split(';')[0];
      assert.ok(sessionCookie.startsWith('pae_session='));

      const pageRes = await authApp.inject({ method: 'GET', url: '/radar', headers: { cookie: sessionCookie } });
      assert.equal(pageRes.statusCode, 200);
      assert.ok(pageRes.body.includes('aria-label="Sign Out"'), 'Authenticated session SSR page must render Sign Out');
      assert.ok(pageRes.body.includes('#icon-log-out'));

      const noCsrfLogout = await authApp.inject({
        method: 'POST', url: '/api/auth/logout',
        headers: { cookie: sessionCookie, 'content-type': 'application/json' },
        payload: {}
      });
      assert.equal(noCsrfLogout.statusCode, 403);
      assert.equal(noCsrfLogout.json().error, 'CSRF_REJECTED');

      const validLogout = await authApp.inject({
        method: 'POST', url: '/api/auth/logout',
        headers: { cookie: sessionCookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
        payload: {}
      });
      assert.equal(validLogout.statusCode, 200);
      assert.equal(validLogout.json().success, true);
      assert.match(String(validLogout.headers['set-cookie'] || ''), /pae_session=.*Max-Age=0/i);
    } finally {
      await authApp.close();
    }
  });

  it('treats HTTP 401 on POST /api/auth/logout as already signed out without ?next= redirect or error toast, while preserving 500/network handling', async () => {
    let mode = '401-json';
    const vmEnv = bootShellVm({
      pathname: '/campaigns/42',
      search: '?tab=pairs',
      fetchImpl: async () => {
        if (mode === '401-json') return okJson({ success: false, error: 'UNAUTHORIZED', message: 'Session expired' }, 401);
        if (mode === '401-text') return new Response('Unauthorized', { status: 401, headers: { 'content-type': 'text/plain' } });
        if (mode === '500') return okJson({ success: false, error: 'INTERNAL_ERROR', message: 'Logout backend down' }, 500);
        if (mode === 'network') throw new TypeError('Failed to fetch');
        return okJson({ success: true }, 200);
      }
    });
    let prefetchClears = 0;
    const origClearPrefetch = vmEnv.win.PAE.clearPrefetchState;
    vmEnv.win.PAE.clearPrefetchState = () => { prefetchClears += 1; return origClearPrefetch(); };

    // 1. JSON 401 -> clears prefetch/bootstrap, redirects cleanly to /login (no ?next=), 0 error toasts
    vmEnv.seedPrefetchLink();
    assert.equal(await vmEnv.win.PAE.logout(), true);
    assert.deepEqual(vmEnv.getAssignedUrls(), ['/login'], '401 logout must redirect cleanly to /login without ?next=');
    assert.equal(vmEnv.toasts.length, 0, '401 logout must emit 0 error toasts');
    assert.equal(prefetchClears, 1, '401 logout must call clearPrefetchState()');
    assert.equal(vmEnv.doc.querySelectorAll('link[data-pae-prefetch]').length, 0);
    assert.equal(vmEnv.win.PAE.getBootstrapSlice('folders'), null);

    // 2. Plain-text upstream proxy 401 -> same clean sign-out (also proves logoutInFlight reset)
    mode = '401-text';
    vmEnv.resetAssignedUrl();
    vmEnv.seedPrefetchLink();
    assert.equal(await vmEnv.win.PAE.logout(), true);
    assert.deepEqual(vmEnv.getAssignedUrls(), ['/login']);
    assert.equal(vmEnv.toasts.length, 0);
    assert.equal(prefetchClears, 2);

    // 3. HTTP 500 & network error -> show error toast, do not redirect, and do not trap logoutInFlight
    mode = '500';
    vmEnv.resetAssignedUrl();
    assert.equal(await vmEnv.win.PAE.logout(), false);
    assert.deepEqual(vmEnv.getAssignedUrls(), []);
    assert.equal(vmEnv.toasts.length, 1);
    assert.equal(vmEnv.toasts[0].type, 'error');
    assert.ok(vmEnv.toasts[0].msg.includes('Logout backend down'));

    mode = 'network';
    assert.equal(await vmEnv.win.PAE.logout(), false);
    assert.deepEqual(vmEnv.getAssignedUrls(), []);
    assert.equal(vmEnv.toasts.length, 2);
    assert.equal(vmEnv.toasts[1].type, 'error');
    assert.ok(vmEnv.toasts[1].msg.includes('Failed to fetch'));

    mode = '200';
    assert.equal(await vmEnv.win.PAE.logout(), true, 'logoutInFlight must remain unlocked after 500/network failures');
    assert.deepEqual(vmEnv.getAssignedUrls(), ['/login']);

    // 4. Non-logout 401 still auto-redirects via safeApiFetch with ?next= (including query mentioning /api/auth/logout)
    mode = '401-json';
    vmEnv.resetAssignedUrl();
    await vmEnv.win.PAE.safeApiFetch('/api/keywords?next=/api/auth/logout');
    assert.deepEqual(vmEnv.getAssignedUrls(), ['/login?next=%2Fcampaigns%2F42%3Ftab%3Dpairs']);
  });
});

describe('241.2 — Static line-clamp Map & Copy/Version Closure', () => {
  it('renders static line-clamp-1..6 classes compiled in vendored tailwind.css and updates /login V6 + promoted opt-in copy', () => {
    const compiled = extractCompiledClassSelectors(getVendorAsset('tailwind.css').buf.toString('utf8'));
    for (let n = 1; n <= 6; n++) {
      const html = renderExpandableTextClamp({ textExpr: 'bio', lines: n });
      assert.ok(html.includes(`'line-clamp-${n}'`), `Expected static line-clamp-${n}`);
      assert.equal(compiled.has(`line-clamp-${n}`), true, `Vendored tailwind.css must compile .line-clamp-${n}`);
    }
    assert.ok(renderExpandableTextClamp({ textExpr: 'bio', lines: -2 }).includes("'line-clamp-1'"));
    assert.ok(renderExpandableTextClamp({ textExpr: 'bio', lines: 12 }).includes("'line-clamp-6'"));
    assert.ok(renderExpandableTextClamp({ textExpr: 'bio', lines: 'bad' }).includes("'line-clamp-3'"));

    const loginHtml = getLoginPageHtml();
    assert.ok(loginHtml.includes('>V6<'), '/login badge must read V6');
    assert.equal(loginHtml.includes('>V5<'), false, '/login must not display stale V5 badge');

    const promotedHtml = renderSerpStudioPromotedTab();
    assert.equal(promotedHtml.includes('archived automatically'), false, 'Promoted empty state must not claim automatic capture');
    assert.match(promotedHtml, /opt-in/i);
    assert.ok(promotedHtml.includes('href="/settings"') && promotedHtml.includes('Settings'));
  });
});

describe('241.3 — /keywords/:slug Lazy Keyword-List Load & Back-Navigation Hydration', () => {
  it('skips /api/keywords on /keywords/:slug boot and lazy-loads once on switchToDashboard() and popstate', async () => {
    const makeFetchSpy = (urls) => async (url) => {
      const u = String(url);
      urls.push(u);
      if (u.startsWith('/api/keywords/serp-compare')) {
        return okJson({ success: true, keyword: { id: 77, keyword: 'sourdough bread', slug: 'sourdough-bread' }, current_pins: [] });
      }
      if (u.startsWith('/api/keywords?')) {
        return okJson({ success: true, total: 1, keywords: [{ id: 77, keyword: 'sourdough bread', slug: 'sourdough-bread' }] });
      }
      if (u.startsWith('/api/folders')) return okJson({ success: true, folders: [] });
      if (u.startsWith('/api/workspaces/settings')) return okJson({ success: true, settings: {} });
      return okJson({ success: true });
    };

    // 1. Direct /keywords/:slug boot -> 0 /api/keywords? calls; switchToDashboard() lazy-loads once
    const urls1 = [];
    const rig1 = bootKeywordsRig({ pathname: '/keywords/sourdough-bread', initialSlug: 'sourdough-bread', fetchImpl: makeFetchSpy(urls1) });
    const kw1 = rig1.appInstance;
    kw1.init();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(kw1._keywordsLoaded, false, 'Slug boot must keep _keywordsLoaded=false');
    assert.equal(urls1.filter((u) => u.startsWith('/api/keywords?')).length, 0, 'Slug boot must skip hidden /api/keywords preload');
    assert.equal(urls1.some((u) => u.startsWith('/api/keywords/serp-compare?slug=sourdough-bread')), true);

    kw1.switchToDashboard();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(kw1._keywordsLoaded, true, 'switchToDashboard must mark _keywordsLoaded=true after fetch');
    assert.equal(kw1.keywords.length, 1);
    assert.equal(urls1.filter((u) => u.startsWith('/api/keywords?')).length, 1);
    kw1.switchToDashboard();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(urls1.filter((u) => u.startsWith('/api/keywords?')).length, 1, 'Repeated switchToDashboard must not double-fetch');

    // 2. Direct /keywords/:slug boot -> browser Back popstate lazy-loads once (and respects in-flight guard)
    const urls2 = [];
    const rig2 = bootKeywordsRig({ pathname: '/keywords/sourdough-bread', fetchImpl: makeFetchSpy(urls2) });
    const kw2 = rig2.appInstance;
    kw2.init();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(urls2.filter((u) => u.startsWith('/api/keywords?')).length, 0);

    kw2.isKeywordsLoading = true;
    rig2.emitPopstate('/keywords');
    assert.equal(urls2.filter((u) => u.startsWith('/api/keywords?')).length, 0, 'In-flight guard must block duplicate popstate fetch');

    kw2.isKeywordsLoading = false;
    rig2.emitPopstate('/keywords');
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(kw2._keywordsLoaded, true);
    assert.equal(urls2.filter((u) => u.startsWith('/api/keywords?')).length, 1, 'popstate to dashboard must lazy-fetch keywords once');
    rig2.emitPopstate('/keywords');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(urls2.filter((u) => u.startsWith('/api/keywords?')).length, 1, 'Subsequent popstate must not double-fetch');

    // 3. Direct /keywords dashboard boot -> eagerly fetches keywords; switcher lazy-loads on slug boot
    const urls3 = [];
    const rig3 = bootKeywordsRig({ pathname: '/keywords', fetchImpl: makeFetchSpy(urls3) });
    const kw3 = rig3.appInstance;
    kw3.init();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(kw3._keywordsLoaded, true);
    assert.equal(urls3.filter((u) => u.startsWith('/api/keywords?')).length, 1);

    const urls4 = [];
    const rig4 = bootKeywordsRig({ pathname: '/keywords/sourdough-bread', fetchImpl: makeFetchSpy(urls4) });
    const kw4 = rig4.appInstance;
    kw4.init();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(urls4.filter((u) => u.startsWith('/api/keywords?')).length, 0);
    kw4.toggleKeywordSwitcher();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(kw4.isKeywordSwitcherOpen, true);
    assert.equal(kw4._keywordsLoaded, true);
    assert.equal(urls4.filter((u) => u.startsWith('/api/keywords?')).length, 1);
  });

  it('omits /api/keywords SSR preload on live GET /keywords/:slug while preserving it on GET /keywords and /keywords/', async () => {
    const expectedPreload = '/api/keywords?limit=10&offset=0&fields=slim&sort=total_pins';
    const sql = createMockSql(() => []);
    const app = makeTestApp({ sql, env: { NODE_ENV: 'test', API_SECRET_KEY: '', SHIELD_PIN: '' } });
    try {
      const slugRes = await app.inject({ method: 'GET', url: '/keywords/sourdough-bread' });
      assert.equal(slugRes.statusCode, 200);
      assert.ok(slugRes.body.includes('window.__PAE_SSR_BOOTSTRAP__'));
      assert.ok(slugRes.body.includes('window.__INITIAL_KEYWORD_SLUG__ = "sourdough-bread"'));
      assert.equal(slugRes.body.includes('window.__PAE_PRELOAD__'), false, '/keywords/:slug must emit 0 preload scripts');
      assert.equal(/\/api\/keywords\b/.test(slugRes.body), false, '/keywords/:slug must emit 0 /api/keywords preload references');
      assert.equal(/rel=["']?preload/i.test(slugRes.body), false, '/keywords/:slug must emit 0 preload link tags');

      const dashRes = await app.inject({ method: 'GET', url: '/keywords' });
      assert.equal(dashRes.statusCode, 200);
      assert.ok(dashRes.body.includes('window.__PAE_PRELOAD__'), '/keywords must keep parallel preload script');
      assert.ok(dashRes.body.includes(serializeSafeJsonForInlineScript(expectedPreload)), '/keywords must preload /api/keywords');

      const trailingStore = { workspaceId: 1, csrfToken: 'tok' };
      await requestContextStorage.run(trailingStore, async () => {
        await resolveAndAttachSsrBootstrap({ sql, request: { url: '/keywords/', authMode: 'session' }, routeKind: 'keywords' });
      });
      assert.equal(trailingStore.ssrPreloadUrl, expectedPreload, '/keywords/ trailing slash must preserve preload');
    } finally {
      await app.close();
    }
  });
});

describe('241.4 — Dead Frontend Purge, Unlistened Events, Nav Slugifier & SVG Sprite Cleanup', () => {
  it('deletes all 6 dead methods, removes both unlistened shell events, unifies pae-nav slugifier, and cleans up pae-icons.svg', async () => {
    const domVm = instantiateStudioWithShell({ shellCode: PAE_SHELL_TEXT, cmdCode: CMD_CODE, studioCode: getClientJsAsset('domains').code, factoryExpr: 'window.domainsApp()', pathname: '/domains' }).appInstance;
    const foldVm = instantiateStudioWithShell({ shellCode: PAE_SHELL_TEXT, cmdCode: CMD_CODE, studioCode: getClientJsAsset('folders').code, factoryExpr: "foldersApp('', 'hub')", pathname: '/campaigns' }).appInstance;
    const nbVm = instantiateStudioWithShell({ shellCode: PAE_SHELL_TEXT, cmdCode: CMD_CODE, studioCode: NEWBORN_CODE, factoryExpr: "newbornStudioApp('', 'cluster')", pathname: '/discover' }).appInstance;
    const kwVm = instantiateStudioWithShell({ shellCode: PAE_SHELL_TEXT, cmdCode: CMD_CODE, studioCode: KW_CODE, factoryExpr: 'keywordStudio()', pathname: '/keywords' }).appInstance;

    assert.equal(domVm.getCreatorHref, undefined);
    assert.equal(foldVm.radioBtnCls, undefined);
    assert.equal(foldVm.vaLabel, undefined);
    assert.equal(nbVm.resetClusterPage, undefined);
    assert.equal(kwVm.fetchKeywordTaxonomy, undefined);

    const vmEnv = bootShellVm();
    const res = await vmEnv.win.PAE.safeApiFetch('/api/ping');
    assert.equal(res.clone, undefined);

    vmEnv.dispatched.length = 0;
    vmEnv.win.PAE.toggleSidebar(true);
    vmEnv.win.PAE.notifyWorkspaceSwitch(2);
    const eventTypes = vmEnv.dispatched.map((e) => e && e.type);
    assert.equal(eventTypes.includes('pae:sidebar-changed'), false, 'pae:sidebar-changed must not be dispatched');
    assert.equal(eventTypes.includes('pae:workspace-switched'), false, 'pae:workspace-switched must not be dispatched');

    // Unified pae-nav.keywordHref onto PAE.keywordHref / PAE.toCanonicalKeywordSlug
    assert.equal(vmEnv.win.PAE.nav.keywordHref('Crème &amp; Brûlée', { folder_id: '7' }), '/keywords/creme-brulee?folder_id=7');
    assert.equal(vmEnv.win.PAE.nav.keywordHref('taxonomy'), '/keywords?q=taxonomy');
    const savedKwHref = vmEnv.win.PAE.keywordHref;
    delete vmEnv.win.PAE.keywordHref;
    try {
      assert.equal(vmEnv.win.PAE.nav.keywordHref({ keyword: 'Crème Brûlée' }), '/keywords/creme-brulee');
    } finally {
      vmEnv.win.PAE.keywordHref = savedKwHref;
    }

    // SVG icon sprite cleanup: log-out present, briefcase & flame removed
    const spriteReport = verifyVendorIconSprite(process.cwd());
    assert.equal(spriteReport.ok, true, `Sprite check failed: ${JSON.stringify(spriteReport)}`);
    const svgText = getVendorAsset('pae-icons.svg').buf.toString('utf8');
    assert.ok(svgText.includes('id="icon-log-out"'), 'pae-icons.svg must contain icon-log-out');
    assert.equal(svgText.includes('id="icon-briefcase"'), false, 'pae-icons.svg must purge dead icon-briefcase');
    assert.equal(svgText.includes('id="icon-flame"'), false, 'pae-icons.svg must purge dead icon-flame');
  });
});
